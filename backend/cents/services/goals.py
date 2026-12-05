"""Savings goals ("potjes", SPEC 9 "Goals").

A goal's saldo is the sum of its entries. Entries come from savings transfers matched to the
goal (kind `auto`), transfers assigned by hand (`manual`, with transaction_id), manual top-ups
(`manual`) and "saldo aanpassen" (`adjust`, the delta).

Invariant kept by the `after_write` hook: when `transactions.goal_id` is set there is an entry
(transaction, goal); when it is cleared, the transaction's entries are removed. So
`PATCH /transactions/{id} {goal_id}` creates, moves or removes the entry without the
transactions route knowing about goals.

Goal amounts are seen from the pot: money from checking to savings is positive.

The tracked saldo cannot tell how one savings account is split over the potjes, so on top of it
Cents advises (v15, see "advice" below): what each potje should hold now by its kind, how the
real savings balance is divided over them, and, from balances typed over from the bank app, the
transfers between potjes. `free_savings` is the one "vrij spaargeld".
"""

from __future__ import annotations

import calendar
import json
import math
import re
import secrets
import sqlite3
from collections import Counter
from datetime import date, timedelta

from .. import db
from ..classify.library import get_library, norm_text
from ..hooks import on_after_import, on_after_write
from . import cache, ledger as ledger_mod, networth, recurring

ENTRY_KINDS = ("auto", "manual", "adjust")
UNASSIGNED_DAYS = 90
UNASSIGNED_MAX = 50
MIRROR_DAYS = 3
REF_TAIL = re.compile(r"\s*Referentie:.*$", re.I | re.S)


# ---------------------------------------------------------------------------- helpers

def new_code(conn: sqlite3.Connection) -> str:
    while True:
        code = str(10000 + secrets.randbelow(90000))
        if not db.value(conn, "SELECT 1 FROM goals WHERE code = ?", (code,)):
            return code


def valid_code(code: str) -> bool:
    return bool(re.fullmatch(r"[1-9]\d{4}", code or ""))


def match_text(tx: dict) -> str:
    """Normalised description without the bank's 'Referentie: ...' tail."""
    text = tx.get("description") or tx.get("raw_description") or ""
    return norm_text(REF_TAIL.sub("", text))


def goal_amount(tx: dict, account_type: str) -> int:
    """A transaction's amount seen from the pot (money into savings is positive)."""
    return tx["amount_cents"] if account_type in ("savings", "investment") else -tx["amount_cents"]


def _keywords(goal: dict) -> list[str]:
    raw = goal.get("keywords")
    try:
        words = json.loads(raw) if isinstance(raw, str) else (raw or [])
    except ValueError:
        words = []
    return [w for w in words if isinstance(w, str) and w.strip()]


def _add_months(day: date, n: int) -> date:
    index = day.year * 12 + day.month - 1 + n
    y, m = index // 12, index % 12 + 1
    return date(y, m, min(day.day, calendar.monthrange(y, m)[1]))


def _add_year(day: date) -> date:
    return _add_months(day, 12)


# ---------------------------------------------------------------------------- savings transfers

_CANDIDATES = """
    SELECT t.id, t.date, t.amount_cents, t.description, t.raw_description, t.goal_id,
           t.account_id, t.transfer_account_id, t.import_id, a.type AS account_type,
           ta.type AS target_type, c.key AS category_key
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN accounts ta ON ta.id = t.transfer_account_id
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE a.hidden = 0
      AND ((a.type = 'checking' AND (c.key = 'sparen' OR (t.kind = 'transfer' AND ta.type = 'savings')))
        OR (a.type = 'savings' AND t.kind = 'transfer' AND ta.type = 'checking'))
"""


def savings_transfers(conn: sqlite3.Connection, where: str = "", params: tuple = ()) -> list[dict]:
    """Transfers to/from savings, each money movement once: the checking side when it is
    imported, else the savings side."""
    rows = db.rows(conn, _CANDIDATES + (f" AND ({where})" if where else "") + " ORDER BY t.date, t.id",
                   params)
    savings_side = [r for r in rows if r["account_type"] == "savings"]
    if not savings_side:
        return rows
    # mirrors on the checking accounts (whether or not they are in `rows`)
    mirrors = db.rows(conn, """
        SELECT t.date, t.amount_cents, t.account_id, t.transfer_account_id FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        WHERE a.type = 'checking' AND t.kind = 'transfer' AND t.transfer_account_id IS NOT NULL""")
    index: dict[tuple[int, int, int], list[date]] = {}
    for m in mirrors:
        index.setdefault((m["account_id"], m["transfer_account_id"], m["amount_cents"]), []).append(
            date.fromisoformat(m["date"]))
    out = []
    for r in rows:
        if r["account_type"] == "savings":
            day = date.fromisoformat(r["date"])
            seen = index.get((r["transfer_account_id"], r["account_id"], -r["amount_cents"]), [])
            if any(abs((d - day).days) <= MIRROR_DAYS for d in seen):
                continue
        out.append(r)
    return out


def _active_goals(conn: sqlite3.Connection) -> list[dict]:
    return db.rows(conn, "SELECT * FROM goals WHERE archived = 0 ORDER BY sort, id")


FORGOTTEN_LINKS = "_forgotten_goal_links"


def learned_links(conn: sqlite3.Connection) -> list[dict]:
    """Learned "description -> goal" links: transfers the user assigned to a goal by hand.
    Links the user removed (DELETE /goals/links) are left out."""
    forgotten = {(f["goal_id"], f["description"])
                 for f in (db.get_setting(conn, FORGOTTEN_LINKS, []) or [])}
    links: dict[tuple[int, str], dict] = {}
    for r in db.rows(conn, """
            SELECT e.goal_id, g.name AS goal_name, t.date, t.description, t.raw_description
            FROM goal_entries e
            JOIN transactions t ON t.id = e.transaction_id
            JOIN goals g ON g.id = e.goal_id AND g.archived = 0
            WHERE e.kind = 'manual' ORDER BY t.date, e.id"""):
        text = match_text(r)
        if not text or (r["goal_id"], text) in forgotten:
            continue
        link = links.setdefault((r["goal_id"], text), {"goal_id": r["goal_id"], "goal_name": r["goal_name"],
                                                       "description": text, "count": 0, "last": r["date"]})
        link["count"] += 1
        link["last"] = r["date"]
    return sorted(links.values(), key=lambda l: (l["last"], l["goal_id"]))


def forget_link(conn: sqlite3.Connection, goal_id: int, description: str) -> None:
    text = norm_text(description)
    items = [f for f in (db.get_setting(conn, FORGOTTEN_LINKS, []) or [])
             if (f["goal_id"], f["description"]) != (goal_id, text)]
    items.append({"goal_id": goal_id, "description": text})
    db.set_setting(conn, FORGOTTEN_LINKS, items[-500:])


def _learned(conn: sqlite3.Connection) -> dict[str, int]:
    """normalised description -> goal (the most recent manual assignment wins)."""
    return {l["description"]: l["goal_id"] for l in learned_links(conn)}


def find_goal(tx: dict, goals: list[dict], learned: dict[str, int]) -> int | None:
    """Code > name/keyword (longest wins) > learned description."""
    text = match_text(tx)
    if not text:
        return None
    padded = f" {text} "
    for g in goals:
        if g["code"] and f" {g['code']} " in padded:
            return g["id"]
    best, best_len = None, 0
    for g in goals:
        for word in [g["name"], *_keywords(g)]:
            w = norm_text(word)
            if w and f" {w} " in padded and len(w) > best_len:
                best, best_len = g["id"], len(w)
    if best is not None:
        return best
    return learned.get(text)


def assign(conn: sqlite3.Connection, tx: dict, goal_id: int, kind: str,
            amount: int | None = None) -> int:
    entry_id = db.insert(conn, "goal_entries", {
        "goal_id": goal_id, "date": tx["date"],
        "amount_cents": amount if amount is not None else goal_amount(tx, tx["account_type"]),
        "transaction_id": tx["id"], "kind": kind, "note": None})
    conn.execute("UPDATE transactions SET goal_id = ?, updated_at = ? WHERE id = ? "
                 "AND (goal_id IS NULL OR goal_id != ?)", (goal_id, db.now_iso(), tx["id"], goal_id))
    return entry_id


def match_transfers(conn: sqlite3.Connection, where: str = "", params: tuple = ()) -> int:
    """Match savings transfers without a goal (and without entries). Returns the count."""
    goals = _active_goals(conn)
    if not goals:
        return 0
    learned = _learned(conn)
    cond = ("t.goal_id IS NULL AND NOT EXISTS (SELECT 1 FROM goal_entries e "
            "WHERE e.transaction_id = t.id)")
    n = 0
    for tx in savings_transfers(conn, cond + (f" AND ({where})" if where else ""), params):
        goal_id = find_goal(tx, goals, learned)
        if goal_id is not None:
            assign(conn, tx, goal_id, "auto")
            n += 1
    return n


@on_after_import
def match_imported(conn: sqlite3.Connection, import_ids: list[int]) -> None:
    if import_ids:
        match_transfers(conn, f"t.import_id IN ({db.placeholders(import_ids)})", tuple(import_ids))


@on_after_write
def reconcile(conn: sqlite3.Connection) -> None:
    """Keep goal entries in line with transactions.goal_id (manual assignment via PATCH)."""
    for r in db.rows(conn, """
            SELECT t.id, t.date, t.amount_cents, t.goal_id, a.type AS account_type
            FROM transactions t JOIN accounts a ON a.id = t.account_id
            WHERE t.goal_id IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM goal_entries e WHERE e.transaction_id = t.id AND e.goal_id = t.goal_id)"""):
        conn.execute("DELETE FROM goal_entries WHERE transaction_id = ?", (r["id"],))
        assign(conn, r, r["goal_id"], "manual")
    conn.execute("""DELETE FROM goal_entries WHERE transaction_id IN (
                        SELECT id FROM transactions WHERE goal_id IS NULL)""")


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


def months_between(today: date, target: date) -> int:
    return (target.year - today.year) * 12 + (target.month - today.month)


def round_up_5(cents: float) -> int:
    return int(math.ceil(cents / 500) * 500) if cents > 0 else 0


def goal_json(goal: dict, entries: list[dict], lg: ledger_mod.Ledger) -> dict:
    """The tracked part of a potje: its entries (transfers matched by code, name or learned
    description) and the saldo they add up to. The advice layer (`advise`) adds what the potje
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
        months_left = max(1, months_between(today, target_date)) if target_date else None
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
        "target_cents": goal["target_cents"], "target_date": goal["target_date"],
        "start_date": goal.get("start_date"), "monthly_set_cents": goal.get("monthly_cents"),
        "real_cents": goal.get("real_cents"), "real_date": goal.get("real_date"),
        "repeat": goal["repeat"], "code": goal["code"], "keywords": _keywords(goal),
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
#   pass    doorgeefpotje: this month's deposit minus what already went back or was spent
#   season  yearly potje with a spending pattern: a sinking fund (see season_need)
#   goal    target amount and date: target × the elapsed share of the saving period
#   buffer  the target (the potje's own, else the buffer assumption)
# The real savings balance is then divided over the potjes (allocate): never more than there is.
# Balances typed over from the bank app give a list of transfers between potjes (moves).

KINDS = ("pass", "season", "goal", "buffer")
FUEL_MCC = ("5541", "5542")
SOON = 3                 # a season potje whose tightest moment is within 3 periods comes first
MOVE_MIN = 1000          # differences under € 10 are left alone
BACK_DAYS = 90           # a potje that sent money back this recently is spent through transfers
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


def spent_in(lg: ledger_mod.Ledger, cid: int, p, skip: set[int] | frozenset = frozenset()) -> int:
    """Spending in one bakje in one period, without the payments in `skip`."""
    return sum(r["bucket"][2] for r in lg.flows_for(p).rows
               if r["bucket"][1] == cid and r["bucket"][0] in ledger_mod.SPENDING and r["id"] not in skip)


def learned_pattern(lg: ledger_mod.Ledger, cid: int,
                    skip: set[int] | frozenset = frozenset()) -> list[int] | None:
    """Spending in a bakje per calendar month (index 0 = January) over the last 12 complete
    periods; a month without data gets the average of the others. None without spending."""
    by_month = {int(p.id[5:7]): max(0, spent_in(lg, cid, p, skip))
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


def detected_flows(conn: sqlite3.Connection) -> dict[int, dict]:
    """Recurring transfers between checking and savings (recurring items to or from an own
    account) per potje, by the potje their payments were matched to: `in_cents` per month into
    the potje, `out_cents` per month back out, `next_in` the next deposit day."""
    tx_goal = {r["transaction_id"]: r["goal_id"] for r in db.rows(
        conn, "SELECT transaction_id, goal_id FROM goal_entries WHERE transaction_id IS NOT NULL")}
    out: dict[int, dict] = {}
    for item in recurring.full_items(conn):
        if not item.get("own_account") or item["status"] == "ended":
            continue
        votes = Counter(tx_goal[t] for t in item["_ids"] if t in tx_goal)
        if not votes:
            continue
        d = out.setdefault(votes.most_common(1)[0][0], {"in_cents": 0, "out_cents": 0, "next_in": None})
        if item["direction"] == "out":                 # checking -> savings: into the potje
            d["in_cents"] += -item["per_month_cents"]
            d["next_in"] = min(x for x in (d["next_in"], item["next_date"]) if x)
        else:
            d["out_cents"] += item["per_month_cents"]
    return out


def _period_gap(a, b) -> int:
    return (int(b.id[:4]) - int(a.id[:4])) * 12 + int(b.id[5:7]) - int(a.id[5:7])


def _advise_one(p: dict, lg: ledger_mod.Ledger, flow: dict, skip: set[int], buffer_target) -> None:
    today, cur = lg.today, lg.current()
    lo, hi = cur.start.isoformat(), cur.end.isoformat()
    kind = p["kind"] if p["kind"] in KINDS else "goal"
    cid = p["category_id"] if p["category_id"] in lg.categories else None
    detected = flow.get("in_cents") or None
    p.update(kind=kind, category_id=cid, detected_cents=detected, used_cents=None,
             yearly_cents=None, peak=None, urgent=False, needed_per_month_cents=None)
    target = p["target_cents"] or 0
    if kind == "pass":
        deposit = p["monthly_set_cents"] or detected or 0
        since = (today - timedelta(days=BACK_DAYS)).isoformat()
        sends_back = flow.get("out_cents") or any(e["amount_cents"] < 0 and e["date"] >= since
                                                   for e in p["_entries"])
        if sends_back:     # spent through transfers back to checking
            used = -sum(e["amount_cents"] for e in p["_entries"]
                        if e["amount_cents"] < 0 and lo <= e["date"] < hi)
        else:              # spent straight from the bakje
            used = max(0, spent_in(lg, cid, cur, skip)) if cid else 0
        p.update(advised_cents=max(0, deposit - used), monthly_cents=deposit, used_cents=used,
                 tier=TIER_SOON, urgent=True)
    elif kind == "season":
        learned = learned_pattern(lg, cid, skip) if cid else None
        target_date = date.fromisoformat(p["target_date"]) if p["target_date"] else None
        yearly = target or (sum(learned) if learned else 0)
        if learned and target:                     # the learned shape, scaled to the budget
            pattern = [x * target / sum(learned) for x in learned]
        elif learned:
            pattern = [float(x) for x in learned]
        elif target_date:                          # all of it around the date
            pattern = [0.0] * 12
            pattern[int(lg.period_of(target_date).id[5:7]) - 1] = float(yearly)
        else:
            pattern = [yearly / 12] * 12
        monthly = (p["monthly_set_cents"] or (int(round(target / 12)) if target else None) or detected
                   or int(round(yearly / 12)))
        horizon = 12
        if target_date:
            horizon = min(12, max(1, _period_gap(cur, lg.period_of(target_date)) + 1))
        due = bool(flow.get("next_in") and today.isoformat() <= flow["next_in"] < hi)
        spent_now = max(0, spent_in(lg, cid, cur, skip)) if cid else 0
        need, peak_k = season_need(pattern, monthly, int(cur.id[5:7]), spent_now, due, horizon)
        soon = need > 0 and peak_k < SOON
        p.update(advised_cents=need, monthly_cents=monthly, yearly_cents=int(round(yearly)),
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
        p.update(advised_cents=advised, monthly_cents=p["monthly_set_cents"] or detected or 0, tier=tier)
    else:                  # buffer
        p.update(advised_cents=target or buffer_target(), monthly_cents=p["monthly_set_cents"] or detected or 0,
                 tier=TIER_BUFFER)


def _status(p: dict, today: date) -> None:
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
        # what goes in per month: set by hand, else the recurring transfer, else the average
        deposit = p["monthly_set_cents"] or p["detected_cents"] or max(0, p["avg_contribution_cents"])
        p["months_left"] = None
        if target_date and not reached:
            left = max(1, months_between(today, target_date))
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
        else:
            status = "on_track"
        p["progress"] = round(min(1.0, max(0.0, base / target)), 4) if target > 0 else 0.0
        p["catch_up_cents"] = needed if status == "behind" else None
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


def advise(conn: sqlite3.Connection, lg: ledger_mod.Ledger, pots: list[dict],
           balance: int | None) -> dict:
    """Add the advice to the active potjes (in place; each needs `_entries`) and return the
    plan for the savings balance."""
    from . import outlook                  # local import: outlook reads the goals
    found: list[int] = []

    def buffer_target() -> int:            # outlook.assumed_buffer_target, the same amount
        if not found:
            found.append(outlook.assumed_buffer_target(conn, lg, recurring.items(conn))[0])
        return found[0]

    flows = detected_flows(conn)
    skip = fuel_ids(conn) if any(p["category_id"] for p in pots) else set()
    for p in pots:
        _advise_one(p, lg, flows.get(p["id"], {}), skip, buffer_target)

    # no buffer potje: the buffer from the assumption is set aside from the savings too
    virtual = None if any(p["kind"] == "buffer" for p in pots) else {"target_cents": buffer_target()}
    wants = [(p.pop("tier"), p["advised_cents"]) for p in pots]
    if virtual:
        wants.append((TIER_BUFFER, virtual["target_cents"]))
    # without a known savings balance nothing is divided: the potjes follow their transfers
    shares = allocate(balance, wants) if balance is not None else [None] * len(wants)
    if virtual:
        virtual["allocated_cents"] = shares.pop() or 0
    for p, share in zip(pots, shares):
        p["allocated_cents"] = share
        p["shortfall_cents"] = p["advised_cents"] - share if share is not None else 0
        _status(p, lg.today)

    typed = [p for p in pots if p["real_cents"] is not None]
    dates = [p["real_date"] for p in typed if p["real_date"]]
    movers = [{"id": p["id"], "name": p["name"], "emoji": p["emoji"], "real_cents": p["real_cents"],
               "target_cents": p["allocated_cents"] if p["allocated_cents"] is not None else p["advised_cents"]}
              for p in typed]
    all_typed = bool(pots) and len(typed) == len(pots)
    if all_typed and balance is not None and balance - sum(p["real_cents"] for p in typed) >= 0:
        # savings in no potje at the bank: a source (or a destination) like a potje
        movers.append({"id": None, "name": "Vrij", "emoji": None,
                       "real_cents": balance - sum(p["real_cents"] for p in typed),
                       "target_cents": balance - sum(p["allocated_cents"] for p in pots)})
    return {
        "balance_cents": balance,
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
        "moves": moves(movers),
        "free": _free(balance, pots, virtual),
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
        months = [max(0, lg.flows_for(p).spent.get(cid, 0)) for p in history]
        total = sum(months)
        if total < IRREGULAR_MIN or max(months) < IRREGULAR_PEAK * total:
            continue
        target = int(math.ceil(total / 5000) * 5000)
        out.append({"kind": "irregular", "pot_kind": "season", "name": cat["name"], "emoji": cat["emoji"],
                    "target_cents": target, "target_date": None, "category_id": cid,
                    "per_month_cents": int(round(total / 12))})
    return sorted(out, key=lambda s: -s["target_cents"])[:2]


def room_for(conn: sqlite3.Connection, lg: ledger_mod.Ledger, monthly: int) -> dict | None:
    """Does the monthly saving for all potjes fit (audit A5)? "Over per maand" is the one of the
    Overzicht (outlook.tempo); only investing that is set up to repeat comes off, as its own
    number."""
    from . import outlook                  # local import: outlook reads the goals
    tempo = outlook.tempo(lg)
    if tempo is None:
        return None
    invest_key = lg.cat_ids.get("beleggen")
    investing = max(0, -sum(i["per_month_cents"] for i in recurring.items(conn)
                            if i["direction"] == "out" and i["status"] != "ended" and invest_key is not None
                            and i["category_id"] == invest_key))
    over = tempo["avg_net_cents"]
    available = over - investing
    return {"avg_over_cents": over, "investing_cents": investing, "available_cents": available,
            "monthly_cents": monthly, "fits": available >= monthly,
            "difference_cents": available - monthly, "months": tempo["periods"]}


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
        plan = advise(conn, lg, active, savings_balance)
        for g in active:
            del g["_entries"]
        since = (lg.today - timedelta(days=UNASSIGNED_DAYS)).isoformat()
        unassigned = savings_transfers(conn, "t.date >= ? AND NOT EXISTS (SELECT 1 FROM goal_entries e "
                                             "WHERE e.transaction_id = t.id)", (since,))
        unassigned = sorted(unassigned, key=lambda r: (r["date"], r["id"]), reverse=True)[:UNASSIGNED_MAX]
        total_monthly = sum(g["monthly_advice_cents"] for g in active)
        free = plan.pop("free")
        return {
            "goals": active,
            "unassigned": [{"transaction_id": r["id"], "date": r["date"],
                            "amount_cents": goal_amount(r, r["account_type"]),
                            "description": REF_TAIL.sub("", r["description"] or r["raw_description"] or "")}
                           for r in unassigned],
            "total_advice_cents": total_monthly,
            "room": room_for(conn, lg, total_monthly),
            "savings_balance_cents": savings_balance,
            "plan": plan,
            "free_savings": free,
            "unallocated_cents": free["free_cents"] if free else None,
            "suggestions": suggestions(conn, lg, active, plan),
            "archived_goals": [g for g in items if g["archived"]],
        }
    return cache.memo(conn, "goals", compute)
