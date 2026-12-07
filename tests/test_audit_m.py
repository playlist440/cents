"""Audit "getallen, tijdvensters en woorden" (2026-12-07), the M points (release 1.26).
Made-up data only."""

from __future__ import annotations

from datetime import date

from book import book, today  # noqa: F401
from cents.services import goals

MONTHS = ["2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02"]


def _household(book, chk=None):
    chk = chk or book.account("Betaal", "checking", "NL01TEST0000000001")
    for m in MONTHS:
        book.tx(chk, f"{m}-01", -100000, "wonen", "Verhuurder", method="debit")
        book.tx(chk, f"{m}-28", -10000, "verzekeringen", "Verzekeraar", method="debit")
        book.tx(chk, f"{m}-25", 300000, "salaris", "Werkgever")
        book.tx(chk, f"{m}-10", -40000, "boodschappen", "Supermarkt", method="card")
    return chk


def test_m1_month_tile_stops_at_the_end_of_the_month(client, book, today):
    """After the salary the payday horizon runs into April: April's rent is no 'nog' of March."""
    chk = _household(book)
    book.tx(chk, "2026-03-01", -100000, "wonen", "Verhuurder", method="debit")
    book.tx(chk, "2026-03-10", -40000, "boodschappen", "Supermarkt", method="card")
    book.tx(chk, "2026-03-25", 300000, "salaris", "Werkgever", balance=400000)
    book.commit()
    today("2026-03-26")
    o = client.get("/api/overview").json()
    assert o["fixed_upcoming_cents"] == 10000                       # the insurance on the 28th only
    names = {u["name"] for u in o["upcoming"]}
    assert "Verhuurder" in names                                    # Binnenkort still runs until payday


def test_m8_deposits_are_counted_per_period():
    d = date.fromisoformat
    assert goals.months_between(d("2026-01-31"), d("2026-03-01")) == 1      # 1 Feb
    assert goals.months_between(d("2026-01-01"), d("2026-03-31")) == 3      # 1 Jan, 1 Feb, 1 Mar
    assert goals.months_between(d("2026-11-30"), d("2026-12-01")) == 0
    assert goals.months_between(d("2026-03-15"), d("2026-06-01")) == 2      # 1 Apr, 1 May
    # Maand begint op de 25e: deposits on 25 Mar, 25 Apr, 25 May before 1 Jun
    assert goals.months_between(d("2026-03-15"), d("2026-06-01"), 25) == 3
    assert goals.months_between(d("2026-03-25"), d("2026-04-20"), 25) == 1  # today is its first day


def test_m9_season_month_is_the_period_month(client, book, today):
    """Maand begint op de 25e: a target on 28 Dec falls in the January period."""
    client.patch("/api/settings", json={"month_start_day": 25})
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.account("Spaar", "savings")
    book.tx(chk, "2025-12-25", 300000, "salaris", "Werkgever", balance=300000)
    book.commit()
    today("2026-03-10")
    pot = client.post("/api/goals", json={"name": "Kerst", "kind": "season", "target_cents": 120000,
                                          "target_date": "2026-12-28"}).json()
    assert pot["peak"] == "2027-01"


def test_m10_recap_fixed_per_month_is_what_was_paid(client, book, today):
    _household(book)
    book.commit()
    today("2026-03-15")
    # 2026 so far: January and February are full, the running March does not count
    rec = client.get("/api/recap", params={"year": "2026"}).json()["recurring"]
    assert (rec["months"], rec["per_month_cents"]) == (2, 110000)
    rec = client.get("/api/recap", params={"year": "2025"}).json()["recurring"]
    assert (rec["months"], rec["per_month_cents"]) == (4, 110000)


def test_m11_merchant_window_and_sign(client, book, today):
    chk = _household(book)
    book.tx(chk, "2025-01-10", -40000, "boodschappen", "Supermarkt", method="card")   # outside 13 periods
    book.tx(chk, "2026-02-12", 5000, "boodschappen", "Supermarkt", method="card")     # a refund
    book.commit()
    today("2026-03-15")
    tx = client.get("/api/transactions", params={"q": "Supermarkt"}).json()
    tid = next(t["id"] for t in (tx["items"] if isinstance(tx, dict) else tx) if t["amount_cents"] == -40000)
    m = client.get(f"/api/transactions/{tid}").json()["merchant"]
    assert m["since"] == "2025-03-01"
    assert m["count"] == 7 and m["count_all"] == 8
    assert m["typical_cents"] == 40000
    assert len(m["months"]) == 13 and m["months"][-2] == 35000          # February: net of the refund
    assert m["months"][-1] == 0 and m["total_12m_cents"] == sum(m["months"])


def test_m12_unsorted_income_stays_out_of_the_twelve_months(client, book, today):
    chk = _household(book)
    book.tx(chk, "2026-02-14", 400000, "unsorted", "Koper auto")
    book.commit()
    today("2026-03-15")
    feb = client.get("/api/overview", params={"period": "2026-02"}).json()
    assert feb["income_cents"] == 700000 and feb["unsorted_income_cents"] == 400000
    h = client.get("/api/overview").json()["health"]
    assert h["income_cents"] == 300000


def test_m7_private_subscriptions_are_said_apart(client, book, today):
    """A subscription paid privately is in the list, never in the budget: the total says so."""
    _household(book)
    book.commit()
    today("2026-03-15")
    before = client.get("/api/recurring").json()["subscriptions"]
    client.post("/api/subscriptions", json={"name": "Spotify", "amount_cents": 1199, "frequency": "monthly",
                                            "start_date": "2025-03-31", "paid_from": "Privérekening"})
    after = client.get("/api/recurring").json()["subscriptions"]
    assert after["private_per_month_cents"] == before["private_per_month_cents"] + 1199
    assert after["per_month_cents"] == before["per_month_cents"] + 1199
