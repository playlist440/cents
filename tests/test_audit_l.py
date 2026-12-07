"""Audit "getallen, tijdvensters en woorden" (2026-12-07), the L points (release 1.29).
Made-up data only."""

from __future__ import annotations

from datetime import date

from book import book, today  # noqa: F401
from cents.services import checks, insights, periods, recurring

d = date.fromisoformat


def test_l3_recent_is_three_full_months_and_the_running_one():
    assert periods.RECENT_MONTHS == 3
    assert periods.recent_since(1, d("2026-12-07")) == d("2026-09-01")
    assert periods.recent_since(25, d("2026-12-07")) == d("2026-08-25")   # period 2026-12 runs from 25 Nov


def test_l5_more_than_normal_needs_25_euro_and_20_percent():
    assert insights.more_than_normal(12500, 10000)            # +25 = 25 %
    assert not insights.more_than_normal(12400, 10000)        # under 25 euro
    assert not insights.more_than_normal(110000, 100000)      # +100 but only 10 %


def test_l11_quarterly_and_yearly_step_in_calendar_months():
    q = {"status": "active", "frequency": "quarterly", "next_date": "2026-01-31", "day_of_month": None}
    assert recurring.occurrences(q, d("2026-01-01"), d("2027-01-01")) == [
        d("2026-01-31"), d("2026-04-30"), d("2026-07-31"), d("2026-10-31")]
    y = {"status": "active", "frequency": "yearly", "next_date": "2026-03-15", "day_of_month": None}
    assert recurring.occurrences(y, d("2026-01-01"), d("2028-01-01")) == [d("2026-03-15"), d("2027-03-15")]
    assert recurring.add_months(d("2024-02-29"), 12) == d("2025-02-28")


def test_l12_missing_months_are_periods():
    # month starts on the 25th: 26 Jan and 24 Feb fall in one period (2026-02), 26 Mar in 2026-04
    assert checks._months_between("2026-01-26", "2026-03-26", 25) == ["2026-02", "2026-03", "2026-04"]
    assert checks._months_between("2026-01-05", "2026-03-05") == ["2026-01", "2026-02", "2026-03"]


def test_l8_period_data_until_is_the_newest_imported_day(client, book, today):
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.tx(chk, "2026-03-02", -4000, "boodschappen", "Supermarkt", method="card")
    book.commit()
    today("2026-03-20")
    p = client.get("/api/overview").json()["period"]
    assert p["is_current"] and p["data_until"] == "2026-03-05"     # newest row + 3 days, not today
