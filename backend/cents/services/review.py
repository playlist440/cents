"""Beoordelen (1.16.2): one queue of open questions, in this order:

1. `own`: a transfer to or from an own savings account sorted in a spending or income bakje
   (goals.misfiled_transfers, last twelve months): it now counts as spending (or income).
2. merchants still to sort (learning.sort_queue; only counted here, the client loads them).
   `pots` (1.19.1): a bakje linked to two or more active potjes (from before a bakje could hold
   only one): its spending would be reserved twice. Pick one; the others let go of the bakje.
   `card` (1.20.1): credit-card purchases still open after two settlements (ledger.STALE_CYCLES)
   no longer count as open on the card: one question per card with the total. Klopt / Bekijk.
   `unlinked` (1.24): transfers not linked to a savings account by its account number (they lost
   a keyword link, or sit in bakje Sparen without one): they do not count for Potjes "erbij".
   One question with the number and the total. Bekijk / Is een uitgave (pick a bakje, natelling
   M6) / Klopt; asked again when the set changes. Not asked without a savings account (M2).
3. `recurring`: a newly recognised fixed cost (live, money out, not to an own account, not
   marked by hand) that was not confirmed yet: Ja (confirmed) / Geen vaste last (ignored).
   What was recognised before this queue existed starts confirmed (the baseline, taken once):
   only what is really new is asked. Whether it counts as a fixed cost follows from its bakje.
4. `once` (1.27): eenmalig? A payment that looks like a one-off: at least € 1.000 and more than
   3× what its bakje normally costs a month (the median of the last twelve complete months), an
   extra aflossing, or a large deposit onto the savings account (at least € 1.000 and more than
   3× what normally goes there a month). Eenmalig (`once = 1`) / Gewoon (`once = 0`) /
   Uitsmeren (spread_months; a choice next to Eenmalig). Answered = `once` is no longer null.
   A possession's purchase needs no question: it never counts as spending.
5. `price`: a marked payment with a new price (Overnemen / Klopt niet), or a recognised one that
   became more expensive in the last three months (Gezien; older is no news, 1.19.1). The item
   keeps its key through a price change, so the question belongs to that one subscription.

Answers are kept in `reviewed` (key -> kind); "Geen vaste last" is recurring_ignored.
"""

from __future__ import annotations

import sqlite3
from datetime import timedelta

from .. import db
from . import goals, ledger as ledger_mod, recurring
from .imports import unsorted_merchant_count
from .txquery import UNLINKED_WHERE

BASELINE = "_review_baseline"
OWN_DAYS = 365
PRICE_DAYS = 92             # a price rise older than about three months is not asked
KINDS = ("own", "pots", "card", "unlinked", "recurring", "once", "price")
ONCE_MIN = 100000           # € 1.000
ONCE_TIMES = 3              # more than 3× the normal month
ONCE_MONTHS = 12


def done_keys(conn: sqlite3.Connection) -> set[str]:
    return {r["key"] for r in db.rows(conn, "SELECT key FROM reviewed")}


def mark(conn: sqlite3.Connection, key: str, kind: str) -> None:
    conn.execute("INSERT OR REPLACE INTO reviewed (key, kind, created_at) VALUES (?, ?, ?)",
                 (key, kind, db.now_iso()))


def unmark(conn: sqlite3.Connection, key: str) -> None:
    conn.execute("DELETE FROM reviewed WHERE key = ?", (key,))


def _candidates(lg: ledger_mod.Ledger, full: list[dict]) -> list[dict]:
    """Recognised fixed costs that could be asked about."""
    return [i for i in full if i["direction"] == "out" and i["status"] != "ended"
            and not i.get("own_account") and not i.get("pinned") and not i.get("manual")]


def baseline(conn: sqlite3.Connection, items: list[dict] | None = None) -> None:
    """Once, as soon as something is recognised: everything known so far (except what is new
    itself, a first payment less than recurring.NEW_DAYS ago) starts confirmed."""
    if db.get_setting(conn, BASELINE) is not None:
        return
    if items is None:
        items = _candidates(ledger_mod.get(conn), recurring.full_items(conn))
    if not items:
        return
    for i in items:
        if i["status"] != "new":
            mark(conn, i["key"], "recurring")
    db.set_setting(conn, BASELINE, db.now_iso())


def _own(conn: sqlite3.Connection, lg: ledger_mod.Ledger, done: set[str]) -> list[dict]:
    since = (lg.today - timedelta(days=OWN_DAYS)).isoformat()
    ids = [i for i in goals.misfiled_transfers(conn, since) if f"own:{i}" not in done]
    if not ids:
        return []
    marks = ",".join("?" * len(ids))
    rows = db.rows(conn, f"""
        SELECT t.id, t.merchant_name, t.description, t.amount_cents, COALESCE(t.book_date, t.date) AS date,
               t.category_id, s.name AS account_name, s.iban AS account_iban, c.grp
        FROM transactions t LEFT JOIN accounts s ON s.id = t.transfer_account_id
        JOIN categories c ON c.id = t.category_id
        WHERE t.id IN ({marks}) ORDER BY date DESC, t.id DESC""", ids)
    return [{"kind": "own", "key": f"own:{r['id']}", "tx_id": r["id"],
             "name": r["merchant_name"] or r["description"] or "Overboeking",
             "amount_cents": r["amount_cents"], "date": r["date"], "category_id": r["category_id"],
             "account_name": r["account_name"], "account_iban": r["account_iban"],
             "counts_as": "income" if r["grp"] == "income" else "spending"} for r in rows]


def _pots(conn: sqlite3.Connection) -> list[dict]:
    rows = db.rows(conn, """SELECT g.id, g.name, g.emoji, g.category_id, c.name AS cat FROM goals g
                            JOIN categories c ON c.id = g.category_id
                            WHERE g.archived = 0 ORDER BY g.category_id, g.sort, g.id""")
    by_cat: dict[int, list[dict]] = {}
    for r in rows:
        by_cat.setdefault(r["category_id"], []).append(r)
    return [{"kind": "pots", "key": f"pots:{cid}", "name": gs[0]["cat"], "category_id": cid,
             "goals": [{"id": g["id"], "name": g["name"], "emoji": g["emoji"]} for g in gs]}
            for cid, gs in by_cat.items() if len(gs) > 1]


def _cards(conn: sqlite3.Connection, lg: ledger_mod.Ledger, done: set[str]) -> list[dict]:
    """One question per card: which purchase the settlements left out cannot be told (the money
    is the same), so the card and the total that stopped counting as open are asked."""
    names = {r["id"]: r["name"] for r in db.rows(conn, "SELECT id, name FROM accounts")}
    out = []
    for acc, st in lg.credit.items():
        stale = st.get("stale") or []
        total = sum(x["open_cents"] for x in stale)
        key = f"card:{acc}|{total}"
        if not total or key in done:
            continue
        out.append({"kind": "card", "key": key, "account_id": acc, "name": names.get(acc) or "Creditcard",
                    "open_cents": total, "count": len(stale), "since": min(x["date"] for x in stale),
                    "until": max(x["date"] for x in stale), "tx_ids": [x["id"] for x in stale]})
    return out


def _unlinked(conn: sqlite3.Connection, done: set[str]) -> list[dict]:
    # without a savings account bakje Sparen is the source of Gespaard: nothing to link (natelling M2)
    if not db.value(conn, "SELECT 1 FROM accounts WHERE type = 'savings' AND hidden = 0 "
                          "AND role IN ('pots', 'fixed') LIMIT 1"):
        return []
    r = db.row(conn, f"""SELECT COUNT(*) AS n, COALESCE(SUM(t.amount_cents), 0) AS total,
                                MIN(COALESCE(t.book_date, t.date)) AS since, MAX(COALESCE(t.book_date, t.date)) AS until
                         FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE {UNLINKED_WHERE}""")
    if not r or not r["n"]:
        return []
    key = f"unlinked:{r['n']}|{r['total']}"
    if key in done:
        return []
    name = "1 overboeking" if r["n"] == 1 else f"{r['n']} overboekingen"
    ids = [x["id"] for x in db.rows(conn, f"SELECT t.id FROM transactions t JOIN accounts a ON a.id = t.account_id "
                                          f"WHERE {UNLINKED_WHERE}")]
    return [{"kind": "unlinked", "key": key, "name": name, "count": r["n"], "total_cents": r["total"],
             "since": r["since"], "until": r["until"], "tx_ids": ids}]


def _recurring(cands: list[dict], done: set[str]) -> list[dict]:
    out = [{"kind": "recurring", "key": i["key"], "name": i["name"], "merchant_key": i["merchant_key"],
            "amount_cents": i["amount_cents"], "frequency": i["frequency"], "variable": i["variable"],
            "per_month_cents": i["per_month_cents"], "category_id": i["category_id"],
            "count": i["count"], "first_date": i["_first"], "last_date": i["last_date"],
            "next_date": i["next_date"]}
           for i in cands if i["key"] not in done]
    return sorted(out, key=lambda x: x["per_month_cents"])        # largest first (money out)


def _median(values: list[int]) -> int:
    v = sorted(values)
    if not v:
        return 0
    m = len(v) // 2
    return v[m] if len(v) % 2 else (v[m - 1] + v[m]) // 2


def once_candidates(lg: ledger_mod.Ledger) -> list[dict]:
    """Payments in the last twelve months that look like a one-off and were not answered yet."""
    since = (lg.today - timedelta(days=OWN_DAYS)).isoformat()
    hist = lg.complete_before(lg.current(), ONCE_MONTHS)
    typ = [lg.typical_for(h) for h in hist]
    out = []
    for f in lg.flows.values():
        for r in f.rows:
            b = r["bucket"]
            if r.get("part") or r.get("spread") or r.get("once") is not None or r["date"] < since \
                    or r["kind"] == "settlement" or r["amount_cents"] >= 0:
                continue
            reason = None
            if r.get("extra"):
                reason = "extra"
            elif b[0] in ledger_mod.SPENDING and b[2] >= ONCE_MIN:
                normal = _median([t.spent.get(b[1], 0) for t in typ])
                if typ and b[2] > ONCE_TIMES * normal:
                    reason = "large"
            elif b[0] == ledger_mod.SAVING and r["account_type"] == "checking" and b[2] >= ONCE_MIN \
                    and r.get("transfer_account_type") == "savings":
                normal = _median([t.aside for t in typ])
                if typ and b[2] > ONCE_TIMES * max(normal, 0):
                    reason = "saved"
            if reason:
                out.append({"kind": "once", "key": f"once:{r['id']}", "tx_id": r["id"], "reason": reason,
                            "name": r["merchant_name"] or r["description"] or "Betaling",
                            "amount_cents": r["amount_cents"], "date": r["date"], "category_id": r["category_id"],
                            "spreadable": b[0] in ledger_mod.SPENDING and not r.get("extra")})
    return sorted(out, key=lambda x: x["date"], reverse=True)


def _prices(lg: ledger_mod.Ledger, full: list[dict], done: set[str]) -> list[dict]:
    recent = (lg.today - timedelta(days=PRICE_DAYS)).isoformat()
    out = []
    for i in full:
        if i["direction"] != "out" or i["status"] == "ended":
            continue
        per = recurring.PER_YEAR[i["frequency"]]
        base = {"kind": "price", "name": i["name"], "merchant_key": i["merchant_key"],
                "frequency": i["frequency"], "category_id": i["category_id"]}
        sug = i.get("price_suggestion")
        if i.get("pinned") and sug:
            key = f"pinprice:{i['pin_id']}|{sug['to_cents']}"
            if key not in done:
                out.append({**base, "key": key, "pin_id": i["pin_id"], "from_cents": abs(i["amount_cents"]),
                            "to_cents": abs(sug["to_cents"]), "to_amount_cents": sug["to_cents"], "since": sug["date"],
                            "extra_per_year_cents": (abs(sug["to_cents"]) - abs(i["amount_cents"])) * per})
            continue
        ch = i.get("change")
        if ch and abs(ch["to_cents"]) > abs(ch["from_cents"]) and ch["date"] >= recent:
            key = f"price:{i['key']}|{ch['to_cents']}"
            if key not in done:
                out.append({**base, "key": key, "pin_id": None, "from_cents": abs(ch["from_cents"]),
                            "to_cents": abs(ch["to_cents"]), "to_amount_cents": ch["to_cents"], "since": ch["date"],
                            "extra_per_year_cents": (abs(ch["to_cents"]) - abs(ch["from_cents"])) * per})
    return sorted(out, key=lambda x: -x["extra_per_year_cents"])


def queue(conn: sqlite3.Connection) -> dict:
    """{items: own + pots + card + unlinked + recurring + once + price (merchants come from /sort/queue), counts, total}."""
    lg = ledger_mod.get(conn)
    full = recurring.full_items(conn)
    cands = _candidates(lg, full)
    baseline(conn, cands)
    done = done_keys(conn)
    own = _own(conn, lg, done)
    pots = _pots(conn)
    cards = _cards(conn, lg, done)
    unlinked = _unlinked(conn, done)
    rec = _recurring(cands, done)
    once = once_candidates(lg)
    price = _prices(lg, full, done)
    counts = {"own": len(own), "pots": len(pots), "card": len(cards), "unlinked": len(unlinked),
              "merchants": unsorted_merchant_count(conn),
              "recurring": len(rec), "once": len(once), "price": len(price)}
    return {"items": own + pots + cards + unlinked + rec + once + price, "counts": counts, "total": sum(counts.values())}


def count(conn: sqlite3.Connection) -> int:
    return queue(conn)["total"]
