"""Mortgage projection (services/mortgage_plan.py): annuity math, renteherziening, LTV bands,
eigenwoningforfait and renteaftrek, extra aflossen, WOZ changes. Everything here is synthetic."""

from __future__ import annotations

from book import book, today  # noqa: F401  (fixtures)

from cents.services import mortgage_plan as mp


def test_annuity_formula_and_schedule():
    # 100.000 euro, 3 % over 360 months: 421,60 per month (standard annuity table)
    assert round(mp.annuity(10_000_000, 3.0, 360)) == 42160
    rows = mp.schedule(10_000_000, "annuity", 3.0, 360)
    assert round(rows[0][0]) == 25000                    # first interest = D · 3 % / 12
    assert abs(rows[-1][2]) < 1                          # paid off at the end
    lin = mp.schedule(1_200_000, "linear", 6.0, 12)
    assert round(lin[0][1]) == 100_000 and round(lin[0][0]) == 6000
    io = mp.schedule(1_000_000, "interest_only", 2.4, 24)
    assert io[-1][2] == 1_000_000 and round(io[0][0]) == 2000
    assert mp.annuity(1_200_000, 0, 12) == 100_000


def test_renteherziening_recalculates_the_annuity():
    same = mp.schedule(10_000_000, "annuity", 2.0, 240)
    up = mp.schedule(10_000_000, "annuity", 2.0, 240, reset_after=120, rate_after=5.0)
    assert same[119] == up[119]                          # identical until the reset
    assert up[120][0] + up[120][1] > same[120][0] + same[120][1]
    assert abs(up[-1][2]) < 1


def test_forfait_brackets():
    assert mp.forfait(40_000_000, 2026) == 140_000      # 0,35 % of 400.000
    assert mp.forfait(6_000_000, 2026) == 15_000         # 0,25 % below 75.000
    high = mp.forfait(150_000_000, 2026)
    assert high == round(135_000_000 * 0.0035 + 15_000_000 * 0.0235)


def _mortgage(client, parts):
    m = client.post("/api/mortgage", json={"parts": [{"name": p["name"]} for p in parts]}).json()
    ids = [p["id"] for p in m["parts"]]
    for i, p in zip(ids, parts):
        body = {k: v for k, v in p.items() if k not in ("name", "debt")}
        assert client.patch(f"/api/mortgage/parts/{i}", json=body).status_code == 200
    r = client.put("/api/mortgage/years/2025", json={"parts": [
        {"part_id": i, "debt_end_cents": p["debt"], "interest_cents": 0, "repaid_cents": 0} for i, p in zip(ids, parts)]})
    assert r.status_code == 200, r.text
    return ids


PARTS = [
    {"name": "Deel 1", "kind": "annuity", "rate": 4.0, "start_date": "2024-11-01", "end_date": "2054-12-01",
     "fixed_until": "2054-12-01", "amount_cents": 20_000_000, "debt": 19_500_000},
    {"name": "Deel 2", "kind": "annuity", "rate": 1.8, "start_date": "2024-11-01", "end_date": "2049-03-01",
     "fixed_until": "2034-08-01", "amount_cents": 10_000_000, "debt": 9_600_000},
]


def test_plan_needs_details(client, book, today):
    today("2026-03-10")
    book.commit()
    m = client.post("/api/mortgage", json={"parts": [{"name": "Deel 1"}]}).json()
    plan = client.get("/api/mortgage/plan").json()
    assert plan["exists"] and not plan["ready"]
    assert plan["parts"][0]["missing"] == ["rate", "end_date"]
    assert client.patch(f"/api/mortgage/parts/{m['parts'][0]['id']}",
                        json={"start_date": "2030-01-01", "end_date": "2020-01-01"}).status_code == 422
    assert client.patch("/api/mortgage/parts/999", json={"rate": 3}).status_code == 404


def test_plan_totals_reset_ltv_tax_and_extra(client, book, today):
    today("2026-03-10")
    book.commit()
    _mortgage(client, PARTS)
    client.post("/api/mortgage/home-values", json={"date": "2025-01-01", "value_cents": 36_000_000, "kind": "woz"})
    client.post("/api/mortgage/home-values", json={"date": "2026-01-01", "value_cents": 38_000_000, "kind": "woz"})
    plan = client.get("/api/mortgage/plan").json()
    assert plan["ready"]
    p1, p2 = plan["parts"]
    # 2026-03 → 2054-12: 345 payments; first interest on 195.000 at 4 %
    assert p1["months_left"] == 345 and p1["interest_month_cents"] == 65_000
    assert p1["monthly_cents"] == round(mp.annuity(19_500_000, 4.0, 345))
    assert p1["reset"] is None and p1["debt_free"] == "2054-12-01"
    assert p2["reset"]["date"] == "2034-08-01" and p2["reset"]["rate_after"] == mp.MARKET_RATE
    assert p2["reset"]["delta_cents"] > 0
    t = plan["total"]
    assert t["debt_cents"] == 29_100_000 and t["debt_free"] == "2054-12-01"
    assert t["avg_rate"] == round((4.0 * 19_500_000 + 1.8 * 9_600_000) / 29_100_000, 3)
    assert len(plan["resets"]) == 1 and plan["resets"][0]["parts"][0]["name"] == "Deel 2"
    years = plan["years"]
    assert years[0] == {"year": 2025, "actual": True, "debt_end_cents": 29_100_000, "interest_cents": 0, "repaid_cents": 0}
    assert years[1]["year"] == 2026 and years[1]["partial"] and years[-1]["year"] == 2054
    assert years[-1]["debt_end_cents"] == 0
    # LTV against the latest WOZ: 291.000 / 380.000 = 76,6 % → band 80 %, next band 70 %
    ltv = plan["ltv"]
    assert ltv["band"] == 0.8 and ltv["next_band"] == 0.7
    assert ltv["to_next_cents"] == 29_100_000 - 26_600_000 + 1
    assert ltv["next_date"] is not None and ltv["next_date"] > "2026-03-01"
    # tax 2026: WOZ of peildatum 2025-01-01, forfait 0,35 %, max rate
    tax = plan["tax"]
    assert tax["woz_date"] == "2025-01-01" and not tax["woz_assumed"]
    assert tax["forfait_cents"] == 126_000 and tax["tax_rate"] == 37.56
    assert tax["refund_year_cents"] == round((tax["interest_year_cents"] - 126_000) * 0.3756)
    assert tax["net_monthly_cents"] == t["monthly_cents"] - round(tax["refund_year_cents"] / 12)
    # extra aflossen: on the highest rate, 10.000 by default, boetevrij 10 % of the hoofdsom
    ex = plan["extra"]
    assert ex["part_id"] == p1["id"] and ex["amount_cents"] == 1_000_000
    assert ex["free_repay_cents"] == 2_000_000 and ex["monthly_lower_cents"] > 0
    # net return: the first year's interest saved minus the deduction it loses (≈ rate × (1 − tarief))
    assert ex["interest_saved_cents"] > 0 and abs(ex["net_rate"] - 4.0 * (1 - 0.3756)) < 0.05
    assert ex["months_shorter"] > 0 and ex["deductible"]
    # WOZ change per year
    assert plan["woz"][1]["change_pct"] == round(2_000_000 / 36_000_000, 4)


def test_assumptions_change_the_plan(client, book, today):
    today("2026-03-10")
    book.commit()
    ids = _mortgage(client, PARTS)
    base = client.get("/api/mortgage/plan").json()
    client.patch("/api/mortgage", json={"scenario_rate": 6.0, "tax_rate": 35.0, "free_repay_pct": 20})
    plan = client.get(f"/api/mortgage/plan?extra_cents=500000&extra_part={ids[1]}").json()
    assert plan["assumptions"]["scenario_rate"] == 6.0 and not plan["assumptions"]["scenario_default"]
    assert plan["resets"][0]["delta_cents"] > base["resets"][0]["delta_cents"]
    assert plan["extra"]["part_id"] == ids[1] and plan["extra"]["amount_cents"] == 500_000
    assert plan["extra"]["free_repay_cents"] == 2_000_000
    client.patch("/api/mortgage", json={"scenario_rate": None})
    assert client.get("/api/mortgage/plan").json()["assumptions"]["scenario_default"] is True
    assert client.get("/api/mortgage/plan?extra_cents=-5").status_code == 422


def test_debt_from_start_without_statement(client, book, today):
    today("2026-03-10")
    book.commit()
    m = client.post("/api/mortgage", json={"parts": [{"name": "Deel 1"}]}).json()
    pid = m["parts"][0]["id"]
    client.patch(f"/api/mortgage/parts/{pid}", json={"rate": 3.0, "start_date": "2025-03-01", "end_date": "2055-03-01",
                                                      "amount_cents": 10_000_000})
    plan = client.get("/api/mortgage/plan").json()
    part = plan["parts"][0]
    assert part["debt_source"] == "schema"
    rows = mp.schedule(10_000_000, "annuity", 3.0, 360)
    assert part["debt_cents"] == round(rows[11][2])      # twelve payments made
    assert client.get("/api/mortgage").json()["parts"][0]["original_cents"] == 10_000_000


def test_reset_on_the_first_counts_for_that_month(client, book, today):
    """Rentevast tot 1 augustus: the payment over August is at the new rate (audit 2026-12)."""
    today("2026-03-10")
    book.commit()
    _mortgage(client, PARTS)
    p2 = client.get("/api/mortgage/plan").json()["parts"][1]
    assert p2["reset"]["first_payment"] == "2034-08-01"


def test_aflossingsvrij_is_not_deductible_by_default(client, book, today):
    """An aflossingsvrij part from 2013 on gives no renteaftrek; a part can be set by hand
    (overgangsrecht). Extra aflossen on it returns the full rate (audit 2026-12 H5)."""
    today("2026-03-10")
    book.commit()
    parts = [dict(PARTS[0]), {**PARTS[1], "kind": "interest_only", "rate": 3.2}]
    ids = _mortgage(client, parts)
    client.post("/api/mortgage/home-values", json={"date": "2025-01-01", "value_cents": 36_000_000, "kind": "woz"})
    plan = client.get("/api/mortgage/plan").json()
    assert [p["deductible"] for p in plan["parts"]] == [True, False]
    # only the deductible part's interest counts, for the calendar year
    assert plan["tax"]["interest_year_cents"] < plan["tax"]["interest_all_year_cents"]
    ex = client.get(f"/api/mortgage/plan?extra_part={ids[1]}").json()["extra"]
    assert not ex["deductible"] and abs(ex["net_rate"] - 3.2) < 0.01
    # the default part is the highest return after tax: 3,2 % net beats 4 % deductible (≈ 2,5 %)
    assert client.get("/api/mortgage/plan").json()["extra"]["part_id"] == ids[1]
    client.patch(f"/api/mortgage/parts/{ids[1]}", json={"deductible": True})
    assert client.get("/api/mortgage").json()["parts"][1]["deductible"] is True
    assert client.get("/api/mortgage/plan").json()["parts"][1]["deductible"] is True


def test_extra_return_in_the_hillen_regime():
    """When the forfait is higher than the interest, part of the lost deduction comes back:
    the net return is higher than rate × (1 − tarief) (audit 2026-12 H5)."""
    fy = mp.forfait(40_000_000, 2026)                 # 1.400 a year
    hillen = mp.tax_year(2026)[3]
    before = mp._effect(80_000, fy, hillen, 37.56)     # 800 interest on 20.000 at 4 %
    after = mp._effect(40_000, fy, hillen, 37.56)      # 10.000 repaid
    net = 40_000 - (before - after)
    assert round(net / 1_000_000 * 100, 2) == 3.58
