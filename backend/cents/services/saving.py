"""Gespaard: the one definition (1.15, SPEC 7), and the base of Potjes "erbij" (1.24).

Gespaard in a period = what came onto the savings and investment accounts, net:
- Savings accounts are read from their own bank rows: in from the checking account(s), in from
  elsewhere (a partner, an employer), back to checking, out to elsewhere. Moves between two
  savings accounts cancel out; interest is income, no saving. Transfers seen on the checking
  side fill in what the savings account's bank file does not (yet) show: a checking row linked
  to a savings account whose mirror (same amount, opposite sign, a few days apart) is missing on
  the savings side. Only a row linked to the account (by its account number, 1.24) counts: a row
  in bakje Sparen without that link is not the savings account.
- Everything else put aside through a saving bakje (Beleggen, a savings account Cents does not
  know, a Sparen row without the link) counts from the bakje.
- What is taken out is taken out, also for a jaarpotje or a possession: Gespaard is how much
  the savings grew (the user's choice, 1.15.1). A jaarpotje evens out over its year.
Without a visible savings account the saving bakjes are the source (`source = "bakjes"`).

Potjes "erbij" (goals.room_for) is the same account part for the potjes accounts only, with the
interest booked on them: how much the balance of the savings account(s) changed.
"""

from __future__ import annotations

import sqlite3
from datetime import date

from .. import db
from . import periods

MIRROR_DAYS = 3        # the two sides of a transfer between own accounts: same amount, days apart
KEYS = ("from_checking", "from_elsewhere", "to_checking", "to_elsewhere")


def accounts_by_period(conn: sqlite3.Connection, start_day: int,
                       potjes_only: bool = False) -> tuple[dict, set] | None:
    """period id -> {from_checking, from_elsewhere, to_checking, to_elsewhere, interest} from the
    savings accounts, and the checking rows already counted that way. None without a savings
    account. `interest` is what the bank booked as interest on the savings accounts themselves
    (only from their own imported rows); Gespaard leaves it out (it is income), Potjes counts it.
    Money held for someone else (role 'other', a child's account) is never own savings: a move
    to or from it is money to or from elsewhere (1.18).
    `potjes_only`: without fixed (deposito) accounts either, which hold no potjes; a move
    between a potjes account and a fixed one is then money to or from elsewhere too."""
    roles = ("pots",) if potjes_only else ("pots", "fixed")
    lock = f" AND a.role IN ({db.placeholders(roles)})"
    if not db.value(conn, f"SELECT 1 FROM accounts a WHERE a.type = 'savings' AND a.hidden = 0{lock} LIMIT 1", roles):
        return None
    side = db.rows(conn, f"""
        SELECT t.id, t.account_id, t.amount_cents, t.method, COALESCE(t.book_date, t.date) AS d,
               CASE WHEN ta.type = 'savings' AND ta.role NOT IN ({db.placeholders(roles)}) THEN 'elsewhere'
                    ELSE ta.type END AS other
        FROM transactions t JOIN accounts a ON a.id = t.account_id
        LEFT JOIN accounts ta ON ta.id = t.transfer_account_id
        WHERE a.type = 'savings' AND a.hidden = 0{lock} ORDER BY d, t.id""", (*roles, *roles))
    checking = db.rows(conn, f"""
        SELECT t.id, s.id AS account_id, t.amount_cents, COALESCE(t.book_date, t.date) AS d
        FROM transactions t JOIN accounts a ON a.id = t.account_id
        JOIN accounts s ON s.id = t.transfer_account_id
        WHERE a.type = 'checking' AND a.hidden = 0
          AND s.type = 'savings' AND s.hidden = 0 AND s.role IN ({db.placeholders(roles)})
        ORDER BY d, t.id""", roles)
    out: dict[str, dict] = {}

    def add(day: str, key: str, cents: int) -> None:
        pid = periods.period_for(date.fromisoformat(day), start_day).id
        e = out.setdefault(pid, dict.fromkeys((*KEYS, "interest"), 0))
        e[key] += cents

    mirrors = []
    for r in side:
        a = r["amount_cents"]
        if r["other"] == "savings":
            continue
        if r["method"] == "interest" and a > 0:
            add(r["d"], "interest", a)
            continue
        r["_as"] = ("from_" if a > 0 else "to_") + ("checking" if r["other"] == "checking" else "elsewhere")
        add(r["d"], r["_as"], abs(a))
        mirrors.append(r)
    counted = set()
    for c in checking:
        counted.add(c["id"])
        day = date.fromisoformat(c["d"])
        m = next((r for r in mirrors if r["amount_cents"] == -c["amount_cents"]
                  and r["account_id"] == c["account_id"]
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


def apply(conn: sqlite3.Connection, flows: dict, start_day: int, cat_ids: dict[str, int], saving_grp: str) -> None:
    """Set `saved` and `saving` (the breakdown) on every period's Flows."""
    acc = accounts_by_period(conn, start_day)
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
            s.update({k: v for k, v in acc[0].get(pid, {}).items() if k in KEYS})
        net = s["from_checking"] + s["from_elsewhere"] - s["to_checking"] - s["to_elsewhere"]
        f.saved = net + rest_in - rest_out
        f.saving = {**s, "net": net, "other": rest_in - rest_out,
                    "source": "accounts" if acc is not None else "bakjes"}
