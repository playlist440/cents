"""Regression tests for the financial audit of December 2026 (CHANGELOG 1.13.0). Each test is a
small household that showed a wrong figure before the fix. Everything here is synthetic."""

from __future__ import annotations

from datetime import date

from book import book, today  # noqa: F401  (fixtures)
from conftest import upload
from cents import db
from cents.services import ledger, recurring
from helpers import CHECKING, Account, Tx, asn_csv, card, sample_account


def _cid(client, key):
    return next(c["id"] for c in client.get("/api/categories").json() if c["key"] == key)


# ------------------------------------------------------------------ K2: extra aflossing

def test_extra_aflossing_is_all_repayment(client, book, today):
    """A one-off € 10.000 to the mortgage lender is repaid in full; only the usual payment is
    split into interest and repayment."""
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    for m in ["2025-10", "2025-11", "2025-12", "2026-01", "2026-02"]:
        book.tx(chk, f"{m}-25", 400000, "salaris", "Werkgever")
        book.tx(chk, f"{m}-01", -120000, "wonen", "Hypotheekbank", method="debit", description="hypotheek")
    book.tx(chk, "2026-01-15", -1000000, "wonen", "Hypotheekbank", method="transfer", description="extra aflossing")
    book.tx(chk, "2026-03-01", -120000, "wonen", "Hypotheekbank", method="debit", balance=300000)
    book.commit()
    pid = client.post("/api/mortgage", json={"parts": [{"name": "Deel 1"}]}).json()["parts"][0]["id"]
    r = client.put("/api/mortgage/years/2025", json={"parts": [{"part_id": pid, "debt_end_cents": 30000000,
                                                                "interest_cents": 960000, "repaid_cents": 480000}]})
    assert r.status_code == 200, r.text
    normal = client.get("/api/overview?period=2025-12").json()
    jan = client.get("/api/overview?period=2026-01").json()
    # the extra leaves the account: a fixed cost like the payment, all of it "waarvan aflossing"
    assert jan["fixed_cents"] == normal["fixed_cents"] + 1000000
    assert jan["repaid_cents"] == normal["repaid_cents"] + 1000000


# ------------------------------------------------------------------ H2: card settlement

def test_one_forgotten_card_purchase_does_not_repeat(client, book, today):
    """An old unexplained settlement (a forgotten purchase) is not expected again when the recent
    settlements are fully explained by the purchases entered."""
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    cc = book.account("Creditcard", "credit")
    for i, m in enumerate(["2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02"]):
        book.tx(chk, f"{m}-25", 300000, "salaris", "Werkgever")
        book.tx(cc, f"{m}-03", -20000, "boodschappen", "Winkel", manual=1, method="card")
        book.tx(chk, f"{m}-20", -50000 if i == 0 else -20000, "creditcard", "ICS", kind="settlement", to=cc,
                method="debit")
    book.tx(chk, "2026-03-14", -1000, "boodschappen", "Supermarkt", method="card", balance=200000)
    book.commit()
    assert client.get("/api/overview").json()["free"]["card_settlement"] is None


# ------------------------------------------------------------------ H3: goal without deposits

def test_goal_without_deposits_is_behind(client, book, today):
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    sav = book.account("Spaar", "savings", "NL02TEST0000000002")
    for m in ["2025-10", "2025-11", "2025-12", "2026-01", "2026-02"]:
        book.tx(chk, f"{m}-25", 300000, "salaris", "Werkgever")
    book.tx(sav, "2026-03-14", 100, "sparen", "Rente", method="interest", balance=100)
    book.commit()
    r = client.post("/api/goals", json={"name": "Auto", "target_cents": 1200000, "target_date": "2026-06-30",
                                        "kind": "goal", "start_date": "2025-06-30"})
    assert r.status_code in (200, 201), r.text
    g = next(x for x in client.get("/api/goals").json()["goals"] if x["name"] == "Auto")
    assert g["status"] == "behind"


# ------------------------------------------------------------------ M4: early salary

def test_early_salary_counts_in_its_own_period_once(client, book, today):
    """The February salary paid on 30 January counts on day 1 of February: in the day curve and
    only in February's bakje list."""
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    for m in ["2025-09", "2025-10", "2025-11", "2025-12", "2026-01"]:
        book.tx(chk, f"{m}-01", 300000, "salaris", "Werkgever")
        book.tx(chk, f"{m}-05", -100000, "wonen", "Verhuurder", method="debit")
    book.tx(chk, "2026-01-30", 300000, "salaris", "Werkgever")       # early, for February
    book.tx(chk, "2026-02-05", -100000, "wonen", "Verhuurder", method="debit")
    book.tx(chk, "2026-03-05", -100000, "wonen", "Verhuurder", method="debit")
    book.commit()
    today("2026-03-15")
    ov = client.get("/api/overview?period=2026-02").json()
    assert ov["pace"]["result"][0] == 300000
    cid = book.cats["salaris"]
    jan = client.get(f"/api/categories/{cid}/summary?period=2026-01").json()
    feb = client.get(f"/api/categories/{cid}/summary?period=2026-02").json()
    assert [t["date"] for t in jan["transactions"]] == ["2026-01-01"]
    assert [t["date"] for t in feb["transactions"]] == ["2026-01-30"]
    assert jan["spent_cents"] == feb["spent_cents"]


# ------------------------------------------------------------------ M5: year per month

def test_year_per_month_leaves_out_the_running_month(client, book, today):
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    for m in ["2025-11", "2025-12", "2026-01", "2026-02"]:
        book.tx(chk, f"{m}-25", 300000, "salaris", "Werkgever")
        book.tx(chk, f"{m}-01", -100000, "wonen", "Verhuurder")
    book.tx(chk, "2026-03-01", -100000, "wonen", "Verhuurder", balance=100000)
    book.commit()
    ov = client.get("/api/overview?period=2026").json()
    assert ov["per_month"]["income_cents"] == 300000


# ------------------------------------------------------------------ M6: manual + bank row

def test_manual_payment_merges_with_the_bank_row(client):
    upload(client, ("jan.csv", asn_csv(sample_account())))
    acc = next(a for a in client.get("/api/accounts").json() if a["iban"] == CHECKING)
    eten = _cid(client, "uit-eten")
    r = client.post("/api/transactions", json={"account_id": acc["id"], "date": "2026-02-02", "amount_cents": -2345,
                                                "merchant_name": "Lunchroom", "category_id": eten, "note": "lunch"})
    assert r.status_code == 200, r.text
    manual_id = r.json()["transaction"]["id"]
    feb = Account(CHECKING, 378656, [
        Tx(date(2026, 2, 4), 1010, -2345, "7916", "BEA", card("JUMBO 4321", "UTRECHT", date(2026, 2, 4)),
           category="Boodschappen"),
        Tx(date(2026, 2, 5), 1011, -2345, "7916", "BEA", card("JUMBO 4321", "UTRECHT", date(2026, 2, 5)),
           category="Boodschappen"),
    ])
    res = upload(client, ("feb.csv", asn_csv(feb)))
    assert res["totals"]["merged"] == 1 and res["totals"]["new"] == 1
    t = client.get(f"/api/transactions/{manual_id}").json()
    t = t.get("transaction", t)
    assert not t["manual"] and t["date"] == "2026-02-04"            # the bank's facts
    assert t["category_id"] == eten and t["note"] == "lunch"        # the user's choices stay


# ------------------------------------------------------------------ M7, M8, H4: investments

V = "IE00B3RBWM25"


def _fund(b):
    db.insert(b.conn, "securities", {"isin": V, "name": "Wereldfonds", "currency": "EUR"})


def _trade(b, acc, day, qty, price_cents, fees=0):
    db.insert(b.conn, "trades", {"account_id": acc, "import_id": None, "date": day, "time": None, "isin": V,
                                 "quantity": qty, "price": price_cents / 100, "currency": "EUR", "fx_rate": None,
                                 "value_eur_cents": -int(round(qty * price_cents)), "fees_cents": fees,
                                 "order_id": None, "dedupe_key": None, "manual": 1,
                                 "created_at": "2026-01-01T00:00:00+00:00"})


def _price(b, day, eur):
    b.conn.execute("INSERT INTO prices (isin, date, source, close, currency, close_eur) "
                   "VALUES (?, ?, 'yahoo', ?, 'EUR', ?)", (V, day, eur, eur))


def test_result_pct_after_a_sale(client, book, today):
    """Bought 20 at 100, sold 10 at 150, price 150: 1.000 result on 2.000 put in is 50 %."""
    inv = book.account("Broker", "investment")
    _fund(book)
    _trade(book, inv, "2025-01-06", 20, 10000)
    _trade(book, inv, "2025-12-01", -10, 15000)
    _price(book, "2026-03-13", 150.0)
    book.commit()
    h = client.get(f"/api/accounts/{inv}/holdings").json()
    assert h["result_cents"] == 100000
    assert abs(h["result_pct"] - 0.5) < 0.01
    # the fund page's period result includes the realised gain of the sale
    pts = client.get(f"/api/networth/securities/{V}/history?range=all").json()["points"]
    assert pts[-1]["realised_cents"] == 50000


def test_sale_without_a_known_purchase_stays_positive(client, book, today):
    inv = book.account("Broker", "investment")
    _fund(book)
    _trade(book, inv, "2025-06-02", 5, 10000)
    _trade(book, inv, "2025-12-01", -8, 15000)                 # 3 bought before the export started
    _price(book, "2026-03-13", 150.0)
    book.commit()
    h = client.get(f"/api/accounts/{inv}/holdings").json()
    assert h["value_cents"] >= 0
    assert h["unknown_sales"] and h["unknown_sales"][0]["quantity"] == 3


# ------------------------------------------------------------------ Laag

def test_salary_day_around_the_turn_of_the_month():
    dates = [date(2025, 9, 30), date(2025, 10, 31), date(2025, 12, 1), date(2025, 12, 31), date(2026, 1, 30),
             date(2026, 3, 2)]
    nxt = recurring._next_monthly(dates)
    assert nxt.month in (3, 4) and (nxt.day >= 28 or nxt.day <= 3)


def test_first_period_needs_its_first_days(client, book, today):
    """Data that starts a week into a period misses the fixed costs after payday: that period
    is not complete."""
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.tx(chk, "2025-10-08", -3000, "boodschappen", "Supermarkt", method="card")
    for m in ["2025-11", "2025-12", "2026-01", "2026-02"]:
        book.tx(chk, f"{m}-01", -100000, "wonen", "Verhuurder", method="debit")
    book.commit()
    lg = ledger.build(book.conn)
    assert lg.first_complete().id == "2025-11"


def test_tag_months_follow_the_book_date(client, book, today):
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    tx = book.tx(chk, "2026-01-31", -5000, "boodschappen", "Supermarkt", method="card")
    book.conn.execute("UPDATE transactions SET book_date = '2026-02-02' WHERE id = ?", (tx,))
    book.commit()
    tag = client.post("/api/tags", json={"name": "Vakantie"}).json()
    tag = tag.get("tag", tag)
    book.conn.execute("INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)", (tx, tag["id"]))
    book.commit()
    s = client.get(f"/api/tags/{tag['id']}/summary").json()
    assert [m["month"] for m in s["by_month"]] == ["2026-02"]


# ------------------------------------------------------------------ one balance per potje

def test_recap_shows_the_potje_balance_potjes_shows(client, book, today):
    """A balance typed over from the bank app is the potje's balance in the Terugblik too, not
    the older tracked entries."""
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    sav = book.account("Spaar", "savings", "NL02TEST0000000002")
    for m in ["2025-12", "2026-01", "2026-02"]:
        book.tx(chk, f"{m}-25", 300000, "salaris", "Werkgever")
    book.tx(sav, "2026-03-10", 100, "sparen", "Rente", method="interest", balance=900000)
    book.commit()
    g = client.post("/api/goals", json={"name": "Vakantie", "target_cents": 300000}).json()
    g = g.get("goal", g)
    client.post(f"/api/goals/{g['id']}/saldo", json={"saldo_cents": 50000})
    r = client.put("/api/goals/balances", json={"date": "2026-02-10",
                                                "balances": [{"goal_id": g["id"], "real_cents": 120000}]})
    assert r.status_code == 200, r.text
    shown = next(x for x in client.get("/api/goals").json()["goals"] if x["id"] == g["id"])["balance_cents"]
    assert shown == 120000
    rec = client.get("/api/recap?period=2026-03").json()
    assert next(x for x in rec["savings"]["goals"] if x["id"] == g["id"])["saldo_cents"] == shown


def test_running_year_is_in_the_mortgage_years_in_december(client, book, today):
    """In December the last payment of the year is made: the running year still shows, as a
    whole calendar year."""
    today("2026-12-07")
    book.commit()
    m = client.post("/api/mortgage", json={"parts": [{"name": "Deel 1"}]}).json()
    pid = m["parts"][0]["id"]
    client.patch(f"/api/mortgage/parts/{pid}", json={"kind": "annuity", "rate": 3.0, "start_date": "2020-01-01",
                                                      "end_date": "2050-01-01", "amount_cents": 20_000_000})
    client.put("/api/mortgage/years/2025", json={"parts": [{"part_id": pid, "debt_end_cents": 17_000_000,
                                                            "interest_cents": 520_000, "repaid_cents": 480_000}]})
    years = client.get("/api/mortgage/plan").json()["years"]
    assert [y["year"] for y in years[:3]] == [2025, 2026, 2027]
    y26 = years[1]
    assert y26["partial"] and not y26["actual"]
    assert y26["interest_cents"] > 12 * 30_000 and y26["repaid_cents"] > 0      # a whole year


def test_value_minus_ingelegd_is_the_result_with_dividends(client, book, today):
    """Without deposits seen, the net dividends count as reinvested: the three figures add up."""
    inv = book.account("Broker", "investment")
    _fund(book)
    _trade(book, inv, "2025-06-02", 10, 10000, fees=100)
    _price(book, "2026-03-13", 110.0)
    for day, kind, cents in [("2025-09-20", "dividend", 1000), ("2025-09-20", "dividend_tax", -150)]:
        db.insert(book.conn, "cash_events", {"account_id": inv, "import_id": None, "date": day, "isin": V,
                                             "kind": kind, "amount_cents": cents, "description": kind,
                                             "dedupe_key": None})
    book.commit()
    h = client.get(f"/api/accounts/{inv}/holdings").json()
    assert h["value_cents"] - h["invested_cents"] == h["result_cents"]
    assert h["dividends_cents"] == 850
