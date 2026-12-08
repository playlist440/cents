"""Overview, trends, bakje and tag summaries (SPEC 9 "Overview", 10).

Totals are positive magnitudes (`fixed_cents` = money spent on fixed costs, `saved_cents` =
money put aside); single items (`upcoming[].amount_cents`, transactions) keep the sign of the
payment. Group rules live in `ledger.py`.
"""

from __future__ import annotations

import sqlite3
import statistics
from datetime import date, timedelta

from .. import db
from . import cache, ledger as ledger_mod, networth, outlook, recurring, spread as spread_mod, txquery
from .imports import unsorted_merchant_count
from .ledger import DAILY, FIXED, INCOME, SAVING, Flows, Ledger
from .periods import Period, is_year_id, period_json, started_year_periods

HISTORY = 6


def _period_json(lg: Ledger, p: Period) -> dict:
    # `data_until`: "t/m" in the running month is the newest imported day, not today (L8, 1.29)
    return {**period_json(p, lg.start_day, now=lg.today, first=lg.first, last=lg.last),
            "data_until": min(p.last, lg.data_today).isoformat()}


def _mean(values: list[int]) -> int:
    return int(round(sum(values) / len(values))) if values else 0


def _normal(values: list[int]) -> int:
    """"Normaal" for a bakje everywhere (Overzicht, bakje, meldingen): the median of the
    previous complete months, so one holiday or one big purchase does not move it."""
    return int(round(statistics.median(values))) if values else 0


def category_value(f: Flows, category: dict) -> int:
    """What a bakje shows for a period: income in, saved, or spent."""
    if category["grp"] == INCOME:
        return f.income_by_cat.get(category["id"], 0)
    if category["grp"] == SAVING:
        return f.saved_by_cat.get(category["id"], 0)
    return f.spent.get(category["id"], 0)


def typical_cumulative(lg: Ledger, history: list[Period], days: int) -> list[int]:
    """Median cumulative daily spending per day index over `history` (shorter periods carry
    their last value); a median, so one unusual month does not move "normaal"."""
    if not history:
        return []
    series = [lg.typical_for(h).daily_cumulative() for h in history]
    out = []
    for i in range(days):
        out.append(int(round(statistics.median([s[min(i, len(s) - 1)] if s else 0 for s in series]))))
    return out


NON_MONTHLY = ("quarterly", "half-year", "yearly")


def spent_until(lg: Ledger, q: Period, days: int, by_tx: dict[int, dict], typical: bool = False) -> dict[int, int]:
    """Spending per bakje in the first `days` days of `q`, without quarterly/yearly bills (they
    are expected, not "more than normal"). `typical`: without one-offs (for "normaal")."""
    limit = (q.start + timedelta(days=days)).isoformat()
    out: dict[int, int] = {}
    for r in (lg.typical_for(q) if typical else lg.flows_for(q)).rows:
        grp, cid, value = r["bucket"]
        item = by_tx.get(r["id"])
        if item and item["frequency"] in NON_MONTHLY:
            continue
        if grp in (FIXED, DAILY) and r["date"] < limit:
            out[cid] = out.get(cid, 0) + value
    return out


def normal_until(lg: Ledger, history: list[Period], days: int, by_tx: dict[int, dict]) -> dict[int, int]:
    """The one "normaal tot nu toe" per bakje (woordenlijst 2026-12, H5): the median of what was
    spent in the first `days` days of each of the previous complete months. Shared by the chip
    in "Waar het heen ging" and the "meer dan normaal" melding."""
    before = [spent_until(lg, h, days, by_tx, typical=True) for h in history]
    cids = {cid for b in before for cid in b}
    return {cid: int(round(statistics.median([b.get(cid, 0) for b in before]))) for cid in cids} if before else {}


def days_seen(lg: Ledger, p: Period) -> int:
    """How many days of `p` the data covers (up to "data today")."""
    if lg.data_today < p.start:
        return 0
    return min(p.days_total, (lg.data_today - p.start).days + 1)


def upcoming_items(lg: Ledger, items: list[dict], p: Period) -> list[tuple[dict, date]]:
    """Expected payments of recurring items in the rest of a current (or future) period."""
    if p.end <= lg.current().start:
        return []
    out = []
    for item in items:
        for day in recurring.occurrences(item, p.start, p.end):
            out.append((item, day))
    return out


def build_overview(conn: sqlite3.Connection, lg: Ledger, p: Period) -> dict:
    from . import insights   # insights uses this module's helpers

    f = lg.flows_for(p)
    current = lg.current()
    is_current = p.id == current.id
    is_future = p.start > current.start
    history = lg.complete_before(p, HISTORY)
    items = recurring.items(conn)
    group = lambda item: lg.categories.get(item["category_id"] or -1, {}).get("grp")  # noqa: E731

    upcoming = upcoming_items(lg, items, p)
    # extra inkomen (vakantiegeld, bonus) only counts once it has landed
    income_up = [(i, d) for i, d in upcoming if i["direction"] == "in" and not recurring.is_extra_income(lg, i)
                 and (group(i) == INCOME or lg.categories.get(i["category_id"] or -1, {}).get("key") == "unsorted")]
    if is_current:
        # the one "still to come" (outlook.due_until_payday): until payday, as the hero and its
        # popup; a payment whose date passed without showing up is outlook.overdue_fixed
        due = outlook.due_until_payday(conn, lg, items)
        fixed_overdue = due["overdue_cents"]
        # the month tiles ("nog") count the rest of this month, never past its end (audit M1):
        # Binnenkort and the hero popup keep the horizon until payday
        rest = outlook.due_until_payday(conn, lg, items, end=p.end)
        fixed_upcoming, saving_upcoming = rest["fixed_cents"], max(0, rest["saving_cents"])
        upcoming_rows = ([{**x, "overdue": True} for x in due["overdue"]]
                         + [{**x, "overdue": False} for x in due["fixed"]])
    else:
        # a future month: everything expected in it
        fixed_up = [(i, d) for i, d in upcoming if i["direction"] == "out" and group(i) == FIXED]
        saving_up = [(i, d) for i, d in upcoming if i["direction"] == "out" and group(i) == SAVING]
        fixed_upcoming = -sum(i["amount_cents"] for i, _ in fixed_up)
        fixed_overdue = 0
        saving_upcoming = -sum(i["amount_cents"] for i, _ in saving_up)
        upcoming_rows = [{"key": i["key"], "name": i["name"], "date": d.isoformat(), "cents": -i["amount_cents"],
                          "category_id": i["category_id"], "overdue": False}
                         for i, d in sorted(fixed_up + saving_up, key=lambda x: (x[1], x[0]["name"]))]
    main_salary = outlook.salary_item(lg, items)
    salary_dates = sorted(d for i, d in income_up if main_salary and i["key"] == main_salary["key"])

    live_income_items = [i for i in items if i["direction"] == "in" and i["status"] != "ended"
                         and group(i) == INCOME]
    if is_current or is_future:
        if live_income_items:
            expected_income = f.income + sum(i["amount_cents"] for i, _ in income_up)
        elif history:
            expected_income = max(f.income, _mean([lg.typical_for(h).income for h in history[:3]]))
        else:
            expected_income = f.income
    else:
        expected_income = f.income

    left = per_day = None
    if is_current and len(history) >= 2:
        left = (max(f.income, expected_income) - f.fixed - fixed_upcoming - f.aside
                - saving_upcoming - f.daily - f.bought)
        days_left = max(1, (p.end - lg.today).days)
        per_day = int(left / days_left)

    seen = days_seen(lg, p)
    pace = None
    if not is_future and (f.rows or history):
        pace = {"days": [(p.start + timedelta(days=i)).isoformat() for i in range(p.days_total)],
                # tempo leaves one-offs out (1.27): a car bought is no faster spending
                "actual": lg.typical_for(p).daily_cumulative(seen),
                "typical": typical_cumulative(lg, history, p.days_total),
                # a past month: Over of tekort day by day, ending at result_cents (the hero)
                "result": None if is_current else f.result_cumulative(seen)}

    cats = []
    so_far = normal_until(lg, history, seen, recurring.by_transaction(conn)) if is_current else {}
    for cid, cat in lg.categories.items():
        if cat["grp"] not in (FIXED, DAILY) and cat["key"] not in ("unsorted", "creditcard"):
            continue
        spent = f.spent.get(cid, 0)
        avg = _normal([lg.typical_for(h).spent.get(cid, 0) for h in history])
        count = f.counts.get(cid, 0)
        if spent or avg or count:
            cats.append({"category_id": cid, "spent_cents": spent, "avg_cents": avg, "count": count,
                         # the running month: normal up to the same day (None for other months)
                         "normal_so_far_cents": so_far.get(cid, 0) if is_current else None,
                         "repaid_cents": repaid_in(f, cid),
                         # this period's parts of spread costs and waardeverlies ("deel van …")
                         "parts_cents": sum(r["bucket"][2] for r in f.rows if r.get("part") and r["bucket"][1] == cid)})
    cats.sort(key=lambda c: (-c["spent_cents"], -c["avg_cents"], c["category_id"]))

    unsorted_rows = db.row(conn, """
        SELECT COUNT(*) AS n, COALESCE(SUM(t.amount_cents), 0) AS cents FROM transactions t
        JOIN categories c ON c.id = t.category_id WHERE c.key = 'unsorted' AND t.kind = 'normal'""")
    checking = networth.balance_of_type(conn, "checking")
    expected_end = None
    if is_current and pace and pace["typical"]:
        idx = max(0, len(pace["actual"]) - 1)
        typical_rest = pace["typical"][-1] - (pace["typical"][idx] if pace["actual"] else 0)
        expected_end = ((checking or 0) + max(0, expected_income - f.income) - fixed_upcoming
                        - saving_upcoming - max(0, typical_rest))

    ov = {
        "period": _period_json(lg, p),
        "income_cents": f.income,
        "unsorted_income_cents": f.unsorted_income,     # part of income: not sorted yet (M12)
        "expected_income_cents": expected_income,
        "fixed_cents": f.fixed,
        "fixed_upcoming_cents": fixed_upcoming,
        "fixed_overdue_cents": fixed_overdue,
        "salary_expected": salary_dates[0].isoformat() if salary_dates and is_current else None,
        "daily_cents": f.daily,
        "irregular_cents": irregular_in(lg, f),
        "saved_cents": f.saved,
        "invested_cents": f.invested,
        "repaid_cents": f.repaid,
        "built_cents": f.built,
        "unlinked_cents": f.unlinked,
        # without a savings account Gespaard is bakje Sparen: an estimate (natelling M2)
        "saving_source": (f.saving or {}).get("source") or saving_source(conn),
        # Eenmalig (1.27): part of this month, not of any average ("waarvan eenmalig")
        "once": once_json(f),
        # a possession bought from the checking account: no spending, but the money is gone (M3 1.30)
        "bought_cents": f.bought,
        "saving_upcoming_cents": saving_upcoming,
        "left_cents": left,
        "per_day_left_cents": per_day,
        "net_cents": f.net,
        "result_cents": f.income - f.fixed - f.daily,
        "pace": pace,
        "categories": cats,
        "income": sorted(({"category_id": c, "cents": v} for c, v in f.income_by_cat.items()),
                         key=lambda x: -x["cents"]),
        "upcoming": [{"key": x["key"], "name": x["name"], "date": x["date"], "amount_cents": -x["cents"],
                      "category_id": x["category_id"], "overdue": x["overdue"]} for x in upcoming_rows],
        "insights": [],
        "unsorted": {"merchants": unsorted_merchant_count(conn), "transactions": unsorted_rows["n"],
                     "cents": unsorted_rows["cents"]},
        "balance": {"checking_cents": checking or 0, "expected_end_cents": expected_end},
    }
    now = outlook.compute(conn, lg) if is_current else {}
    ov["free"] = now.get("free")
    ov["tempo"] = now.get("tempo")
    ov["buffer"] = now.get("buffer")
    ov["checking_warning"] = now.get("checking_warning")
    ov["health"] = now.get("health")
    ov["insights"] = insights.compute(conn, lg, p, ov, overview=True)
    return ov


# ---------------------------------------------------------------------------- year

def _spending_cats(lg: Ledger) -> list[int]:
    return [cid for cid, cat in lg.categories.items()
            if cat["grp"] in (FIXED, DAILY) or cat["key"] in ("unsorted", "creditcard")]


def saving_source(conn: sqlite3.Connection) -> str:
    """"accounts" with a savings account in Cents, else "bakjes" (services/saving.py)."""
    found = db.value(conn, "SELECT 1 FROM accounts WHERE type = 'savings' AND hidden = 0 "
                           "AND role IN ('pots', 'fixed') LIMIT 1")
    return "accounts" if found else "bakjes"


def once_json(f) -> dict:
    """"waarvan eenmalig" for a month (Flows) or a year (_sum_flows dict)."""
    g = (lambda k: f[k]) if isinstance(f, dict) else (lambda k: getattr(f, k))
    return {"spent_cents": g("once"), "fixed_cents": g("once_fixed"), "daily_cents": g("once") - g("once_fixed"),
            "built_cents": g("once_built"), "income_cents": g("once_income")}


def _sum_flows(flows: list[Flows]) -> dict:
    out = {"income": 0, "fixed": 0, "daily": 0, "saved": 0, "invested": 0, "unlinked": 0, "repaid": 0,
           "unsorted_income": 0, "aside": 0, "bought": 0, "once": 0, "once_fixed": 0, "once_built": 0, "once_income": 0,
           "spent": {}, "counts": {}, "income_by_cat": {}}
    for f in flows:
        for k in ("income", "fixed", "daily", "saved", "invested", "unlinked", "repaid", "unsorted_income",
                  "aside", "bought", "once", "once_fixed", "once_built", "once_income"):
            out[k] += getattr(f, k)
        for name, src in (("spent", f.spent), ("counts", f.counts), ("income_by_cat", f.income_by_cat)):
            for cid, v in src.items():
                out[name][cid] = out[name].get(cid, 0) + v
    out["net"] = out["income"] - out["fixed"] - out["daily"] - out["aside"] - out["bought"]   # HOOG-1, M3
    out["result"] = out["income"] - out["fixed"] - out["daily"]
    out["built"] = out["saved"] + out["invested"] + out["repaid"]
    return out


def year_period_json(lg: Ledger, year: int, plist: list[Period]) -> dict:
    """The `Period` object for a year: from the first period of the year up to today (year to
    date, `ytd`) or the end of its last period (a past year)."""
    now = lg.today
    current = lg.current()
    ytd = any(p.id == current.id for p in plist)
    first, last = plist[0], plist[-1]
    span_end = now if ytd else last.last
    days_total = (last.end - first.start).days
    prev_last = started_year_periods(year - 1, lg.start_day, now)
    has_prev = bool(prev_last) and lg.first is not None and prev_last[-1].end > lg.first
    has_next = bool(started_year_periods(year + 1, lg.start_day, now))
    return {
        "id": str(year),
        "kind": "year",
        "label": f"{year} tot nu" if ytd else str(year),
        "year": year,
        "from": first.start.isoformat(),
        "to": span_end.isoformat(),
        "is_current": ytd,
        "ytd": ytd,
        "months": len(plist),
        "first_period": first.id,
        "last_period": last.id,
        "day_index": min(days_total, (span_end - first.start).days + 1),
        "days_total": days_total,
        "prev": str(year - 1) if has_prev else None,
        "next": str(year + 1) if has_next else None,
    }


def build_year_overview(conn: sqlite3.Connection, lg: Ledger, year: int) -> dict:
    """GET /overview?period=YYYY: the started periods of a year added up (SPEC 9 "Jaar")."""
    plist = started_year_periods(year, lg.start_day, lg.today)
    if not plist:
        raise ValueError("year has not started")
    flows = [lg.flows_for(p) for p in plist]
    tot = _sum_flows(flows)
    current = lg.current()
    # "Normaal" for a year: the same months one year earlier, when the data covers all of them.
    prev_ids = [lg.shift(p, -12) for p in plist]
    covered = all(lg.has_data(q.id) and q.start < current.start for q in prev_ids)
    prev_tot = _sum_flows([lg.flows_for(q) for q in prev_ids]) if covered else None

    # Per month over the complete months the data covers (a year whose imports start in June is
    # not averaged over twelve; the running month, half spent and often before payday, would pull
    # every average down, audit 2026-12 M5). Only the running month known: that one.
    typ = [lg.typical_for(p) for p in plist]      # averages leave one-offs out (1.27)
    done = [t for p, t in zip(plist, typ) if lg.has_data(p.id) and p.id != current.id]
    if not done:
        done = [t for p, t in zip(plist, typ) if lg.has_data(p.id)] or typ
    n = len(done)
    avg_tot = _sum_flows(done)
    cats = []
    for cid in _spending_cats(lg):
        spent = tot["spent"].get(cid, 0)
        avg = prev_tot["spent"].get(cid, 0) if prev_tot else 0
        count = tot["counts"].get(cid, 0)
        if spent or avg or count:
            cats.append({"category_id": cid, "spent_cents": spent, "avg_cents": avg, "count": count,
                         "per_month_cents": int(round(avg_tot["spent"].get(cid, 0) / n))})
    cats.sort(key=lambda c: (-c["spent_cents"], -c["avg_cents"], c["category_id"]))

    months = [{"period": p.id, "label": p.label, "income_cents": f.income, "fixed_cents": f.fixed,
               "daily_cents": f.daily, "saved_cents": f.saved, "invested_cents": f.invested,
               "repaid_cents": f.repaid, "built_cents": f.built,
               "net_cents": f.net, "result_cents": f.income - f.fixed - f.daily, "partial": p.id == current.id,
               "once_cents": f.once, "once_fixed_cents": f.once_fixed, "once_built_cents": f.once_built, "bought_cents": f.bought}
              for p, f in zip(plist, flows)]
    unsorted_rows = db.row(conn, """
        SELECT COUNT(*) AS n, COALESCE(SUM(t.amount_cents), 0) AS cents FROM transactions t
        JOIN categories c ON c.id = t.category_id WHERE c.key = 'unsorted' AND t.kind = 'normal'""")
    checking = networth.balance_of_type(conn, "checking")
    return {
        "period": year_period_json(lg, year, plist),
        "income_cents": tot["income"],
        "unsorted_income_cents": tot["unsorted_income"],
        "expected_income_cents": tot["income"],
        "fixed_cents": tot["fixed"],
        "fixed_upcoming_cents": 0,
        "fixed_overdue_cents": 0,
        "salary_expected": None,
        "daily_cents": tot["daily"],
        "irregular_cents": sum(irregular_in(lg, f) for f in flows),
        "saved_cents": tot["saved"],
        "invested_cents": tot["invested"],
        "repaid_cents": tot["repaid"],
        "built_cents": tot["built"],
        "unlinked_cents": tot["unlinked"],
        "saving_source": saving_source(conn),
        "once": once_json(tot),
        "bought_cents": tot["bought"],
        "saving_upcoming_cents": 0,
        "left_cents": None,
        "per_day_left_cents": None,
        "net_cents": tot["net"],
        "result_cents": tot["result"],
        "per_month": {"income_cents": int(round(avg_tot["income"] / n)),
                      "fixed_cents": int(round(avg_tot["fixed"] / n)),
                      "daily_cents": int(round(avg_tot["daily"] / n)),
                      "saved_cents": int(round(avg_tot["saved"] / n)),
                      "invested_cents": int(round(avg_tot["invested"] / n)),
                      "repaid_cents": int(round(avg_tot["repaid"] / n)),
                      "built_cents": int(round(avg_tot["built"] / n)),
                      "net_cents": int(round(avg_tot["net"] / n)),
                      "result_cents": int(round(avg_tot["result"] / n)),
                      "months": n},
        "previous_year": ({"income_cents": prev_tot["income"], "fixed_cents": prev_tot["fixed"],
                           "daily_cents": prev_tot["daily"], "saved_cents": prev_tot["saved"],
                           "invested_cents": prev_tot["invested"], "repaid_cents": prev_tot["repaid"],
                           "built_cents": prev_tot["built"], "net_cents": prev_tot["net"], "from": prev_ids[0].start.isoformat(),
                           "to": prev_ids[-1].last.isoformat()} if prev_tot else None),
        "months": months,
        "pace": None,
        "categories": cats,
        "income": sorted(({"category_id": c, "cents": v} for c, v in tot["income_by_cat"].items()),
                         key=lambda x: -x["cents"]),
        "upcoming": [],
        "insights": [],
        "unsorted": {"merchants": unsorted_merchant_count(conn), "transactions": unsorted_rows["n"],
                     "cents": unsorted_rows["cents"]},
        "balance": {"checking_cents": checking or 0, "expected_end_cents": None},
        "free": None,
        "tempo": None,
        "buffer": None,
        "checking_warning": None,
        "health": None,
    }


IRREGULAR = ("vakantie", "kleding", "cadeaus", "huis-tuin")


def irregular_in(lg: Ledger, f: Flows) -> int:
    """The part of Dagelijks that comes a few times a year (vakantie, kleding, cadeaus, huis &
    tuin): shown apart so a holiday month does not read as overspending on groceries."""
    return sum(max(0, f.spent.get(lg.cat_ids[k], 0)) for k in IRREGULAR if k in lg.cat_ids)


def repaid_in(f, cid: int) -> int:
    """The mortgage/debt repayment in a bakje this period: part of its spending, shown as
    "waarvan aflossing"."""
    return sum(r.get("repaid") or 0 for r in f.rows if r["bucket"][1] == cid)


def overview(conn: sqlite3.Connection, period_id: str | None) -> dict:
    """GET /overview (cached per database state). `period_id` may be a year ("2026")."""
    lg = ledger_mod.get(conn)
    if is_year_id(period_id):
        year = int(period_id)
        return cache.memo(conn, f"overview:{year}", lambda: build_year_overview(conn, lg, year))
    p = lg.period(period_id) if period_id else lg.current()
    return cache.memo(conn, f"overview:{p.id}", lambda: build_overview(conn, lg, p))


# ---------------------------------------------------------------------------- trends

MERCHANT_MONTHS = 12


def trends(conn: sqlite3.Connection, n: int = 12) -> dict:
    lg = ledger_mod.get(conn)

    def compute() -> dict:
        current = lg.current()
        plist = [lg.shift(current, -i) for i in reversed(range(n))]
        plist = [p for p in plist if lg.first is not None and p.end > lg.first]
        flows = [lg.flows_for(p) for p in plist]
        complete = {q.id for q in lg.complete_before(current, 10000)}
        out_periods = [{"period": p.id, "label": p.label, "income_cents": f.income,
                        "fixed_cents": f.fixed, "daily_cents": f.daily, "saved_cents": f.saved,
                        "invested_cents": f.invested, "repaid_cents": f.repaid, "built_cents": f.built,
                        "net_cents": f.net,
                        "result_cents": f.income - f.fixed - f.daily, "partial": p.id not in complete,
                        "once_cents": f.once, "once_fixed_cents": f.once_fixed, "once_built_cents": f.once_built, "bought_cents": f.bought}
                       for p, f in zip(plist, flows)]
        typical = [lg.typical_for(p) for p in plist]
        categories = []
        for cid, cat in lg.categories.items():
            if cat["grp"] not in (FIXED, DAILY) and cat["key"] not in ("unsorted", "creditcard"):
                continue
            cents = [f.spent.get(cid, 0) for f in flows]
            if any(cents):
                # the one-offs in it (Eenmalig): averages per bakje leave them out (natelling M1 1.30)
                once = [c - t.spent.get(cid, 0) for c, t in zip(cents, typical)]
                categories.append({"category_id": cid, "cents": cents, "once_cents": once})
        categories.sort(key=lambda c: -sum(c["cents"]))
        merchants: dict[str, dict] = {}
        for f in flows[-MERCHANT_MONTHS:]:          # "top winkels" is always about one year
            for r in f.rows:
                grp, cid, value = r["bucket"]
                if grp not in (FIXED, DAILY) or not r["merchant_key"]:
                    continue
                m = merchants.setdefault(r["merchant_key"], {
                    "merchant_key": r["merchant_key"], "merchant_name": r["merchant_name"],
                    "category_id": cid, "cents": 0, "count": 0})
                m["cents"] += value       # what was paid to them
                m["count"] += 1
                m["merchant_name"], m["category_id"] = r["merchant_name"] or m["merchant_name"], cid
        top = sorted(merchants.values(), key=lambda m: -m["cents"])[:10]
        return {"periods": out_periods, "categories": categories, "top_merchants": top,
                "top_merchants_months": min(len(flows), MERCHANT_MONTHS)}
    return cache.memo(conn, f"trends:{n}", compute)


# ---------------------------------------------------------------------------- bakje / tag

def category_summary(conn: sqlite3.Connection, category: dict, period_id: str | None) -> dict:
    lg = ledger_mod.get(conn)
    p = lg.period(period_id) if period_id else lg.current()
    f = lg.flows_for(p)
    cid = category["id"]
    history = lg.complete_before(p, HISTORY)
    series = []
    for i in reversed(range(12)):
        q = lg.shift(p, -i)
        series.append({"period": q.id, "cents": category_value(lg.flows_for(q), category)})

    merchants: dict[str, dict] = {}
    for r in f.rows:
        if r["bucket"][1] != cid:
            continue
        key = r["merchant_key"] or (f"asset:{r['part']['asset_id']}" if r.get("part") else "")
        m = merchants.setdefault(key, {"merchant_key": key or None,
                                       "merchant_name": r["merchant_name"], "cents": 0, "count": 0})
        m["cents"] += r["bucket"][2]      # what was paid to them
        m["count"] += 1
    # spread payments and possessions show as this month's part, not with their full amount
    parts = [spread_mod.part_json(r) for r in f.rows if r.get("part") and r["bucket"][1] == cid]
    skip = set(spread_mod.links(conn)) | {r["id"] for r in lg.rows if r.get("spread")}
    ids = {r["id"] for r in f.rows if r["bucket"][1] == cid and not r.get("part")}
    ids |= {r["id"] for r in txquery.period_rows(conn, p.start, p.end,
                                                 "t.category_id = ? AND a.hidden = 0 AND "
                                                 + txquery.CASHFLOW_WHERE,
                                                 (cid,))}
    ids -= skip
    # early income counts in the next period: list it there only, so the list adds up to the
    # total (audit 2026-12 M4)
    ids -= {i for i, pid in lg.early_income.items() if pid != p.id}
    tx_rows = []
    if ids:
        id_list = sorted(ids)
        tx_rows = db.rows(conn, f"SELECT * FROM transactions WHERE id IN ({db.placeholders(id_list)}) "
                                "ORDER BY date DESC, id DESC", id_list)
    return {
        "spent_cents": category_value(f, category),
        "repaid_cents": repaid_in(f, cid),
        "avg_cents": _normal([category_value(lg.typical_for(h), category) for h in history]),
        "count": len(tx_rows) + len(parts),
        "series": series,
        "parts": parts,
        "merchants": sorted(merchants.values(), key=lambda m: -m["cents"])[:10],
        "transactions": txquery.tx_list_json(conn, tx_rows),
        "period": _period_json(lg, p),
    }


def tag_summary(conn: sqlite3.Connection, tag_id: int) -> dict:
    lg = ledger_mod.get(conn)
    rows = db.rows(conn, """SELECT t.* FROM transactions t
                            JOIN transaction_tags tt ON tt.transaction_id = t.id
                            JOIN accounts a ON a.id = t.account_id
                            WHERE tt.tag_id = ? AND a.hidden = 0
                            ORDER BY t.date DESC, t.id DESC""", (tag_id,))
    by_cat: dict[int | None, int] = {}
    by_month: dict[str, int] = {}
    for r in rows:
        by_cat[r["category_id"]] = by_cat.get(r["category_id"], 0) - r["amount_cents"]
        pid = lg.period_of(date.fromisoformat(r["book_date"] or r["date"])).id     # as the ledger counts it
        by_month[pid] = by_month.get(pid, 0) - r["amount_cents"]
    return {
        "total_out_cents": sum(r["amount_cents"] for r in rows if r["amount_cents"] < 0),
        "total_in_cents": sum(r["amount_cents"] for r in rows if r["amount_cents"] > 0),
        "count": len(rows),
        "first_date": rows[-1]["date"] if rows else None,
        "last_date": rows[0]["date"] if rows else None,
        "by_category": sorted(({"category_id": c, "cents": v} for c, v in by_cat.items() if v),
                              key=lambda x: -x["cents"]),
        "by_month": [{"month": m, "cents": by_month[m]} for m in sorted(by_month)],
        "transactions": txquery.tx_list_json(conn, rows),
    }
