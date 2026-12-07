"""Vaste lasten checklist and quality signals (1.17, SPEC 9).

- Checklist: per common fixed cost (classify/checklist.py) whether Cents found it: a recurring
  item (recognised, marked or entered by hand) or else a payment in the last year with that
  name; or the household said it does not have it ("hebben we niet", remembered).
- Signals of what may be sorted wrongly: a one-off payment in a fixed-costs bakje (no recurring
  item, the only payment to that name in a year; not when it may be yearly) and a recurring payment at a steady rhythm in a
  daily bakje ("lijkt een vaste last").
"""

from __future__ import annotations

import sqlite3
from datetime import date, timedelta

from .. import db
from ..classify.checklist import CHECKLIST, SECTIONS
from ..classify.library import norm_text
from . import ledger as ledger_mod
from . import manual_subs, recurring

YEAR_DAYS = 365
YEARLY_HISTORY_DAYS = 395     # about 13 months: only then a payment once a year shows twice
SIGNAL_LIMIT = 20
STEADY = ("monthly", "quarterly", "half-year", "yearly")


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


def build(conn: sqlite3.Connection) -> dict:
    lg = ledger_mod.get(conn)
    absent = {r["key"] for r in db.rows(conn, "SELECT key FROM checklist_absent")}
    items = _out_items(conn, lg)
    cat_key = {cid: c.get("key") for cid, c in lg.categories.items()}
    since = (lg.data_today - timedelta(days=YEAR_DAYS)).isoformat()
    pays = [r for r in lg.rows if r["amount_cents"] < 0 and r["date"] >= since
            and r["account_type"] in ("checking", "credit") and r["grp"] not in ("internal", "saving")]
    words = {r["id"]: _words(r["merchant_name"], r["merchant_key"], r["description"]) for r in pays}
    sections: dict[str, list[dict]] = {s: [] for s in SECTIONS}
    counts = {"found": 0, "missing": 0, "absent": 0}
    for e in CHECKLIST:
        out = {"key": e["key"], "name": e["name"], "basic": bool(e.get("basic")), "item": None, "payment": None}
        hit = next((i for i in items if matches(e, _words(i["name"], i.get("merchant_key")))), None)
        if hit is None and e.get("bakje"):
            hit = next((i for i in items if cat_key.get(i["category_id"]) == e["bakje"]), None)
        if hit is not None:
            out["item"] = _brief(hit)
        else:
            pay = next((r for r in reversed(pays) if matches(e, words[r["id"]], weak=r["grp"] == "fixed")
                        or r["method"] in e.get("methods", ())), None)
            if pay is not None:
                out["payment"] = {"id": pay["id"], "date": pay["date"], "amount_cents": pay["amount_cents"],
                                  "name": pay["merchant_name"], "category_id": pay["category_id"]}
        out["status"] = ("found" if out["item"] or out["payment"] else
                         "absent" if e["key"] in absent else "missing")
        counts[out["status"]] += 1
        sections[e["section"]].append(out)
    return {"sections": [{"name": s, "items": v} for s, v in sections.items()], "counts": counts,
            "signals": signals(conn, lg)}


def signals(conn: sqlite3.Connection, lg: ledger_mod.Ledger) -> dict:
    by_tx = recurring.by_transaction(conn)
    since = (lg.data_today - timedelta(days=YEAR_DAYS)).isoformat()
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
