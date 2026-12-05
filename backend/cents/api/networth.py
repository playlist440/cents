"""Net worth: GET /networth and the history of one item (drill-down from Vermogen)."""

from __future__ import annotations

import sqlite3
from typing import Literal

from fastapi import APIRouter, Depends

from ..errors import not_found
from ..services import cache, history, networth
from .deps import get_conn

router = APIRouter()

Range = Literal["1m", "3m", "1j", "5j", "all"]


@router.get("/networth")
def get_networth(conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    data = networth.get(conn)
    return {"total_cents": data["total_cents"],
            "accounts": [dict(a) for a in data["accounts"]],
            "series": [dict(s) for s in data["series"]],
            "home": dict(data["home"]) if data.get("home") else None,
            "assets": [dict(a) for a in data["assets"]],
            "pension_excluded_cents": data["pension_excluded_cents"]}


def _found(out: dict | None, message: str) -> dict:
    if out is None:
        raise not_found(message)
    return out


@router.get("/networth/accounts/{account_id}/history")
def account_history(account_id: int, range: Range = "1j", conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return _found(cache.memo(conn, f"history:account:{account_id}:{range}",
                             lambda: history.account(conn, account_id, range)),
                  "Deze rekening bestaat niet (meer).")


@router.get("/networth/investments/history")
def investments_history(range: Range = "1j", conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return cache.memo(conn, f"history:investments:{range}", lambda: history.all_investments(conn, range))


@router.get("/networth/securities/{isin}/history")
def security_history(isin: str, range: Range = "1j", conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    isin = isin.strip().upper()
    return _found(cache.memo(conn, f"history:security:{isin}:{range}", lambda: history.security(conn, isin, range)),
                  "Dit fonds staat niet (meer) in Cents.")


@router.get("/networth/home/history")
def home_history(range: Range = "1j", conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return _found(cache.memo(conn, f"history:home:{range}", lambda: history.home(conn, range)),
                  "Er is geen woning of hypotheek.")


@router.get("/networth/assets/{asset_id}/history")
def asset_history(asset_id: int, range: Range = "1j", conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return _found(cache.memo(conn, f"history:asset:{asset_id}:{range}", lambda: history.asset(conn, asset_id, range)),
                  "Dit onderdeel bestaat niet (meer).")
