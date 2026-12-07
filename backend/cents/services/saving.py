"""Gespaard: the one definition (1.15, SPEC 7).

Gespaard in a period = what came onto the savings and investment accounts, net:
- Savings accounts are read from their own bank rows: in from the checking account(s), in from
  elsewhere (a partner, an employer), back to checking, out to elsewhere. Moves between two
  savings accounts cancel out; interest is income, no saving. Transfers seen on the checking
  side fill in what the savings account's bank file does not (yet) show: a checking row to a
  savings account, or a row in bakje Sparen without a recognised target, whose mirror (same
  amount, opposite sign, a few days apart) is missing on the savings side.
- Everything else put aside through a saving bakje (Beleggen, a savings account Cents does not
  know) counts from the bakje.
- A withdrawal that paid for a jaarpotje (spending in its bakje) or a possession (its purchase)
  is the plan, not less saving: up to what was withdrawn, that comes back on (`for_pots`).
Without a visible savings account the saving bakjes are the source (`source = "bakjes"`).
"""

from __future__ import annotations

import sqlite3
from datetime import date

from .. import db
from . import periods

MIRROR_DAYS = 3        # the two sides of a transfer between own accounts: same amount, days apart
KEYS = ("from_checking", "from_elsewhere", "to_checking", "to_elsewhere")


def accounts_by_period(conn: sqlite3.Connection, start_day: int, sparen: int | None) -> tuple[dict, set] | None:
    """period id -> {from_checking, from_elsewhere, to_checking, to_elsewhere} from the savings
    accounts, and the checking rows already counted that way. None without a savings account."""
    if not db.value(conn, "SELECT 1 FROM accounts WHERE type = 'savings' AND hidden = 0 LIMIT 1"):
        return None
    side = db.rows(conn, """
        SELECT t.id, t.account_id, t.amount_cents, t.method, COALESCE(t.book_date, t.date) AS d, ta.type AS other
        FROM transactions t JOIN accounts a ON a.id = t.account_id
        LEFT JOIN accounts ta ON ta.id = t.transfer_account_id
        WHERE a.type = 'savings' AND a.hidden = 0 ORDER BY d, t.id""")
    checking = db.rows(conn, """
        SELECT t.id, s.id AS account_id, t.amount_cents, COALESCE(t.book_date, t.date) AS d
        FROM transactions t JOIN accounts a ON a.id = t.account_id
        LEFT JOIN accounts s ON s.id = t.transfer_account_id
        WHERE a.type = 'checking' AND a.hidden = 0
          AND ((s.type = 'savings' AND s.hidden = 0) OR (t.transfer_account_id IS NULL AND t.category_id = ?))
        ORDER BY d, t.id""", (sparen or -1,))
    out: dict[str, dict] = {}

    def add(day: str, key: str, cents: int) -> None:
        pid = periods.period_for(date.fromisoformat(day), start_day).id
        e = out.setdefault(pid, dict.fromkeys(KEYS, 0))
        e[key] += cents

    mirrors = []
    for r in side:
        a = r["amount_cents"]
        if r["other"] == "savings" or (r["method"] == "interest" and a > 0):
            continue
        r["_as"] = ("from_" if a > 0 else "to_") + ("checking" if r["other"] == "checking" else "elsewhere")
        add(r["d"], r["_as"], abs(a))
        mirrors.append(r)
    counted = set()
    for c in checking:
        counted.add(c["id"])
        day = date.fromisoformat(c["d"])
        m = next((r for r in mirrors if r["amount_cents"] == -c["amount_cents"]
                  and (c["account_id"] is None or r["account_id"] == c["account_id"])
                  and abs((date.fromisoformat(r["d"]) - day).days) <= MIRROR_DAYS), None)
        key = "from_checking" if c["amount_cents"] < 0 else "to_checking"
        if m is None:                      # not (yet) on the savings side: count it from checking
            add(c["d"], key, abs(c["amount_cents"]))
            continue
        mirrors.remove(m)
        if m["_as"] != key:                # an own transfer the savings file did not recognise
            add(m["d"], m["_as"], -abs(m["amount_cents"]))
            add(m["d"], key, abs(m["amount_cents"]))
    return out, counted


def purchases_by_period(conn: sqlite3.Connection, start_day: int) -> dict[str, int]:
    """What was paid for possessions, per period (all payments of the purchase)."""
    from . import spread                   # local import: spread reads ledger rows
    ids = [t for ts in spread.purchase_payments(conn).values() for t in ts]
    out: dict[str, int] = {}
    if not ids:
        return out
    for r in db.rows(conn, f"SELECT date, amount_cents FROM transactions WHERE id IN ({db.placeholders(ids)})", ids):
        if r["amount_cents"] < 0:
            pid = periods.period_for(date.fromisoformat(r["date"]), start_day).id
            out[pid] = out.get(pid, 0) - r["amount_cents"]
    return out


def season_bakjes(conn: sqlite3.Connection) -> set[int]:
    """Bakjes whose spending is paid from a jaarpotje."""
    return {r["category_id"] for r in db.rows(
        conn, "SELECT category_id FROM goals WHERE kind = 'season' AND archived = 0 AND category_id IS NOT NULL")}


def apply(conn: sqlite3.Connection, flows: dict, start_day: int, cat_ids: dict[str, int], saving_grp: str) -> None:
    """Set `saved` and `saving` (the breakdown) on every period's Flows."""
    acc = accounts_by_period(conn, start_day, cat_ids.get("sparen"))
    bought = purchases_by_period(conn, start_day)
    season = season_bakjes(conn)
    for pid, f in flows.items():
        rest_in = rest_out = 0
        for r in f.rows:
            b = r["bucket"]
            if b[0] != saving_grp or (acc is not None and r["id"] in acc[1]):
                continue
            if b[2] >= 0:
                rest_in += b[2]
            else:
                rest_out -= b[2]
        s = dict.fromkeys(KEYS, 0)
        if acc is not None:
            s.update(acc[0].get(pid, {}))
        withdrawn = s["to_checking"] + s["to_elsewhere"] + rest_out
        used = bought.get(pid, 0) + sum(max(0, f.spent.get(cid, 0)) for cid in season)
        for_pots = min(withdrawn, used)
        net = s["from_checking"] + s["from_elsewhere"] - s["to_checking"] - s["to_elsewhere"]
        f.saved = net + rest_in - rest_out + for_pots
        f.saving = {**s, "other": rest_in - rest_out, "for_pots": for_pots,
                    "source": "accounts" if acc is not None else "bakjes"}
