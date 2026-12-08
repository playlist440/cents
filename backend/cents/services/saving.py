"""Vermogensopbouw (1.25, the user's choice 2026-12-07): three separate ways of building wealth,
and their sum. Saving, investing and paying off a loan are different things.

- Gespaard: what came onto the savings and deposito accounts, net, by account number only (1.24):
  in from the checking account(s), in from elsewhere (a partner, an employer), back to checking,
  out to elsewhere (also to an investment account). Read from the savings accounts' own bank rows
  when they are imported; a checking row linked to a savings account fills in what that file
  does not (yet) show (its mirror: same amount, opposite sign, a few days apart). Moves between
  two savings accounts cancel out. Interest is income, no saving. A row in bakje Sparen without
  the link is not the savings account: it counts nowhere here (`unlinked`, asked in Beoordelen).
  Without any savings account in Cents, bakje Sparen is the source (`source = "bakjes"`).
  A saving bakje of the user's own (not Sparen, not Beleggen) counts as Gespaard, or as Belegd
  when the user says so (`categories.saving_kind`, natelling M5 1.27).
- Belegd: what went to the investment accounts, net: payments in bakje Beleggen or linked to an
  investment account, and moves from a savings account to an investment account (Gespaard
  −€ X, Belegd +€ X: the opbouw stays the same).
- Afgelost: the repaid part of the mortgage and linked debts (`Flows.repaid`). It stays a fixed
  cost for "over" (1.15); it counts here as wealth built.
What is taken out is taken out, also for a jaarpotje or a possession: Gespaard is how much the
savings grew (the user's choice, 1.15.1).

Potjes "erbij" (goals.room_for) is the account part for the potjes accounts only, with the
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
    found = _by_period(conn, start_day, potjes_only, set())
    return None if found is None else (found[0], found[1])


def once_ids(conn: sqlite3.Connection) -> set[int]:
    """The one-offs on either side of the savings accounts (natelling H2 1.30): rows marked
    Eenmalig, and every payment linked to a possession (a car paid from the savings account is
    a one-off in the opbouw, the user's choice "elke betaling aan een bezitting")."""
    from . import spread
    ids = {r["id"] for r in db.rows(conn, "SELECT id FROM transactions WHERE once = 1")}
    return ids | set(spread.links(conn))


def once_minus(conn: sqlite3.Connection, start_day: int, counted: set[int] | None = None,
               potjes_only: bool = False) -> dict[str, dict]:
    """period id -> the part of `accounts_by_period` that comes from one-offs (Eenmalig), on the
    checking side (a bonus put on the savings account, money taken out for a car) and on the
    savings side itself (a kitchen paid straight from it), to leave out of averages (1.27, 1.30).
    A transfer counts once: when either of its two sides is a one-off, the pair is."""
    found = _by_period(conn, start_day, potjes_only, once_ids(conn))
    return {} if found is None else found[2]


def _by_period(conn: sqlite3.Connection, start_day: int, potjes_only: bool,
               once: set[int]) -> tuple[dict, set, dict] | None:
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
    gone: dict[str, dict] = {}            # the one-offs among it

    def add(day: str, key: str, cents: int, is_once: bool = False) -> None:
        pid = periods.period_for(date.fromisoformat(day), start_day).id
        for target in ((out, gone) if is_once else (out,)):
            e = target.setdefault(pid, dict.fromkeys((*KEYS, "interest", "to_investment", "from_investment"), 0))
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
        r["_once"] = r["id"] in once
        add(r["d"], r["_as"], abs(a), r["_once"])
        if r["other"] == "investment":     # part of to/from elsewhere: Belegd counts it (1.25)
            add(r["d"], ("from_" if a > 0 else "to_") + "investment", abs(a), r["_once"])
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
            add(c["d"], key, abs(c["amount_cents"]), c["id"] in once)
            continue
        mirrors.remove(m)
        pair_once = c["id"] in once or m["_once"]
        if pair_once and not m["_once"]:   # the checking side is the one-off: so is its mirror
            add(m["d"], m["_as"], -abs(m["amount_cents"]))
            add(m["d"], m["_as"], abs(m["amount_cents"]), True)
        if m["_as"] != key:                # an own transfer the savings file did not recognise
            add(m["d"], m["_as"], -abs(m["amount_cents"]), pair_once)
            add(m["d"], key, abs(m["amount_cents"]), pair_once)
    return out, counted, gone


def apply(conn: sqlite3.Connection, flows: dict, start_day: int, cat_ids: dict[str, int], saving_grp: str,
          skip: set[int] | None = None) -> None:
    """Set `saved` (Gespaard), `invested` (Belegd), `unlinked`, `aside` and `saving` (the
    breakdown) on every period's Flows. `repaid` (Afgelost) is set by the ledger.
    `aside` is what left the checking account for it (natelling HOOG-1): money taken from the
    savings account straight to elsewhere (a kitchen paid from it, a partner's deposit onto it)
    never was on the checking account, so it does not change what is left there.
    `skip`: one-offs (Eenmalig) left out, for the typical flows (1.27)."""
    acc = accounts_by_period(conn, start_day)
    sparen, beleggen = cat_ids.get("sparen"), cat_ids.get("beleggen")
    minus = once_minus(conn, start_day) if acc is not None and skip is not None else {}
    for pid, f in flows.items():
        rest = invested = unlinked = 0
        for r in f.rows:
            b = r["bucket"]
            if b[0] != saving_grp or (acc is not None and r["id"] in acc[1]):
                continue
            if b[1] == beleggen or r.get("transfer_account_type") == "investment" \
                    or r.get("saving_kind") == "invested":
                invested += b[2]
            elif b[1] == sparen and acc is not None:
                unlinked += b[2]            # bakje Sparen, but not linked to a savings account
            else:
                rest += b[2]                # no savings account in Cents, or a saving bakje of one's own
        s = dict.fromkeys((*KEYS, "to_investment", "from_investment"), 0)
        if acc is not None:
            s.update({k: v for k, v in acc[0].get(pid, {}).items() if k in s})
        for k, v in minus.get(pid, {}).items():
            if k in s:                      # interest is never a one-off
                s[k] -= v
        net = s["from_checking"] + s["from_elsewhere"] - s["to_checking"] - s["to_elsewhere"]
        f.saved = net + rest
        f.invested = invested + s["to_investment"] - s["from_investment"]
        f.unlinked = unlinked
        f.aside = s["from_checking"] - s["to_checking"] + rest + invested + unlinked
        f.saving = {**{k: s[k] for k in KEYS}, "net": net, "other": rest, "unlinked": unlinked,
                    "to_investment": s["to_investment"], "from_investment": s["from_investment"],
                    "source": "accounts" if acc is not None else "bakjes"}
