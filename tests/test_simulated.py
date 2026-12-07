"""Simulated households end to end (tests/sim.py): bank files through the real import with the
real library, then every figure against an independent model of the truth.

Each test collects all differences and fails with the full list, so one run shows everything
that does not add up. Everything is synthetic."""

from __future__ import annotations

import statistics
from datetime import date, timedelta

import pytest
from fastapi.testclient import TestClient

import sim
from cents import db
from cents.classify.library import load_library, set_library
from cents.main import create_app
from cents.services import periods

IBANS = {"gezin": {"chk": "NL11SIMB0000000001", "sav": "NL22SIMB0000000002"},
         "huurder": {"chk": "NL33SIMB0000000003", "sav": "NL44SIMB0000000004"}}


class Diff(list):
    def check(self, what: str, got, want, tol: int = 0) -> None:
        if isinstance(want, (int, float)) and isinstance(got, (int, float)) and not isinstance(got, bool):
            if abs(got - want) <= tol:
                return
        elif got == want:
            return
        self.append(f"{what}: Cents {got!r}, verwacht {want!r}")

    def report(self) -> None:
        assert not self, f"{len(self)} verschillen:\n  " + "\n  ".join(self)


@pytest.fixture
def world(tmp_path, monkeypatch):
    set_library(load_library())
    state = {}
    monkeypatch.setattr(periods, "today", lambda: state["today"])

    def build(h: sim.Household) -> tuple[TestClient, dict]:
        state["today"] = h.today
        app = create_app(data_dir=tmp_path, frontend_dir=tmp_path / "x")
        c = TestClient(app, headers={"X-Cents": "1"})
        c.__enter__()
        assert c.post("/api/setup", json={"password": "sim-wachtwoord"}).status_code == 200
        assert c.patch("/api/settings", json={"month_start_day": h.start_day}).status_code == 200
        files = sim.bank_files(h, IBANS[h.name])
        r = c.post("/api/import", files=[("files", (n, b.encode(), "text/plain")) for n, b in files])
        assert r.status_code == 200, r.text
        accs = {a["iban"]: a for a in c.get("/api/accounts").json()}
        ids = {k: accs[v]["id"] for k, v in IBANS[h.name].items()}
        for a in accs.values():                      # the savings account is a savings account
            if a["iban"] == IBANS[h.name]["sav"] and a["type"] != "savings":
                c.patch(f"/api/accounts/{a['id']}", json={"type": "savings"})
        cc = [p for p in h.pays if p.acct == "cc"]
        if cc:
            ids["cc"] = c.post("/api/accounts", json={"name": "Creditcard", "type": "credit"}).json()["id"]
            cats = {x["key"]: x["id"] for x in c.get("/api/categories").json()}
            for p in cc:
                r = c.post("/api/transactions", json={"account_id": ids["cc"], "date": p.day.isoformat(),
                                                      "amount_cents": p.cents, "merchant_name": p.name,
                                                      "category_id": cats[p.bakje]})
                assert r.status_code == 200, r.text
        if h.mortgage:
            m = h.mortgage
            part = c.post("/api/mortgage", json={"parts": [{"name": "Deel 1"}]}).json()["parts"][0]["id"]
            r = c.put(f"/api/mortgage/years/{m['year']}", json={"parts": [{
                "part_id": part, "debt_end_cents": m["debt_end"], "interest_cents": m["interest"],
                "repaid_cents": m["repaid"]}]})
            assert r.status_code == 200, r.text
            c.post("/api/mortgage/home-values", json={"date": "2025-01-01", "value_cents": m["home"], "kind": "woz"})
        return c, {"app": app, "ids": ids}

    return build


def classify_and_fix(c: TestClient, app, h: sim.Household, ids: dict) -> list[str]:
    """Which bank rows Cents put in another bakje than the truth; then sort them as a user would,
    so the figures below test the calculations, not the library."""
    conn = db.connect(app.state.db_path)
    rows = {(r["account_id"], r["seq"]): r for r in db.rows(conn, """
        SELECT t.id, t.account_id, t.seq, t.date, t.amount_cents, c.key FROM transactions t
        LEFT JOIN categories c ON c.id = t.category_id WHERE t.manual = 0""")}
    cats = {x["key"]: x["id"] for x in c.get("/api/categories").json()}
    wrong, fix = [], {}
    for p in h.pays:
        if p.acct == "cc" or p.day > h.today:
            continue
        r = rows.get((ids[p.acct], p.seq))
        assert r is not None, f"niet geïmporteerd: {p}"
        want = p.bakje if p.acct == "chk" else None
        if want and r["key"] != want and not (p.bakje == "sparen" and r["key"] == "intern"):
            wrong.append(f"{p.day} {p.name} {p.cents}: {r['key']} i.p.v. {want}")
            fix.setdefault(want, []).append(r["id"])
    for key, tx_ids in fix.items():
        assert c.post("/api/transactions/bulk", json={"ids": tx_ids, "category_id": cats[key]}).status_code == 200
    conn.close()
    return wrong


def compare(c: TestClient, h: sim.Household, ids: dict) -> Diff:
    d = Diff()
    cats = {x["id"]: x["key"] for x in c.get("/api/categories").json()}
    cur = h.period_id(h.today)
    complete = h.periods_with_data()

    # every complete period and the running one: the totals and every bakje
    for pid in complete[-12:] + [cur]:
        o = c.get("/api/overview", params={"period": pid}).json()
        f = h.flows(pid)
        for k in ("income", "fixed", "daily", "saved", "repaid", "result"):
            d.check(f"{pid} {k}", o[f"{k}_cents"], f[k])
        got = {cats[x["category_id"]]: x["spent_cents"] for x in o["categories"] if x["spent_cents"]}
        want = {k: v for k, v in f["cats"].items() if v and sim.CATS[k] not in ("income",)}
        for k in sorted(set(got) | set(want)):
            d.check(f"{pid} bakje {k}", got.get(k, 0), want.get(k, 0))
        if pid == cur:
            for x in o["categories"]:
                k = cats[x["category_id"]]
                if sim.CATS[k] in ("fixed", "daily"):
                    d.check(f"{pid} normaal {k}", x["avg_cents"], h.normal(k, pid))
        r = c.get("/api/recap", params={"period": pid}).json()["totals"]
        for k in ("income", "fixed", "daily", "saved", "repaid", "result"):
            d.check(f"{pid} terugblik {k}", r[f"{k}_cents"], f[k])

    # Tempo: the mean result of the last three complete periods
    o = c.get("/api/overview").json()
    last3 = complete[-3:]
    d.check("tempo", o["tempo"]["avg_net_cents"], round(sum(h.flows(p)["result"] for p in last3) / 3), tol=1)

    # the year: sums of its periods, per month over its complete months
    year = str(h.today.year)
    yo = c.get("/api/overview", params={"period": year}).json()
    ys = [p for p in complete + [cur] if p.startswith(year)]
    done = [p for p in ys if p != cur]
    for k in ("income", "fixed", "daily", "saved", "result"):
        d.check(f"jaar {k}", yo[f"{k}_cents"], sum(h.flows(p)[k] for p in ys))
        d.check(f"jaar {k} per maand", yo["per_month"][f"{k}_cents"],
                round(sum(h.flows(p)[k] for p in done) / len(done)), tol=1)

    # balances and net worth
    nw = c.get("/api/networth").json()
    acc = {a["id"]: a for a in nw["accounts"]}
    d.check("saldo betaalrekening", acc[ids["chk"]]["balance_cents"], h.balance("chk"))
    d.check("saldo spaarrekening", acc[ids["sav"]]["balance_cents"], h.balance("sav"))
    total = h.balance("chk") + h.balance("sav")
    if "cc" in ids:
        d.check("creditcard open", acc[ids["cc"]].get("outstanding_cents"), h.card_outstanding())
        total -= h.card_outstanding()
    if h.mortgage:
        m = h.mortgage
        after = sum(p.repaid for p in h.pays if p.bakje == "wonen" and p.day > date(m["year"], 12, 31)
                    and p.day <= h.today)
        debt = m["debt_end"] - after
        mo = c.get("/api/mortgage").json()
        d.check("hypotheek schuld nu", mo["summary"]["debt_cents"] if "summary" in mo else mo.get("debt_cents"), debt)
        total += m["home"] - debt
    d.check("vermogen totaal", nw["total_cents"], total)

    # vaste lasten per maand, buffer (3 maanden uitgaven), vrij spaargeld
    monthly_fixed = -sum(h.recurring.values())
    b = o["buffer"]
    d.check("vaste lasten per maand", b["monthly_fixed_cents"], monthly_fixed, tol=1)
    hist = h.complete_before(cur, 6)
    daily_month = statistics.median([h.flows(p)["daily"] for p in hist])
    costs = monthly_fixed + daily_month
    d.check("uitgaven per maand", b["monthly_costs_cents"], costs, tol=1)
    target = 3 * costs
    d.check("buffer doel", b["target_cents"], target, tol=300)
    saved = min(h.balance("sav"), b["target_cents"])
    d.check("buffer gespaard", b["saved_cents"], saved)
    d.check("buffer maanden", b["months"], round(saved / costs, 1))
    d.check("vrij spaargeld", o["free"]["savings"]["free_cents"], h.balance("sav") - saved)

    # Nog te besteden at payday, before the low-point rule: SPEC 9
    # from the day after the last bank row up to payday (exclusive): what is still due,
    # other income meant for this period, the card and a median day of daily spending each day
    free = o["free"]
    as_of = max(p.day for p in h.pays if p.acct == "chk")
    payday = h.bounds(cur)[1]
    d.check("betaaldag", free["payday"], payday.isoformat())
    rates = [h.flows(p)["daily"] / (h.bounds(p)[1] - h.bounds(p)[0]).days for p in hist]
    rate = statistics.median(rates)
    days = (payday - min(as_of + timedelta(days=1), h.today)).days
    window = [p for p in h.future if p.series and p.acct == "chk" and as_of < p.day < payday]
    due = [p for p in window if sim.CATS[p.bakje] in ("fixed", "saving")]
    income_due = [p for p in window if sim.CATS[p.bakje] == "income" and (p.meant or p.day) < payday]
    want_end = (h.balance("chk") + sum(p.cents for p in due) + sum(p.cents for p in income_due)
                - (h.card_outstanding() if "cc" in ids else 0) - round(rate * days))
    d.check("dagtempo", free["daily_rate_cents"], rate, tol=1)
    d.check("nog te besteden op betaaldag", free["total_cents"], want_end, tol=days + 2)
    return d


@pytest.mark.parametrize("make", [sim.family, sim.renter], ids=["gezin", "huurder"])
def test_simulated_household(world, make):
    h = make()
    c, w = world(h)
    wrong = classify_and_fix(c, w["app"], h, w["ids"])
    d = compare(c, h, w["ids"])
    d.extend(f"bakje herkend: {x}" for x in wrong)
    d.report()
