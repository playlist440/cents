"""Subscriptions entered by hand: paid privately they are listed in Vaste lasten and in the
subscriptions total, never in the budget figures; paid with a credit card (1.17) they are a card
purchase on every due day and count like any fixed cost."""

from __future__ import annotations

from datetime import date

from book import book, today  # noqa: F401  (fixtures)


def test_manual_subscription_listed_not_counted(client, book, today):
    today("2026-11-19")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.monthly(chk, "2026-01-20", 10, 300000, "salaris", "Werkgever")
    book.monthly(chk, "2026-01-01", 10, -100000, "wonen", "Verhuurder", method="debit")
    book.commit()
    before = client.get("/api/recurring").json()
    ov_before = client.get("/api/overview").json()
    r = client.post("/api/subscriptions", json={"name": "Spotify", "amount_cents": 1199, "frequency": "monthly",
                                                "start_date": "2025-03-31", "paid_from": "Privérekening"})
    assert r.status_code == 200, r.text
    s = r.json()
    assert s["manual"] and s["next_date"] == "2026-11-30" and s["per_year_cents"] == 1199 * 12
    for freq, nxt in (("weekly", "2026-11-23"), ("4-weekly", "2026-12-07"), ("yearly", "2027-03-31")):
        x = client.post("/api/subscriptions", json={"name": f"X {freq}", "amount_cents": 500, "frequency": freq,
                                                    "start_date": "2025-03-31"}).json()
        assert x["next_date"] == nxt, (freq, x["next_date"])
        client.delete(f"/api/subscriptions/{x['id']}")
    after = client.get("/api/recurring").json()
    assert after["monthly_out_cents"] == before["monthly_out_cents"]
    assert after["subscriptions"]["per_month_cents"] == before["subscriptions"]["per_month_cents"] + 1199
    assert any(i["key"] == f"manual:{s['id']}" for i in after["items"])
    ov = client.get("/api/overview").json()
    assert ov.get("left_cents") == ov_before.get("left_cents")
    # stop, then delete
    s2 = client.patch(f"/api/subscriptions/{s['id']}", json={"end_date": "2026-11-01"}).json()
    assert s2["status"] == "ended" and s2["next_date"] is None
    assert client.delete(f"/api/subscriptions/{s['id']}").json() == {"ok": True}
    assert client.delete(f"/api/subscriptions/{s['id']}").status_code == 404
    bad = client.post("/api/subscriptions", json={"name": "X", "amount_cents": 0, "frequency": "monthly", "start_date": "2026-01-01"})
    assert bad.status_code == 422


def test_manual_subscription_in_calendar_and_besparen(client, book, today):
    today("2026-11-19")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.monthly(chk, "2026-01-20", 10, 300000, "salaris", "Werkgever")
    book.monthly(chk, "2026-01-01", 10, -100000, "wonen", "Verhuurder", method="debit")
    book.commit()
    cal0 = client.get("/api/calendar", params={"period": "2026-11"}).json()
    s = client.post("/api/subscriptions", json={"name": "Krant", "amount_cents": 400, "frequency": "weekly",
                                                "start_date": "2026-10-05"}).json()
    cal = client.get("/api/calendar", params={"period": "2026-11"}).json()
    days = [d["date"] for d in cal["days"] for i in d["items"] if i.get("manual")]
    assert days == ["2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30"]
    assert cal["out"] == cal0["out"]                      # not in the totals
    b = client.get("/api/besparen").json()
    assert any(i.get("manual") and i["name"] == "Krant" for i in b["subscriptions"]["items"])
    client.delete(f"/api/subscriptions/{s['id']}")


def test_card_subscription_explains_the_settlement(client, book, today):
    """1.17: a subscription paid with the credit card is a card purchase on every due day: the
    settlement gets smaller, the amount is in the subscription's bakje, never counted twice."""
    today("2026-11-19")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    card = book.account("Creditcard", "credit")
    book.monthly(chk, "2026-01-20", 11, 300000, "salaris", "Werkgever")
    book.monthly(chk, "2026-01-01", 11, -100000, "wonen", "Verhuurder", method="debit")
    book.tx(chk, "2026-11-02", -5000, "creditcard", "ICS", to=card)      # October's card bill
    book.commit()
    cats = book.cats
    rec0 = client.get("/api/recurring").json()
    s = client.post("/api/subscriptions", json={
        "name": "Streamflix", "amount_cents": 1299, "frequency": "monthly", "start_date": "2026-10-03",
        "category_id": cats["abonnementen"], "card_account_id": card}).json()
    assert s["via_card"] and s["card_account_id"] == card and s["next_date"] == "2026-12-03"
    rows = book.conn.execute("SELECT date, amount_cents, category_id, manual FROM transactions "
                             "WHERE manual_sub_id = ? ORDER BY date", (s["id"],)).fetchall()
    assert [tuple(r) for r in rows] == [("2026-10-03", -1299, cats["abonnementen"], 1),
                                        ("2026-11-03", -1299, cats["abonnementen"], 1)]
    from cents.services import ledger
    lg = ledger.get(book.conn)
    bill = next(r for r in lg.rows if r["category_key"] == "creditcard")
    assert bill["bucket"][2] == 5000 - 1299                  # the October purchase explains part of it
    nov = lg.period("2026-11")
    f = lg.flows_for(nov)
    assert f.spent.get(cats["abonnementen"]) == 1299
    # a fixed cost like any other; in the subscriptions total once
    rec = client.get("/api/recurring").json()
    assert rec["monthly_out_cents"] == rec0["monthly_out_cents"] + 1299
    assert rec["subscriptions"]["per_month_cents"] == rec0["subscriptions"]["per_month_cents"] + 1299
    assert sum(1 for i in rec["items"] if i["key"] == f"manual:{s['id']}") == 1
    # a card purchase typed over from the ICS overview replaces the generated one (no double)
    r = client.post("/api/transactions", json={"account_id": card, "date": "2026-11-04", "amount_cents": -1299,
                                               "merchant_name": "STREAMFLIX.COM AMSTERDAM"})
    assert r.status_code == 200, r.text
    n = book.conn.execute("SELECT COUNT(*) FROM transactions WHERE manual_sub_id = ?", (s["id"],)).fetchone()[0]
    assert n == 1
    lg = ledger.get(book.conn)
    assert sum(-r["amount_cents"] for r in lg.rows if r["account_type"] == "credit" and r["date"] >= "2026-11-01") == 1299
    # the generated purchase cannot be deleted on its own
    gen = book.conn.execute("SELECT id FROM transactions WHERE manual_sub_id = ?", (s["id"],)).fetchone()[0]
    assert client.delete(f"/api/transactions/{gen}").status_code == 400
    # stopped: no more purchases after the end; paid privately: out of the budget figures
    client.patch(f"/api/subscriptions/{s['id']}", json={"end_date": "2026-10-10"})
    assert [r[0] for r in book.conn.execute("SELECT date FROM transactions WHERE manual_sub_id = ?", (s["id"],))] == ["2026-10-03"]
    client.patch(f"/api/subscriptions/{s['id']}", json={"end_date": None, "card_account_id": None})
    assert not book.conn.execute("SELECT 1 FROM transactions WHERE manual_sub_id = ?", (s["id"],)).fetchone()
    rec2 = client.get("/api/recurring").json()
    assert rec2["monthly_out_cents"] == rec0["monthly_out_cents"]
    assert client.post("/api/subscriptions", json={"name": "X", "amount_cents": 100, "frequency": "monthly",
                                                   "start_date": "2026-01-01", "card_account_id": chk}).status_code == 422
    client.delete(f"/api/subscriptions/{s['id']}")


def test_card_subscription_and_card_file(client, book, today):
    """An imported card file with the same purchase replaces the generated one."""
    from cents.services import manual_subs
    t = {"merchant_name": "SPOTIFY P1234", "description": "SPOTIFY P1234", "merchant_key": "spotify"}
    assert manual_subs.same_purchase("Spotify", 1199, date(2026, 11, 3), {**t, "date": "2026-11-05", "amount_cents": -1199})
    assert manual_subs.same_purchase("Spotify", 1199, date(2026, 11, 3), {**t, "date": "2026-11-01", "amount_cents": -1250})
    assert manual_subs.same_purchase("Spotify", 1199, date(2026, 11, 3), {**t, "date": "2026-11-09", "amount_cents": -1199})
    assert not manual_subs.same_purchase("Spotify", 1199, date(2026, 11, 3), {**t, "date": "2026-11-11", "amount_cents": -1199})
    assert not manual_subs.same_purchase("Spotify", 1199, date(2026, 11, 3), {**t, "date": "2026-11-03", "amount_cents": -2500})
    assert not manual_subs.same_purchase("Netflix", 1199, date(2026, 11, 3), {**t, "date": "2026-11-03", "amount_cents": -1199})


def test_card_subscription_expected_before_payday(client, book, today):
    """Nog te besteden keeps a card subscription due before payday aside, once."""
    today("2026-11-19")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    card = book.account("Creditcard", "credit")
    book.monthly(chk, "2026-01-25", 10, 300000, "salaris", "Werkgever")
    book.monthly(chk, "2026-01-01", 11, -100000, "wonen", "Verhuurder", method="debit")
    book.tx(chk, "2026-11-18", 0, "unsorted", "x", balance=200000)
    book.commit()
    ov0 = client.get("/api/overview").json()
    client.post("/api/subscriptions", json={"name": "Cloudopslag", "amount_cents": 999, "frequency": "monthly",
                                            "start_date": "2026-09-22", "card_account_id": card,
                                            "category_id": book.cats["abonnementen"]})
    ov = client.get("/api/overview").json()
    # 22 Nov is still to come (999), 22 Sep and 22 Oct are outstanding on the card (1998)
    assert ov0["free"]["total_cents"] - ov["free"]["total_cents"] == 999 + 1998
    assert ov["free"]["credit_cents"] == 1998 and ov["free"]["fixed_until_payday_cents"] == 999
    assert ov["fixed_upcoming_cents"] == 999


def test_subscriptions_view(client, book, today):
    """GET /subscriptions: the one list (recognised + by hand), totals equal to /recurring,
    since, price history, paid how, and the ones that seem to have stopped."""
    today("2026-11-19")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    card = book.account("Creditcard", "credit")
    book.monthly(chk, "2026-01-20", 10, 300000, "salaris", "Werkgever")
    book.monthly(chk, "2026-01-05", 5, -1199, "abonnementen", "Muziekdienst", method="debit")
    book.monthly(chk, "2026-06-05", 6, -1299, "abonnementen", "Muziekdienst", method="debit")
    book.monthly(chk, "2025-11-10", 11, -899, "abonnementen", "Oudeflix", method="debit")  # stopped after September
    book.commit()
    client.post("/api/subscriptions", json={"name": "Krant", "amount_cents": 2500, "frequency": "monthly",
                                            "start_date": "2026-02-01", "card_account_id": card,
                                            "category_id": book.cats["abonnementen"]})
    client.post("/api/subscriptions", json={"name": "Puzzelblad", "amount_cents": 3000, "frequency": "yearly",
                                            "start_date": "2026-04-01"})
    s = client.get("/api/subscriptions").json()
    rec = client.get("/api/recurring").json()
    assert (s["per_month_cents"], s["per_year_cents"], s["count"]) == (
        rec["subscriptions"]["per_month_cents"], rec["subscriptions"]["per_year_cents"], rec["subscriptions"]["count"])
    by = {i["name"]: i for i in s["items"]}
    assert set(by) == {"Muziekdienst", "Krant", "Puzzelblad"}
    assert by["Muziekdienst"]["paid"] == "bank" and by["Muziekdienst"]["since"] == "2026-01-05"
    assert [p["amount_cents"] for p in by["Muziekdienst"]["prices"]] == [-1199, -1299]
    assert by["Krant"]["paid"] == "card" and by["Puzzelblad"]["paid"] == "private"
    assert by["Krant"]["since"] == "2026-02-01"
    assert [i["name"] for i in s["stopped"]] == ["Oudeflix"]
