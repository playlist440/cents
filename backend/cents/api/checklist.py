"""Vaste lasten checklist (1.17): GET /checklist, PUT/DELETE /checklist/{key}/absent,
POST /checklist/{key}/links, DELETE /checklist/links/{id} (1.28), PUT /checklist/parties/{party} (1.30)."""

from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends

from ..errors import not_found
from ..schemas import ChecklistLinkBody, ChecklistPartyBody
from ..services import checklist
from .deps import get_conn

router = APIRouter()


@router.get("/checklist")
def get_checklist(conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return checklist.build(conn)


@router.put("/checklist/{key}/absent")
def mark_absent(key: str, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    if not checklist.set_absent(conn, key, True):
        raise not_found("Deze post bestaat niet.")
    return {"ok": True}


@router.delete("/checklist/{key}/absent")
def unmark_absent(key: str, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    if not checklist.set_absent(conn, key, False):
        raise not_found("Deze post bestaat niet.")
    return {"ok": True}


@router.post("/checklist/{key}/links")
def add_link(key: str, body: ChecklistLinkBody, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    out = checklist.link(conn, key, body.transaction_id, body.recurring_key)
    if out is None:
        raise not_found("Deze post of betaling bestaat niet.")
    return out


@router.delete("/checklist/links/{link_id}")
def remove_link(link_id: int, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    if not checklist.unlink(conn, link_id):
        raise not_found("Deze koppeling bestaat niet.")
    return {"ok": True}


@router.put("/checklist/parties/{party}")
def set_party(party: str, body: ChecklistPartyBody, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    """What a multi-post party (KPN, a tax cooperation) is paid for: a post key or "both"."""
    if not checklist.set_party(conn, party, body.choice):
        raise not_found("Deze partij of post bestaat niet.")
    return {"ok": True}


@router.delete("/checklist/parties/{party}")
def clear_party(party: str, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    """Undo the answer: the default again, and Beoordelen asks once more."""
    if party not in checklist.PARTIES:
        raise not_found("Deze partij bestaat niet.")
    conn.execute("DELETE FROM settings WHERE key = ?", (checklist.PARTY_SETTING + party,))
    return {"ok": True}
