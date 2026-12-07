"""Own rules (1.19, SPEC 13): "if [merchant / description contains / account number] then
bakje [, below € X another bakje] [and tag]", made by the user in Slimme aannames.

Order (engine.classify): a choice per payment > own account number > own rule (account number >
description > merchant) > learned rule > library. Sorting and Beoordelen only write learned
rules or per-payment choices, so they never overwrite an own rule silently.

By default a rule also applies to existing payments; "alleen vanaf nu" stores `since_date`
(today) and leaves earlier payments as they are. Undo = delete: the engine puts every payment
back where it would be without the rule, and the tags the rule added are removed again.
"""

from __future__ import annotations

import json
import sqlite3

from .. import db
from . import periods
from ..classify import engine
from ..classify.library import Library, norm_text
from ..classify.reasons import own_rule_label

KINDS = ("merchant", "description", "iban")
EXAMPLES = 3


class RuleError(ValueError):
    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self.code = code


def normalize(conn: sqlite3.Connection, kind: str, text: str) -> tuple[str, str | None]:
    """(pattern, label) for what the user typed. A merchant is stored by its key: the exact
    key, else the key of a payment with that name, else the normalised text."""
    text = (text or "").strip()
    if kind == "iban":
        pattern = engine.norm_iban(text)
        if len(pattern) < 8:
            raise RuleError("Vul een volledig rekeningnummer in.", "bad_iban")
        own = db.value(conn, "SELECT name FROM accounts WHERE UPPER(REPLACE(COALESCE(iban, ''), ' ', '')) = ?", (pattern,))
        if own:                    # a rule would never apply: an own account stays a transfer (L5)
            raise RuleError(f"Dit is jullie eigen rekening ({own}); die blijft een overboeking.", "own_account")
        return pattern, None
    if kind == "description":
        pattern = " ".join(text.lower().split())
        if len(pattern) < 3:
            raise RuleError("Gebruik minstens 3 tekens.", "pattern_short")
        return pattern, None
    if kind != "merchant":
        raise RuleError("Onbekende soort regel.", "bad_kind")
    if not text:
        raise RuleError("Kies een winkel.", "pattern_short")
    row = db.row(conn, "SELECT merchant_key, merchant_name FROM transactions WHERE merchant_key = ? "
                       "ORDER BY date DESC LIMIT 1", (text,)) \
        or db.row(conn, "SELECT merchant_key, merchant_name FROM transactions WHERE merchant_name = ? "
                        "COLLATE NOCASE ORDER BY date DESC LIMIT 1", (text,))
    if row and row["merchant_key"]:
        return row["merchant_key"], row["merchant_name"]
    return norm_text(text) or text.lower(), text


def _candidates(conn: sqlite3.Connection, rule: dict) -> list[dict]:
    """Transactions the rule's condition fits (without its start date)."""
    kind, pattern = rule["match_kind"], rule["pattern"]
    if kind == "merchant":
        rows = db.rows(conn, "SELECT * FROM transactions WHERE merchant_key = ?", (pattern,))
    elif kind == "iban":
        rows = db.rows(conn, "SELECT * FROM transactions WHERE counterparty_iban IS NOT NULL "
                             "AND UPPER(REPLACE(counterparty_iban, ' ', '')) = ?", (pattern,))
    else:
        like = "%" + pattern.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        rows = db.rows(conn, """SELECT * FROM transactions WHERE
            LOWER(COALESCE(merchant_name, '') || ' ' || COALESCE(counterparty_name, '') || ' ' ||
                  COALESCE(description, '') || ' ' || COALESCE(raw_description, '')) LIKE ? ESCAPE '\\'""",
                       (like,))
    return [r for r in rows if engine.own_rule_matches(rule, r, ignore_since=True)]


def _ids_of(conn: sqlite3.Connection, rule_id: int) -> list[int]:
    return [r["id"] for r in db.rows(conn, "SELECT id FROM transactions WHERE category_reason = ? "
                                           "OR category_reason = ?", (f"own:{rule_id}", f"own:{rule_id}:below"))]


def preview(conn: sqlite3.Connection, fields: dict, retro: bool = True, rule_id: int | None = None,
            lib: Library | None = None, examples: int = EXAMPLES) -> dict:
    """What the rule would do, without saving: how many payments fit (`count`), the newest few,
    those that move first (`examples`, with the bakje they have now and would get), how many would move (`changed`,
    0 with "alleen vanaf nu") in how many months (`months`) and from which bakje (`from`)."""
    if rule_id is None:      # the same condition again replaces that rule
        rule_id = db.value(conn, "SELECT id FROM own_rules WHERE match_kind = ? AND pattern = ?",
                           (fields["match_kind"], fields["pattern"]))
    rule = {"id": rule_id or 0, "since_date": None if retro else periods.today().isoformat(), **fields}
    ctx = engine.Context.load(conn, lib)
    ctx.own_rules = engine.sort_own_rules([r for r in ctx.own_rules if r["id"] != rule["id"]] + [rule])
    fits = sorted(_candidates(conn, rule), key=lambda t: (t["date"], t["id"]), reverse=True)
    out, moved, frm, months, skipped = [], 0, {}, set(), 0
    for tx in fits:
        res = engine.classify(tx, ctx) if rule.get("category_id") is not None else None
        if res is not None and res.kind != "normal":
            skipped += 1               # a transfer or a card settlement: never moved by a rule
        mine = bool(res and res.reason in (f"own:{rule['id']}", f"own:{rule['id']}:below"))
        to = res.category_id if mine else tx["category_id"]
        if mine and to != tx["category_id"]:
            moved += 1
            frm[tx["category_id"]] = frm.get(tx["category_id"], 0) + 1
            months.add(tx["date"][:7])
        out.append({"id": tx["id"], "date": tx["date"], "merchant_name": tx["merchant_name"],
                    "description": tx["description"], "amount_cents": tx["amount_cents"],
                    "category_id": tx["category_id"], "to_category_id": to})
    out.sort(key=lambda e: e["to_category_id"] == e["category_id"])     # what moves first, then newest
    out = out[:examples]
    kept = sum(1 for tx in fits if tx["category_source"] == "user")
    return {"count": len(fits), "months": len(months), "changed": moved, "kept_by_you": kept, "skipped": skipped,
            "from": [{"category_id": k, "count": v} for k, v in sorted(frm.items(), key=lambda kv: -kv[1])],
            "examples": out, "label": own_rule_label(rule)}


def _serialize(conn: sqlite3.Connection, r: dict) -> dict:
    count = db.value(conn, "SELECT COUNT(*) FROM transactions WHERE category_reason IN (?, ?)",
                     (f"own:{r['id']}", f"own:{r['id']}:below")) or 0
    return {"id": r["id"], "match_kind": r["match_kind"], "pattern": r["pattern"], "label": own_rule_label(r),
            "name": r.get("label"), "category_id": r["category_id"], "below_cents": r["below_cents"],
            "below_category_id": r["below_category_id"], "tag_id": r["tag_id"],
            "since_date": r["since_date"], "created_at": r["created_at"], "count": count}


def list_rules(conn: sqlite3.Connection) -> list[dict]:
    rows = engine.sort_own_rules(db.rows(conn, "SELECT * FROM own_rules"))
    return [_serialize(conn, r) for r in rows]


def get_rule(conn: sqlite3.Connection, rule_id: int) -> dict | None:
    r = db.row(conn, "SELECT * FROM own_rules WHERE id = ?", (rule_id,))
    return _serialize(conn, r) if r else None


def _apply(conn: sqlite3.Connection, ids: set[int], lib: Library | None) -> None:
    engine.classify_all(conn, lib, sorted(ids))


def create(conn: sqlite3.Connection, fields: dict, retro: bool = True, lib: Library | None = None) -> dict:
    """Save the rule and apply it. A rule with the same condition is replaced."""
    old = db.row(conn, "SELECT id FROM own_rules WHERE match_kind = ? AND pattern = ?",
                 (fields["match_kind"], fields["pattern"]))
    before = set(_ids_of(conn, old["id"])) if old else set()
    if old:
        delete(conn, old["id"], lib, reapply=False)
    rid = db.insert(conn, "own_rules", {**fields, "since_date": None if retro else periods.today().isoformat(),
                                        "created_at": db.now_iso()})
    rule = db.row(conn, "SELECT * FROM own_rules WHERE id = ?", (rid,))
    tagged_before = _tagged(conn, rule["tag_id"])
    _apply(conn, before | {t["id"] for t in _candidates(conn, rule)}, lib)
    if rule["tag_id"]:
        added = sorted(_tagged(conn, rule["tag_id"]) - tagged_before)
        db.update(conn, "own_rules", rid, {"added_tags": json.dumps(added)})
    return get_rule(conn, rid)


def _tagged(conn: sqlite3.Connection, tag_id: int | None) -> set[int]:
    if not tag_id:
        return set()
    return {r["transaction_id"] for r in db.rows(conn, "SELECT transaction_id FROM transaction_tags WHERE tag_id = ?",
                                                 (tag_id,))}


def update(conn: sqlite3.Connection, rule_id: int, fields: dict, lib: Library | None = None) -> dict | None:
    rule = db.row(conn, "SELECT * FROM own_rules WHERE id = ?", (rule_id,))
    if not rule:
        return None
    before = set(_ids_of(conn, rule_id)) | {t["id"] for t in _candidates(conn, rule)}
    db.update(conn, "own_rules", rule_id, fields)
    rule = db.row(conn, "SELECT * FROM own_rules WHERE id = ?", (rule_id,))
    _apply(conn, before | {t["id"] for t in _candidates(conn, rule)}, lib)
    return get_rule(conn, rule_id)


def delete(conn: sqlite3.Connection, rule_id: int, lib: Library | None = None, reapply: bool = True) -> bool:
    rule = db.row(conn, "SELECT * FROM own_rules WHERE id = ?", (rule_id,))
    if not rule:
        return False
    ids = set(_ids_of(conn, rule_id))
    added = json.loads(rule["added_tags"] or "[]")
    if rule["tag_id"] and added:
        conn.execute(f"DELETE FROM transaction_tags WHERE tag_id = ? AND transaction_id IN ({db.placeholders(added)})",
                     (rule["tag_id"], *added))
    conn.execute("DELETE FROM own_rules WHERE id = ?", (rule_id,))
    if reapply and ids:
        _apply(conn, ids, lib)
    return True


def merchant_has_own_rule(conn: sqlite3.Connection, merchant_key: str) -> int:
    """How many payments of a merchant follow an own rule (a learned rule cannot move them)."""
    return int(db.value(conn, "SELECT COUNT(*) FROM transactions WHERE merchant_key = ? AND category_reason LIKE 'own:%' "
                              "AND category_source != 'user'", (merchant_key,)) or 0)
