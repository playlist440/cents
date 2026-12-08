"""Natelling 1.26–1.29 (release 1.30), verzonnen data: eenmalig aan beide kanten (H1, H2, M1, M2,
M5), bezitting gekocht van de betaalrekening (M3), partijen met meer posten in de checklist (M4)
en vensters volgens de woordenlijst (L4)."""

from __future__ import annotations

from book import book, today  # noqa: F401  (fixtures)

SAV_IBAN = "NL22TEST0000000002"
CAR = 1500000


def base(book, today):
    today("2026-11-15")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.monthly(chk, "2025-01-20", 23, 400000, "salaris", "Werkgever")
    book.monthly(chk, "2025-01-01", 23, -120000, "wonen", "Verhuurder", method="debit")
    book.monthly(chk, "2025-01-05", 23, -20000, "boodschappen", "Supermarkt", method="card")
    return chk


def savings(book, chk, mirror=False):
    sav = book.account("Spaar", "savings", SAV_IBAN)
    book.conn.execute("UPDATE accounts SET role = 'pots' WHERE id = ?", (sav,))
    ids = book.monthly(chk, "2025-01-21", 22, -30000, "sparen", "Spaar", to=sav)
    if mirror:
        for tid in ids:
            d = book.conn.execute("SELECT date FROM transactions WHERE id = ?", (tid,)).fetchone()[0]
            book.tx(sav, d, 30000, "sparen", "Betaal", to=chk)
    return sav


def once(client, tid, on=True):
    assert client.patch(f"/api/transactions/{tid}", json={"once": on}).status_code == 200


def test_tempo_leaves_one_offs_out(client, book, today):
    chk = base(book, today)
    car = book.tx(chk, "2026-09-10", -CAR, "boodschappen", "Autobedrijf")
    book.commit()
    o = client.get("/api/overview").json()
    assert o["tempo"]["avg_net_cents"] < 0 and any(i["kind"] == "tempo" for i in o["insights"])
    once(client, car)
    o = client.get("/api/overview").json()
    t = o["tempo"]
    assert t["avg_net_cents"] == 400000 - 120000 - 20000 and t["once_cents"] == CAR
    assert next(m for m in t["months"] if m["period"] == "2026-09")["once_cents"] == CAR
    assert not any(i["kind"] == "tempo" for i in o["insights"])          # no "tekort" from a car


def test_pair_suggestion_and_withdrawal_out_of_erbij(client, book, today):
    chk = base(book, today)
    sav = savings(book, chk)
    w = book.tx(chk, "2026-09-09", CAR, "sparen", "Spaar", to=sav)
    car = book.tx(chk, "2026-09-10", -CAR, "boodschappen", "Autobedrijf")
    book.commit()
    items = [i for i in client.get("/api/review").json()["items"] if i["kind"] == "once"]
    item = next(i for i in items if i["tx_id"] == car)
    assert (item["pair_tx_id"], item["pair_amount_cents"]) == (w, CAR)
    assert not any(i["tx_id"] == w for i in items)                        # one card for the pair
    assert client.get("/api/goals").json()["room"]["saved_cents"] < 0     # the withdrawal pulls Erbij down
    once(client, car)
    once(client, w)
    room = client.get("/api/goals").json()["room"]
    assert room["saved_cents"] == 30000
    sep = next(m for m in room["per_month"] if m["period"] == "2026-09")
    assert sep["cents"] == 30000 - CAR and sep["once_cents"] == -CAR


def test_withdrawal_suggested_after_the_one_off(client, book, today):
    chk = base(book, today)
    sav = savings(book, chk)
    w = book.tx(chk, "2026-09-01", CAR - 50000, "sparen", "Spaar", to=sav)    # about the same, 9 days apart
    car = book.tx(chk, "2026-09-10", -CAR, "boodschappen", "Autobedrijf")
    book.commit()
    once(client, car)
    items = [i for i in client.get("/api/review").json()["items"] if i["kind"] == "once"]
    item = next(i for i in items if i["tx_id"] == w)
    assert item["reason"] == "withdrawal" and item["for_amount_cents"] == -CAR


def test_one_off_paid_from_the_savings_account(client, book, today):
    chk = base(book, today)
    sav = savings(book, chk, mirror=True)
    k = book.tx(sav, "2026-09-12", -CAR, "boodschappen", "Keukenzaak")
    book.commit()
    assert client.get("/api/goals").json()["room"]["saved_cents"] < 0
    once(client, k)
    room = client.get("/api/goals").json()["room"]
    assert room["saved_cents"] == 30000
    assert next(m for m in room["per_month"] if m["period"] == "2026-09")["once_cents"] == -CAR
    # Gespaard in the averages: the kitchen is no less saving
    y = client.get("/api/overview", params={"period": "2026"}).json()
    assert y["per_month"]["saved_cents"] == 30000


def test_money_in_can_be_a_one_off(client, book, today):
    chk = base(book, today)
    gift = book.tx(chk, "2026-10-03", 250000, "inkomen-overig", "Notaris")
    book.commit()
    items = [i for i in client.get("/api/review").json()["items"] if i["kind"] == "once"]
    assert next(i for i in items if i["tx_id"] == gift)["reason"] == "income"
    once(client, gift)
    t = client.get("/api/overview").json()["tempo"]
    assert t["avg_net_cents"] == 400000 - 120000 - 20000 and t["once_cents"] == -250000


def test_trends_per_bakje_without_one_offs(client, book, today):
    chk = base(book, today)
    k = book.tx(chk, "2026-06-10", -1200000, "boodschappen", "Keuken", method="card")
    book.commit()
    once(client, k)
    tr = client.get("/api/trends").json()
    cid = book.cats["boodschappen"]
    cat = next(c for c in tr["categories"] if c["category_id"] == cid)
    i = [p["period"] for p in tr["periods"]].index("2026-06")
    assert cat["cents"][i] == 1220000 and cat["once_cents"][i] == 1200000
    assert sum(cat["once_cents"]) == 1200000


def test_possession_bought_from_checking(client, book, today):
    chk = base(book, today)
    car = book.tx(chk, "2026-11-05", -2000000, "boodschappen", "Autobedrijf")
    book.commit()
    r = client.post("/api/assets", json={"kind": "possession", "name": "Auto", "tx_id": car, "life_months": 96})
    assert r.status_code == 200, r.text
    o = client.get("/api/overview").json()
    assert o["bought_cents"] == 2000000
    assert o["daily_cents"] < 100000                                     # no spending (only waardeverlies)
    assert o["net_cents"] == o["income_cents"] - o["fixed_cents"] - o["daily_cents"] - 2000000   # left checking
    y = client.get("/api/overview", params={"period": "2026"}).json()
    assert y["bought_cents"] == 2000000
    assert y["per_month"]["net_cents"] == 400000 - 120000 - 20000        # outside the averages


def test_possession_paid_from_savings_is_a_one_off(client, book, today):
    chk = base(book, today)
    sav = savings(book, chk, mirror=True)
    car = book.tx(sav, "2026-09-12", -CAR, "boodschappen", "Autobedrijf")
    book.commit()
    r = client.post("/api/assets", json={"kind": "possession", "name": "Auto", "tx_id": car, "life_months": 96})
    assert r.status_code == 200, r.text
    assert client.get("/api/goals").json()["room"]["saved_cents"] == 30000


def _post(client, key):
    cl = client.get("/api/checklist").json()
    return next(i for s in cl["sections"] for i in s["items"] if i["key"] == key)


def test_party_asked_once_and_included(client, book, today):
    chk = base(book, today)
    book.monthly(chk, "2026-01-05", 10, -6000, "telecom", "KPN", method="debit")
    book.monthly(chk, "2026-02-28", 9, -3150, "belastingen", "BSOB", method="debit")
    book.commit()
    q = [i for i in client.get("/api/review").json()["items"] if i["kind"] == "party"]
    assert sorted(i["party"] for i in q) == ["bsob", "kpn"]
    kpn = next(i for i in q if i["party"] == "kpn")
    assert [c["key"] for c in kpn["choices"]] == ["internet", "mobiel", "both"] and kpn["default"] == "internet"
    # defaults: KPN at Internet en tv only; a tax cooperation at gemeente, waterschap included
    assert _post(client, "internet")["items"][0]["name"] == "KPN"
    assert _post(client, "mobiel")["status"] == "missing"
    assert _post(client, "waterschap")["included"] == {"key": "gemeente", "name": "Gemeentelijke belastingen", "party": "BSOB"}
    assert client.put("/api/checklist/parties/kpn", json={"choice": "both"}).status_code == 200
    assert _post(client, "mobiel")["included"]["party"] == "KPN" and _post(client, "mobiel")["status"] == "found"
    assert not any(i["kind"] == "party" and i["party"] == "kpn" for i in client.get("/api/review").json()["items"])
    assert client.put("/api/checklist/parties/kpn", json={"choice": "mobiel"}).status_code == 200
    assert _post(client, "mobiel")["items"][0]["name"] == "KPN" and _post(client, "internet")["status"] == "missing"
    assert client.put("/api/checklist/parties/kpn", json={"choice": "gemeente"}).status_code == 404
    assert client.delete("/api/checklist/parties/kpn").status_code == 200
    assert any(i["kind"] == "party" and i["party"] == "kpn" for i in client.get("/api/review").json()["items"])


def test_windows_follow_the_glossary():
    from datetime import date
    from cents.services import periods
    assert periods.months_since(1, 3, date(2026, 11, 15)) == periods.recent_since(1, date(2026, 11, 15)) == date(2026, 8, 1)
    assert periods.months_since(25, 12, date(2026, 11, 15)) == date(2025, 10, 25)
