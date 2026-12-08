"""Savings goals ("potjes", SPEC 9 "Goals").

A goal's tracked saldo is the sum of its entries: manual top-ups (`manual`), "saldo aanpassen"
(`adjust`, the delta) and, from before 1.7, transfers that were matched to the goal by its code,
name or a learned description (`auto`, `manual` with a transaction_id). Cents no longer links
transfers between checking and savings to potjes: a potje is followed through its balance typed
over from the bank app and through the bakje (category) it pays for.

Goal amounts are seen from the pot: money from checking to savings is positive.

On top of the saldo Cents advises (v15, see "advice" below): what each potje should hold now by
its kind, how the real savings balance is divided over them, and, from balances typed over from
the bank app, the transfers between potjes. `free_savings` is the one "vrij spaargeld".
"""

from __future__ import annotations

import calendar
import math
import sqlite3
from datetime import date, timedelta

from .. import db
from ..classify.library import get_library, norm_text
from . import cache, ledger as ledger_mod, networth, recurring, saving

ENTRY_KINDS = ("auto", "manual", "adjust")


# ---------------------------------------------------------------------------- helpers

def _add_months(day: date, n: int) -> date:
    index = day.year * 12 + day.month - 1 + n
    y, m = index // 12, index % 12 + 1
    return date(y, m, min(day.day, calendar.monthrange(y, m)[1]))


def _add_year(day: date) -> date:
    return _add_months(day, 12)


# ---------------------------------------------------------------------------- roll-over

def roll_over(conn: sqlite3.Connection, today: date) -> bool:
    """Move passed dates of yearly goals one year ahead; a negative saldo restarts at zero
    (a positive one is kept). Returns True when something changed."""
    changed = False
    for g in db.rows(conn, "SELECT * FROM goals WHERE repeat = 'yearly' AND target_date IS NOT NULL "
                           "AND target_date < ?", (today.isoformat(),)):
        target = date.fromisoformat(g["target_date"])
        while target < today:
            target = _add_year(target)
        db.update(conn, "goals", g["id"], {"target_date": target.isoformat()})
        saldo = db.value(conn, "SELECT COALESCE(SUM(amount_cents), 0) FROM goal_entries "
                               "WHERE goal_id = ?", (g["id"],))
        if saldo < 0:
            db.insert(conn, "goal_entries", {"goal_id": g["id"], "date": today.isoformat(),
                                             "amount_cents": -saldo, "transaction_id": None,
                                             "kind": "adjust", "note": "Nieuw jaar"})
        changed = True
    if changed:
        cache.bump(conn)
    return changed


# ---------------------------------------------------------------------------- read model

def entry_json(e: dict) -> dict:
    return {"id": e["id"], "date": e["date"], "amount_cents": e["amount_cents"], "kind": e["kind"],
            "note": e["note"], "transaction_id": e["transaction_id"]}


def months_between(today: date, target: date, start_day: int = 1) -> int:
    """How many monthly deposits are still possible before `target` (audit M8): one at each
    start of a month (the period of "Maand begint op") after today and before the target date,
    plus this month's own when today is its first day. Never calendar-month numbers."""
    from . import periods as periods_mod
    if target <= today:
        return 0
    cur = periods_mod.period_for(today, start_day)
    n = 1 if today == cur.start else 0
    q = periods_mod.shift(cur, 1, start_day)
    while q.start < target:
        n += 1
        q = periods_mod.shift(q, 1, start_day)
    return n


def round_up_5(cents: float) -> int:
    return int(math.ceil(cents / 500) * 500) if cents > 0 else 0


def goal_json(goal: dict, entries: list[dict], lg: ledger_mod.Ledger) -> dict:
    """The tracked part of a potje: its entries and the saldo they add up to. The advice layer (`advise`) adds what the potje
    should hold; for active potjes it replaces status, progress and the monthly advice."""
    today = lg.today
    saldo = sum(e["amount_cents"] for e in entries)
    target = goal["target_cents"] or 0
    remaining = max(0, target - saldo)
    target_date = date.fromisoformat(goal["target_date"]) if goal["target_date"] else None
    overdue = (target_date is not None and target_date < today and goal["repeat"] != "yearly"
               and not (target > 0 and saldo >= target))
    if overdue:
        months_left, advice = 0, remaining
    else:
        months_left = max(1, months_between(today, target_date, lg.start_day)) if target_date else None
        advice = round_up_5(remaining / months_left) if target_date else 0

    # average contribution over the last three complete periods since the goal started
    started_str = min([goal["created_at"][:10]] + [e["date"] for e in entries])
    started = date.fromisoformat(started_str)
    window = [p for p in lg.complete_before(lg.current(), 3) if p.end > started]
    avg = None
    if window:
        lo, hi = window[-1].start.isoformat(), window[0].end.isoformat()
        total = sum(e["amount_cents"] for e in entries
                    if e["kind"] != "adjust" and lo <= e["date"] < hi)
        avg = int(round(total / len(window)))

    if target > 0 and saldo >= target:
        status = "reached"
    elif overdue:
        status = "overdue"
    elif target_date is None:
        status = "no_date"
    elif avg is None or avg >= 0.9 * advice:
        status = "on_track"
    else:
        status = "behind"

    projected = None
    if remaining > 0 and avg and avg > 0:
        projected = _add_months(today, math.ceil(remaining / avg)).isoformat()
    entries_sorted = sorted(entries, key=lambda e: (e["date"], e["id"]), reverse=True)
    return {
        "id": goal["id"], "name": goal["name"], "emoji": goal["emoji"], "color": goal["color"],
        "kind": goal.get("kind") or "goal", "category_id": goal.get("category_id"),
        "account_id": goal.get("account_id"),
        "target_cents": goal["target_cents"], "target_date": goal["target_date"],
        "start_date": goal.get("start_date"), "monthly_set_cents": goal.get("monthly_cents"),
        "real_cents": goal.get("real_cents"), "real_date": goal.get("real_date"),
        "repeat": goal["repeat"],
        "saldo_cents": saldo,
        "progress": round(min(1.0, max(0.0, saldo / target)), 4) if target > 0 else 0.0,
        "monthly_advice_cents": advice if status != "reached" else 0,
        "catch_up_cents": advice if status == "behind" else None,
        "months_left": months_left,
        "projected_date": projected,
        "status": status,
        "avg_contribution_cents": avg or 0,
        "entries": [entry_json(e) for e in entries_sorted[:20]],
        "archived": bool(goal["archived"]), "sort": goal["sort"],
        "created_at": goal["created_at"][:10],
    }


def _entries_by_goal(conn: sqlite3.Connection) -> dict[int, list[dict]]:
    out: dict[int, list[dict]] = {}
    for e in db.rows(conn, "SELECT * FROM goal_entries ORDER BY date, id"):
        out.setdefault(e["goal_id"], []).append(e)
    return out


def one_goal(conn: sqlite3.Connection, goal_id: int) -> dict:
    """One potje as in GET /goals (with its advice), without rolling yearly dates over."""
    ov = overview(conn, roll=False)
    for g in ov["goals"] + ov["archived_goals"]:
        if g["id"] == goal_id:
            return g
    raise KeyError(goal_id)


# ---------------------------------------------------------------------------- advice

# What each potje should hold now ("hoort nu te staan"), by kind:
#   pass    doorgeefpotje: what it has (typed), else this month's amount minus what its bakje spent
#   season  yearly potje with a spending pattern: a sinking fund (see season_need)
#   goal    target amount and date: target × the elapsed share of the saving period
#   buffer  the target (the potje's own, else the buffer assumption)
# The real savings balance is then divided over the potjes (allocate): never more than there is.
# Balances typed over from the bank app give a list of transfers between potjes (moves).

KINDS = ("pass", "season", "goal", "buffer")
FUEL_MCC = ("5541", "5542")
SOON = 3                 # a season potje whose tightest moment is within 3 periods comes first
MOVE_MIN = 1000          # differences under € 10 are left alone
TIER_SOON, TIER_BUFFER, TIER_REST, TIER_OPEN = 1, 2, 3, 4


def default_kind(name: str | None, target_date: str | None, repeat: str | None) -> str:
    """The kind of a potje made without one (and of potjes from before v15, db.SCHEMA_V15)."""
    if target_date:
        return "goal"
    if "buffer" in (name or "").lower():
        return "buffer"
    if repeat == "yearly":
        return "season"
    return "goal"


def fuel_ids(conn: sqlite3.Connection) -> set[int]:
    """Payments at petrol stations: MCC 5541/5542 or a fuel brand of the library (the entries
    with a small-amount split, classify/engine.py). Fuel is no maintenance: it stays out of a
    potje's spending."""
    keys = sorted({e["key"] for e in get_library().merchants if e.get("small") and e.get("key")})
    sql = f"SELECT id FROM transactions WHERE mcc IN ({db.placeholders(FUEL_MCC)})"
    if keys:
        sql += f" OR merchant_key IN ({db.placeholders(keys)})"
    return {r["id"] for r in db.rows(conn, sql, (*FUEL_MCC, *keys))}


def spent_in(lg: ledger_mod.Ledger, cid: int, p, skip: set[int] | frozenset = frozenset(),
             typical: bool = False) -> int:
    """Spending in one bakje in one period, without the payments in `skip`. `typical`: without
    one-offs too (Eenmalig, 1.27), for every average and pattern."""
    return sum(r["bucket"][2] for r in (lg.typical_for(p) if typical else lg.flows_for(p)).rows
               if r["bucket"][1] == cid and r["bucket"][0] in ledger_mod.SPENDING and r["id"] not in skip)


def learned_pattern(lg: ledger_mod.Ledger, cid: int,
                    skip: set[int] | frozenset = frozenset()) -> list[int] | None:
    """Spending in a bakje per calendar month (index 0 = January) over the last 12 complete
    periods; a month without data gets the average of the others. None without spending."""
    by_month = {int(p.id[5:7]): max(0, spent_in(lg, cid, p, skip, typical=True))
                for p in lg.complete_before(lg.current(), 12)}
    if not any(by_month.values()):
        return None
    mean = sum(by_month.values()) / len(by_month)
    return [int(round(by_month.get(m, mean))) for m in range(1, 13)]


def season_need(pattern: list[float], monthly: int, month: int, spent_now: int = 0,
                deposit_due: bool = False, horizon: int = 12) -> tuple[int, int]:
    """Sinking fund: what a yearly potje needs now so it never runs dry in the coming `horizon`
    periods, given the expected spending per calendar month and a fixed deposit per month: the
    largest (expected spending − deposits still to come) over any stretch from now. `month` is
    the current period's month, `spent_now` what this period already spent, `deposit_due` whether
    this period's deposit is still to come. Returns (cents, periods until that tightest moment)."""
    need, cum, peak = 0.0, 0.0, 0
    for k in range(max(1, horizon)):
        m = (month - 1 + k) % 12
        spend = pattern[m] if k else max(0, pattern[m] - spent_now)
        cum += spend - (monthly if (k or deposit_due) else 0)
        if cum > need:
            need, peak = cum, k
    return int(round(need)), peak


def allocate(balance: int, wants: list[tuple[int, int]]) -> list[int]:
    """Divide `balance` over [(tier, cents wanted)]: tier by tier, everyone in a tier that fits
    gets all; a tier that does not fit shares what is left in proportion. The sum is never more
    than the balance (and never negative)."""
    left = max(0, balance)
    out = [0] * len(wants)
    for tier in sorted({t for t, _ in wants}):
        idx = [i for i, (t, c) in enumerate(wants) if t == tier and c > 0]
        need = sum(wants[i][1] for i in idx)
        if need <= left:
            for i in idx:
                out[i] = wants[i][1]
            left -= need
            continue
        for i in idx:
            out[i] = wants[i][1] * left // need
        rest = left - sum(out[i] for i in idx)
        for i in sorted(idx, key=lambda i: -wants[i][1])[:rest]:
            out[i] += 1
        left = 0
    return out


def _round_move(cents: int) -> int:
    """Down to whole € 10 (from € 100) or € 5: a potje never gives more than it has extra."""
    step = 1000 if cents >= 10000 else 500
    return cents // step * step


def moves(pots: list[dict]) -> list[dict]:
    """The transfers between potjes that bring the real balances to the advice: the potje with
    the most extra gives to the one that is shortest, and so on (at most n − 1 transfers).
    `pots`: dicts with id, name, emoji, real_cents and target_cents."""
    give = sorted(([p, p["real_cents"] - p["target_cents"]] for p in pots
                   if p["real_cents"] - p["target_cents"] >= MOVE_MIN), key=lambda x: -x[1])
    # potjes first; the savings in no potje (id None) only take what is left
    take = sorted(([p, p["target_cents"] - p["real_cents"]] for p in pots
                   if p["target_cents"] - p["real_cents"] >= MOVE_MIN), key=lambda x: (x[0]["id"] is None, -x[1]))
    out: list[dict] = []
    gi = ti = 0
    while gi < len(give) and ti < len(take):
        amount = min(give[gi][1], take[ti][1])
        cents = _round_move(amount)
        if cents >= MOVE_MIN:
            src, dst = give[gi][0], take[ti][0]
            out.append({"from_id": src["id"], "from_name": src["name"], "from_emoji": src.get("emoji"),
                        "to_id": dst["id"], "to_name": dst["name"], "to_emoji": dst.get("emoji"),
                        "cents": cents})
        give[gi][1] -= amount
        take[ti][1] -= amount
        if give[gi][1] < MOVE_MIN:
            gi += 1
        if take[ti][1] < MOVE_MIN:
            ti += 1
    return out


def _period_gap(a, b) -> int:
    return (int(b.id[:4]) - int(a.id[:4])) * 12 + int(b.id[5:7]) - int(a.id[5:7])


def _advise_one(p: dict, lg: ledger_mod.Ledger, skip: set[int], buffer_target) -> None:
    today, cur = lg.today, lg.current()
    kind = p["kind"] if p["kind"] in KINDS else "goal"
    cid = p["category_id"] if p["category_id"] in lg.categories else None
    p.update(kind=kind, category_id=cid, used_cents=None,
             yearly_cents=None, peak=None, urgent=False, needed_per_month_cents=None)
    target = p["target_cents"] or 0
    if kind == "pass":
        # Filled once a month and emptied during it (weekly to checking, or straight from the
        # bakje): under the month's amount is how it works, never a shortfall. It should hold what
        # it has (the typed balance), else the month's amount minus what its bakje spent so far.
        learned = learned_pattern(lg, cid, skip) if cid else None
        deposit = p["monthly_set_cents"] or (int(round(sum(learned) / 12)) if learned else 0)
        used = max(0, spent_in(lg, cid, cur, skip)) if cid else None
        left = max(0, deposit - (used or 0))
        advised = max(0, p["real_cents"]) if p["real_cents"] is not None else left
        p.update(advised_cents=advised, monthly_cents=deposit, used_cents=used, tier=TIER_SOON)
    elif kind == "season":
        # A yearly cycle, like a Maand-potje but over a year: a fixed amount in every month,
        # paid out once or a few times a year (car maintenance, gifts in December), then empty
        # and saving for the next round. Of a date only the month counts: it comes back every
        # year, the year of the date never ends the potje.
        learned = learned_pattern(lg, cid, skip) if cid else None
        target_date = date.fromisoformat(p["target_date"]) if p["target_date"] else None
        yearly = target or (sum(learned) if learned else 0)
        if learned and target:                     # the learned shape, scaled to the budget
            pattern = [x * target / sum(learned) for x in learned]
        elif learned:
            pattern = [float(x) for x in learned]
        elif target_date:                          # all of it in that month, every year
            pattern = [0.0] * 12
            # the month the date falls in, as "Maand begint op" counts it (audit M9)
            pattern[int(lg.period_of(target_date).id[5:7]) - 1] = float(yearly)
        else:
            pattern = [yearly / 12] * 12
        monthly = (p["monthly_set_cents"] or (int(round(target / 12)) if target else None)
                   or int(round(yearly / 12)))
        horizon = 12
        spent_now = max(0, spent_in(lg, cid, cur, skip)) if cid else 0
        need, peak_k = season_need(pattern, monthly, int(cur.id[5:7]), spent_now, horizon=horizon)
        soon = need > 0 and peak_k < SOON
        # a learned year from fewer than 12 full months fills the rest with their average: an
        # estimate, and the screen says so (audit M9)
        n_learned = len(lg.complete_before(cur, 12)) if learned else None
        p.update(advised_cents=need, monthly_cents=monthly, yearly_cents=int(round(yearly)),
                 learned_months=n_learned if not target else None,
                 used_cents=spent_now if cid else None,
                 peak=lg.shift(cur, peak_k).id if need > 0 else None,
                 tier=TIER_SOON if soon else TIER_REST, urgent=soon)
    elif kind == "goal":
        target_date = date.fromisoformat(p["target_date"]) if p["target_date"] else None
        if target_date:
            if p["start_date"]:
                start = date.fromisoformat(p["start_date"])
            elif p["repeat"] == "yearly":
                start = _add_months(target_date, -12)
            else:          # potjes from before v15: since they were made or first saved into
                start = date.fromisoformat(min([p["created_at"]] + [e["date"] for e in p["_entries"]]))
            days = (target_date - start).days
            share = 1.0 if days <= 0 else min(1.0, max(0.0, (today - start).days / days))
            advised, tier = int(round(target * share)), TIER_REST
        else:              # no date: what is left over, up to the target
            advised, tier = target, TIER_OPEN
        p.update(advised_cents=advised, monthly_cents=p["monthly_set_cents"] or 0, tier=tier)
    else:                  # buffer
        p.update(advised_cents=target or buffer_target(), monthly_cents=p["monthly_set_cents"] or 0,
                 tier=TIER_BUFFER)


def _status(p: dict, today: date, start_day: int = 1) -> None:
    """Status, progress and the monthly advice from the typed balance, else the share of the
    savings, else (no savings account known) the tracked saldo."""
    if p["real_cents"] is not None:
        base = p["real_cents"]
    else:
        base = p["allocated_cents"] if p["allocated_cents"] is not None else p["saldo_cents"]
    p["balance_cents"] = base
    target = p["target_cents"] or 0
    if p["kind"] == "goal":
        target_date = date.fromisoformat(p["target_date"]) if p["target_date"] else None
        reached = target > 0 and base >= target
        # what goes in per month: set by hand, else the average of the tracked entries
        deposit = p["monthly_set_cents"] or max(0, p["avg_contribution_cents"])
        p["months_left"] = None
        if target_date and not reached:
            left = max(1, months_between(today, target_date, start_day))
            p["needed_per_month_cents"] = round_up_5((target - base) / left)
            p["months_left"] = 0 if target_date < today else left
        needed = p["needed_per_month_cents"] or 0
        p["monthly_cents"] = deposit or needed
        if reached:
            status = "reached"
        elif target_date and target_date < today and p["repeat"] != "yearly":
            status = "overdue"
        elif not target_date:
            status = "no_date"
        elif deposit and deposit < needed:
            status = "behind"
        elif not deposit and p["advised_cents"] - base > max(0.1 * p["advised_cents"], needed):
            # no monthly amount known (transfers are not linked to potjes): compare the balance
            # with what should be there by now, with a month of slack (audit 2026-12 H3)
            status = "behind"
        else:
            status = "on_track"
        p["progress"] = round(min(1.0, max(0.0, base / target)), 4) if target > 0 else 0.0
        p["catch_up_cents"] = needed if status == "behind" else None
    elif p["kind"] == "pass":
        # how much of the month's amount is left: it runs down every month, that is no warning
        status = "on_track"
        month = p["monthly_cents"]
        p["progress"] = round(min(1.0, max(0.0, base / month)), 4) if month > 0 else 1.0
        p["catch_up_cents"] = None
    else:
        want = p["advised_cents"]
        if p["kind"] == "buffer" and base >= want > 0:
            status = "reached"
        elif p["shortfall_cents"] > 0 or (p["real_cents"] is not None and want - p["real_cents"] >= MOVE_MIN):
            status = "short"
        else:
            status = "on_track"
        p["progress"] = round(min(1.0, max(0.0, base / want)), 4) if want > 0 else 1.0
        p["catch_up_cents"] = None
    p["status"] = status
    p["monthly_advice_cents"] = 0 if status == "reached" else p["monthly_cents"]
    # what to set per month: a Doel that runs behind needs what reaches its date, not the amount
    # set now (that stays `monthly_set_cents`)
    p["advice_cents"] = (0 if status == "reached"
                         else max(p["monthly_cents"], p.get("needed_per_month_cents") or 0) if p["kind"] == "goal"
                         else p["monthly_cents"])


def _shares(balance: int | None, pots: list[dict], wants: list[tuple[int, int]],
            accounts: list[dict] | None, covers: list[dict] | None = None) -> list[int | None]:
    """Divide the savings over the wants (the potjes, then the virtual buffer if any). With two or
    more potjes accounts (1.18) a potje on an account is first paid from that account's own
    balance; what it still misses, the potjes without an account and the buffer share what is
    left on all of them (M3, 1.19.1). A potje paid that way from another account needs a real
    transfer: `covers` gets {index, account_id (from), cents}."""
    if balance is None:                    # without a known savings balance nothing is divided
        return [None] * len(wants)
    if not accounts:
        return allocate(balance, wants)
    out: list[int | None] = [None] * len(wants)
    known = {a["id"]: a for a in accounts}
    left: dict[int, int] = {}
    for a in accounts:
        idx = [i for i, p in enumerate(pots) if p.get("account_id") == a["id"]]
        if a["balance_cents"] is None:     # balance unknown: its potjes follow their saldo
            continue
        got = allocate(a["balance_cents"], [wants[i] for i in idx])
        for i, share in zip(idx, got):
            out[i] = share
        left[a["id"]] = max(0, a["balance_cents"]) - sum(got)
    rest = [i for i in range(len(wants)) if i >= len(pots) or pots[i].get("account_id") not in known]
    short = [i for i in range(len(pots)) if out[i] is not None and pots[i].get("account_id") in known
             and wants[i][1] - out[i] > 0]
    pool = [(wants[i][0], wants[i][1] - out[i]) for i in short] + [wants[i] for i in rest]
    extra = allocate(sum(left.values()), pool)
    for i, share in zip(short, extra[:len(short)]):
        out[i] += share
        need, home = share, pots[i]["account_id"]
        for aid in sorted(left, key=lambda a: -left[a]):      # from the account with most left
            if need <= 0:
                break
            if aid == home or left[aid] <= 0:
                continue
            take = min(need, left[aid])
            left[aid] -= take
            need -= take
            if covers is not None:
                covers.append({"index": i, "account_id": aid, "cents": take})
    for i, share in zip(rest, extra[len(short):]):
        out[i] = share
    return out


def _by_account(accounts: list[dict], pots: list[dict], free: dict | None) -> list[dict]:
    """Per potjes account: its balance, what its own potjes hold and what is free on it. The
    potjes without an account and the buffer are taken from what is left, account by account
    (in the order of the accounts), so the free amounts add up to the one vrij spaargeld."""
    out = []
    for a in accounts:
        mine = [p for p in pots if p.get("account_id") == a["id"]]
        room = max(0, a["balance_cents"] or 0)
        own = min(room, sum(max(0, p["balance_cents"]) for p in mine))
        out.append({"id": a["id"], "name": a["name"], "balance_cents": a["balance_cents"],
                    "as_of": a.get("as_of"), "goal_ids": [p["id"] for p in mine],
                    "pots_cents": own, "free_cents": room - own})
    if free:
        general = max(0, free["pots_cents"] + free["buffer_cents"] - sum(a["pots_cents"] for a in out))
        for a in out:
            take = min(general, a["free_cents"])
            a["free_cents"] -= take
            general -= take
    return out


def advise(conn: sqlite3.Connection, lg: ledger_mod.Ledger, pots: list[dict],
           balance: int | None, accounts: list[dict] | None = None) -> dict:
    """Add the advice to the active potjes (in place; each needs `_entries`) and return the
    plan for the savings balance. `accounts`: the potjes accounts when there are two or more
    (None: one savings balance, as before 1.18)."""
    from . import outlook                  # local import: outlook reads the goals
    found: list[int] = []

    def buffer_target() -> int:            # outlook.assumed_buffer_target, the same amount
        if not found:
            found.append(outlook.assumed_buffer_target(conn, lg, recurring.items(conn))[0])
        return found[0]

    skip = fuel_ids(conn) if any(p["category_id"] for p in pots) else set()
    for p in pots:
        _advise_one(p, lg, skip, buffer_target)

    # no buffer potje: the buffer from the assumption is set aside from the savings too
    virtual = None if any(p["kind"] == "buffer" for p in pots) else {"target_cents": buffer_target()}
    wants = [(p.pop("tier"), p["advised_cents"]) for p in pots]
    if virtual:
        wants.append((TIER_BUFFER, virtual["target_cents"]))
    # without a known savings balance nothing is divided: the potjes follow their transfers
    covers: list[dict] = []
    shares = _shares(balance, pots, wants, accounts, covers)
    if virtual:
        virtual["allocated_cents"] = shares.pop() or 0
    for p, share in zip(pots, shares):
        p["allocated_cents"] = share
        p["shortfall_cents"] = p["advised_cents"] - share if share is not None else 0
        _status(p, lg.today, lg.start_day)

    typed = [p for p in pots if p["real_cents"] is not None]
    dates = [p["real_date"] for p in typed if p["real_date"]]
    movers = [{"id": p["id"], "name": p["name"], "emoji": p["emoji"], "account_id": p.get("account_id"),
               "real_cents": p["real_cents"],
               "target_cents": p["allocated_cents"] if p["allocated_cents"] is not None else p["advised_cents"]}
              for p in typed]
    all_typed = bool(pots) and len(typed) == len(pots)
    if all_typed and balance is not None and balance - sum(p["real_cents"] for p in typed) >= 0:
        # savings in no potje at the bank: a source (or a destination) like a potje
        movers.append({"id": None, "name": "Vrij", "emoji": None, "account_id": None,
                       "real_cents": balance - sum(p["real_cents"] for p in typed),
                       "target_cents": balance - sum(p["allocated_cents"] for p in pots)})
    planned = moves(movers)
    if accounts:
        # a move between potjes on two different accounts is a real transfer at the bank
        names = {a["id"]: a["name"] for a in accounts}
        by_id = {m["id"]: m.get("account_id") for m in movers}
        for m in planned:
            src, dst = by_id.get(m["from_id"]), by_id.get(m["to_id"])
            if src in names and dst in names and src != dst:
                m.update(from_account=names[src], to_account=names[dst])
        # a potje short on its own account that is paid from savings free on another one: move it
        for c in covers:
            p = pots[c["index"]]
            cents = _round_move(c["cents"])
            if cents >= MOVE_MIN and p.get("account_id") in names:
                planned.append({"from_id": None, "from_name": "Vrij", "from_emoji": None,
                                "to_id": p["id"], "to_name": p["name"], "to_emoji": p.get("emoji"),
                                "cents": cents, "from_account": names[c["account_id"]],
                                "to_account": names[p["account_id"]]})
    free = _free(balance, pots, virtual)
    return {
        "balance_cents": balance,
        "accounts": _by_account(accounts, pots, free) if accounts else None,
        "advised_cents": sum(p["advised_cents"] for p in pots) + (virtual["target_cents"] if virtual else 0),
        "allocated_cents": sum(p["allocated_cents"] or 0 for p in pots) + (virtual["allocated_cents"] if virtual else 0),
        "shortfall_cents": sum(p["shortfall_cents"] for p in pots)
                           + (virtual["target_cents"] - virtual["allocated_cents"] if virtual else 0),
        "buffer": virtual,
        "real_cents": sum(p["real_cents"] for p in typed) if typed else None,
        "real_date": min(dates) if dates else None,
        # the typed balances against the real savings balance, once every potje has one
        "real_difference_cents": (sum(p["real_cents"] for p in typed) - balance)
                                 if all_typed and balance is not None else None,
        "moves": planned,
        "free": free,
    }


def _free(balance: int | None, pots: list[dict], virtual: dict | None) -> dict | None:
    """The one "vrij spaargeld" (audit A3): the savings balance − what is in the potjes (the
    typed balance when there is one, else the share of the savings the potje gets) − the buffer
    (the buffer potje, else the buffer from the assumption as far as the savings cover it)."""
    if balance is None:
        return None
    room = max(0, balance)
    pots_cents = min(room, sum(max(0, p["balance_cents"]) for p in pots if p["kind"] != "buffer"))
    if virtual:
        buffer, target = virtual["allocated_cents"], virtual["target_cents"]
    else:
        buffer = sum(max(0, p["balance_cents"]) for p in pots if p["kind"] == "buffer")
        target = sum(p["advised_cents"] for p in pots if p["kind"] == "buffer")
    buffer = min(buffer, room - pots_cents)
    return {"balance_cents": balance, "pots_cents": pots_cents, "buffer_cents": buffer,
            "buffer_target_cents": target, "free_cents": room - pots_cents - buffer}


def free_savings(conn: sqlite3.Connection) -> dict | None:
    """Vrij spaargeld, one definition for Potjes and the Overzicht: {balance_cents, pots_cents,
    buffer_cents, buffer_target_cents, free_cents}; None without a savings account."""
    return overview(conn)["free_savings"]


# ---------------------------------------------------------------------------- suggestions, room

def suggestions(conn: sqlite3.Connection, lg: ledger_mod.Ledger, goals: list[dict],
                plan: dict | None = None) -> list[dict]:
    names = " ".join(norm_text(g["name"]) for g in goals)
    out = []
    history = lg.complete_before(lg.current(), 6)
    virtual = (plan or {}).get("buffer")
    # no buffer potje and the savings do not cover the buffer: suggest one, with exactly the
    # target of outlook.assumed_buffer_target (audit A10)
    if history and virtual and 0 < virtual["target_cents"] and virtual["allocated_cents"] < virtual["target_cents"]:
        out.append({"kind": "buffer", "pot_kind": "buffer", "name": "Buffer", "emoji": "🛟",
                    "target_cents": virtual["target_cents"], "target_date": None})
    linked = {g["category_id"] for g in goals if g.get("category_id")}
    out += [s for s in irregular_suggestions(lg, names) if s["category_id"] not in linked]
    yearly = [i for i in recurring.items(conn)
              if i["frequency"] == "yearly" and i["direction"] == "out" and i["status"] != "ended"]
    if yearly and "jaarlijkse" not in names.split() and "jaarlijks" not in names.split():
        total = -sum(i["amount_cents"] for i in yearly)
        if total > 0:
            out.append({"kind": "yearly_bills", "pot_kind": "season", "name": "Jaarlijkse rekeningen",
                        "emoji": "📅", "target_cents": total, "target_date": None,
                        "per_month_cents": int(round(total / 12))})
    return out


IRREGULAR = ("vakantie", "kleding", "cadeaus", "huis-tuin")
IRREGULAR_MIN = 30000          # at least € 300 a year
IRREGULAR_PEAK = 0.35          # one month carries at least this share: not a steady cost


def irregular_suggestions(lg: ledger_mod.Ledger, names: str) -> list[dict]:
    """Reserveren voor onregelmatige uitgaven (expert review 2026-11): bakjes such as Vakantie
    and Kleding that cost a lot a few times a year. Suggest a yearly potje linked to the bakje
    with last year's total. At most two, biggest first."""
    history = lg.complete_before(lg.current(), 12)
    if len(history) < 12:
        return []
    out = []
    for key in IRREGULAR:
        cid = lg.cat_ids.get(key)
        cat = lg.categories.get(cid) if cid else None
        if not cat or norm_text(cat["name"]).split()[0] in names.split():
            continue
        months = [max(0, lg.typical_for(p).spent.get(cid, 0)) for p in history]
        total = sum(months)
        if total < IRREGULAR_MIN or max(months) < IRREGULAR_PEAK * total:
            continue
        target = int(math.ceil(total / 5000) * 5000)
        out.append({"kind": "irregular", "pot_kind": "season", "name": cat["name"], "emoji": cat["emoji"],
                    "target_cents": target, "target_date": None, "category_id": cid,
                    "per_month_cents": int(round(total / 12))})
    return sorted(out, key=lambda s: -s["target_cents"])[:2]


MIRROR_DAYS = saving.MIRROR_DAYS


def misfiled_transfers(conn: sqlite3.Connection, since: str) -> list[int]:
    """Bank rows on a checking account that move money to or from an own savings account but are
    sorted in a spending or income bakje: they count as spending (or income) and lower "over"
    (in Sparen or Eigen rekeningen they count nowhere, which is right). Found two ways:
    recognised as a transfer to a savings account but sorted elsewhere (a bakje chosen by hand
    wins), and the mirror of a savings-account row (same amount, a few days apart) that was not
    recognised as a transfer at all. Money to an account held for someone else (role 'other')
    is not own money: spending is right there (1.18); a deposito (role 'fixed') is own money."""
    neutral = {r["id"] for r in db.rows(conn, "SELECT id FROM categories WHERE grp IN ('saving', 'internal')")}
    found = {r["id"] for r in db.rows(conn, """
        SELECT t.id, t.category_id FROM transactions t
        JOIN accounts a ON a.id = t.account_id JOIN accounts s ON s.id = t.transfer_account_id
        WHERE a.type = 'checking' AND a.hidden = 0 AND s.type = 'savings' AND s.role != 'other' AND t.manual = 0
          AND COALESCE(t.book_date, t.date) >= ?""", (since,)) if r["category_id"] not in neutral}
    savings_side = db.rows(conn, """
        SELECT t.amount_cents, COALESCE(t.book_date, t.date) AS d, t.transfer_account_id AS other
        FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE a.type = 'savings' AND a.hidden = 0 AND a.role != 'other' AND t.method IS NOT 'interest'
          AND COALESCE(t.book_date, t.date) >= ?""", (since,))
    for r in savings_side:
        mirror = db.row(conn, """
            SELECT t.id, t.category_id, t.transfer_account_id FROM transactions t
            JOIN accounts a ON a.id = t.account_id
            WHERE a.type = 'checking' AND a.hidden = 0 AND t.amount_cents = ? AND t.manual = 0
              AND ABS(julianday(COALESCE(t.book_date, t.date)) - julianday(?)) <= ?
              AND (? IS NULL OR t.account_id = ?)
            ORDER BY t.transfer_account_id IS NULL, ABS(julianday(COALESCE(t.book_date, t.date)) - julianday(?))
            LIMIT 1""",
            (-r["amount_cents"], r["d"], MIRROR_DAYS, r["other"], r["other"], r["d"]))
        # the checking side of a known own transfer, sorted in a spending or income bakje
        if mirror and r["other"] is not None and mirror["category_id"] not in neutral:
            found.add(mirror["id"])
    return sorted(found)


def room_for(conn: sqlite3.Connection, lg: ledger_mod.Ledger, pots: list[dict]) -> dict | None:
    """Sparen we genoeg? Potjes are the savings account(s) (1.15.1). "Erbij" is how much their
    balance changed (1.24): the transfers linked to them by account number (services/saving.py),
    plus what their own imported rows show (interest included); moves between two potjes
    accounts cancel out, to or from a deposito or someone else's account is to or from elsewhere.
    A month on average over the last complete months (the app's one month, `month_start_day`),
    against the advice of everything that is saved there: Jaarpotjes, Spaardoelen and the buffer.
    Maandpotjes are budget (in and out within the month): only `pass_cents`. Nothing of the
    checking account ("over"), no row in bakje Sparen without the link."""
    from . import outlook                  # local import: outlook reads the goals
    recent = lg.complete_before(lg.current(), outlook.TEMPO_MONTHS)
    if len(recent) < 2:
        return None
    n = len(recent)
    advice = sum(g["advice_cents"] for g in pots if g["kind"] != "pass")
    sparen = lg.cat_ids.get("sparen")
    # the potjes accounts only: a fixed (deposito) account holds no potjes (advisor 2026-12)
    acc = saving.accounts_by_period(conn, lg.start_day, potjes_only=True)
    source = "accounts" if acc is not None else "bakjes"
    keys = (*saving.KEYS, "interest")
    zero = dict.fromkeys(keys, 0)
    rows = [acc[0].get(p.id, zero) if acc is not None else zero for p in recent]
    per = [r["from_checking"] + r["from_elsewhere"] + r["interest"] - r["to_checking"] - r["to_elsewhere"]
           if acc is not None else lg.flows_for(p).saved_by_cat.get(sparen, 0) for r, p in zip(rows, recent)]
    # the average leaves one-offs out (a bonus put on the savings account, 1.27)
    # (also a kitchen paid straight from the savings account, natelling H2 1.30)
    gone = saving.once_minus(conn, lg.start_day, potjes_only=True) if acc is not None else {}

    def once_of(p) -> int:
        if acc is None:
            return lg.flows_for(p).saved_by_cat.get(sparen, 0) - lg.typical_for(p).saved_by_cat.get(sparen, 0)
        g = gone.get(p.id, {})
        return g.get("from_checking", 0) + g.get("from_elsewhere", 0) - g.get("to_checking", 0) - g.get("to_elsewhere", 0)
    once = [once_of(p) for p in recent]
    saved = int(round(sum(c - o for c, o in zip(per, once)) / n))
    flow = {k + "_cents": int(round(sum(r[k] for r in rows) / n)) for k in keys}
    chrono = sorted(zip(recent, per, once), key=lambda x: x[0].start)
    months = [{"period": p.id, "from": p.start.isoformat(), "to": (p.end - timedelta(days=1)).isoformat(),
               "cents": c, "once_cents": o} for p, c, o in chrono]  # a period's end is the next one's start
    accounts = networth.pots_accounts(conn)
    since = min(p.start for p in recent).isoformat()
    return {"saved_cents": saved, "advice_cents": advice,
            "pass_cents": sum(g["advice_cents"] for g in pots if g["kind"] == "pass"),
            "savings_flow": flow, "source": source, "misfiled_ids": misfiled_transfers(conn, since),
            "difference_cents": saved - advice, "months": n,
            "window": {"from": months[0]["from"], "to": months[-1]["to"]}, "per_month": months,
            "accounts": [{"id": a["id"], "name": a["name"], "iban": a.get("iban")} for a in accounts],
            # interest is only known from a savings account's own imported rows (natelling L1)
            "interest_known": source == "accounts" and bool(accounts) and all(
                db.value(conn, "SELECT 1 FROM transactions WHERE account_id = ? AND manual = 0 LIMIT 1", (a["id"],))
                for a in accounts),
            "balance_check_cents": _balance_check(conn, accounts, months)}


def _balance_check(conn: sqlite3.Connection, accounts: list[dict], months: list[dict]) -> int | None:
    """A month on average by the bank's own balances (balance after each row of an imported
    savings file), as a check on "erbij"; None unless every potjes account has them around the
    window."""
    if not accounts:
        return None
    start = (date.fromisoformat(months[0]["from"]) - timedelta(days=1)).isoformat()
    total = 0
    for a in accounts:
        points = networth.balance_points(conn, a["id"])
        if not points or points[0][0] > start:
            return None
        line = networth.Timeline(points)
        total += line.value_at(months[-1]["to"]) - line.value_at(start)
    return int(round(total / len(months)))


def overview(conn: sqlite3.Connection, roll: bool = True) -> dict:
    """GET /goals."""
    lg = ledger_mod.get(conn)
    if roll:
        roll_over(conn, lg.today)

    def compute() -> dict:
        all_goals = db.rows(conn, "SELECT * FROM goals ORDER BY sort, id")
        entries = _entries_by_goal(conn)
        items = [goal_json(g, entries.get(g["id"], []), lg) for g in all_goals]
        active = [g for g in items if not g["archived"]]
        for g in active:
            g["_entries"] = entries.get(g["id"], [])
        savings_balance = networth.balance_of_type(conn, "savings")
        accounts = networth.pots_accounts(conn)
        # potjes per account only with two or more potjes accounts: with one, exactly as before
        plan = advise(conn, lg, active, savings_balance, accounts if len(accounts) >= 2 else None)
        for g in active:
            del g["_entries"]
        free = plan.pop("free")
        return {
            "goals": active,
            "room": room_for(conn, lg, active),
            "savings_balance_cents": savings_balance,
            "plan": plan,
            "free_savings": free,
            "pots_accounts": [{"id": a["id"], "name": a["name"]} for a in accounts],
            "unallocated_cents": free["free_cents"] if free else None,
            "suggestions": suggestions(conn, lg, active, plan),
            "archived_goals": [g for g in items if g["archived"]],
        }
    return cache.memo(conn, "goals", compute)
