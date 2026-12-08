"""Vaste lasten checklist and quality signals (1.17, SPEC 9).

- Checklist: per common fixed cost (classify/checklist.py) whether Cents found it: every recurring
  item that fits (recognised, marked or entered by hand; linked by hand to the post by its
  counterparty, 1.28), or else a payment in the last year with that name; or the household said
  it does not have it ("hebben we niet", remembered).
- Signals of what may be sorted wrongly: a one-off payment in a fixed-costs bakje (no recurring
  item, the only payment to that name in a year; not when it may be yearly) and a recurring payment at a steady rhythm in a
  daily bakje ("lijkt een vaste last").
"""

from __future__ import annotations

import sqlite3
from datetime import date

from .. import db
from ..classify.checklist import CHECKLIST, SECTIONS
from ..classify.library import norm_text
from . import ledger as ledger_mod
from . import manual_subs, periods, recurring

YEAR_MONTHS = 12          # "de laatste 12 maanden" (woordenlijst, L4 1.30)
YEARLY_HISTORY_DAYS = 395     # about 13 months: only then a payment once a year shows twice
SIGNAL_LIMIT = 20
STEADY = ("monthly", "quarterly", "half-year", "yearly")
# Parties that bill for more than one post (natelling M4 1.30): word -> (name, posts, default).
# The default is what the household most often pays them for; "both": the first post counts the
# payment and the other says "inbegrepen" (a tax cooperation collects for gemeente and waterschap).
BOTH = "both"
PARTIES = {
    "kpn": ("KPN", ("internet", "mobiel"), "internet"),
    "odido": ("Odido", ("internet", "mobiel"), "internet"),
    "ziggo": ("Ziggo", ("internet", "mobiel"), "internet"),
    "delta": ("Delta", ("internet", "mobiel"), "internet"),
    "bsob": ("BSOB", ("gemeente", "waterschap"), BOTH),
    "bghu": ("BghU", ("gemeente", "waterschap"), BOTH),
    "svhw": ("SVHW", ("gemeente", "waterschap"), BOTH),
    "gblt": ("GBLT", ("gemeente", "waterschap"), BOTH),
}
PARTY_SETTING = "_checklist_party:"     # private: not in GET /settings


def _words(*texts: str | None) -> str:
    return " " + " ".join(norm_text(t) for t in texts if t) + " "


def matches(entry: dict, text: str, weak: bool = True) -> bool:
    """Whole-word keyword match on a text made by `_words`. `weak`: also the generic words: for a
    recurring item, or a loose payment sorted in a fixed-costs bakje (a passport at the gemeente
    in Overig is no gemeentelijke belasting, 1.19.1)."""
    words = list(entry["keywords"]) + (list(entry.get("weak", ())) if weak else [])
    return any(f" {norm_text(k)} " in text for k in words)


def _out_items(conn: sqlite3.Connection, lg: ledger_mod.Ledger) -> list[dict]:
    items = [i for i in recurring.items(conn) if i["direction"] == "out" and not i.get("own_account")
             and i["status"] != "ended"]
    items += [i for i in manual_subs.private_items(conn, lg.today) if i["status"] != "ended"]
    return items


def _brief(i: dict) -> dict:
    return {"key": i["key"], "name": i["name"], "per_month_cents": i["per_month_cents"],
            "amount_cents": i["amount_cents"], "frequency": i["frequency"], "category_id": i["category_id"],
            "manual": bool(i.get("manual"))}


def _norm_iban(text: str | None) -> str:
    return (text or "").replace(" ", "").upper()


def party_of(text: str) -> str | None:
    """The multi-post party in a text made by `_words`, if any."""
    return next((p for p in PARTIES if f" {p} " in text), None)


def party_choice(conn: sqlite3.Connection, party: str) -> tuple[str, bool]:
    """(the post, answered) for a party: what the household said in Beoordelen, else the default."""
    _, posts, default = PARTIES[party]
    got = db.get_setting(conn, PARTY_SETTING + party)
    if got == BOTH or got in posts:
        return got, True
    return default, False


def set_party(conn: sqlite3.Connection, party: str, choice: str) -> bool:
    if party not in PARTIES or (choice != BOTH and choice not in PARTIES[party][1]):
        return False
    db.set_setting(conn, PARTY_SETTING + party, choice)
    return True


def party_questions(conn: sqlite3.Connection) -> list[dict]:
    """"Waarvoor betaal je {partij}?" once per multi-post party paid in the last year (Beoordelen)."""
    lg = ledger_mod.get(conn)
    since = periods.months_since(lg.start_day, YEAR_MONTHS, lg.data_today).isoformat()
    seen: dict[str, dict] = {}
    for r in lg.rows:
        if r["amount_cents"] < 0 and r["date"] >= since and r["account_type"] in ("checking", "credit"):
            p = party_of(_words(r["merchant_name"], r["merchant_key"]))
            if p and not party_choice(conn, p)[1]:
                seen.setdefault(p, r)
    names = {e["key"]: e["name"] for e in CHECKLIST}
    out = []
    for p, r in seen.items():
        name, posts, default = PARTIES[p]
        out.append({"kind": "party", "key": f"party:{p}", "party": p, "name": name,
                    "category_id": r["category_id"], "date": r["date"], "amount_cents": r["amount_cents"],
                    "choices": [{"key": k, "name": names[k]} for k in posts] + [{"key": BOTH, "name": "Allebei"}],
                    "default": default})
    return out


def links(conn: sqlite3.Connection) -> list[dict]:
    return db.rows(conn, "SELECT id, key, merchant_key, iban, name FROM checklist_links ORDER BY id")


def _linked(link: dict, merchant_key: str | None, ibans: set[str]) -> bool:
    return bool((link["merchant_key"] and merchant_key == link["merchant_key"])
                or (link["iban"] and link["iban"] in ibans))


def build(conn: sqlite3.Connection) -> dict:
    """Per post every fixed cost that fits (1.28): linked by hand first (by counterparty), then by
    the keywords of the posts in their order, then by bakje; one fixed cost counts at one post
    only. Without a fixed cost: a payment in the last year (a linked counterparty or a keyword)."""
    lg = ledger_mod.get(conn)
    absent = {r["key"] for r in db.rows(conn, "SELECT key FROM checklist_absent")}
    items = _out_items(conn, lg)
    cat_key = {cid: c.get("key") for cid, c in lg.categories.items()}
    since = periods.months_since(lg.start_day, YEAR_MONTHS, lg.data_today).isoformat()
    pays = [r for r in lg.rows if r["amount_cents"] < 0 and r["date"] >= since
            and r["account_type"] in ("checking", "credit") and r["grp"] not in ("internal", "saving")]
    words = {r["id"]: _words(r["merchant_name"], r["merchant_key"], r["description"]) for r in pays}
    iban_of = {r["id"]: _norm_iban(r.get("counterparty_iban")) for r in lg.rows}
    item_ibans = {i["key"]: {iban_of.get(t) for t in (i.get("tx_ids") or [])} - {"", None} for i in items}
    by_key: dict[str, list[dict]] = {}
    for link in links(conn):
        by_key.setdefault(link["key"], []).append(link)

    assigned: dict[str, list[dict]] = {e["key"]: [] for e in CHECKLIST}
    used: set[str] = set()

    def take(e: dict, fits) -> None:
        for i in items:
            if i["key"] not in used and fits(i):
                used.add(i["key"])
                assigned[e["key"]].append(i)

    for e in CHECKLIST:                                       # 1. linked by hand
        own = by_key.get(e["key"], [])
        if own:
            take(e, lambda i, own=own: any(_linked(lk, i.get("merchant_key"), item_ibans[i["key"]]) for lk in own))
    linked_any = {lk["merchant_key"] for ls in by_key.values() for lk in ls if lk["merchant_key"]}
    # 2. a party that bills for more than one post: the post the household chose (M4 1.30)
    choice = {p: party_choice(conn, p)[0] for p in PARTIES}
    first = {p: (c if c != BOTH else PARTIES[p][1][0]) for p, c in choice.items()}
    party = {i["key"]: party_of(_words(i["name"], i.get("merchant_key"))) for i in items}
    for e in CHECKLIST:
        take(e, lambda i, e=e: i.get("merchant_key") not in linked_any and party[i["key"]] is not None
             and first[party[i["key"]]] == e["key"])
    for e in CHECKLIST:                                       # 3. keywords, the first post wins
        take(e, lambda i, e=e: i.get("merchant_key") not in linked_any and party[i["key"]] is None
             and matches(e, _words(i["name"], i.get("merchant_key"))))
    for e in CHECKLIST:                                       # 4. the bakje, for a post still empty
        if e.get("bakje") and not assigned[e["key"]]:
            take(e, lambda i, e=e: cat_key.get(i["category_id"]) == e["bakje"])

    # "inbegrepen": a party paid for both posts counts at the first; the other says so, also when
    # the party was linked to a post by hand (a link never takes the other post's answer away)
    names = {e["key"]: e["name"] for e in CHECKLIST}
    included: dict[str, dict] = {}
    for e in CHECKLIST:
        for i in assigned[e["key"]]:
            p = party[i["key"]]
            if p and choice[p] == BOTH:
                for other in PARTIES[p][1]:
                    if other != e["key"]:
                        included.setdefault(other, {"key": e["key"], "name": names[e["key"]], "party": PARTIES[p][0]})
    def fits_pay(e: dict, r: dict) -> bool:
        p = party_of(words[r["id"]])
        if p is not None:                                     # a party: only at its own posts
            return e["key"] in PARTIES[p][1]
        return matches(e, words[r["id"]], weak=r["grp"] == "fixed") or r["method"] in e.get("methods", ())

    sections: dict[str, list[dict]] = {s: [] for s in SECTIONS}
    counts = {"found": 0, "missing": 0, "absent": 0}
    for e in CHECKLIST:
        own = by_key.get(e["key"], [])
        hits = [_brief(i) for i in assigned[e["key"]]]
        out = {"key": e["key"], "name": e["name"], "basic": bool(e.get("basic")),
               "items": hits, "item": hits[0] if hits else None,
               "per_month_cents": sum(i["per_month_cents"] or 0 for i in hits),
               "links": [{"id": lk["id"], "name": lk["name"] or lk["merchant_key"] or lk["iban"],
                          "merchant_key": lk["merchant_key"], "iban": lk["iban"]} for lk in own],
               "payment": None}
        out["included"] = None
        if not hits:
            pay = next((r for r in reversed(pays) if any(_linked(lk, r["merchant_key"], {iban_of.get(r["id"])}) for lk in own)), None)
            if pay is None and e["key"] in included:
                out["included"] = included[e["key"]]
            elif pay is None:
                pay = next((r for r in reversed(pays) if r["merchant_key"] not in linked_any and fits_pay(e, r)), None)
                if pay is not None and (p := party_of(words[pay["id"]])) is not None:
                    c = choice[p]
                    if c != BOTH and c != e["key"]:          # paid to the party for the other post
                        pay = None
                    elif c == BOTH and e["key"] != first[p]:
                        out["included"] = {"key": first[p], "name": names[first[p]], "party": PARTIES[p][0]}
                        pay = None
            if pay is not None:
                out["payment"] = {"id": pay["id"], "date": pay["date"], "amount_cents": pay["amount_cents"],
                                  "name": pay["merchant_name"], "category_id": pay["category_id"]}
        out["status"] = ("found" if out["items"] or out["payment"] or out["included"] else
                         "absent" if e["key"] in absent else "missing")
        counts[out["status"]] += 1
        sections[e["section"]].append(out)
    return {"sections": [{"name": s, "items": v} for s, v in sections.items()], "counts": counts,
            "signals": signals(conn, lg)}


def link(conn: sqlite3.Connection, key: str, transaction_id: int | None = None,
         recurring_key: str | None = None) -> dict | None:
    """Link the counterparty of a payment (or of a fixed cost) to post `key`; it leaves any other
    post. None when the post or the payment does not exist."""
    if key not in {e["key"] for e in CHECKLIST}:
        return None
    tx = None
    if transaction_id is not None:
        tx = db.row(conn, "SELECT merchant_key, merchant_name, counterparty_iban FROM transactions WHERE id = ?", (transaction_id,))
    elif recurring_key:
        it = next((i for i in recurring.items(conn) if i["key"] == recurring_key), None)
        if it is not None:
            last = (it.get("tx_ids") or [None])[-1]
            tx = db.row(conn, "SELECT merchant_key, merchant_name, counterparty_iban FROM transactions WHERE id = ?", (last,)) if last else None
            if tx is None:
                tx = {"merchant_key": it.get("merchant_key"), "merchant_name": it["name"], "counterparty_iban": it.get("iban")}
    if tx is None or not (tx["merchant_key"] or tx["counterparty_iban"]):
        return None
    mk, iban = tx["merchant_key"] or None, _norm_iban(tx["counterparty_iban"]) or None
    if mk:
        conn.execute("DELETE FROM checklist_links WHERE merchant_key = ?", (mk,))
    if iban:
        conn.execute("DELETE FROM checklist_links WHERE iban = ?", (iban,))
    cur = conn.execute("INSERT INTO checklist_links (key, merchant_key, iban, name, created_at) VALUES (?, ?, ?, ?, ?)",
                       (key, mk, iban, tx["merchant_name"] or mk, db.now_iso()))
    return {"id": cur.lastrowid, "key": key}


def unlink(conn: sqlite3.Connection, link_id: int) -> bool:
    return conn.execute("DELETE FROM checklist_links WHERE id = ?", (link_id,)).rowcount > 0


def signals(conn: sqlite3.Connection, lg: ledger_mod.Ledger) -> dict:
    by_tx = recurring.by_transaction(conn)
    since = periods.months_since(lg.start_day, YEAR_MONTHS, lg.data_today).isoformat()
    rows = [r for r in lg.rows if r["date"] >= since and r["account_type"] in ("checking", "credit")
            and r["amount_cents"] < 0]
    per_name: dict[str, int] = {}          # over all history: a yearly payment shows up twice
    for r in lg.rows:
        if r["account_type"] not in ("checking", "credit") or r["amount_cents"] >= 0:
            continue
        per_name[r["merchant_key"] or ""] = per_name.get(r["merchant_key"] or "", 0) + 1
    # a payment that may be yearly is no signal (M4, 1.19.1): one that fits a post of the
    # checklist (a yearly tax or insurance), or one without 13 months of history before it
    first = lg.rows[0]["date"] if lg.rows else None
    def maybe_yearly(r: dict) -> bool:
        if first is None or (date.fromisoformat(r["date"]) - date.fromisoformat(first)).days < YEARLY_HISTORY_DAYS:
            return True
        text = _words(r["merchant_name"], r["merchant_key"], r["description"])
        return any(matches(e, text) for e in CHECKLIST)
    once = [r for r in rows if r["grp"] == "fixed" and r["id"] not in by_tx and not r.get("manual_sub_id")
            and r["merchant_key"] and per_name.get(r["merchant_key"]) == 1 and not maybe_yearly(r)]
    once.sort(key=lambda r: r["amount_cents"])
    # bank fees: Cents itself puts them in Overig (classify/engine.py); the checklist finds them
    fees = {r["id"] for r in lg.rows if r["method"] == "fee"}
    looks = [i for i in recurring.items(conn)
             if not (i.get("tx_ids") and set(i["tx_ids"]) <= fees)
             and i["direction"] == "out" and i["status"] != "ended" and not i.get("own_account")
             and not i.get("manual") and not i.get("variable") and i["frequency"] in STEADY
             and recurring.group_of(lg, i) == "daily"
             and lg.categories.get(i["category_id"] or -1, {}).get("key") not in (None, "unsorted")]
    looks.sort(key=lambda i: i["per_month_cents"])
    return {
        "once_in_fixed": [{"id": r["id"], "date": r["date"], "name": r["merchant_name"],
                           "amount_cents": r["amount_cents"], "category_id": r["category_id"]}
                          for r in once[:SIGNAL_LIMIT]],
        "looks_fixed": [_brief(i) | {"tx_ids": i.get("tx_ids") or []} for i in looks[:SIGNAL_LIMIT]],
    }


def set_absent(conn: sqlite3.Connection, key: str, absent: bool) -> bool:
    if key not in {e["key"] for e in CHECKLIST}:
        return False
    if absent:
        conn.execute("INSERT OR IGNORE INTO checklist_absent (key, created_at) VALUES (?, ?)", (key, db.now_iso()))
    else:
        conn.execute("DELETE FROM checklist_absent WHERE key = ?", (key,))
    return True
