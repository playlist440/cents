"""Audit "getallen, tijdvensters en woorden" (2026-12-07, release 1.25): one meaning per word.
Made-up data only."""

from __future__ import annotations

from book import book, today  # noqa: F401
from cents.services import insights, periods

E = "€\xa0"

MONTHS = ["2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02"]


def test_h1_recap_networth_is_the_period_with_its_dates(client, book, today):
    """Maand begint op de 25e: 'november' is 25 okt – 24 nov, also for the vermogen in Terugblik."""
    client.patch("/api/settings", json={"month_start_day": 25})
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    sav = book.account("Spaar", "savings", "NL02TEST0000000002")
    book.tx(chk, "2025-06-25", 300000, "salaris", "Werkgever", balance=300000)
    for d, bal in [("2025-10-24", 100000), ("2025-10-26", 200000), ("2025-11-26", 300000)]:
        book.tx(sav, d, 100000, "intern", "Betaal", kind="transfer", method="internal", balance=bal)
    book.commit()
    today("2026-01-10")
    r = client.get("/api/recap", params={"period": "2025-11"}).json()
    nw = r["networth"]
    assert (r["from"], r["to"]) == ("2025-10-25", "2025-11-24")
    assert (nw["start_date"], nw["end_date"]) == ("2025-10-24", "2025-11-24")
    assert nw["start_cents"] == 300000 + 100000 and nw["end_cents"] == 300000 + 200000


def test_period_label_with_dates():
    p = periods.period_for(periods.date(2026, 11, 3), 25)
    assert periods.label_with_dates(p, 25) == "november 2026 (25 okt – 24 nov)"
    q = periods.period_for(periods.date(2026, 11, 3), 1)
    assert periods.label_with_dates(q, 1) == q.label


def test_h3_interest_alone_makes_no_month(client, book, today):
    """Interest on the savings account for a year, the checking account for four months: the
    window and the averages are the four months of the checking account."""
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    sav = book.account("Spaar", "savings", "NL02TEST0000000002")
    for y, m in [(2025, k) for k in range(1, 13)] + [(2026, 1), (2026, 2)]:
        book.tx(sav, f"{y}-{m:02d}-01", 500, "inkomen-overig", "Rente", method="interest")
    for m in MONTHS[2:]:
        book.tx(chk, f"{m}-01", -100000, "wonen", "Verhuurder", method="debit")
        book.tx(chk, f"{m}-10", -50000, "boodschappen", "Supermarkt", method="card")
        book.tx(chk, f"{m}-25", 300000, "salaris", "Werkgever")
    book.tx(chk, "2026-03-01", -100000, "wonen", "Verhuurder", method="debit", balance=100000)
    book.commit()
    today("2026-03-10")
    h = client.get("/api/overview").json()["health"]
    assert h["months"] == 4
    assert h["fixed"]["cents"] == 100000
    assert h["saving"]["saved_cents"] == 0                 # interest is income, no saving


def test_opbouw_savings_to_investment_moves_gespaard_to_belegd(client, book, today):
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    sav = book.account("Spaar", "savings", "NL02TEST0000000002")
    inv = book.account("Broker", "investment", "NL03TEST0000000003")
    for m in MONTHS:
        book.tx(chk, f"{m}-01", -100000, "wonen", "Verhuurder", method="debit")
        book.tx(chk, f"{m}-25", 300000, "salaris", "Werkgever")
    book.tx(sav, "2026-02-10", -500000, "intern", "Broker", kind="transfer", to=inv, method="internal", balance=100000)
    book.tx(chk, "2026-03-01", -100000, "wonen", "Verhuurder", method="debit", balance=100000)
    book.commit()
    today("2026-03-10")
    o = client.get("/api/overview", params={"period": "2026-02"}).json()
    assert (o["saved_cents"], o["invested_cents"], o["built_cents"]) == (-500000, 500000, 0)
    assert o["result_cents"] == 200000                    # the move is no spending


def test_h4_woonlasten_and_vaste_lasten_are_what_was_paid(client, book, today):
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    for m in MONTHS:
        book.tx(chk, f"{m}-01", -100000, "wonen", "Verhuurder", method="debit")
        book.tx(chk, f"{m}-05", -10000, "energie", "Energiebedrijf", method="debit")
        book.tx(chk, f"{m}-25", 300000, "salaris", "Werkgever")
    book.tx(chk, "2026-01-15", -120000, "energie", "Energiebedrijf Jaarafrekening", method="debit")
    book.tx(chk, "2026-03-01", -100000, "wonen", "Verhuurder", method="debit", balance=100000)
    book.commit()
    today("2026-03-10")
    h = client.get("/api/overview").json()["health"]
    assert h["months"] == 6
    assert h["housing"]["cents"] == 110000 + 20000         # the yearly bill, spread over 6 months
    assert h["fixed"]["cents"] >= h["housing"]["cents"]


def test_h5_the_chip_compares_with_normal_so_far(client, book, today):
    """One big shop on the 2nd every month: on the 10th it is just normal, not 'meer dan normaal'."""
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    for m in MONTHS:
        book.tx(chk, f"{m}-01", -100000, "wonen", "Verhuurder", method="debit")
        book.tx(chk, f"{m}-25", 300000, "salaris", "Werkgever")
        book.tx(chk, f"{m}-02", -40000, "boodschappen", "Supermarkt", method="card")
    book.tx(chk, "2026-03-01", -100000, "wonen", "Verhuurder", method="debit")
    book.tx(chk, "2026-03-02", -40000, "boodschappen", "Supermarkt", method="card")
    book.tx(chk, "2026-03-09", -500, "boodschappen", "Bakker", method="card", balance=100000)
    book.commit()
    today("2026-03-10")
    o = client.get("/api/overview").json()
    c = next(c for c in o["categories"] if c["category_id"] == book.cats["boodschappen"])
    assert c["normal_so_far_cents"] == 40000 and c["spent_cents"] == 40500
    past = client.get("/api/overview", params={"period": "2026-02"}).json()
    assert all(c["normal_so_far_cents"] is None for c in past["categories"])


def _tempo_book(book, results):
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    for m, extra in results:
        book.tx(chk, f"{m}-01", -100000, "wonen", "Verhuurder", method="debit")
        book.tx(chk, f"{m}-20", 150000, "salaris", "Werkgever")
        if extra:
            book.tx(chk, f"{m}-15", extra, "winkelen", "Winkel", method="card")
    book.tx(chk, "2026-03-01", -100000, "wonen", "Verhuurder", method="debit", balance=100000)
    book.commit()


def test_h6_sinds_only_for_an_unbroken_run(client, book, today):
    _tempo_book(book, [("2025-11", 0), ("2025-12", 0), ("2026-01", -150000), ("2026-02", -150000)])
    today("2026-03-10")
    t = client.get("/api/overview").json()["tempo"]
    assert t["since"] is None and (t["from"], t["to"]) == ("2025-12", "2026-02")
    o = client.get("/api/overview").json()
    assert [i["title"] for i in insights.tempo(o)] == [f"{E}500 per maand tekort, gem. december–februari"]


def test_h6_sinds_for_a_run_of_three(client, book, today):
    _tempo_book(book, [("2025-11", 0), ("2025-12", -150000), ("2026-01", -150000), ("2026-02", -150000)])
    today("2026-03-10")
    t = client.get("/api/overview").json()["tempo"]
    assert t["since"] == "2025-12" and t["run_avg_cents"] == -100000
    o = client.get("/api/overview").json()
    assert [i["title"] for i in insights.tempo(o)] == [f"{E}1.000 per maand tekort sinds december"]


def test_h7_rent_around_the_turn_of_the_month(client, book, today):
    """Rent on the 30th, 1st or 31st: the usual day is around the turn, not the 16th."""
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    for d in ["2025-08-30", "2025-10-01", "2025-10-31", "2025-12-01", "2025-12-31", "2026-01-30"]:
        book.tx(chk, d, -100000, "wonen", "Verhuurder", method="debit")
    for m in ["2025-08", "2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02"]:
        book.tx(chk, f"{m}-25", 300000, "salaris", "Werkgever")
    book.tx(chk, "2026-03-02", -100000, "wonen", "Verhuurder", method="debit")
    book.tx(chk, "2026-03-09", -500, "boodschappen", "Bakker", method="card", balance=100000)
    book.commit()
    today("2026-03-10")
    c = client.get("/api/calendar", params={"period": "2026-03"}).json()
    days = [d["date"] for d in c["days"] for it in d["items"] if it["name"] == "Verhuurder"]
    assert days and all(d[8:] in ("01", "02", "29", "30", "31") for d in days)
