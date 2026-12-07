"""Subscriptions entered by hand: paid by credit card or privately, so Cents cannot see them in a
bank file. They appear in Vaste lasten (as recurring items with `manual: true`) and in the
subscriptions total.

Paid with a credit card (`card_account_id`, 1.17): on every due day Cents adds the card
purchase itself (a hand-made row on the card with `manual_sub_id`), as if it was typed over
from the ICS overview. That explains that part of the card's settlement, the amount counts in
the subscription's bakje instead of bakje Creditcard, and the subscription is a fixed cost like
any other (Vaste lasten per maand, Nog te besteden). A card purchase typed or imported by hand
(same shop, about the same amount, within three days) takes the place of the generated one.
Paid privately (pocket money, a private account): listed only, never in the budget figures.
"""

from __future__ import annotations

import calendar
import sqlite3
from datetime import date, timedelta

from .. import db
from ..hooks import on_after_write
from ..classify.library import norm_text

FREQS = {"weekly": (7, 52), "4-weekly": (28, 13), "monthly": (0, 12), "yearly": (0, 1)}
MATCH_DAYS = 3               # a typed or imported card purchase this close replaces the generated one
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


def due_dates(r: dict, until: date) -> list[date]:
    """Every payment day from the start up to and including `until` (before an end date)."""
    start = date.fromisoformat(r["start_date"])
    end = date.fromisoformat(r["end_date"]) if r.get("end_date") else None
    out, n, d = [], 0, start
    while d <= until and (end is None or d < end) and len(out) < 1000:
        out.append(d)
        n += 1
        if r["frequency"] in ("weekly", "4-weekly"):
            d = start + timedelta(days=FREQS[r["frequency"]][0] * n)
        else:
            d = _add_months(start, n * (12 if r["frequency"] == "yearly" else 1), start.day)
    return out


def as_item(r: dict, today: date, tx: list[dict] | None = None) -> dict:
    """The recurring-item shape. `tx`: the card purchases Cents made for it (card subscriptions)."""
    start = date.fromisoformat(r["start_date"])
    ended = bool(r["end_date"]) and r["end_date"] <= today.isoformat()
    per_year = r["amount_cents"] * FREQS[r["frequency"]][1]
    card = r.get("card_account_id")
    # on the card the purchase of today is already there (outstanding): the next one is after it
    nxt = next_date(start, r["frequency"], today + timedelta(days=1) if card else today)
    if r["end_date"] and nxt.isoformat() >= r["end_date"]:
        ended = True
    tx = tx or []
    return {
        "key": f"manual:{r['id']}", "id": r["id"], "manual": True,
        "name": r["name"], "merchant_key": tx[-1]["merchant_key"] if tx else None, "category_id": r["category_id"],
        "direction": "out", "amount_cents": -r["amount_cents"], "frequency": r["frequency"],
        "per_month_cents": -int(round(per_year / 12)), "per_year_cents": per_year,
        "start_date": r["start_date"], "end_date": r["end_date"], "paid_from": r["paid_from"],
        "card_account_id": card,
        "last_date": tx[-1]["date"] if tx else (r["end_date"] if ended else None),
        "next_date": None if ended else nxt.isoformat(),
        "day_of_month": start.day if r["frequency"] == "monthly" else None,
        "status": "ended" if ended else "active", "variable": False, "count": len(tx) if card else None,
        "change": None, "own_account": False, "via_card": bool(card), "tx_ids": [t["id"] for t in tx],
    }


def _rows(conn: sqlite3.Connection) -> list[dict]:
    return db.rows(conn, """
        SELECT s.*, CASE WHEN a.type = 'credit' THEN s.card_account_id END AS card_account_id
        FROM manual_subscriptions s LEFT JOIN accounts a ON a.id = s.card_account_id
        ORDER BY s.name COLLATE NOCASE, s.id""")


def _made(conn: sqlite3.Connection) -> dict[int, list[dict]]:
    out: dict[int, list[dict]] = {}
    for t in db.rows(conn, "SELECT id, manual_sub_id, date, merchant_key FROM transactions "
                           "WHERE manual_sub_id IS NOT NULL ORDER BY date, id"):
        out.setdefault(t["manual_sub_id"], []).append(t)
    return out


def items(conn: sqlite3.Connection, today: date) -> list[dict]:
    made = _made(conn)
    return [as_item(r, today, made.get(r["id"])) for r in _rows(conn)]


def card_items(conn: sqlite3.Connection, today: date) -> list[dict]:
    """Card subscriptions as recurring items (in the budget figures), with their private fields."""
    made = _made(conn)
    out = []
    for r in _rows(conn):
        if r["card_account_id"]:
            tx = made.get(r["id"], [])
            i = as_item(r, today, tx)
            out.append({**i, "_ids": [t["id"] for t in tx], "_first": r["start_date"]})
    return out


def private_items(conn: sqlite3.Connection, today: date) -> list[dict]:
    """Subscriptions paid privately: listed, never in the budget figures."""
    return [i for i in items(conn, today) if not i["via_card"]]


def same_purchase(name: str, amount: int, day: date, t: dict) -> bool:
    """A real card purchase `t` that is this subscription's payment of `day`."""
    if abs((date.fromisoformat(t["date"]) - day).days) > MATCH_DAYS:
        return False
    if abs(-t["amount_cents"] - amount) > max(MATCH_CENTS, MATCH_SHARE * amount):
        return False
    a = norm_text(name)
    b = norm_text(" ".join(x for x in (t.get("merchant_name"), t.get("description"), t.get("merchant_key")) if x))
    if not a or not b:
        return False
    if a in b or norm_text(t.get("merchant_name")) in a:
        return True
    first = a.split()[0]
    return len(first) >= 3 and first in b.split()


def materialize(conn: sqlite3.Connection, today: date) -> int:
    """Make the card purchases of the card subscriptions match their due days up to today:
    add what is missing, remove what no longer fits (changed, stopped, or replaced by a real
    purchase typed or imported by hand). Idempotent; returns the number of rows changed."""
    from ..api.transactions import merchant_fields      # local import: the api imports services
    changed = 0
    made = {}
    for t in db.rows(conn, "SELECT id, manual_sub_id, account_id, date, amount_cents, merchant_name, "
                           "category_id FROM transactions WHERE manual_sub_id IS NOT NULL"):
        made.setdefault(t["manual_sub_id"], []).append(t)
    subs = {r["id"]: r for r in _rows(conn)}
    gone = [t["id"] for sid, ts in made.items() if sid not in subs or not subs[sid]["card_account_id"] for t in ts]
    real_by_acc: dict[int, list[dict]] = {}
    unsorted = None
    new_ids: list[int] = []
    for sid, r in subs.items():
        acc = r["card_account_id"]
        if not acc:
            continue
        if acc not in real_by_acc:
            real_by_acc[acc] = db.rows(conn, """
                SELECT id, date, amount_cents, merchant_name, merchant_key, description FROM transactions
                WHERE account_id = ? AND manual = 1 AND manual_sub_id IS NULL AND amount_cents < 0""", (acc,))
        real = real_by_acc[acc]
        name, mkey = merchant_fields(r["name"])
        have = {t["date"]: t for t in made.get(sid, [])}
        want = set()
        for d in due_dates(r, today):
            hit = next((t for t in real if same_purchase(r["name"], r["amount_cents"], d, t)), None)
            if hit is not None:
                real.remove(hit)                   # one real purchase stands for one due day
                continue
            want.add(d.isoformat())
        for day, t in have.items():
            if (day not in want or t["account_id"] != acc or t["amount_cents"] != -r["amount_cents"]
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
        for day in sorted(want - keep):
            if unsorted is None:
                unsorted = db.unsorted_id(conn)
            new_ids.append(db.insert(conn, "transactions", {
                "account_id": acc, "dedupe_key": f"sub:{sid}:{day}", "date": day,
                "amount_cents": -r["amount_cents"], "merchant_name": name, "merchant_key": mkey,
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
