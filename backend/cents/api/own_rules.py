"""Own rules (Instellingen > Slimme aannames > Eigen regels, SPEC 13)."""

from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, Query

from .. import db
from ..errors import bad_request, not_found
from ..schemas import OwnRuleBody, OwnRulePatch
from ..services import own_rules
from .deps import get_conn

router = APIRouter()


def _fields(conn: sqlite3.Connection, body: OwnRuleBody) -> dict:
    for cid in (body.category_id, body.below_category_id):
        if cid is not None and not db.value(conn, "SELECT 1 FROM categories WHERE id = ?", (cid,)):
            raise bad_request("Dit bakje bestaat niet.", "unknown_category")
    if body.tag_id is not None and not db.value(conn, "SELECT 1 FROM tags WHERE id = ?", (body.tag_id,)):
        raise bad_request("Deze tag bestaat niet.", "unknown_tag")
    try:
        pattern, label = own_rules.normalize(conn, body.match_kind, body.pattern)
    except own_rules.RuleError as err:
        raise bad_request(str(err), err.code) from None
    with_below = body.below_cents is not None and body.below_category_id is not None
    return {"match_kind": body.match_kind, "pattern": pattern, "label": label, "category_id": body.category_id,
            "below_cents": body.below_cents if with_below else None,
            "below_category_id": body.below_category_id if with_below else None, "tag_id": body.tag_id}


@router.get("/own-rules")
def list_own_rules(conn: sqlite3.Connection = Depends(get_conn)) -> list[dict]:
    return own_rules.list_rules(conn)


@router.post("/own-rules/preview")
def preview_own_rule(body: OwnRuleBody, all: bool = Query(default=False),
                     conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    """What the rule would do (nothing is saved). `all`: every fitting payment (max 500) as
    examples instead of the newest 3."""
    return own_rules.preview(conn, _fields(conn, body), retro=body.retro, examples=500 if all else own_rules.EXAMPLES)


@router.post("/own-rules")
def create_own_rule(body: OwnRuleBody, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    if body.category_id is None:
        raise bad_request("Kies een bakje.", "category_required")
    return own_rules.create(conn, _fields(conn, body), retro=body.retro)


@router.patch("/own-rules/{rule_id}")
def patch_own_rule(rule_id: int, body: OwnRulePatch, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    sent = body.model_fields_set
    for name in ("category_id", "below_category_id"):
        value = getattr(body, name)
        if name in sent and value is not None and not db.value(conn, "SELECT 1 FROM categories WHERE id = ?", (value,)):
            raise bad_request("Dit bakje bestaat niet.", "unknown_category")
    if "category_id" in sent and body.category_id is None:
        raise bad_request("Kies een bakje.", "category_required")
    fields = {k: getattr(body, k) for k in sent}
    if "below_cents" in sent and body.below_cents is None:
        fields["below_category_id"] = None
    rule = own_rules.update(conn, rule_id, fields)
    if rule is None:
        raise not_found("Deze regel bestaat niet (meer).")
    return rule


@router.delete("/own-rules/{rule_id}")
def delete_own_rule(rule_id: int, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    if not own_rules.delete(conn, rule_id):
        raise not_found("Deze regel bestaat niet (meer).")
    return {"ok": True}
