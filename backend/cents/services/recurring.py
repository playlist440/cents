"""Recurring payments ("vaste lasten") and recurring income (SPEC 9 "Recurring").

Detected on the fly from the cash-flow transactions, cached per database state.
`amount_cents`, `per_month_cents` and `change.*` carry the sign of the payments (negative =
money out); the totals of GET /recurring are positive magnitudes.
"""

from __future__ import annotations

import calendar
import difflib
import re
import sqlite3
import statistics
from datetime import date, timedelta

from .. import db
from ..hooks import provide_recurring_lookup
from . import cache, ledger as ledger_mod, periods

# name -> (min gap, max gap in days, payments per month, step in days for projections)
FREQUENCIES: dict[str, tuple[int, int, float, int]] = {
    "weekly": (5, 9, 52 / 12, 7),
    "2-weekly": (12, 16, 26 / 12, 14),
    "4-weekly": (26, 29, 13 / 12, 28),
    "monthly": (24, 38, 1.0, 0),
    "quarterly": (80, 102, 1 / 3, 91),
    "half-year": (165, 200, 1 / 6, 182),
    "yearly": (340, 390, 1 / 12, 365),
}
# only income at these frequencies can be the salary (the payday); pay from work at a slower
# rhythm (vakantiegeld, a thirteenth month, a bonus) is extra inkomen (is_extra_income): not
# counted before it lands, not in the monthly vast inkomen
REGULAR_FREQUENCIES = ("weekly", "2-weekly", "4-weekly", "monthly")
SUBSCRIPTION_FREQUENCIES = ("monthly", "quarterly", "half-year", "yearly")
SERVICE_FREQUENCIES = ("2-weekly", "4-weekly")    # daily bakjes, not by card (cleaner, window cleaner)
PER_YEAR = {"weekly": 52, "2-weekly": 26, "4-weekly": 13, "monthly": 12, "quarterly": 4,
            "half-year": 2, "yearly": 1}
SUBSCRIPTION_BAKJES = ("abonnementen", "telecom")
NEW_DAYS = 75               # first payment less than this long ago -> "new" ...
NEW_HISTORY_DAYS = 75       # ... but only with this much history before it
ENDED_FACTOR = 1.6          # overdue by more than this x the median gap -> "ended"
LISTED_MONTHS = 12          # a price change is reported for the last 12 months (woordenlijst, L4 1.30);
                            # an ended item stays listed in the "recent" window (periods.recent_since)
SPENDING_STABLE = 1.05      # a daily-bakje series must be this stable to be a subscription


def _median(values: list[float]) -> float:
    return statistics.median(values)


def _day(t: dict) -> date:
    return date.fromisoformat(t["date"])


def _cluster(txs: list[dict]) -> list[list[dict]]:
    """Split one merchant's payments by amount: same cluster while
    amount <= previous * 1.15 + EUR 0.50 (sorted by absolute amount)."""
    ordered = sorted(txs, key=lambda t: (abs(t["amount_cents"]), t["date"]))
    clusters: list[list[dict]] = []
    for t in ordered:
        amount = abs(t["amount_cents"])
        if clusters and amount <= abs(clusters[-1][-1]["amount_cents"]) * 1.15 + 50:
            clusters[-1].append(t)
        else:
            clusters.append([t])
    out = []
    for c in clusters:
        out += _peel_fixed_amounts(sorted(c, key=lambda t: (t["date"], t["id"])))
    return out


def _peel_fixed_amounts(cluster: list[dict]) -> list[list[dict]]:
    """Amounts chain: one-off transfers of every size to the same account (paid back by hand)
    link up into one irregular cluster that swallows a standing order (pocket money, always the
    same amount). When the cluster as a whole is not regular, take out each exact amount that
    on its own is a regular series of three or more."""
    if len(cluster) < 6 or _regular(cluster):
        return [cluster]
    by_amount: dict[int, list[dict]] = {}
    for t in cluster:
        by_amount.setdefault(t["amount_cents"], []).append(t)
    peeled = [txs for txs in by_amount.values() if len(txs) >= 3 and _regular(txs)]
    if not peeled:
        return [cluster]
    taken = {t["id"] for txs in peeled for t in txs}
    rest = [t for t in cluster if t["id"] not in taken]
    return peeled + ([rest] if rest else [])


def _gaps(txs: list[dict]) -> list[int]:
    dates = [_day(t) for t in txs]
    return [(b - a).days for a, b in zip(dates, dates[1:])]


def frequency(gaps: list[int]) -> str | None:
    """The frequency whose window holds the median gap (a stable 26-29 day rhythm is 4-weekly)."""
    if not gaps:
        return None
    if len(gaps) >= 2 and all(26 <= g <= 29 for g in gaps):
        return "4-weekly"
    mg = _median(gaps)
    for name, (lo, hi, _, _) in FREQUENCIES.items():
        if name != "4-weekly" and lo <= mg <= hi:
            return name
    return None


def _regular(txs: list[dict]) -> str | None:
    """Frequency when the payment dates are regular (amounts not checked)."""
    gaps = _gaps(txs)
    freq = frequency(gaps)
    if freq is None or (len(txs) < 3 and freq != "yearly"):
        return None
    mg = _median(gaps)
    if sum(abs(g - mg) <= 0.35 * mg for g in gaps) < 0.7 * len(gaps):
        return None
    return freq


def _split_by_day(cluster: list[dict]) -> list[list[dict]]:
    """Two series with similar amounts on different days of the month (two policies at one
    insurer) merge into one cluster with alternating gaps. Split at the widest gap between the
    days of the month when both halves are regular."""
    if len(cluster) < 4 or _regular(cluster):
        return [cluster]
    days = sorted({_day(t).day for t in cluster})
    if len(days) < 2:
        return [cluster]
    widest, cut = max((b - a, a) for a, b in zip(days, days[1:]))
    if widest < 3:
        return [cluster]
    low = [t for t in cluster if _day(t).day <= cut]
    high = [t for t in cluster if _day(t).day > cut]
    if _regular(low) and _regular(high):
        return [low, high]
    return [cluster]


LINK_RATIO = 3.0            # a new price up to 3x (or down to a third) of the old one: still the same


def _link(segments: list[list[dict]]) -> list[list[list[dict]]]:
    """Chain amount clusters of one merchant that follow each other: the old price stops and the
    new one starts about one gap later (a price rise of more than 15 %, or another plan: from
    one person to the family, 1.19.1). Two clusters that run at the same time (two
    subscriptions at one shop) are not chained."""
    chains: list[list[list[dict]]] = []
    for seg in sorted(segments, key=lambda s: s[0]["date"]):
        target = None
        for chain in chains:
            flat = [t for s in chain for t in s]
            if len(flat) < 2 or flat[-1]["date"] >= seg[0]["date"]:
                continue
            g = _median(_gaps(flat))
            step = (_day(seg[0]) - _day(flat[-1])).days
            ratio = abs(seg[0]["amount_cents"]) / max(1, abs(flat[-1]["amount_cents"]))
            if 0.5 * g <= step <= 1.6 * g and 1 / LINK_RATIO <= ratio <= LINK_RATIO:
                target = chain
                break
        if target is not None:
            target.append(seg)
        else:
            chains.append([seg])
    return chains


def _same_price(a: int, b: int) -> bool:
    return abs(a - b) <= max(0.02 * b, 50)


def _change(txs: list[dict]) -> dict | None:
    """The most recent price change: the run of payments at the latest price compared with the
    median of the three payments before that run."""
    amounts = [abs(t["amount_cents"]) for t in txs]
    latest = amounts[-1]
    i = len(amounts) - 1
    while i > 0 and _same_price(amounts[i - 1], latest):
        i -= 1
    if i == 0:
        return None
    before = _median(amounts[max(0, i - 3):i])
    if abs(latest - before) <= 0.02 * before or abs(latest - before) <= 50:
        return None
    sign = -1 if txs[-1]["amount_cents"] < 0 else 1
    return {"from_cents": sign * int(round(before)), "to_cents": sign * latest, "date": txs[i]["date"]}


def _usual_day(dates: list[date]) -> int:
    """The usual day of the month of the last six payments; around the turn of the month (28,
    30, 1, 2) read circularly, so it does not land mid-month (audit 2026-12)."""
    days = [d.day for d in dates[-6:]]
    if max(days) - min(days) > 15:
        days = [d if d > 15 else d + 31 for d in days]
    usual = int(_median(days))
    return usual - 31 if usual > 31 else usual


def _next_monthly(dates: list[date]) -> date:
    usual = _usual_day(dates)
    last = dates[-1]
    y, m = last.year, last.month
    for _ in range(3):
        candidate = date(y, m, min(usual, calendar.monthrange(y, m)[1]))
        if candidate > last + timedelta(days=15):
            return candidate
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return last + timedelta(days=30)


def _group(t: dict) -> str:
    """Bakje group of a payment; "Nog te sorteren" behaves like daily spending here."""
    if t.get("category_key") == "unsorted":
        return "daily"
    return t.get("grp") or "fixed"


def analyse_series(segments: list[list[dict]], data_today: date,
                   history_start: date | None = None, start_day: int = 1) -> dict | None:
    """RecurringItem fields (plus private `_ids`, `_group`, `_base`) for a chain of amount
    clusters, oldest first; None when it is not recurring (or ended too long ago)."""
    txs = [t for s in segments for t in s]
    n = len(txs)
    freq = _regular(txs)
    if freq is None:
        return None
    gaps = _gaps(txs)
    mg = _median(gaps)
    ref = segments[-1] if len(segments[-1]) >= 2 or len(segments) == 1 else segments[-2]
    last6 = [abs(t["amount_cents"]) for t in ref[-6:]]
    variable = False
    if max(last6) > min(last6) * 1.25:
        if freq == "monthly" and n >= 4:
            variable = True
        else:
            return None
    group = _group(txs[-1])
    whole6 = [abs(t["amount_cents"]) for t in txs[-6:]]
    by_card = all(t.get("method") == "card" for t in txs)
    # a cleaner or window cleaner paid every two or four weeks by transfer, sorted into a
    # bakje, is a fixed cost (not unsorted transfers such as pocket money)
    sorted_ = txs[-1].get("category_key") not in (None, "unsorted")
    rhythm = SUBSCRIPTION_FREQUENCIES + (SERVICE_FREQUENCIES if sorted_ and not by_card else ())
    if group == "daily" and (freq not in rhythm or variable
                             or max(whole6) > min(whole6) * SPENDING_STABLE):
        return None         # groceries, fuel, a favourite restaurant: no fixed cost
    if group == "daily" and freq == "yearly" and n == 2 and by_card:
        return None         # two card payments a year apart (fuel on holiday): a coincidence

    dates = [_day(t) for t in txs]
    since_last = (data_today - dates[-1]).days
    if since_last > ENDED_FACTOR * mg:
        ended_since = dates[-1] + timedelta(days=ENDED_FACTOR * mg)
        if ended_since < periods.recent_since(start_day, data_today):
            return None
        status = "ended"
    elif ((data_today - dates[0]).days < NEW_DAYS and history_start is not None
          and (dates[0] - history_start).days >= NEW_HISTORY_DAYS):
        status = "new"
    else:
        status = "active"

    last = txs[-1]
    sign = -1 if last["amount_cents"] < 0 else 1
    typical = int(round(_median(last6)))
    amount = sign * typical if variable else last["amount_cents"]
    next_date = (_next_monthly(dates) if freq == "monthly"
                 else add_months(dates[-1], STEP_MONTHS[freq]) if freq in STEP_MONTHS
                 else dates[-1] + timedelta(days=round(mg)))
    change = None
    if not variable:
        if len(segments) > 1:
            before = _median([abs(t["amount_cents"]) for t in segments[-2][-3:]])
            latest = abs(last["amount_cents"])
            if abs(latest - before) > 0.02 * before and abs(latest - before) > 50:
                change = {"from_cents": sign * int(round(before)), "to_cents": last["amount_cents"],
                          "date": segments[-1][0]["date"]}
        else:
            change = _change(txs)
    if change and date.fromisoformat(change["date"]) < periods.months_since(start_day, LISTED_MONTHS, data_today):
        change = None
    direction = "out" if sign < 0 else "in"
    # the key does not hold an amount (1.19.1): a price change or another plan keeps the item, its
    # answers (confirmed, Geen vaste last) stick; two at one shop are numbered (detect_full)
    return {
        "key": f"{last['merchant_key']}|{direction}|{freq}",
        "name": last["merchant_name"] or last["merchant_key"],
        "merchant_key": last["merchant_key"],
        "category_id": last["category_id"],
        "direction": direction,
        "amount_cents": amount,
        "frequency": freq,
        "per_month_cents": int(round(amount * FREQUENCIES[freq][2])),
        "per_year_cents": abs(amount) * PER_YEAR[freq],
        "last_date": last["date"],
        "next_date": next_date.isoformat(),
        "day_of_month": _usual_day(dates) if freq == "monthly" else None,
        "status": status,
        "variable": variable,
        "count": n,
        "change": change,
        "_ids": [t["id"] for t in txs],
        "_group": group,
    }


def analyse_cluster(txs: list[dict], data_today: date, history_start: date | None = None,
                    start_day: int = 1) -> dict | None:
    """One amount cluster as a series (kept for callers and tests)."""
    item = analyse_series([sorted(txs, key=lambda t: (t["date"], t["id"]))], data_today, history_start, start_day)
    return public(item) if item else None


def candidate_rows(lg: ledger_mod.Ledger) -> list[dict]:
    """Cash-flow payments that may recur: no cash withdrawals, no own-account or card bills."""
    out = []
    for r in lg.rows:
        if r["account_type"] not in ("checking", "credit") or not r["merchant_key"]:
            continue
        if r["method"] == "atm" or r["kind"] == "settlement" or r["grp"] == "internal":
            continue
        if r.get("manual_sub_id"):          # made by Cents for a card subscription (its own item)
            continue
        out.append(r)
    return out


def _busy_between(pair: list[dict], txs: list[dict]) -> bool:
    """A yearly pair is only believable when the merchant was (nearly) silent in between:
    two similar card payments a year apart at a shop you visit often are a coincidence."""
    dates = sorted(t["date"] for t in pair)
    lo, hi = dates[0], dates[-1]
    ids = {t["id"] for t in pair}
    return sum(1 for t in txs if lo < t["date"] < hi and t["id"] not in ids) >= 2


GOAL_CODE = re.compile(r"\b[1-9]\d{4}\b")          # a savings goal number of the bank
MONTHS_RE = re.compile(r"\b(jan(uari)?|feb(ruari)?|maart|mrt|apr(il)?|mei|jun(i)?|jul(i)?|aug(ustus)?|"
                       r"sep(t(ember)?)?|okt(ober)?|nov(ember)?|dec(ember)?)\b", re.I)
POTJE_NOISE = re.compile(r"referentie.*$|kenmerk.*$|\d+|[^\w\s]", re.I)


def _potje(description: str | None) -> str:
    """What a savings order is for: the savings goal number when there is one, else the description
    without dates, months, numbers and references."""
    text = description or ""
    code = GOAL_CODE.search(text)
    if code:
        return "#" + code.group(0)
    return " ".join(MONTHS_RE.sub(" ", POTJE_NOISE.sub(" ", text.lower())).split())[:40]


def _destination(r: dict) -> str | None:
    """Which account a transfer goes to, so one name with several accounts (pocket money,
    investing) gives several items; for transfers to an own account also which potje (the
    description: several savings orders on one day, one per potje, are separate items).
    None for shops and companies paid by card, iDEAL or direct debit."""
    iban = r.get("counterparty_iban") or ""
    if r.get("transfer_account_id"):
        return f"acc{r['transfer_account_id']}{iban[-4:]}|{_potje(r.get('description'))}"
    if iban and ((r.get("merchant_key") or "").startswith("p:") or r.get("method") in ("transfer", "internal")
                 or r.get("kind") == "transfer"):
        # the description too (a standing order "Zakgeld" next to one-off transfers to the same
        # person); a description that changes every time falls back to the IBAN (detect_full)
        # outgoing: by description too (a standing order "Zakgeld" next to one-off transfers to
        # the same IBAN). Incoming (a salary whose text changes every month) by IBAN only.
        return f"{iban}|{_potje(r.get('description'))}" if r["amount_cents"] < 0 else iban
    return None


SIMILAR = 0.8                 # descriptions at least this alike are one standing order


def similar(a: str, b: str) -> bool:
    """Two cleaned descriptions of transfers to one person that mean the same standing order:
    a typo or a word more or less ("zakgeld" / "zakgeld tim" / "zakgeldd"), the same words in
    another order. Not: two different things ("zakgeld" / "bioscoop")."""
    if not a or not b:
        return False
    if a == b:
        return True
    ta, tb = set(a.split()), set(b.split())
    if sorted(ta) == sorted(tb):
        return True
    small, big = (ta, tb) if len(ta) <= len(tb) else (tb, ta)
    if small <= big and any(len(w) >= 4 for w in small):
        return True                               # a word more: "zakgeld" / "zakgeld tim"
    return difflib.SequenceMatcher(None, a, b).ratio() >= SIMILAR


def _merge_similar_descriptions(groups: dict[tuple, list[dict]]) -> None:
    """Transfers to a person (key IBAN|description): fold groups whose descriptions are alike
    into the most frequent one, so a standing order whose text changes a little stays one
    series. Own accounts are left alone (two potjes can have alike names)."""
    by_base: dict[tuple, list[tuple]] = {}
    for key in groups:
        dest = key[2]
        if dest and "|" in dest and not dest.startswith("acc"):
            iban, _, what = dest.partition("|")
            if what and not what.startswith("#"):
                by_base.setdefault((key[0], key[1], iban), []).append(key)
    for keys in by_base.values():
        keys.sort(key=lambda k: -len(groups[k]))
        kept: list[tuple] = []
        for k in keys:
            what = k[2].partition("|")[2]
            home = next((h for h in kept if similar(h[2].partition("|")[2], what)), None)
            if home is None:
                kept.append(k)
            else:
                groups[home].extend(groups.pop(k))
                groups[home].sort(key=lambda t: (t["date"], t["id"]))


def public(item: dict) -> dict:
    """The API shape; `tx_ids` = the payments that make up this item (newest last), so a
    detail screen shows exactly these and not every payment to the same name."""
    out = {k: v for k, v in item.items() if not k.startswith("_")}
    if "_ids" in item:
        out["tx_ids"] = list(item["_ids"])
    return out


def _own(row: dict) -> bool:
    """To or from an own account whose money is the household's (not a child's account)."""
    return bool(row.get("transfer_account_id")) and row.get("transfer_account_role") != "other"


def detect_full(rows: list[dict], data_today: date, ignored: set[str] = frozenset(),
                start_day: int = 1) -> list[dict]:
    """Recurring items with their private fields (`_ids`, `_group`)."""
    starts: dict[object, date] = {}
    for r in rows:
        acc = r.get("account_id")
        d = _day(r)
        if acc not in starts or d < starts[acc]:
            starts[acc] = d
    groups: dict[tuple, list[dict]] = {}
    for r in rows:
        if r["amount_cents"] == 0:
            continue
        groups.setdefault((r["merchant_key"], r["amount_cents"] < 0, _destination(r)), []).append(r)
    _merge_similar_descriptions(groups)
    # a potje split that does not give a series (a description that changes every time) falls
    # back to the account as a whole
    for key in [k for k in groups if k[2] and "|" in k[2] and k[2].split("|", 1)[1]]:
        if len(groups[key]) < 3:
            base = (key[0], key[1], key[2].split("|", 1)[0] + "|")
            groups.setdefault(base, []).extend(groups.pop(key))
    # one name, several accounts (your own name on a pocket-money and an investment account):
    # those are separate items, told apart by the account
    split = {}
    for (mk, out, dest), txs in groups.items():
        if len(txs) >= 2:                 # a one-off transfer elsewhere renames nothing
            split.setdefault((mk, out), set()).add(dest)
    items = []
    for (_, _, group_dest), txs in groups.items():
        if len(txs) < 2:
            continue
        segments = [part for cl in _cluster(txs) for part in _split_by_day(cl)]
        for chain in _link(segments):
            flat = [t for s in chain for t in s]
            if len(flat) == 2 and _busy_between(flat, txs):
                continue
            item = analyse_series(chain, data_today, starts.get(flat[0].get("account_id")), start_day)
            # a shop or restaurant you also visit at other times: no subscription. Not for transfers
            # to a person: a monthly transfer (pocket money) stays a series when other, one-off
            # transfers to the same person happen in between.
            to_person = all(t.get("method") == "transfer" or (t.get("merchant_key") or "").startswith("p:") for t in flat)
            if (item and item["_group"] == "daily" and not to_person
                    and _busy_between(flat, [t for t in txs if t not in flat])):
                continue
            if item:
                dest = group_dest                 # from the group, not from the newest payment
                item["iban"] = flat[-1].get("counterparty_iban")
                item["_first"] = flat[0]["date"]
                item["via_card"] = flat[-1].get("account_type") == "credit"
                # to or from your own account (savings, potjes): never income, never a fixed cost
                # (money for someone else, a child's account, is a payment like any other, 1.18)
                item["own_account"] = _own(flat[-1])
                if dest and len(split.get((flat[-1]["merchant_key"], flat[-1]["amount_cents"] < 0), ())) > 1:
                    acc_part, _, what = dest.partition("|")
                    tail = (flat[-1].get("counterparty_iban") or acc_part)[-4:]
                    account = flat[-1].get("transfer_account_name")
                    if account:                       # own account: "Spaarrekening · Vakantie"
                        # the stable part of the text (no months, dates or numbers), without a goal number
                        nice = (what if not what.startswith("#")
                                else GOAL_CODE.sub("", flat[-1].get("description") or "").strip(" -·:") or "potje")
                        nice = nice[:40]
                        item["name"] = f"{account} · {nice[:1].upper()}{nice[1:]}" if what else account
                    elif what and sum(1 for d in split.get((flat[-1]["merchant_key"], flat[-1]["amount_cents"] < 0), ())
                                      if d.partition("|")[0] == acc_part) > 1:   # one person, by description: "Kind · Zakgeld"
                        item["name"] = f"{item['name']} · {what[:1].upper()}{what[1:40]}"
                    else:
                        item["name"] = f"{item['name']} · rekening ••{tail}"
                    same_iban = sum(1 for d in split.get((flat[-1]["merchant_key"], flat[-1]["amount_cents"] < 0), ())
                                    if d.partition("|")[0] == acc_part) > 1
                    tag = f"{tail}{'~' + what if what and (account or same_iban) else ''}"
                    item["key"] = item["key"].replace(item["merchant_key"], f"{item['merchant_key']}@{tag}", 1)
                items.append(item)
    seen: dict[str, int] = {}
    # numbering of equal keys by the first payment, which does not move as payments come in
    for item in sorted(items, key=lambda i: (i["_first"], i["name"])):
        n = seen.get(item["key"], 0)
        seen[item["key"]] = n + 1
        if n:
            item["key"] = f"{item['key']}#{n + 1}"
    items = [i for i in items if i["key"] not in ignored]
    items.sort(key=lambda i: (-abs(i["per_month_cents"]), i["name"]))
    return items


def detect(rows: list[dict], data_today: date, ignored: set[str] = frozenset(), start_day: int = 1) -> list[dict]:
    return [public(i) for i in detect_full(rows, data_today, ignored, start_day)]


# ---------------------------------------------------------------- marked as subscription

def pin_fields(r: dict) -> dict:
    """What a mark stores from one payment: exact name, counter account, amount, description."""
    return {"merchant_key": r["merchant_key"], "iban": r.get("counterparty_iban") or None,
            "amount_cents": r["amount_cents"], "desc_key": _potje(r.get("description"))}


def _pin_like(pin: dict, r: dict) -> bool:
    """Same name, counter account (when known) and cleaned description; amount not checked."""
    return (r["merchant_key"] == pin["merchant_key"]
            and (not pin["iban"] or (r.get("counterparty_iban") or None) == pin["iban"])
            and _potje(r.get("description")) == pin["desc_key"])


def pin_matches(pin: dict, rows: list[dict]) -> list[dict]:
    """The payments a mark follows: all of the above and exactly the same amount (the current
    price or one taken over before)."""
    amounts = {pin["amount_cents"], *(int(x) for x in (pin.get("earlier_amounts") or "").split(",") if x)}
    return [r for r in rows if r["amount_cents"] in amounts and _pin_like(pin, r)]


def _pinned_item(pin: dict, txs: list[dict], rows: list[dict], data_today: date) -> dict | None:
    if not txs:
        return None
    txs = sorted(txs, key=lambda t: (t["date"], t["id"]))
    dates = [_day(t) for t in txs]
    gaps = _gaps(txs)
    freq = frequency(gaps) or ("monthly" if not gaps else min(
        FREQUENCIES, key=lambda f: abs(((FREQUENCIES[f][0] + FREQUENCIES[f][1]) / 2) - _median(gaps))))
    last = txs[-1]
    mg = _median(gaps) if gaps else 30
    nxt = (_next_monthly(dates) if freq == "monthly"
           else add_months(dates[-1], STEP_MONTHS[freq]) if freq in STEP_MONTHS
           else dates[-1] + timedelta(days=FREQUENCIES[freq][3] or int(mg)))
    status = "ended" if (data_today - dates[-1]).days > ENDED_FACTOR * max(mg, 7) else "active"
    amount = pin["amount_cents"]
    # a payment like it but at another amount, after the last one: a new price? (asked, never taken over)
    known = {amount, *(int(x) for x in (pin.get("earlier_amounts") or "").split(",") if x)}
    newer = [r for r in rows if _pin_like(pin, r) and r["amount_cents"] not in known and r["date"] > last["date"]]
    suggestion = ({"to_cents": newer[-1]["amount_cents"], "date": newer[-1]["date"], "transaction_id": newer[-1]["id"]}
                  if newer and len({r["amount_cents"] for r in newer}) == 1 else None)
    return {
        "key": f"pin:{pin['id']}", "pin_id": pin["id"], "pinned": True,
        "name": pin["name"], "merchant_key": pin["merchant_key"], "category_id": last["category_id"],
        "direction": "out" if amount < 0 else "in", "amount_cents": amount, "frequency": freq,
        "per_month_cents": int(round(amount * FREQUENCIES[freq][2])), "per_year_cents": abs(amount) * PER_YEAR[freq],
        "last_date": last["date"], "next_date": nxt.isoformat(),
        "day_of_month": _usual_day(dates) if freq == "monthly" else None,
        "status": status, "variable": False, "count": len(txs), "change": None,
        "price_suggestion": suggestion, "iban": pin["iban"],
        "own_account": _own(last), "via_card": last.get("account_type") == "credit",
        "_ids": [t["id"] for t in txs], "_group": _group(last), "_first": txs[0]["date"],
    }


def _computed(conn: sqlite3.Connection) -> dict:
    def compute() -> dict:
        lg = ledger_mod.get(conn)
        ignored = {r["key"] for r in db.rows(conn, "SELECT key FROM recurring_ignored")}
        # real card purchases that stand for a card subscription entered by hand are that
        # subscription's payments, not a second fixed cost (H3, 1.19.1)
        from . import manual_subs
        replaced = {i for ids in manual_subs.replaced_ids(conn, lg.today).values() for i in ids}
        rows = [r for r in candidate_rows(lg) if r["id"] not in replaced]
        # marked payments first: followed exactly, and taken out of the automatic detection
        pinned, taken = [], set()
        for pin in db.rows(conn, "SELECT * FROM recurring_pins ORDER BY id"):
            txs = [r for r in pin_matches(pin, rows) if r["id"] not in taken]
            item = _pinned_item(pin, txs, rows, lg.data_today)
            if item:
                pinned.append(item)
                taken.update(item["_ids"])
        full = pinned + detect_full([r for r in rows if r["id"] not in taken], lg.data_today, ignored, lg.start_day)
        # subscriptions entered by hand and paid with a credit card: fixed costs like any other
        cats = lg.categories
        for i in manual_subs.card_items(conn, lg.today):
            cat = cats.get(i["category_id"] or -1, {})
            full.append({**i, "_group": "daily" if cat.get("key") in (None, "unsorted") else cat.get("grp") or "fixed"})
        return {"items": [public(i) for i in full],
                "full": full,
                "groups": {i["key"]: i["_group"] for i in full},
                "by_tx": {tid: public(i) for i in full for tid in i["_ids"]}}
    return cache.memo(conn, "recurring", compute)


def items(conn: sqlite3.Connection) -> list[dict]:
    """All recurring items (cached per database state). Do not mutate the result."""
    return _computed(conn)["items"]


def full_items(conn: sqlite3.Connection) -> list[dict]:
    """Items with their private fields (`_ids`: the payments, `_group`). Do not mutate."""
    return _computed(conn)["full"]


def by_transaction(conn: sqlite3.Connection) -> dict[int, dict]:
    """transaction id -> the recurring item it belongs to."""
    return _computed(conn)["by_tx"]


def group_of(lg: ledger_mod.Ledger, item: dict) -> str | None:
    cat = lg.categories.get(item["category_id"] or -1, {})
    return "daily" if cat.get("key") == "unsorted" else cat.get("grp")


def is_extra_income(lg: ledger_mod.Ledger, item: dict) -> bool:
    """Pay from work that does not come every month (vakantiegeld, dertiende maand, bonus): in
    the Salaris bakje at a quarterly, half-yearly or yearly rhythm. Kinderbijslag per kwartaal
    (Toeslagen) is not: that is fixed income that just comes less often."""
    return (item["direction"] == "in" and not item.get("own_account") and not item.get("manual")
            and item["frequency"] not in REGULAR_FREQUENCIES
            and lg.categories.get(item["category_id"] or -1, {}).get("key") == "salaris")


def recurring_json(conn: sqlite3.Connection) -> dict:
    lg = ledger_mod.get(conn)
    all_items = [{**i, "extra_income": True} if is_extra_income(lg, i) else i for i in items(conn)]
    live = [i for i in all_items if i["status"] != "ended"]
    monthly_out = -sum(i["per_month_cents"] for i in live
                       if i["direction"] == "out" and not i.get("own_account") and group_of(lg, i) == "fixed")
    monthly_in = sum(i["per_month_cents"] for i in live
                     if i["direction"] == "in" and not i.get("own_account") and not is_extra_income(lg, i)
                     and group_of(lg, i) == "income")
    from . import assets, mortgage           # local import: both read ledger rows
    splits = assets.split_configs(conn)
    m_split = mortgage.split_config(conn)
    if m_split:
        splits[m_split[0]] = m_split[1]
    all_items = [{**i, "repaid_per_month_cents": int(round(abs(i["per_month_cents"]) * splits[i["merchant_key"]]))}
                 if i["direction"] == "out" and i["merchant_key"] in splits else i for i in all_items]
    from . import health                    # local import: health reads networth
    inc = health.income(lg)
    share = {"income_cents": inc["income_cents"] if inc else None,
             # "waarvan aflossing": the same split as on each item (one source)
             "repaid_cents": sum(i.get("repaid_per_month_cents") or 0 for i in all_items
                                 if i["status"] != "ended" and group_of(lg, i) == "fixed"),
             # the one "x % van je inkomen" (SPEC 9 Hoe staan we ervoor): real income, 12 months
             "share_of_income": health.fixed_share(lg, monthly_out)}
    # subscriptions entered by hand and paid privately: listed and in the subscriptions total,
    # never in the budget figures above (card subscriptions are recurring items like any other)
    from . import manual_subs
    manual = manual_subs.private_items(conn, lg.today)
    subs = subscription_items(conn, lg, live)
    return {**share, "monthly_out_cents": monthly_out, "monthly_in_cents": monthly_in,
            "yearly_out_cents": monthly_out * 12, "items": [dict(i) for i in all_items] + manual,
            # privately paid ones apart, as on the Abonnementen view (audit M7): never budget money
            "subscriptions": {"per_month_cents": -sum(i["per_month_cents"] for i in subs),
                              "per_year_cents": sum(i["per_year_cents"] for i in subs),
                              "private_per_month_cents": -sum(i["per_month_cents"] for i in subs
                                                              if i.get("manual") and not i.get("via_card")),
                              "count": len(subs)}}


def subscription_items(conn: sqlite3.Connection, lg: ledger_mod.Ledger, live: list[dict]) -> list[dict]:
    """The one list of running subscriptions (SPEC 9): recognised payments in bakje Abonnementen
    or Telecom, and everything entered by hand (card or private), not ended."""
    from . import manual_subs
    out = [i for i in live if i["direction"] == "out" and i["status"] != "ended"
           and (i.get("manual") or lg.categories.get(i["category_id"] or -1, {}).get("key") in SUBSCRIPTION_BAKJES)]
    return out + [i for i in manual_subs.private_items(conn, lg.today) if i["status"] != "ended"]


def _price_history(item: dict, by_id: dict[int, dict]) -> list[dict]:
    """The amounts paid over time: one entry per new amount (oldest first)."""
    out: list[dict] = []
    for tid in item.get("_ids") or []:
        r = by_id.get(tid)
        if r and (not out or out[-1]["amount_cents"] != r["amount_cents"]):
            out.append({"date": r["date"], "amount_cents": r["amount_cents"]})
    return out


def _pct(new: int, old: int) -> float | None:
    return round((new - old) / old * 100, 1) if old else None


def price_summary(steps: list[tuple[str, int]], paid_cents: int) -> dict:
    """What a subscription did over time (API `price_history`, 1.19.1): every price with the day
    it started and the change against the one before (%), the first and the current price, the
    change since the start (%) and everything paid since the start. Amounts positive."""
    out: list[dict] = []
    for day, cents in steps:
        cents = abs(cents)
        if out and out[-1]["amount_cents"] == cents:
            continue
        out.append({"from_date": day, "amount_cents": cents,
                    "change_pct": _pct(cents, out[-1]["amount_cents"]) if out else None})
    start = out[0]["amount_cents"] if out else 0
    current = out[-1]["amount_cents"] if out else 0
    return {"steps": out, "start_cents": start, "current_cents": current,
            "change_cents": current - start, "change_pct": _pct(current, start),
            "since": out[0]["from_date"] if out else None, "paid_cents": abs(paid_cents)}


def _steps(item: dict, by_id: dict[int, dict]) -> list[tuple[str, int]]:
    """Price steps of a recognised item: a new step when the amount really changes (not a cent
    of rounding)."""
    out: list[tuple[str, int]] = []
    for tid in item.get("_ids") or []:
        r = by_id.get(tid)
        if r is None:
            continue
        a = abs(r["amount_cents"])
        if not out or not _same_price(a, out[-1][1]):
            out.append((r["date"], a))
    return out


def subscriptions_json(conn: sqlite3.Connection) -> dict:
    """Abonnementen (Vaste lasten, 1.17): every running subscription with its rhythm, next
    payment, since when and how its price went; the ones that seem to have stopped apart."""
    lg = ledger_mod.get(conn)
    full = full_items(conn)
    by_id = {r["id"]: r for r in lg.rows}
    subs = subscription_items(conn, lg, [i for i in full if i["status"] != "ended"])

    def shape(i: dict) -> dict:
        hist = _price_history(i, by_id)
        since = i.get("_first") or i.get("start_date") or (hist[0]["date"] if hist else None)
        paid = "card" if i.get("via_card") else "private" if i.get("manual") else "bank"
        ph = i.get("price_history") if i.get("manual") else price_summary(
            _steps(i, by_id), sum(abs(by_id[t]["amount_cents"]) for t in i.get("_ids") or [] if t in by_id))
        return {**public(i), "since": since, "prices": hist if len(hist) > 1 else [], "paid": paid,
                "price_history": ph}

    stopped = [i for i in full if i["direction"] == "out" and i["status"] == "ended" and not i.get("own_account")
               and lg.categories.get(i["category_id"] or -1, {}).get("key") in SUBSCRIPTION_BAKJES]
    items = sorted((shape(i) for i in subs), key=lambda i: -i["per_year_cents"])
    return {"per_month_cents": -sum(i["per_month_cents"] for i in subs),
            "per_year_cents": sum(i["per_year_cents"] for i in subs), "count": len(subs),
            "items": items, "stopped": [shape(i) for i in stopped]}


def ignore(conn: sqlite3.Connection, key: str) -> None:
    conn.execute("INSERT OR IGNORE INTO recurring_ignored (key) VALUES (?)", (key,))


@provide_recurring_lookup
def for_merchant(conn: sqlite3.Connection, merchant_key: str) -> dict | None:
    """The main recurring item of a merchant (for GET /transactions/{id})."""
    found = [i for i in items(conn) if i["merchant_key"] == merchant_key]
    if not found:
        return None
    found.sort(key=lambda i: (i["status"] == "ended", -abs(i["per_month_cents"])))
    return dict(found[0])


STEP_MONTHS = {"monthly": 1, "quarterly": 3, "half-year": 6, "yearly": 12}   # as calendar.STEP_MONTHS (L11, 1.29)


def add_months(day: date, n: int, usual: int | None = None) -> date:
    """`day` n months on, on the same day of the month (the 31st becomes the last day)."""
    y, m = divmod(day.year * 12 + day.month - 1 + n, 12)
    return date(y, m + 1, min(usual or day.day, calendar.monthrange(y, m + 1)[1]))


def occurrences(item: dict, start: date, end: date) -> list[date]:
    """Expected payment dates of a (not ended) item in [start, end), from next_date on."""
    if item["status"] == "ended":
        return []
    out = []
    day = date.fromisoformat(item["next_date"])
    usual = item.get("day_of_month") or day.day      # the 31st stays the 31st after February
    step_days = {name: f[3] for name, f in FREQUENCIES.items()}
    while day < end and len(out) < 10:
        if day >= start:
            out.append(day)
        n = STEP_MONTHS.get(item["frequency"])
        if n:
            day = add_months(day, n, usual)
        else:
            day = day + timedelta(days=step_days[item["frequency"]])
    return out
