"""History of one Vermogen item over time (drill-down from Vermogen).

Every series uses the same value functions as GET /networth (services/networth.py), so the last
point of a series is the number on the Vermogen screen:
- Checking / savings: the imported `balance_after_cents` per day (the balance column of the
  bank file), carried forward between days. An account with only a manual balance: the manual
  balance as a fixed point moved by transfers booked on other accounts (`estimated` = true,
  `known` lists the real data points).
- Credit card: minus the open amount on each day.
- Investment account with holdings: quantity x price per fund on each day (the last known price
  carried forward: fetched, broker export, else the last trade price) plus estimated cash;
  `invested_cents` = deposits (broker statement or bank transfers), else net bought + costs.
- Investment account without holdings: the latest manual value plus the money moved in since.
- Fund (ISIN, over all accounts): quantity x price; `invested_cents` = the purchase value of
  what is held (average cost incl. costs). A fund sold completely ends at the sale, at 0.
- All investments: per day the sum of the investment accounts (value and invested).
- Home: overwaarde (home value - estimated mortgage debt), with `home_cents` and `debt_cents`.
- Pension / debt / other / possession: the value on each day (debt as a positive restschuld).

Points: from the first known value (or the start of the range), daily up to ~4 months, weekly
up to 3 years, month ends beyond; the last point is today (for a sold fund: the sale day).
"""

from __future__ import annotations

import bisect
import calendar
import sqlite3
from datetime import date, timedelta
from typing import Callable

from .. import db
from . import assets as assets_mod, investments, ledger as ledger_mod, mortgage, networth

RANGES = {"1m": 31, "3m": 92, "1j": 366, "5j": 5 * 365 + 2, "all": None}
LAST = "9999-12-31"          # the last point uses everything known, like the account list


def _month_end(d: date) -> date:
    return date(d.year, d.month, calendar.monthrange(d.year, d.month)[1])


def grid(first: str, end: date, rng: str) -> tuple[str, list[str]]:
    """(step, days) from max(first, end - range) to end (inclusive)."""
    start = date.fromisoformat(first)
    span_days = RANGES[rng]
    if span_days is not None:
        start = max(start, end - timedelta(days=span_days))
    if start > end:
        start = end
    span = (end - start).days
    days: list[date] = []
    if span <= 120:
        step = "day"
        days = [start + timedelta(days=i) for i in range(span + 1)]
    elif span <= 3 * 366:
        step = "week"
        d = end
        while d > start:
            days.append(d)
            d -= timedelta(days=7)
        days.append(start)
        days.reverse()
    else:
        step = "month"
        d = _month_end(start)
        days.append(start)
        while d < end:
            if d > start:
                days.append(d)
            d = _month_end(d + timedelta(days=1))
        days.append(end)
    out = sorted({x.isoformat() for x in days})
    return step, out


def _series(first: str | None, end: date, rng: str, value_at: Callable[[str], int | None],
            invested_at: Callable[[str], int | None] | None = None,
            extra: Callable[[str], dict] | None = None, last_all: bool = True) -> dict:
    """Sample the value functions on the grid. With `last_all` the last point is evaluated with
    everything known (also dated after today), like the account list on Vermogen."""
    if not first:
        return {"step": None, "points": []}
    step, days = grid(first, end, rng)
    pts = []
    for i, d in enumerate(days):
        q = LAST if last_all and i == len(days) - 1 else d
        v = value_at(q)
        if v is None:
            continue
        p = {"date": d, "value_cents": int(v)}
        if invested_at is not None:
            p["invested_cents"] = int(invested_at(q) or 0)
        if extra is not None:
            p.update(extra(q))
        pts.append(p)
    return {"step": step, "points": pts}


def _ctx(conn: sqlite3.Connection):
    return ledger_mod.get(conn)


# ---------------------------------------------------------------- account lines

def _account_lines(conn: sqlite3.Connection, a: dict, lg) -> dict:
    """value_at / invested_at / first / known for one account (same rules as networth)."""
    kind = a["type"]
    if kind in ("checking", "savings"):
        points = networth._balance_points(conn, a["id"])
        estimated = False
        known = points
        if not points and a["manual_balance_cents"] is not None:
            anchor_day = a["manual_balance_date"] or lg.today.isoformat()
            points = networth._anchored_points(conn, a["id"], a["manual_balance_cents"], anchor_day)
            estimated = True
            known = [(anchor_day, a["manual_balance_cents"])]
        tl = networth._Timeline(points)
        return {"value_at": tl.value_at, "invested_at": None, "first": points[0][0] if points else None,
                "estimated": estimated, "known": known}
    if kind == "credit":
        state = lg.credit.get(a["id"], {"events": []})
        tl = networth._Timeline(state["events"])

        def credit_at(day: str) -> int | None:
            v = tl.value_at(day)
            return None if v is None else -max(0, v)
        return {"value_at": credit_at, "invested_at": None,
                "first": state["events"][0][0] if state["events"] else None, "estimated": False, "known": []}
    if kind == "investment" and investments.has_holdings(conn, a["id"]):
        value_at, first_trade = investments.value_timeline(conn, a["id"])
        deposits = investments._deposits(conn, a["id"])
        dep_days = [d for d, _ in deposits]
        trades = db.rows(conn, "SELECT date, value_eur_cents, fees_cents FROM trades WHERE account_id = ? "
                               "ORDER BY date, id", (a["id"],))
        fees = db.rows(conn, "SELECT date, amount_cents FROM cash_events WHERE account_id = ? AND kind = 'fee' "
                             "ORDER BY date, id", (a["id"],))

        def invested_at(day: str) -> int:
            if deposits:
                i = bisect.bisect_right(dep_days, day)
                return deposits[i - 1][1] if i else 0
            # same as holdings(): net bought (with trade costs) + separate costs
            return (sum(-t["value_eur_cents"] + t["fees_cents"] for t in trades if t["date"] <= day)
                    - sum(f["amount_cents"] for f in fees if f["date"] <= day))
        first = min([d for d in (first_trade, dep_days[0] if dep_days else None) if d], default=None)
        return {"value_at": value_at, "invested_at": invested_at, "first": first,
                "estimated": False, "known": []}
    if kind == "investment":
        inv = networth._investment(conn, a)
        firsts = inv["invested"].days[:1] + [v["date"] for v in inv["values"][:1]]
        return {"value_at": inv["value_at"], "invested_at": inv["invested"].value_at,
                "first": min(firsts) if firsts else None, "estimated": True,
                "known": [(v["date"], v["value_cents"]) for v in inv["values"]]}
    return {"value_at": lambda day: None, "invested_at": None, "first": None, "estimated": False, "known": []}


def account(conn: sqlite3.Connection, account_id: int, rng: str) -> dict | None:
    a = db.row(conn, "SELECT * FROM accounts WHERE id = ?", (account_id,))
    if not a:
        return None
    lg = _ctx(conn)
    ln = _account_lines(conn, a, lg)
    out = _series(ln["first"], lg.today, rng, ln["value_at"], ln["invested_at"])
    out.update({"kind": "account", "id": a["id"], "name": a["name"], "type": a["type"], "range": rng,
                "first_date": ln["first"], "estimated": ln["estimated"],
                "known": [{"date": d, "value_cents": v} for d, v in ln["known"]][-400:]})
    return out


def _investment_accounts(conn: sqlite3.Connection) -> list[dict]:
    return db.rows(conn, "SELECT * FROM accounts WHERE type = 'investment' AND hidden = 0 ORDER BY sort, id")


def all_investments(conn: sqlite3.Connection, rng: str) -> dict:
    """All visible investment accounts together, plus the accounts and funds held."""
    lg = _ctx(conn)
    accs = _investment_accounts(conn)
    lines = [_account_lines(conn, a, lg) for a in accs]
    firsts = [ln["first"] for ln in lines if ln["first"]]

    def value_at(day: str) -> int | None:
        vals = [ln["value_at"](day) for ln in lines]
        return None if all(v is None for v in vals) else sum(v or 0 for v in vals)

    def invested_at(day: str) -> int:
        return sum((ln["invested_at"](day) or 0) if ln["invested_at"] else 0 for ln in lines)

    out = _series(min(firsts) if firsts else None, lg.today, rng, value_at, invested_at)
    nw = {x["id"]: x for x in networth.get(conn)["accounts"]}
    out.update({"kind": "investments", "range": rng, "first_date": min(firsts) if firsts else None,
                "estimated": False, "known": [],
                "accounts": [{"id": a["id"], "name": a["name"],
                              "value_cents": nw.get(a["id"], {}).get("balance_cents"),
                              "invested_cents": nw.get(a["id"], {}).get("invested_cents"),
                              "result_cents": nw.get(a["id"], {}).get("result_cents")} for a in accs],
                "funds": funds(conn, [a["id"] for a in accs], lg.today.isoformat())})
    return out


def funds(conn: sqlite3.Connection, account_ids: list[int], today: str) -> list[dict]:
    """Funds over the given accounts, merged per ISIN (held first, by value)."""
    merged: dict[str, dict] = {}
    for aid in account_ids:
        if not investments.has_holdings(conn, aid):
            continue
        for h in investments.holdings(conn, aid, today)["holdings"]:
            m = merged.setdefault(h["isin"], {"isin": h["isin"], "name": h["name"], "quantity": 0.0,
                                              "value_cents": 0, "cost_cents": 0, "result_cents": 0,
                                              "symbol": h.get("symbol"), "asset_class": h.get("asset_class"),
                                              "price_cents": h.get("price_cents"), "price_date": h.get("price_date"),
                                              "dividends_cents": 0, "fees_cents": 0, "accounts": []})
            m["quantity"] = round(m["quantity"] + h["quantity"], 6)
            m["value_cents"] += h["value_cents"]
            m["cost_cents"] += h["cost_cents"]
            m["result_cents"] += h["result_cents"]
            m["dividends_cents"] += h.get("dividends_cents") or 0
            m["fees_cents"] += h.get("fees_cents") or 0
            m["accounts"].append(aid)
    return sorted(merged.values(), key=lambda f: (-(f["quantity"] > 0), -f["value_cents"]))


# ---------------------------------------------------------------- one fund

def security(conn: sqlite3.Connection, isin: str, rng: str) -> dict | None:
    sec = db.row(conn, "SELECT * FROM securities WHERE isin = ?", (isin,))
    if not sec:
        return None
    trades = db.rows(conn, """SELECT t.* FROM trades t JOIN accounts a ON a.id = t.account_id
                              WHERE t.isin = ? AND a.hidden = 0 ORDER BY t.date, t.time, t.id""", (isin,))
    if not trades:
        return None
    lg = _ctx(conn)
    book = investments._price_book(conn, [isin])
    days = [t["date"] for t in trades]

    def state(day: str) -> dict:
        s = investments._replay(trades[:bisect.bisect_right(days, day)]).get(isin)
        return s or {"quantity": 0.0, "cost": 0}

    def value_at(day: str) -> int | None:
        s = state(day)
        if s["quantity"] <= 1e-9:
            return 0
        price, _, _ = book.at(isin, day)
        return int(round(s["quantity"] * (price or 0) * 100))

    held = state(LAST)["quantity"] > 1e-9
    end = lg.today if held else min(lg.today, date.fromisoformat(days[-1]))
    def price_at(day: str) -> dict:
        price, _, _ = book.at(isin, day)
        return {"price_cents": int(round(price * 100)) if price is not None else None}

    out = _series(days[0], end, rng, value_at, lambda day: state(day)["cost"], extra=price_at, last_all=held)
    names = {a["id"]: a["name"] for a in db.rows(conn, "SELECT id, name FROM accounts")}
    merged = funds(conn, sorted({t["account_id"] for t in trades}), lg.today.isoformat())
    fund = next((f for f in merged if f["isin"] == isin), None)
    out.update({"kind": "security", "isin": isin, "name": sec["name"], "range": rng, "first_date": days[0],
                "estimated": False, "known": [], "sold": not held,
                "quantity": round(state(LAST)["quantity"], 6), "fund": fund,
                "trades": [{"id": t["id"], "date": t["date"], "account_id": t["account_id"],
                            "account_name": names.get(t["account_id"]), "quantity": t["quantity"],
                            "price": t["price"], "currency": t["currency"],
                            "value_eur_cents": t["value_eur_cents"], "fees_cents": t["fees_cents"],
                            "manual": bool(t["manual"])} for t in reversed(trades)]})
    return out


# ---------------------------------------------------------------- home and other items

def home(conn: sqlite3.Connection, rng: str) -> dict | None:
    if not mortgage.parts(conn) and not db.value(conn, "SELECT 1 FROM home_values LIMIT 1"):
        return None
    lg = _ctx(conn)
    est = mortgage.Estimator(conn, lg)
    firsts = [h["date"] for h in est.homes[:1]] + ([f"{min(est.st)}-01-01"] if est.st else [])
    first = min(firsts) if firsts else None

    def value_at(day: str) -> int | None:
        h, d = est.home(day), est.debt(day)
        if h is None and d is None:
            return None
        return (h - (d or 0)) if h is not None else -(d or 0)

    def extra(day: str) -> dict:
        return {"home_cents": est.home(day), "debt_cents": est.debt(day)}

    q = lg.today.isoformat()
    out = _series(first, lg.today, rng, lambda day: value_at(min(day, q)), extra=lambda day: extra(min(day, q)),
                  last_all=False)
    out.update({"kind": "home", "range": rng, "first_date": first, "estimated": bool(est.st),
                "known": [{"date": h["date"], "value_cents": h["value_cents"]} for h in est.homes]})
    return out


def asset(conn: sqlite3.Connection, asset_id: int, rng: str) -> dict | None:
    a = db.row(conn, "SELECT * FROM assets WHERE id = ?", (asset_id,))
    if not a:
        return None
    lg = _ctx(conn)
    it = assets_mod.Item(conn, a, lg)
    q = lg.today.isoformat()
    if it.plan is not None:
        first = it.plan.start
        end = lg.today if not it.plan.sale_date else min(lg.today, date.fromisoformat(it.plan.sale_date))
    else:
        first = it.ents[0]["date"] if it.ents else None
        end = lg.today
    out = _series(first, end, rng, lambda day: it.value(min(day, q)), last_all=False)
    out.update({"kind": "asset", "id": a["id"], "name": a["name"], "asset_kind": a["kind"], "range": rng,
                "first_date": first, "estimated": bool(it.events) or it.plan is not None,
                "known": [{"date": e["date"], "value_cents": e["value_cents"]} for e in it.ents]})
    return out

