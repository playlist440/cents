"""Subscriptions entered by hand: POST/PATCH/DELETE /subscriptions."""

from __future__ import annotations

import sqlite3
from datetime import date
from typing import Annotated, Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from .. import db
from ..errors import ApiError, not_found
from ..services import manual_subs, periods
from .deps import get_conn

router = APIRouter()
Freq = Literal["weekly", "4-weekly", "monthly", "yearly"]


class SubBody(BaseModel):
    name: Annotated[str, Field(min_length=1, max_length=80)]
    amount_cents: Annotated[int, Field(gt=0, le=10_000_000)]
    frequency: Freq
    start_date: date
    end_date: date | None = None
    category_id: int | None = None
    paid_from: Annotated[str, Field(max_length=60)] | None = None
    card_account_id: int | None = None


class SubPatch(BaseModel):
    name: Annotated[str, Field(min_length=1, max_length=80)] | None = None
    amount_cents: Annotated[int, Field(gt=0, le=10_000_000)] | None = None
    frequency: Freq | None = None
    start_date: date | None = None
    end_date: date | None = None
    category_id: int | None = None
    paid_from: Annotated[str, Field(max_length=60)] | None = None
    card_account_id: int | None = None
    # a new amount applies from this day on (the price history, 1.19.1); left out or on/before
    # the start: a correction of every price
    price_from: date | None = None


def _check(conn, cat_id, card_id=None):
    if cat_id is not None and not db.value(conn, "SELECT 1 FROM categories WHERE id = ?", (cat_id,)):
        raise ApiError(422, "invalid", "Dit bakje bestaat niet (meer).")
    if card_id is not None and not db.value(conn, "SELECT 1 FROM accounts WHERE id = ? AND type = 'credit'", (card_id,)):
        raise ApiError(422, "invalid", "Kies een creditcard.")


def _out(conn, sid):
    r = db.row(conn, "SELECT * FROM manual_subscriptions WHERE id = ?", (sid,))
    if not r:
        raise not_found("Dit abonnement bestaat niet (meer).")
    return next(i for i in manual_subs.items(conn, periods.today()) if i["id"] == sid)


@router.post("/subscriptions")
def create(body: SubBody, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    _check(conn, body.category_id, body.card_account_id)
    sid = db.insert(conn, "manual_subscriptions", {
        "name": body.name.strip(), "amount_cents": body.amount_cents, "frequency": body.frequency,
        "start_date": body.start_date.isoformat(), "end_date": body.end_date.isoformat() if body.end_date else None,
        "category_id": body.category_id, "paid_from": (body.paid_from or "").strip() or None,
        "card_account_id": body.card_account_id})
    manual_subs.set_price(conn, sid, body.amount_cents, None)
    manual_subs.materialize(conn, periods.today())
    return _out(conn, sid)


@router.patch("/subscriptions/{sid}")
def update(sid: int, body: SubPatch, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    _out(conn, sid)
    data = body.model_dump(exclude_unset=True)
    price_from = data.pop("price_from", None)
    amount = data.pop("amount_cents", None)
    if "category_id" in data or "card_account_id" in data:
        _check(conn, data.get("category_id"), data.get("card_account_id"))
    for k in ("start_date", "end_date"):
        if k in data and data[k] is not None:
            data[k] = data[k].isoformat()
    if "start_date" in data and data["start_date"] is None:
        del data["start_date"]
    for k in ("name", "paid_from"):
        if k in data and data[k] is not None:
            data[k] = data[k].strip() or (None if k == "paid_from" else data[k])
    if data:
        sets = ", ".join(f"{k} = ?" for k in data)
        conn.execute(f"UPDATE manual_subscriptions SET {sets} WHERE id = ?", (*data.values(), sid))
    if "start_date" in data:           # the price that applied on the new start begins there
        new = data["start_date"]
        rows = db.rows(conn, "SELECT id, from_date FROM manual_sub_prices WHERE sub_id = ? ORDER BY from_date", (sid,))
        if rows:
            first = ([r for r in rows if r["from_date"] <= new] or rows[:1])[-1]
            conn.execute("DELETE FROM manual_sub_prices WHERE sub_id = ? AND from_date <= ? AND id != ?",
                         (sid, new, first["id"]))
            conn.execute("UPDATE manual_sub_prices SET from_date = ? WHERE id = ?", (new, first["id"]))
    if amount is not None and amount != db.value(conn, "SELECT amount_cents FROM manual_subscriptions WHERE id = ?", (sid,)):
        manual_subs.set_price(conn, sid, amount, price_from)
    if data or amount is not None:
        manual_subs.materialize(conn, periods.today())
    return _out(conn, sid)


@router.delete("/subscriptions/{sid}")
def delete(sid: int, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    conn.execute("DELETE FROM transactions WHERE manual_sub_id = ?", (sid,))
    if not conn.execute("DELETE FROM manual_subscriptions WHERE id = ?", (sid,)).rowcount:
        raise not_found("Dit abonnement bestaat niet (meer).")
    return {"ok": True}
