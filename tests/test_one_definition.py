"""One definition per concept (audit 2026-12, A1–A12): each shared figure comes from one
function and every screen shows the same number. The small household of test_outlook (today
15 March 2026, balances of 14 March, salary on the 25th)."""

from __future__ import annotations

from book import book, today  # noqa: F401  (fixtures)
from cents.services import ledger, outlook
from test_mortgage import PAY, _household as mortgage_household, _setup as mortgage_setup
from test_outlook import MONTHS, household, overview, set_assumption


def with_missed_policy(book):
    """household + a policy on the 5th that did not come in March: one overdue fixed cost."""
    chk, sav = household(book)
    for m in MONTHS:
        book.tx(chk, f"{m}-05", -4000, "verzekeringen", "Polis", method="debit")
    book.commit()
    return chk, sav


def test_hero_shortfall_is_the_warning_with_a_floor(client, book):
    """A2: the floor decides when the warning appears; hero and warning show the same amount
    and the same date."""
    household(book)
    set_assumption(client, "checking_floor_cents", {"cents": 180000})
    o = overview(client)
    f, w = o["free"], o["checking_warning"]
    assert w is not None and f["total_cents"] < 0
    assert -f["total_cents"] == w["short_cents"] == w["floor_cents"] - w["low_cents"]
    assert f["low_date"] == w["date"]
    assert f["floor_cents"] == 180000


def test_no_shortfall_without_a_warning(client, book):
    household(book)
    o = overview(client)
    assert o["checking_warning"] is None and o["free"]["total_cents"] > 0 and o["free"]["floor_cents"] == 0


def test_still_to_come_is_one_horizon(client, book):
    """A6/A7: the tile "nog", the popup, Binnenkort and the Kalender use the same items until
    payday, and the same "nog niet afgeschreven"."""
    with_missed_policy(book)
    o = overview(client)
    f = o["free"]
    cal = client.get("/api/calendar").json()
    # still to come: the insurance on the 20th (not April's rent, not the policy)
    assert o["fixed_upcoming_cents"] == f["fixed_until_payday_cents"] == cal["out"]["expected_cents"] == 10000
    assert sum(-u["amount_cents"] for u in o["upcoming"] if not u["overdue"]) == 10000
    assert all(u["date"] < f["payday"] for u in o["upcoming"])
    assert cal["out"]["until"] == f["payday"]
    # nog niet afgeschreven: the policy of the 5th, everywhere
    assert o["fixed_overdue_cents"] == f["fixed_overdue_cents"] == cal["out"]["missed_cents"] == 4000
    assert [u["name"] for u in o["upcoming"] if u["overdue"]] == ["Polis"]
    assert [x["name"] for x in f["fixed_overdue"]] == ["Polis"]
    missed = [(d["date"], i["name"]) for d in cal["days"] for i in d["items"] if i["status"] == "missed"]
    assert missed == [("2026-03-05", "Polis")]


def test_kalender_totals_leave_savings_out(client, book):
    household(book)
    cal = client.get("/api/calendar?period=2026-02").json()
    paid = [i for d in cal["days"] for i in d["items"] if i["status"] == "paid" and i["direction"] == "out"]
    assert any(i["name"] == "Spaar" for i in paid)                 # shown in the grid …
    assert cal["out"]["paid_cents"] == sum(-i["amount_cents"] for i in paid if i["name"] != "Spaar")


def test_one_day_count(client, book, today):
    """A8: with a balance of today, the days of daily spending are the days left."""
    household(book)
    today("2026-03-14")
    f = overview(client)["free"]
    assert f["daily_days"] == f["days_left"] == 11                 # 14 … 24 March


def test_health_fixed_share_is_amount_over_income(client, book):
    """A4/A9: one vaste lasten per maand (repayment included) over one inkomen per maand."""
    household(book)
    o = overview(client)
    h = o["health"]
    assert h["fixed"]["share"] == round(h["fixed"]["cents"] / h["income_cents"], 3)
    assert "rest_cents" not in h["fixed"]                          # "over per maand" is tempo
    rec = client.get("/api/recurring").json()
    assert rec["share_of_income"] == h["fixed"]["share"] and rec["income_cents"] == h["income_cents"]


def test_mortgage_counts_once_and_from_one_split(client, book, today):
    """A4/A11: the % includes the repayment (so woonlasten never exceeds it) and "waarvan
    aflossing" on Vaste lasten is the same split as on the mortgage item."""
    today("2026-11-15")
    mortgage_household(book)
    mortgage_setup(client)
    h = client.get("/api/overview").json()["health"]
    assert h["fixed"]["cents"] == PAY and h["fixed"]["share"] >= h["housing"]["share"]
    rec = client.get("/api/recurring").json()
    item = next(i for i in rec["items"] if i.get("repaid_per_month_cents"))
    assert rec["repaid_cents"] == item["repaid_per_month_cents"] > 0


def test_over_per_maand_is_tempo(client, book):
    """A5: outlook.monthly_net is the tempo's average (the single "over per maand")."""
    household(book)
    o = overview(client)
    lg = ledger.build(book.conn)
    assert outlook.monthly_net(lg) == o["tempo"]["avg_net_cents"] == outlook.tempo(lg)["avg_net_cents"]


def test_left_over_never_suggests_a_potje_next_to_a_shortfall(client, book, today):
    """A1: "naar een potje?" only for money the hero says is there, at most Nog te besteden."""
    chk, _ = household(book)
    book.tx(chk, "2026-03-25", 300000, "salaris", "Werkgever")
    book.tx(chk, "2026-04-02", -100, "boodschappen", "Supermarkt", method="card", balance=400000)
    book.commit()
    today("2026-04-03")
    left = lambda: next(i for i in overview(client)["insights"] if i["kind"] == "left_over")  # noqa: E731
    ok = left()
    assert "potje" in ok["title"]
    set_assumption(client, "checking_floor_cents", {"cents": 5000000})
    o = overview(client)
    assert o["free"]["total_cents"] < 0 and o["checking_warning"]
    short = next((i for i in o["insights"] if i["kind"] == "left_over"), None)
    assert short is None or "potje" not in short["title"]
