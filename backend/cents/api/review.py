"""Beoordelen (1.16.2): GET /review, POST /review/done, DELETE /review/done."""

from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends

from ..errors import bad_request
from ..schemas import ReviewDoneBody
from ..services import review
from .deps import get_conn

router = APIRouter()


@router.get("/review")
def get_review(conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return review.queue(conn)


def _kind(key: str) -> str:
    if key.startswith("own:"):
        return "own"
    if key.startswith(("price:", "pinprice:")):
        return "price"
    if key.startswith("card:"):
        return "card"
    if key.startswith("unlinked:"):
        return "unlinked"
    return "recurring"


@router.post("/review/done")
def review_done(body: ReviewDoneBody, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    key = body.key.strip()
    if not key:
        raise bad_request("Geen sleutel.", "no_key")
    review.mark(conn, key, _kind(key))
    return {"ok": True}


@router.delete("/review/done")
def review_undo(body: ReviewDoneBody, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    review.unmark(conn, body.key.strip())
    return {"ok": True}
