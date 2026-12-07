"""Subscriptions entered by hand: paid by credit card or privately, so Cents cannot see them in a
bank file. They appear in Vaste lasten (as recurring items with `manual: true`) and in the
subscriptions total.

Paid with a credit card (`card_account_id`, 1.17): on every due day Cents adds the card
purchase itself (a hand-made row on the card with `manual_sub_id`), as if it was typed over
from the ICS overview. That explains that part of the card's settlement, the amount counts in
the subscription's bakje instead of bakje Creditcard, and the subscription is a fixed cost like
any other (Vaste lasten per maand, Nog te besteden). A card purchase typed or imported by hand
(same shop, about the same amount, within a week; or the only purchase on the card of about
that amount within three days, whatever its name) takes the place of the generated one.
Cents makes no purchases before the bank history starts (1.19.1): "sinds 2022" does not fill
months without data.
Paid privately (pocket money, a private account): listed only, never in the budget figures.

Price history (1.19.1): one subscription keeps its prices (`manual_sub_prices`, from a day on);
every due day is made at the price of that day, so old months keep their old price.
"""

from __future__ import annotations

import calendar
import sqlite3
from datetime import date, timedelta

from .. import db
from ..hooks import on_after_write
from ..classify.library import norm_text

FREQS = {"weekly": (7, 52), "4-weekly": (28, 13), "monthly": (0, 12), "yearly": (0, 1)}
MATCH_DAYS = 7               # a typed or imported card purchase with the same name this close ...
MATCH_DAYS_UNNAMED = 3       # ... or the only one of about that amount this close replaces the generated one
MATCH_CENTS, MATCH_SHARE = 100, 0.05     # ... at about the same amount (max of both)


def _add_months(d: date, months: int, day: int) -> date:
    y, m = divmod(d.month - 1 + months, 12)
    y, m = d.year + y, m + 1
    return date(y, m, min(day, calendar.monthrange(y, m)[1]))


def next_date(start: date, freq: str, today: date) -> date:
    """First payment day on or after today, stepping from the start date."""
    if freq in ("weekly", "4-weekly"):
        step = FREQS[freq][0]
        if start >= today:
            return start
        return start + timedelta(days=-(-(today - start).days // step) * step)
    months = 12 if freq == "yearly" else 1
    n, d = 0, start
    while d < today:
        n += months
        d = _add_months(start, n, start.day)
    return d


def due_dates(r: dict, until: date, floor: date | None = None) -> list[date]:
    """Every payment day from the start (not before `floor`) up to and including `until` and
    the end date (stopped on a due day: that payment was still made)."""
    start = date.fromisoformat(r["start_date"])
    end = date.fromisoformat(r["end_date"]) if r.get("end_date") else None
    out, n, d = [], 0, start
    while d <= until and (end is None or d <= end) and n < 5000:
        if floor is None or d >= floor:
            out.append(d)
        n += 1
        if r["frequency"] in ("weekly", "4-weekly"):
            d = start + timedelta(days=FREQS[r["frequency"]][0] * n)
        else:
            d = _add_months(start, n * (12 if r["frequency"] == "yearly" else 1), start.day)
    return out


def price_on(r: dict, d: date) -> int:
    """The price on day `d` (r["_prices"]: [(from_date, cents)] oldest first)."""
    prices = r.get("_prices") or []
    if not prices:
        return r["amount_cents"]
    iso = d.isoformat()
    found = prices[0][1]
    for day, cents in prices:
        if day <= iso:
            found = cents
    return found


def price_history(r: dict, today: date) -> dict:
    """How the price went (API `price_history`, the same shape as for recognised items)."""
    from .recurring import price_summary            # local import: recurring imports this module
    steps = r.get("_prices") or [(r["start_date"], r["amount_cents"])]
    paid = sum(price_on(r, d) for d in due_dates(r, today))
    return price_summary(steps, paid)


def as_item(r: dict, today: date, tx: list[dict] | None = None) -> dict:
    """The recurring-item shape. `tx`: the card purchases for it (made by Cents or the real
    ones that took their place)."""
    start = date.fromisoformat(r["start_date"])
    ended = bool(r["end_date"]) and r["end_date"] < today.isoformat()
    price = price_on(r, today)
    per_year = price * FREQS[r["frequency"]][1]
    card = r.get("card_account_id")
    # on the card the purchase of today is already there (outstanding): the next one is after it
    nxt = next_date(start, r["frequency"], today + timedelta(days=1) if card else today)
    if r["end_date"] and nxt.isoformat() > r["end_date"]:
        ended = True
    tx = tx or []
    return {
        "key": f"manual:{r['id']}", "id": r["id"], "manual": True,
        "name": r["name"], "merchant_key": tx[-1]["merchant_key"] if tx else None, "category_id": r["category_id"],
        "direction": "out", "amount_cents": -price, "frequency": r["frequency"],
        "per_month_cents": -int(round(per_year / 12)), "per_year_cents": per_year,
        "start_date": r["start_date"], "end_date": r["end_date"], "paid_from": r["paid_from"],
        "card_account_id": card,
        "last_date": tx[-1]["date"] if tx else (r["end_date"] if ended else None),
        "next_date": None if ended else nxt.isoformat(),
        "day_of_month": start.day if r["frequency"] == "monthly" else None,
        "status": "ended" if ended else "active", "variable": False, "count": len(tx) if card else None,
        "change": None, "own_account": False, "via_card": bool(card), "tx_ids": [t["id"] for t in tx],
        "prices": [{"from_date": d, "amount_cents": c} for d, c in (r.get("_prices") or [])],
        "price_history": price_history(r, today),
    }


def _rows(conn: sqlite3.Connection) -> list[dict]:
    rows = db.rows(conn, """
        SELECT s.*, CASE WHEN a.type = 'credit' THEN s.card_account_id END AS card_account_id
        FROM manual_subscriptions s LEFT JOIN accounts a ON a.id = s.card_account_id
        ORDER BY s.name COLLATE NOCASE, s.id""")
    prices: dict[int, list[tuple[str, int]]] = {}
    for p in db.rows(conn, "SELECT sub_id, from_date, amount_cents FROM manual_sub_prices ORDER BY from_date, id"):
        prices.setdefault(p["sub_id"], []).append((p["from_date"], p["amount_cents"]))
    for r in rows:
        r["_prices"] = prices.get(r["id"], [])
    return rows


def set_price(conn: sqlite3.Connection, sid: int, cents: int, from_day: date | None) -> None:
    """A new price from `from_day` on (None or on/before the start: a correction of every price)."""
    start = db.value(conn, "SELECT start_date FROM manual_subscriptions WHERE id = ?", (sid,))
    if from_day is None or from_day.isoformat() <= start:
        conn.execute("DELETE FROM manual_sub_prices WHERE sub_id = ?", (sid,))
        day = start
    else:
        conn.execute("DELETE FROM manual_sub_prices WHERE sub_id = ? AND from_date >= ?", (sid, from_day.isoformat()))
        day = from_day.isoformat()
    conn.execute("INSERT INTO manual_sub_prices (sub_id, from_date, amount_cents) VALUES (?, ?, ?)", (sid, day, cents))
    latest = db.value(conn, "SELECT amount_cents FROM manual_sub_prices WHERE sub_id = ? ORDER BY from_date DESC LIMIT 1", (sid,))
    conn.execute("UPDATE manual_subscriptions SET amount_cents = ? WHERE id = ?", (latest, sid))


def _purchases(conn: sqlite3.Connection, today: date) -> dict[int, list[dict]]:
    """sub id -> its card purchases: made by Cents and the real ones that took their place."""
    out: dict[int, list[dict]] = {}
    for t in db.rows(conn, "SELECT id, manual_sub_id, date, merchant_key FROM transactions "
                           "WHERE manual_sub_id IS NOT NULL ORDER BY date, id"):
        out.setdefault(t["manual_sub_id"], []).append(t)
    rep = replaced_ids(conn, today)
    replaced = [i for ids in rep.values() for i in ids]
    if replaced:
        by_id = {t["id"]: t for t in db.rows(conn, f"SELECT id, date, merchant_key FROM transactions "
                                                   f"WHERE id IN ({db.placeholders(replaced)})", replaced)}
        for sid, ids in rep.items():
            out.setdefault(sid, []).extend(by_id[i] for i in ids if i in by_id)
            out[sid].sort(key=lambda t: (t["date"], t["id"]))
    return out


def items(conn: sqlite3.Connection, today: date) -> list[dict]:
    made = _purchases(conn, today)
    return [as_item(r, today, made.get(r["id"])) for r in _rows(conn)]


def card_items(conn: sqlite3.Connection, today: date) -> list[dict]:
    """Card subscriptions as recurring items (in the budget figures), with their private fields."""
    made = _purchases(conn, today)
    out = []
    for r in _rows(conn):
        if r["card_account_id"]:
            tx = made.get(r["id"], [])
            i = as_item(r, today, tx)
            out.append({**i, "_ids": [t["id"] for t in tx], "_first": tx[0]["date"] if tx else r["start_date"]})
    return out


def private_items(conn: sqlite3.Connection, today: date) -> list[dict]:
    """Subscriptions paid privately: listed, never in the budget figures."""
    return [i for i in items(conn, today) if not i["via_card"]]


def _same_amount(amount: int, t: dict) -> bool:
    return abs(-t["amount_cents"] - amount) <= max(MATCH_CENTS, MATCH_SHARE * amount)


def same_name(name: str, t: dict) -> bool:
    a = norm_text(name)
    b = norm_text(" ".join(x for x in (t.get("merchant_name"), t.get("description"), t.get("merchant_key")) if x))
    if not a or not b:
        return False
    if a in b or (norm_text(t.get("merchant_name")) and norm_text(t.get("merchant_name")) in a):
        return True
    first = a.split()[0]
    return len(first) >= 3 and first in b.split()


def same_purchase(name: str, amount: int, day: date, t: dict) -> bool:
    """A real card purchase `t` with the subscription's name that is its payment of `day`."""
    return (abs((date.fromisoformat(t["date"]) - day).days) <= MATCH_DAYS
            and _same_amount(amount, t) and same_name(name, t))


def _match(r: dict, amount: int, d: date, real: list[dict]) -> dict | None:
    """The real purchase that stands for due day `d`: by name within a week, else the only one
    of about that amount within three days (the card file calls it "DPG MEDIA BV", not "Krant")."""
    named = [t for t in real if same_purchase(r["name"], amount, d, t)]
    if named:
        return min(named, key=lambda t: abs((date.fromisoformat(t["date"]) - d).days))
    near = [t for t in real if abs((date.fromisoformat(t["date"]) - d).days) <= MATCH_DAYS_UNNAMED
            and _same_amount(amount, t)]
    return near[0] if len(near) == 1 else None


def history_start(conn: sqlite3.Connection) -> date | None:
    """First day of the month of the first real transaction (the checking account's when there
    is one): no card purchases are made before it (H1, 1.19.1)."""
    first = db.value(conn, """SELECT MIN(t.date) FROM transactions t JOIN accounts a ON a.id = t.account_id
                              WHERE t.manual_sub_id IS NULL AND a.type = 'checking'""")
    first = first or db.value(conn, "SELECT MIN(date) FROM transactions WHERE manual_sub_id IS NULL")
    if not first:
        return None
    d = date.fromisoformat(first)
    return d.replace(day=1)


def _plan(conn: sqlite3.Connection, today: date) -> dict[int, dict]:
    """sub id -> {acc, want: {day: cents} (purchases Cents makes), hits: [real ids]} for the
    card subscriptions."""
    floor = history_start(conn) or today.replace(day=1)
    real_by_acc: dict[int, list[dict]] = {}
    out: dict[int, dict] = {}
    for r in _rows(conn):
        acc = r["card_account_id"]
        if not acc:
            continue
        if acc not in real_by_acc:
            real_by_acc[acc] = db.rows(conn, """
                SELECT id, date, amount_cents, merchant_name, merchant_key, description FROM transactions
                WHERE account_id = ? AND manual_sub_id IS NULL AND amount_cents < 0 AND kind = 'normal'
                ORDER BY date, id""", (acc,))
        real = real_by_acc[acc]
        want: dict[str, int] = {}
        hits: list[int] = []
        for d in due_dates(r, today, floor):
            amount = price_on(r, d)
            hit = _match(r, amount, d, real)
            if hit is not None:
                real.remove(hit)                   # one real purchase stands for one due day
                hits.append(hit["id"])
                continue
            want[d.isoformat()] = amount
        out[r["id"]] = {"r": r, "acc": acc, "want": want, "hits": hits}
    return out


def replaced_ids(conn: sqlite3.Connection, today: date) -> dict[int, list[int]]:
    """sub id -> the real card purchases that are its payments (not detected again, H3)."""
    from . import cache
    return cache.memo(conn, f"manual_subs_replaced:{today.isoformat()}",
                      lambda: {sid: p["hits"] for sid, p in _plan(conn, today).items() if p["hits"]})


def materialize(conn: sqlite3.Connection, today: date) -> int:
    """Make the card purchases of the card subscriptions match their due days up to today:
    add what is missing, remove what no longer fits (changed, stopped, or replaced by a real
    purchase typed or imported). Idempotent; returns the number of rows changed."""
    from ..api.transactions import merchant_fields      # local import: the api imports services
    changed = 0
    made: dict[int, list[dict]] = {}
    for t in db.rows(conn, "SELECT id, manual_sub_id, account_id, date, amount_cents, merchant_name, "
                           "category_id FROM transactions WHERE manual_sub_id IS NOT NULL"):
        made.setdefault(t["manual_sub_id"], []).append(t)
    plan = _plan(conn, today)
    subs = {r["id"] for r in db.rows(conn, "SELECT id FROM manual_subscriptions")}
    gone = [t["id"] for sid, ts in made.items() if sid not in subs or sid not in plan for t in ts]
    unsorted = None
    new_ids: list[int] = []
    for sid, p in plan.items():
        r, acc, want = p["r"], p["acc"], p["want"]
        name, mkey = merchant_fields(r["name"])
        have = {t["date"]: t for t in made.get(sid, [])}
        for day, t in have.items():
            if (day not in want or t["account_id"] != acc or t["amount_cents"] != -want[day]
                    or t["merchant_name"] != name):
                gone.append(t["id"])
            elif r["category_id"] and t["category_id"] != r["category_id"]:
                conn.execute("UPDATE transactions SET category_id = ?, category_source = 'user', "
                             "category_reason = 'user' WHERE id = ?", (r["category_id"], t["id"]))
                changed += 1
        keep = {d for d, t in have.items() if t["id"] not in gone}
        if gone:                                   # before the inserts: same dedupe key per day
            conn.execute(f"DELETE FROM transactions WHERE id IN ({db.placeholders(gone)})", gone)
            changed += len(gone)
            gone = []
        now = db.now_iso()
        for day in sorted(set(want) - keep):
            if unsorted is None:
                unsorted = db.unsorted_id(conn)
            new_ids.append(db.insert(conn, "transactions", {
                "account_id": acc, "dedupe_key": f"sub:{sid}:{day}", "date": day,
                "amount_cents": -want[day], "merchant_name": name, "merchant_key": mkey,
                "description": r["name"], "method": "card",
                "category_id": r["category_id"] or unsorted,
                "category_source": "user" if r["category_id"] else "none",
                "category_reason": "user" if r["category_id"] else "none", "kind": "normal",
                "manual": 1, "manual_sub_id": sid, "created_at": now, "updated_at": now}))
    if gone:
        conn.execute(f"DELETE FROM transactions WHERE id IN ({db.placeholders(gone)})", gone)
    if new_ids:
        from ..classify import engine
        uncategorised = [i for i in new_ids if not db.value(
            conn, "SELECT 1 FROM transactions t JOIN manual_subscriptions s ON s.id = t.manual_sub_id "
                  "WHERE t.id = ? AND s.category_id IS NOT NULL", (i,))]
        if uncategorised:
            engine.classify_all(conn, ids=uncategorised)
    return changed + len(gone) + len(new_ids)


@on_after_write
def _after_write(conn: sqlite3.Connection) -> None:
    from . import periods
    materialize(conn, periods.today())
