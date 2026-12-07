"""Mortgage projection (hypotheek vooruit, SPEC 7.2): what the loan parts do from today to their
end date, from the details per part (vorm, rente, rentevast tot, einddatum, hoofdsom) and the
debt the Estimator knows today.

- Payments are monthly in arrears ("per maand achteraf"): one payment for every month after the
  current one up to and including the month of the end date. Monthly rate = nominal rate / 12
  (Dutch practice; the lender's own aflossingsoverzicht is the reference).
- Annuity: A = D · i / (1 − (1+i)^−n); interest = D · i; repaid = A − interest. Linear: the
  same amount repaid every month. Interest only (aflossingsvrij): nothing repaid; the debt is
  still there at the end date.
- Renteherziening: from `fixed_until` (the first day of the new rate; the payment over that
  month is at the new rate) the part continues at the scenario rate (assumption, default MARKET_RATE) and an annuity is recalculated over the
  months left. Extra aflossen works the same way: lower debt, same end date, lower payment.
- Debt today: the Estimator (latest jaaropgave minus the repaid share of linked payments since).
  Without any jaaropgave for a part, the schedule from its start date and hoofdsom at today's
  rate stands in (an estimate: an earlier rate or extra aflossing is not known).
- LTV (loan to value): debt / latest home value, in the bands most lenders use for the risk
  surcharge (60, 70, 80, 90, 100 %). The distance to the next lower band is what an extra
  aflossing would need (with the same home value) and the month the regular payments get there.
- Tax (box 1, eigen woning), per calendar year: the interest of the deductible parts (not
  aflossingsvrij by default) minus eigenwoningforfait (WOZ of peildatum 1 January of the year
  before × the forfait rate), times the aftrektarief (default the highest; with a lower income
  it can be lower). When the forfait is higher than the interest, the Hillen deduction removes
  part of the difference. The months of this year already paid count at the first month's
  interest.
- Extra aflossen: the net return is the interest saved in the first year minus the tax effect it
  loses (that way the Hillen regime and a non-deductible part come out right). The default part
  is the one with the highest return after tax.
- All amounts are estimates for orientation, not advice; the UI says so once in its (i) text.
"""

from __future__ import annotations

import sqlite3
from datetime import date

from .. import db
from . import mortgage

KINDS = ("annuity", "linear", "interest_only")
MARKET_RATE = 4.3            # average 10-year fixed rate, NHG, late 2026 (assumption, editable)
FREE_REPAY_PCT = 10.0        # boetevrij extra aflossen per calendar year, % of the hoofdsom
BANDS = (0.6, 0.7, 0.8, 0.9, 1.0)
EXTRA_DEFAULT = 1_000_000    # illustration of an extra aflossing: 10.000 euro

SCENARIO_SETTING = "mortgage_scenario_rate"
TAX_SETTING = "mortgage_tax_rate"
FREE_SETTING = "mortgage_free_repay_pct"

# year -> (max aftrektarief %, eigenwoningforfait %, threshold for the high rate, Hillen %)
# Belastingdienst 2026, Belastingplan 2027. Later years use the last known one.
# PROVISIONAL: years whose figures are not law yet (Belastingplan 2027: Eerste Kamer votes on
# 15 December 2026); the UI says "voorlopig".
TAX = {
    2025: (37.48, 0.35, 1_330_000_00, 76.667),
    2026: (37.56, 0.35, 1_350_000_00, 71.867),
    2027: (38.16, 0.35, 1_360_000_00, 67.067),
}
PROVISIONAL = {2027}
LOW_FORFAIT = ((12_500_00, 0.0), (25_000_00, 0.10), (50_000_00, 0.20), (75_000_00, 0.25))
HIGH_FORFAIT = 2.35


def tax_year(year: int) -> tuple[float, float, int, float]:
    known = sorted(TAX)
    return TAX[year] if year in TAX else TAX[known[-1] if year > known[-1] else known[0]]


def forfait(woz_cents: int, year: int) -> int:
    """Eigenwoningforfait for a year, in cents per year."""
    _, pct, threshold, _ = tax_year(year)
    for upto, low in LOW_FORFAIT:
        if woz_cents <= upto:
            return round(woz_cents * low / 100)
    if woz_cents <= threshold:
        return round(woz_cents * pct / 100)
    return round(threshold * pct / 100 + (woz_cents - threshold) * HIGH_FORFAIT / 100)


# ---------------------------------------------------------------------------- schedule

def _months_between(a: date, b: date) -> int:
    """Whole calendar months from the month of a to the month of b."""
    return (b.year - a.year) * 12 + (b.month - a.month)


def _month_after(d: date, k: int) -> tuple[int, int]:
    m = d.month - 1 + k
    return d.year + m // 12, m % 12 + 1


def annuity(debt: float, rate_pct: float, months: int) -> float:
    if months <= 0:
        return debt
    i = rate_pct / 1200
    return debt / months if i == 0 else debt * i / (1 - (1 + i) ** -months)


def schedule(debt: float, kind: str, rate: float, months: int, reset_after: int | None = None,
             rate_after: float | None = None) -> list[tuple[float, float, float]]:
    """Monthly (interest, repaid, debt after) for `months` payments. `reset_after` payments at
    `rate`, then `rate_after` (annuity recalculated over the months left)."""
    out = []
    d = float(debt)
    r = rate
    pay = annuity(d, r, months) if kind == "annuity" else 0.0
    lin = d / months if kind == "linear" and months > 0 else 0.0
    for m in range(1, months + 1):
        if reset_after is not None and rate_after is not None and m == reset_after + 1 and rate_after != r:
            r = rate_after
            if kind == "annuity":
                pay = annuity(d, r, months - m + 1)
        interest = d * r / 1200
        repaid = pay - interest if kind == "annuity" else lin if kind == "linear" else 0.0
        repaid = max(0.0, min(repaid, d))
        d -= repaid
        out.append((interest, repaid, d))
    return out


# ---------------------------------------------------------------------------- inputs

def _setting(conn: sqlite3.Connection, key: str, default: float) -> tuple[float, bool]:
    v = db.get_setting(conn, key, None)
    return (float(v), False) if v is not None else (default, True)


def details(conn: sqlite3.Connection) -> list[dict]:
    return db.rows(conn, "SELECT id, name, sort, kind, rate, fixed_until, start_date, end_date, amount_cents, "
                         "deductible FROM mortgage_parts ORDER BY sort, id")


def missing(p: dict) -> list[str]:
    need = ["rate", "end_date"]
    return [k for k in need if p.get(k) in (None, "")]


def _debt_from_start(p: dict, today: date) -> float | None:
    if not (p.get("amount_cents") and p.get("start_date") and p.get("end_date") and p.get("rate") is not None):
        return None
    start, end = date.fromisoformat(p["start_date"]), date.fromisoformat(p["end_date"])
    total = _months_between(start, end)
    done = max(0, min(total, _months_between(start, today)))
    rows = schedule(p["amount_cents"], p["kind"], p["rate"], total)
    return rows[done - 1][2] if done else float(p["amount_cents"])


# ---------------------------------------------------------------------------- plan

def _part_plan(p: dict, debt: float, today: date, scenario: float) -> dict:
    end = date.fromisoformat(p["end_date"])
    n = max(0, _months_between(today, end))
    reset = None
    if p.get("fixed_until"):
        fu = date.fromisoformat(p["fixed_until"])
        # payment k is over month today + k; the new rate holds from fixed_until, so a reset on
        # the first of a month already counts for that month's payment (audit 2026-12)
        k = _months_between(today, fu) - (1 if fu.day == 1 else 0)
        if fu < end and k < n:
            reset = max(0, k)
    rows = schedule(debt, p["kind"], p["rate"], n, reset, scenario if reset is not None else None)
    first = rows[0] if rows else (0.0, 0.0, debt)
    out = {
        "debt_cents": round(debt), "months_left": n,
        "monthly_cents": round(first[0] + first[1]), "interest_month_cents": round(first[0]),
        "repaid_month_cents": round(first[1]),
        "remaining_interest_cents": round(sum(r[0] for r in rows)),
        "end_debt_cents": round(rows[-1][2]) if rows else round(debt),
        "debt_free": (p["end_date"] if (not rows or rows[-1][2] < 50) else None),
        "deductible": mortgage.is_deductible(p),
        "reset": None, "_rows": rows,
    }
    if reset is not None and reset < len(rows):
        before = rows[reset - 1] if reset > 0 else first
        after = rows[reset]
        y, m = _month_after(today, reset + 1)
        out["reset"] = {
            "date": p["fixed_until"], "first_payment": f"{y:04d}-{m:02d}-01",
            "rate_after": scenario, "debt_cents": round(rows[reset - 1][2]) if reset > 0 else round(debt),
            "monthly_before_cents": round(before[0] + before[1]),
            "monthly_after_cents": round(after[0] + after[1]),
        }
        out["reset"]["delta_cents"] = out["reset"]["monthly_after_cents"] - out["reset"]["monthly_before_cents"]
    return out


def _band(pct: float) -> float | None:
    return next((b for b in BANDS if pct <= b + 1e-9), None)


def _woz_for(homes: list[dict], year: int) -> tuple[dict | None, bool]:
    """The WOZ value that counts for a tax year (peildatum 1 January of the year before), else
    the latest WOZ or other value (then flagged as assumed)."""
    exact = next((h for h in homes if h.get("kind") == "woz" and h["date"] == f"{year - 1}-01-01"), None)
    if exact:
        return exact, False
    woz = [h for h in homes if h.get("kind") == "woz"]
    pick = woz[-1] if woz else (homes[-1] if homes else None)
    return pick, True


def plan(conn: sqlite3.Connection, lg, extra_cents: int | None = None, extra_part: int | None = None) -> dict:
    """GET /mortgage/plan"""
    today = lg.today
    plist = details(conn)
    est = mortgage.Estimator(conn, lg)
    scenario, scenario_default = _setting(conn, SCENARIO_SETTING, MARKET_RATE)
    max_rate = tax_year(today.year)[0]
    tax_rate, tax_default = _setting(conn, TAX_SETTING, max_rate)
    free_pct, free_default = _setting(conn, FREE_SETTING, FREE_REPAY_PCT)
    homes = db.rows(conn, "SELECT id, date, value_cents, kind FROM home_values ORDER BY date, id")
    assumptions = {"scenario_rate": scenario, "scenario_default": scenario_default,
                   "tax_rate": tax_rate, "tax_default": tax_default, "tax_max": max_rate,
                   "free_repay_pct": free_pct, "free_default": free_default}

    parts_out, ready = [], []
    for p in plist:
        base = {k: p[k] for k in ("id", "name", "kind", "rate", "fixed_until", "start_date", "end_date", "amount_cents", "deductible")}
        base["original_cents"] = p["amount_cents"] or mortgage.part_original(conn, p["id"])
        base["missing"] = missing(p)
        debt = est.part_debt(p["id"], today.isoformat())
        base["debt_source"] = "jaaropgave" if debt is not None else None
        if debt is None:
            debt = _debt_from_start(p, today)
            base["debt_source"] = "schema" if debt is not None else None
        if not base["missing"] and debt is not None:
            pp = _part_plan(p, debt, today, scenario)
            base.update(pp)
            base["free_repay_cents"] = round((base["original_cents"] or 0) * free_pct / 100) or None
            ready.append(base)
        else:
            base["debt_cents"] = round(debt) if debt is not None else None
        parts_out.append(base)

    out: dict = {"exists": bool(plist), "ready": bool(ready) and len(ready) == len(plist),
                 "today": today.isoformat(), "assumptions": assumptions, "parts": parts_out,
                 "woz": _woz_list(homes)}
    if not ready:
        for p in parts_out:
            p.pop("_rows", None)
        return out

    # ---- totals and the projection per calendar year
    debt_now = sum(p["debt_cents"] for p in ready)
    horizon = max(len(p["_rows"]) for p in ready)
    monthly = []                         # (year, month, interest, repaid, debt, deductible interest)
    for k in range(horizon):
        y, m = _month_after(today, k + 1)
        it = sum(p["_rows"][k][0] for p in ready if k < len(p["_rows"]))
        rp = sum(p["_rows"][k][1] for p in ready if k < len(p["_rows"]))
        dt = sum((p["_rows"][k][2] if k < len(p["_rows"]) else p["_rows"][-1][2]) for p in ready)
        ded = sum(p["_rows"][k][0] for p in ready if k < len(p["_rows"]) and p["deductible"])
        monthly.append((y, m, it, rp, dt, ded))
    out["total"] = {
        "debt_cents": debt_now,
        "monthly_cents": sum(p["monthly_cents"] for p in ready),
        "interest_month_cents": sum(p["interest_month_cents"] for p in ready),
        "repaid_month_cents": sum(p["repaid_month_cents"] for p in ready),
        "avg_rate": round(sum(p["rate"] * p["debt_cents"] for p in ready) / debt_now, 3) if debt_now else None,
        "remaining_interest_cents": sum(p["remaining_interest_cents"] for p in ready),
        "debt_free": max(p["end_date"] for p in ready) if all(p["debt_free"] for p in ready) else None,
        "end_debt_cents": sum(p["end_debt_cents"] for p in ready),
    }
    out["years"] = _years(conn, monthly, today)
    out["resets"] = _resets(ready)
    home_row = _ltv_home(homes, today)
    out["ltv"] = _ltv(home_row, debt_now, monthly) if home_row else None
    out["tax"] = _tax(homes, monthly, today, tax_rate, out["total"])
    out["extra"] = _extra(ready, today, scenario, tax_rate, extra_cents, extra_part, homes)
    key, _ = mortgage.linked_merchant(conn)
    paid = db.value(conn, "SELECT amount_cents FROM transactions WHERE merchant_key = ? AND amount_cents < 0 "
                          "ORDER BY date DESC, id DESC LIMIT 1", (key,)) if key else None
    out["payment_check"] = ({"paid_cents": -paid, "computed_cents": out["total"]["monthly_cents"]}
                            if paid else None)
    for p in parts_out:
        p.pop("_rows", None)
    return out


def _years(conn: sqlite3.Connection, monthly: list, today: date) -> list[dict]:
    """Jaaropgaven for finished years, the projection from the current year on."""
    st = mortgage.statements(conn)
    out = []
    for y in sorted(st):
        if y >= today.year:
            continue
        per = st[y].values()
        out.append({"year": y, "actual": True, "debt_end_cents": sum(e["debt_end_cents"] for e in per),
                    "interest_cents": sum(e["interest_cents"] for e in per),
                    "repaid_cents": sum(e["repaid_cents"] for e in per)})
    by: dict[int, dict] = {}
    for y, _m, it, rp, dt, _d in monthly:
        e = by.setdefault(y, {"year": y, "actual": False, "interest_cents": 0.0, "repaid_cents": 0.0})
        e["interest_cents"] += it
        e["repaid_cents"] += rp
        e["debt_end_cents"] = dt
    # the running year is always there and always a whole calendar year: months already gone
    # count at the first projected month (as the renteaftrek does), also in December when no
    # payment is left this year
    if monthly and today.year not in st:
        first = monthly[0]
        e = by.get(today.year) or {"year": today.year, "actual": False, "debt_end_cents": first[4] + first[3]}
        e.update(interest_cents=_year_interest(monthly, today.year, 2),
                 repaid_cents=_year_interest(monthly, today.year, 3))
        by[today.year] = e
    for y in sorted(by):
        e = by[y]
        out.append({**e, "partial": y == today.year, "interest_cents": round(e["interest_cents"]),
                    "repaid_cents": round(e["repaid_cents"]), "debt_end_cents": round(e["debt_end_cents"])})
    return out


def _resets(ready: list[dict]) -> list[dict]:
    """Renteherzieningen grouped by date (parts that reset together count as one moment)."""
    by: dict[str, dict] = {}
    for p in ready:
        r = p.get("reset")
        if not r:
            continue
        e = by.setdefault(r["date"], {"date": r["date"], "rate_after": r["rate_after"], "parts": [],
                                      "debt_cents": 0, "monthly_before_cents": 0, "monthly_after_cents": 0})
        e["parts"].append({"id": p["id"], "name": p["name"], "rate": p["rate"]})
        for k in ("debt_cents", "monthly_before_cents", "monthly_after_cents"):
            e[k] += r[k]
    out = sorted(by.values(), key=lambda e: e["date"])
    for e in out:
        e["delta_cents"] = e["monthly_after_cents"] - e["monthly_before_cents"]
    return out


def _ltv_home(homes: list[dict], today: date) -> dict | None:
    """The home value for the LTV: a taxatie is what a lender goes by (market value); without
    one the latest value of any kind (WOZ, koopsom) as an estimate."""
    known = [h for h in homes if h["date"] <= today.isoformat()] or homes
    tax = [h for h in known if h.get("kind") == "taxatie"]
    return (tax or known or [None])[-1]


def _ltv(home_row: dict, debt: int, monthly: list) -> dict:
    home = home_row["value_cents"]
    pct = debt / home if home else None
    band = _band(pct) if pct is not None else None
    lower = [b for b in BANDS if b < (band or 9) and b < pct] if pct is not None else []
    nxt = lower[-1] if lower else None
    reach = None
    if nxt is not None:
        reach = next((f"{y:04d}-{m:02d}-01" for y, m, _i, _r, d, _x in monthly if d <= nxt * home), None)
    return {"home_cents": home, "home_kind": home_row.get("kind"), "home_date": home_row["date"],
            "pct": round(pct, 4) if pct is not None else None, "band": band, "bands": list(BANDS),
            "next_band": nxt, "to_next_cents": (debt - int(nxt * home) + 1) if nxt is not None else None,
            "next_date": reach}


def _effect(interest: float, forfait_cents: int, hillen: float, tax_rate: float) -> float:
    """Tax effect of the own home for a year (>0: refund, <0: extra tax)."""
    saldo = interest - forfait_cents
    if saldo < 0:
        saldo *= (1 - hillen / 100)
    return saldo * tax_rate / 100


def _year_interest(monthly: list, year: int, idx: int = 5) -> float:
    """Interest of a calendar year from the projection (deductible by default); months of the
    year already gone count at the first projected month."""
    inside = [m[idx] for m in monthly if m[0] == year]
    gone = 12 - len(inside)
    return sum(inside) + gone * (monthly[0][idx] if monthly else 0.0)


def _tax(homes: list[dict], monthly: list, today: date, tax_rate: float, total: dict) -> dict | None:
    year = today.year
    woz, assumed = _woz_for(homes, year)
    if not woz:
        return None
    _, _, _, hillen = tax_year(year)
    fy = forfait(woz["value_cents"], year)
    interest_year = _year_interest(monthly, year)
    effect = _effect(interest_year, fy, hillen, tax_rate)
    return {"year": year, "provisional": year in PROVISIONAL,
            "woz_cents": woz["value_cents"], "woz_date": woz["date"], "woz_assumed": assumed,
            "forfait_cents": fy, "interest_year_cents": round(interest_year),
            "interest_all_year_cents": round(_year_interest(monthly, year, 2)),
            "hillen": interest_year < fy, "tax_rate": tax_rate,
            "refund_year_cents": round(effect), "refund_month_cents": round(effect / 12),
            "net_monthly_cents": total["monthly_cents"] - round(effect / 12)}


def _months_shorter(p: dict, x: int) -> int | None:
    """With the same monthly payment: how many months sooner the part is paid off."""
    d, n = p["debt_cents"] - x, p["months_left"]
    if p["kind"] == "linear":
        per = p["repaid_month_cents"]
        return int(x // per) if per > 0 else None
    if p["kind"] != "annuity" or d <= 0:
        return n if d <= 0 else None
    pay, i = p["monthly_cents"], p["rate"] / 1200
    if i == 0:
        return n - int(-(-d // pay))
    inner = 1 - d * i / pay
    if inner <= 0:
        return 0
    import math
    return max(0, n - math.ceil(-math.log(inner) / math.log(1 + i)))


def _extra(ready: list[dict], today: date, scenario: float, tax_rate: float,
           amount: int | None, part_id: int | None, homes: list[dict] | None = None) -> dict | None:
    live = [p for p in ready if p["debt_cents"] > 0 and p["months_left"] > 0]
    if not live:
        return None
    year = today.year
    woz, _ = _woz_for(homes or [], year)
    fy = forfait(woz["value_cents"], year) if woz else 0
    hillen = tax_year(year)[3]
    # deductible interest of the other parts in the next twelve months (the tax effect is of all)
    ded12 = {p["id"]: sum(r[0] for r in p["_rows"][:12]) if p["deductible"] else 0.0 for p in live}

    def outcome(p: dict, x: int) -> dict:
        after = _part_plan(dict(p), p["debt_cents"] - x, today, scenario)
        saved12 = sum(r[0] for r in p["_rows"][:12]) - sum(r[0] for r in after["_rows"][:12])
        others = sum(v for k, v in ded12.items() if k != p["id"])
        before_ded = others + ded12[p["id"]]
        after_ded = others + (sum(r[0] for r in after["_rows"][:12]) if p["deductible"] else 0.0)
        lost = _effect(before_ded, fy, hillen, tax_rate) - _effect(after_ded, fy, hillen, tax_rate)
        net12 = saved12 - lost
        return {"after": after, "net_rate": round(net12 / x * 100, 2) if x else None,
                "net_share": (net12 / saved12) if saved12 else 1.0}

    probe = lambda p: max(1, min(EXTRA_DEFAULT, p["debt_cents"]))          # noqa: E731
    target = next((p for p in live if p["id"] == part_id), None)
    if target is None:          # the highest return after tax
        target = max(live, key=lambda p: (outcome(p, probe(p))["net_rate"] or 0, p["rate"]))
    room = target.get("free_repay_cents")
    x = amount if amount is not None else min(EXTRA_DEFAULT, room or EXTRA_DEFAULT, target["debt_cents"])
    x = max(0, min(x, target["debt_cents"]))
    res = outcome(target, x) if x else {"after": _part_plan(dict(target), target["debt_cents"], today, scenario),
                                        "net_rate": None, "net_share": 1.0}
    after = res["after"]
    saved = target["remaining_interest_cents"] - after["remaining_interest_cents"]
    return {"part_id": target["id"], "part_name": target["name"], "rate": target["rate"],
            "deductible": target["deductible"],
            "net_rate": res["net_rate"] if res["net_rate"] is not None else round(target["rate"] * (1 - (tax_rate / 100 if target["deductible"] else 0)), 2),
            "free_repay_cents": room, "amount_cents": x,
            "interest_saved_cents": saved, "net_saved_cents": round(saved * res["net_share"]),
            "monthly_after_cents": after["monthly_cents"],
            "monthly_lower_cents": target["monthly_cents"] - after["monthly_cents"],
            "months_shorter": _months_shorter(target, x) if x else 0,
            "parts": [{"id": q["id"], "name": q["name"], "rate": q["rate"],
                       "net_rate": outcome(q, probe(q))["net_rate"], "deductible": q["deductible"]} for q in live]}


def _woz_list(homes: list[dict]) -> list[dict]:
    """Home values oldest first with the change against the previous one of the same kind
    (WOZ to WOZ), per year when they are a year apart or more."""
    out, prev = [], {}
    for h in homes:
        k = h.get("kind") or "waarde"
        p = prev.get(k)
        change = (h["value_cents"] - p["value_cents"]) / p["value_cents"] if p and p["value_cents"] else None
        out.append({"id": h["id"], "date": h["date"], "value_cents": h["value_cents"], "kind": h.get("kind"),
                    "change_pct": round(change, 4) if change is not None else None})
        prev[k] = h
    return out
