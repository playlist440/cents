"""Natelling 1.24/1.25 (the user's choices 2026-12-07), release 1.27: regression tests on
made-up data (scratchpad audit3 probes turned into assertions)."""

from book import book, today  # noqa: F401

SAV = "NL11TEST0000000011"
INV = "NL12TEST0000000012"
MONTHS = [(2025, 11), (2025, 12), (2026, 1), (2026, 2), (2026, 3)]


def base(book, chk):
    for y, m in MONTHS:
        book.tx(chk, f"{y}-{m:02d}-01", 300000, "salaris", "Werkgever")
        book.tx(chk, f"{y}-{m:02d}-03", -100000, "wonen", "Verhuurder")
        book.tx(chk, f"{y}-{m:02d}-05", -50000, "boodschappen", "Super", method="card")


def household(book):
    chk = book.account("Betaal", "checking", "NL10TEST0000000010")
    sav = book.account("Spaar", "savings", SAV)
    base(book, chk)
    book.tx(sav, "2025-10-01", 0, "intern", "Start", balance=2000000)
    return chk, sav


def items(client, kind):
    return [x for x in client.get("/api/review").json()["items"] if x["kind"] == kind]


# ---------------------------------------------------------------- HOOG-1

def test_left_only_counts_what_left_the_checking_account(client, book, today):
    chk, sav = household(book)
    book.commit()
    today("2026-03-10")
    plain = client.get("/api/overview").json()
    # a kitchen paid straight from the savings account never was on the checking account
    book.tx(sav, "2026-03-06", -1000000, "wonen", "Keukenzaak", balance=1000000)
    book.commit()
    o = client.get("/api/overview").json()
    assert o["saved_cents"] == plain["saved_cents"] - 1000000
    assert o["left_cents"] == plain["left_cents"]
    assert o["net_cents"] == plain["net_cents"]


# ---------------------------------------------------------------- HOOG-3

def test_the_account_number_leads(client, book, today):
    chk, sav = household(book)
    tx = book.tx(chk, "2026-02-10", -50000, "boodschappen", "Spaar", to=sav, kind="transfer", source="user",
                 iban=SAV)
    book.commit()
    today("2026-03-10")
    client.patch(f"/api/accounts/{sav}", json={"role": "pots"})         # runs the engine
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    row = client.get(f"/api/transactions/{tx}").json()
    row = row.get("transaction", row)
    assert row["category_id"] == cats["sparen"]
    assert client.get("/api/goals").json()["room"]["misfiled_ids"] == []
    assert items(client, "own") == []
    r = client.patch(f"/api/transactions/{tx}", json={"category_id": cats["boodschappen"], "apply_scope": "one"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "savings_linked"
    r = client.patch(f"/api/transactions/{tx}", json={"category_id": cats["beleggen"], "apply_scope": "one"})
    assert r.status_code == 200


# ---------------------------------------------------------------- M1

def test_an_investment_account_is_always_belegd(client, book, today):
    chk, sav = household(book)
    inv = book.account("Beleggen", "investment", INV)
    book.tx(chk, "2026-02-12", -40000, "boodschappen", "Broker", to=inv, kind="transfer", source="user")
    book.commit()
    today("2026-03-10")
    f = client.get("/api/overview?period=2026-02").json()
    assert f["invested_cents"] == 40000
    assert f["daily_cents"] == 50000


# ---------------------------------------------------------------- Eenmalig

def test_a_one_off_is_asked_and_left_out_of_averages(client, book, today):
    chk, sav = household(book)
    big = book.tx(chk, "2026-02-20", -500000, "boodschappen", "Witgoed", method="card")
    small = book.tx(chk, "2026-02-21", -60000, "boodschappen", "Super", method="card")
    book.commit()
    today("2026-03-10")
    asked = items(client, "once")
    assert [x["tx_id"] for x in asked] == [big] and asked[0]["reason"] == "large"
    assert small not in [x["tx_id"] for x in asked]
    year_before = client.get("/api/overview?period=2026").json()["per_month"]["daily_cents"]

    r = client.patch(f"/api/transactions/{big}", json={"once": True})
    assert r.status_code == 200 and r.json()["transaction"]["once"] is True
    assert items(client, "once") == []
    feb = client.get("/api/overview?period=2026-02").json()
    assert feb["daily_cents"] == 610000                      # still in its own month
    assert feb["once"]["spent_cents"] == 500000 and feb["once"]["daily_cents"] == 500000
    year = client.get("/api/overview?period=2026").json()
    assert year["per_month"]["daily_cents"] == year_before - 250000      # out of the average (2 months)
    assert year["once"]["spent_cents"] == 500000
    recap = client.get("/api/recap?period=2026-02").json()
    assert [x["id"] for x in recap["once"]] == [big]
    assert recap["totals"]["once_cents"] == 500000

    # Gewoon: asked and answered; Uitsmeren is a choice next to Eenmalig
    r = client.patch(f"/api/transactions/{big}", json={"once": False})
    assert r.json()["transaction"]["once"] is False and items(client, "once") == []
    r = client.patch(f"/api/transactions/{big}", json={"spread_months": 12})
    assert r.json()["transaction"]["once"] is False and r.json()["transaction"]["spread_months"] == 12
    r = client.patch(f"/api/transactions/{big}", json={"once": True})
    assert r.json()["transaction"]["once"] is True and r.json()["transaction"]["spread_months"] is None


def test_a_large_deposit_onto_savings_counts_in_its_month_only(client, book, today):
    chk, sav = household(book)
    for y, m in MONTHS:
        book.tx(chk, f"{y}-{m:02d}-02", -20000, "sparen", "Spaar", to=sav, kind="transfer")
    bonus = book.tx(chk, "2026-02-25", -500000, "sparen", "Spaar", to=sav, kind="transfer")
    book.commit()
    today("2026-03-10")
    asked = items(client, "once")
    assert [(x["tx_id"], x["reason"]) for x in asked] == [(bonus, "saved")]
    client.patch(f"/api/transactions/{bonus}", json={"once": True})
    feb = client.get("/api/overview?period=2026-02").json()
    assert feb["saved_cents"] == 520000 and feb["once"]["built_cents"] == 500000
    h = client.get("/api/overview").json()["health"]
    assert h["saving"]["saved_cents"] == 20000                 # the average leaves the bonus out
    assert h["saving"]["norm_share"] == round(20000 / 300000, 3)


def test_an_extra_aflossing_is_asked(client, book, today):
    today("2026-11-15")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.monthly(chk, "2025-01-20", 23, 400000, "salaris", "Werkgever")
    book.monthly(chk, "2025-01-01", 23, -120000, "wonen", "Venn Hypotheken", method="debit")
    extra = book.tx(chk, "2026-06-15", -1000000, "wonen", "Venn Hypotheken", method="transfer")
    book.commit()
    m = client.post("/api/mortgage", json={"parts": [{"name": "Deel 1"}]}).json()
    pid = m["parts"][0]["id"]
    client.put("/api/mortgage/years/2025", json={"parts": [{"part_id": pid, "debt_end_cents": 20000000,
                                                           "interest_cents": 720000, "repaid_cents": 720000}]})
    asked = items(client, "once")
    assert [(x["tx_id"], x["reason"], x["spreadable"]) for x in asked] == [(extra, "extra", False)]
    before = client.get("/api/overview").json()["health"]["saving"]["repaid_cents"]
    client.patch(f"/api/transactions/{extra}", json={"once": True})
    after = client.get("/api/overview").json()["health"]["saving"]["repaid_cents"]
    assert after < before
    jun = client.get("/api/overview?period=2026-06").json()
    assert jun["once"]["built_cents"] == 1000000 and jun["once"]["fixed_cents"] == 1000000


# ---------------------------------------------------------------- M5, M2, L3

def test_an_own_saving_bakje_can_be_belegd(client, book, today):
    chk = book.account("Betaal", "checking", "NL10TEST0000000010")
    base(book, chk)
    book.tx(chk, "2026-02-12", -30000, "boodschappen", "Exchange")
    book.commit()
    r = client.post("/api/categories", json={"name": "Crypto", "grp": "saving"}).json()
    book.conn.execute("UPDATE transactions SET category_id = ?, category_source = 'user' WHERE merchant_key = 'exchange'",
                      (r["id"],))
    book.commit()
    today("2026-03-10")
    assert client.get("/api/overview?period=2026-02").json()["saved_cents"] == 30000
    assert client.patch(f"/api/categories/{r['id']}", json={"saving_kind": "invested"}).json()["saving_kind"] == "invested"
    feb = client.get("/api/overview?period=2026-02").json()
    assert feb["invested_cents"] == 30000 and feb["saved_cents"] == 0
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    assert client.patch(f"/api/categories/{cats['sparen']}", json={"saving_kind": "invested"}).status_code == 400


def test_no_unlinked_question_without_a_savings_account(client, book, today):
    chk = book.account("Betaal", "checking", "NL10TEST0000000010")
    base(book, chk)
    book.tx(chk, "2026-02-12", -30000, "sparen", "Spaarpot")
    book.commit()
    today("2026-03-10")
    assert items(client, "unlinked") == []
    sav = book.account("Spaar", "savings", SAV)
    book.commit()
    q = items(client, "unlinked")
    assert len(q) == 1 and q[0]["total_cents"] == -30000 and len(q[0]["tx_ids"]) == 1
    feb = client.get("/api/overview?period=2026-02").json()
    assert feb["unlinked_cents"] == 30000
    assert sav
