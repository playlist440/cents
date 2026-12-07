"""Mortgage (hypotheek, SPEC 7.2): parts, yearly statements, home value, linked payment."""

from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends

from .. import db
from ..errors import ApiError, not_found
from ..schemas import (HomeValueBody, MortgageCreate, MortgagePartPatch, MortgagePatch,
                       MortgageYearBody, iso_date)
from ..services import ledger as ledger_mod
from ..services import mortgage, mortgage_plan, periods
from .deps import get_conn

router = APIRouter()


def _out(conn: sqlite3.Connection) -> dict:
    return mortgage.summary(conn, ledger_mod.get(conn))


@router.get("/mortgage")
def get_mortgage(conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return _out(conn)


@router.post("/mortgage")
def create_mortgage(body: MortgageCreate, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    if mortgage.parts(conn):
        raise ApiError(409, "exists", "Er is al een hypotheek.")
    for i, part in enumerate(body.parts):
        db.insert(conn, "mortgage_parts", {"name": part.name.strip(), "sort": i,
                                           "created_at": db.now_iso()})
    return _out(conn)


@router.patch("/mortgage")
def patch_mortgage(body: MortgagePatch, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    sent = body.model_fields_set
    if "include_in_networth" in sent and body.include_in_networth is not None:
        db.set_setting(conn, mortgage.INCLUDE_SETTING, body.include_in_networth)
    if "merchant_key" in sent:
        key = body.merchant_key
        if key:
            known = db.value(conn, "SELECT 1 FROM transactions WHERE merchant_key = ? LIMIT 1", (key,))
            if not known:
                raise ApiError(422, "unknown_merchant", "Deze betaling ken ik niet.")
            if db.value(conn, "SELECT 1 FROM assets WHERE merchant_key = ?", (key,)):
                raise ApiError(409, "merchant_linked", "Deze betaling hoort al bij een andere lening.")
        if key is None:
            conn.execute("DELETE FROM settings WHERE key = ?", (mortgage.MERCHANT_SETTING,))
        else:
            db.set_setting(conn, mortgage.MERCHANT_SETTING, key)
    for field, key in (("scenario_rate", mortgage_plan.SCENARIO_SETTING), ("tax_rate", mortgage_plan.TAX_SETTING),
                       ("free_repay_pct", mortgage_plan.FREE_SETTING)):
        if field in sent:
            value = getattr(body, field)
            if value is None:
                conn.execute("DELETE FROM settings WHERE key = ?", (key,))
            else:
                db.set_setting(conn, key, value)
    return _out(conn)


@router.get("/mortgage/plan")
def get_plan(extra_cents: int | None = None, extra_part: int | None = None,
             conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    if extra_cents is not None and not 0 <= extra_cents <= 10 ** 12:
        raise ApiError(422, "invalid", "Dit bedrag klopt niet.")
    return mortgage_plan.plan(conn, ledger_mod.get(conn), extra_cents, extra_part)


@router.delete("/mortgage")
def delete_mortgage(conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    for table in ("mortgage_years", "mortgage_parts", "home_values"):
        conn.execute(f"DELETE FROM {table}")
    conn.execute("DELETE FROM settings WHERE key IN (?, ?, ?, ?, ?)",
                 (mortgage.MERCHANT_SETTING, mortgage.INCLUDE_SETTING, mortgage_plan.SCENARIO_SETTING,
                  mortgage_plan.TAX_SETTING, mortgage_plan.FREE_SETTING))
    return {"ok": True}


@router.patch("/mortgage/parts/{part_id}")
def patch_part(part_id: int, body: MortgagePartPatch, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    if not db.value(conn, "SELECT 1 FROM mortgage_parts WHERE id = ?", (part_id,)):
        raise not_found("Dit leningdeel bestaat niet (meer).")
    sent = body.model_fields_set
    changes: dict = {}
    if "name" in sent and body.name is not None:
        changes["name"] = body.name.strip()
    if "kind" in sent and body.kind is not None:
        changes["kind"] = body.kind
    for k in ("rate", "amount_cents"):
        if k in sent:
            changes[k] = getattr(body, k)
    if "deductible" in sent:
        changes["deductible"] = None if body.deductible is None else int(body.deductible)
    for k, label in (("fixed_until", "rentevast tot"), ("start_date", "ingangsdatum"), ("end_date", "einddatum")):
        if k in sent:
            changes[k] = iso_date(getattr(body, k), label) if getattr(body, k) else None
    row = {**db.row(conn, "SELECT start_date, end_date FROM mortgage_parts WHERE id = ?", (part_id,)), **changes}
    if row.get("start_date") and row.get("end_date") and row["end_date"] <= row["start_date"]:
        raise ApiError(422, "invalid", "De einddatum moet na de ingangsdatum liggen.")
    if changes:
        db.update(conn, "mortgage_parts", part_id, changes)
    return _out(conn)


@router.put("/mortgage/years/{year}")
def put_year(year: int, body: MortgageYearBody, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    mortgage.check_year(year, periods.today())
    known = {p["id"] for p in mortgage.parts(conn)}
    if any(p.part_id not in known for p in body.parts):
        raise not_found("Dit leningdeel bestaat niet (meer).")
    if any((p.extra_repaid_cents or 0) > p.repaid_cents for p in body.parts):
        raise ApiError(422, "invalid", "Extra afgelost kan niet meer zijn dan wat er in totaal is afgelost.")
    if len({p.part_id for p in body.parts}) != len(body.parts):
        raise ApiError(422, "invalid", "Elk leningdeel mag maar één keer voorkomen.")
    conn.execute("DELETE FROM mortgage_years WHERE year = ?", (year,))
    for p in body.parts:
        db.insert(conn, "mortgage_years", {"part_id": p.part_id, "year": year,
                                           "debt_end_cents": p.debt_end_cents,
                                           "interest_cents": p.interest_cents,
                                           "repaid_cents": p.repaid_cents,
                                           "extra_repaid_cents": p.extra_repaid_cents or None,
                                           "principal_cents": p.principal_cents})
    return _out(conn)


@router.delete("/mortgage/years/{year}")
def delete_year(year: int, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    if not conn.execute("DELETE FROM mortgage_years WHERE year = ?", (year,)).rowcount:
        raise not_found("Deze jaaropgave bestaat niet (meer).")
    return _out(conn)


@router.post("/mortgage/home-values")
def add_home_value(body: HomeValueBody, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    db.insert(conn, "home_values", {"date": iso_date(body.date), "value_cents": body.value_cents, "kind": body.kind})
    return _out(conn)


@router.delete("/mortgage/home-values/{value_id}")
def delete_home_value(value_id: int, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    if not conn.execute("DELETE FROM home_values WHERE id = ?", (value_id,)).rowcount:
        raise not_found("Deze waarde bestaat niet (meer).")
    return _out(conn)
