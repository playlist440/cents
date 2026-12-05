"""History of Vermogen items (GET /networth/.../history): the series end at the numbers on the
Vermogen screen, respect known balances, value funds as quantity x carried-forward price and
add up per account and in total."""

from __future__ import annotations

from book import book, today  # noqa: F401  (fixtures)

from cents import db
from cents.services import history

VWRL, IWDA = "IE00B3RBWM25", "IE00B4L5Y983"


def _fund(b, isin: str, name: str) -> None:
    db.insert(b.conn, "securities", {"isin": isin, "name": name, "currency": "EUR"})


def _trade(b, account: int, day: str, isin: str, qty: float, price_cents: int, fees: int = 0) -> None:
    db.insert(b.conn, "trades", {
        "account_id": account, "import_id": None, "date": day, "time": None, "isin": isin,
        "quantity": qty, "price": price_cents / 100, "currency": "EUR", "fx_rate": None,
        "value_eur_cents": -int(round(qty * price_cents)), "fees_cents": fees, "order_id": None,
        "dedupe_key": None, "manual": 1, "created_at": "2026-01-01T00:00:00+00:00"})


def _price(b, isin: str, day: str, eur: float) -> None:
    b.conn.execute("INSERT INTO prices (isin, date, source, close, currency, close_eur) "
                   "VALUES (?, ?, 'yahoo', ?, 'EUR', ?)", (isin, day, eur, eur))


def _pts(client, url: str, rng: str = "all") -> list[dict]:
    r = client.get(f"{url}?range={rng}")
    assert r.status_code == 200, r.text
    return r.json()["points"]


def test_grid_steps():
    from datetime import date
    step, days = history.grid("2026-01-01", date(2026, 3, 15), "all")
    assert step == "day" and days[0] == "2026-01-01" and days[-1] == "2026-03-15"
    step, days = history.grid("2024-01-01", date(2026, 3, 15), "all")
    assert step == "week" and days[-1] == "2026-03-15" and days[0] == "2024-01-01"
    step, days = history.grid("2015-05-10", date(2026, 3, 15), "all")
    assert step == "month" and days[1] == "2015-05-31" and days[-1] == "2026-03-15"
    step, days = history.grid("2015-05-10", date(2026, 3, 15), "3m")
    assert step == "day" and days[0] == "2025-12-13" and len(days) == 93
    step, days = history.grid("2015-05-10", date(2026, 3, 15), "1m")
    assert step == "day" and days[0] == "2026-02-12" and len(days) == 32


def test_checking_series_respects_balances_and_ends_at_balance(client, book):
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.tx(chk, "2026-01-10", 100000, "salaris", "Werk", balance=100000)
    book.tx(chk, "2026-01-20", -30000, "boodschappen", "Winkel", balance=70000)
    book.tx(chk, "2026-02-10", 100000, "salaris", "Werk", balance=170000)
    book.tx(chk, "2026-02-10", -5000, "boodschappen", "Winkel", balance=165000)
    book.commit()
    pts = {p["date"]: p["value_cents"] for p in _pts(client, f"/api/networth/accounts/{chk}/history")}
    assert min(pts) == "2026-01-10"                     # nothing before the first known balance
    assert pts["2026-01-10"] == 100000 and pts["2026-01-19"] == 100000
    assert pts["2026-01-20"] == 70000 and pts["2026-02-09"] == 70000
    assert pts["2026-02-10"] == 165000                  # the last balance of the day
    nw = client.get("/api/networth").json()
    assert pts[max(pts)] == nw["accounts"][0]["balance_cents"] and max(pts) == "2026-03-15"


def test_manual_savings_is_estimated_with_the_anchor_known(client, book):
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    sav = book.account("Spaar", "savings", manual_balance=300000, manual_date="2026-02-10")
    book.tx(chk, "2026-01-05", -50000, "sparen", "Spaar", kind="transfer", to=sav, balance=50000)
    book.tx(chk, "2026-03-05", -20000, "sparen", "Spaar", kind="transfer", to=sav, balance=30000)
    book.commit()
    r = client.get(f"/api/networth/accounts/{sav}/history?range=all").json()
    pts = {p["date"]: p["value_cents"] for p in r["points"]}
    assert r["estimated"] is True and r["known"] == [{"date": "2026-02-10", "value_cents": 300000}]
    assert pts["2026-01-05"] == 300000 and pts["2026-02-10"] == 300000   # anchor respected
    assert pts["2026-03-15"] == 320000
    nw = {a["id"]: a for a in client.get("/api/networth").json()["accounts"]}
    assert r["points"][-1]["value_cents"] == nw[sav]["balance_cents"]


def test_credit_card_is_minus_open_amount(client, book):
    card = book.account("Creditcard", "credit")
    book.tx(card, "2026-03-02", -3000, "uit-eten", "Bistro", manual=1, method="card")
    book.commit()
    pts = _pts(client, f"/api/networth/accounts/{card}/history")
    assert pts[0]["date"] == "2026-03-02" and pts[-1]["value_cents"] == -3000


def test_fund_value_is_quantity_times_carried_price_and_sold_goes_to_zero(client, book):
    inv = book.account("DEGIRO", "investment")
    _fund(book, VWRL, "Vanguard FTSE All-World")
    _trade(book, inv, "2026-01-05", VWRL, 10, 10000, fees=100)
    _price(book, VWRL, "2026-01-10", 110.0)
    _price(book, VWRL, "2026-01-20", 120.0)
    _trade(book, inv, "2026-02-02", VWRL, -10, 125000 // 10)
    book.commit()
    r = client.get(f"/api/networth/securities/{VWRL}/history?range=all").json()
    pts = {p["date"]: p for p in r["points"]}
    assert pts["2026-01-05"]["value_cents"] == 100000            # trade price until a quote
    assert pts["2026-01-05"]["invested_cents"] == 100100         # purchase value incl. costs
    assert pts["2026-01-12"]["value_cents"] == 110000            # carried forward from the 10th
    assert pts["2026-01-25"]["value_cents"] == 120000
    assert r["sold"] is True and r["points"][-1]["date"] == "2026-02-02"
    assert r["points"][-1]["value_cents"] == 0 and r["points"][-1]["invested_cents"] == 0
    assert [t["quantity"] for t in r["trades"]] == [-10, 10]
    assert pts["2026-01-12"]["price_cents"] == 11000             # the quote line for the Koers view
    assert r["fund"]["quantity"] == 0 and r["fund"]["result_cents"] == 125000 - 100100


def test_accounts_and_total_add_up_and_end_at_networth(client, book):
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    deg = book.account("DEGIRO", "investment")
    mees = book.account("Meesman", "investment")
    _fund(book, VWRL, "Vanguard FTSE All-World")
    _fund(book, IWDA, "iShares Core MSCI World")
    book.tx(chk, "2026-01-02", 500000, "salaris", "Werk", balance=500000)
    book.tx(chk, "2026-01-03", -200000, "beleggen", "DEGIRO", kind="transfer", to=deg, balance=300000)
    book.tx(chk, "2026-01-04", -50000, "beleggen", "Meesman", kind="transfer", to=mees, balance=250000)
    _trade(book, deg, "2026-01-05", VWRL, 10, 10000, fees=100)
    _trade(book, deg, "2026-02-05", IWDA, 5, 8000)
    _price(book, VWRL, "2026-03-01", 115.0)
    _price(book, IWDA, "2026-03-01", 90.0)
    book.commit()
    client.post(f"/api/accounts/{mees}/values", json={"date": "2026-02-28", "value_cents": 52000})

    nw = {a["id"]: a for a in client.get("/api/networth").json()["accounts"]}
    a = {x: client.get(f"/api/networth/accounts/{x}/history?range=all").json()["points"] for x in (deg, mees)}
    total = client.get("/api/networth/investments/history?range=all").json()
    for x in (deg, mees):
        assert a[x][-1]["value_cents"] == nw[x]["balance_cents"]
        assert a[x][-1]["invested_cents"] == nw[x]["invested_cents"]
    assert a[deg][-1]["value_cents"] == 115000 + 45000 + (200000 - 100100 - 40000)   # funds + cash
    by_day = {x: {p["date"]: p for p in a[x]} for x in (deg, mees)}
    for p in total["points"]:
        parts = [by_day[x].get(p["date"]) for x in (deg, mees)]
        assert p["value_cents"] == sum(q["value_cents"] for q in parts if q)
        assert p["invested_cents"] == sum(q["invested_cents"] for q in parts if q)
    assert total["points"][-1]["value_cents"] == nw[deg]["balance_cents"] + nw[mees]["balance_cents"]
    assert {f["isin"] for f in total["funds"]} == {VWRL, IWDA}
    vwrl = next(f for f in total["funds"] if f["isin"] == VWRL)
    assert vwrl["price_cents"] == 11500 and vwrl["price_date"] == "2026-03-01"
    assert vwrl["fees_cents"] == 100 and vwrl["dividends_cents"] == 0
    assert [x["id"] for x in total["accounts"]] == [deg, mees]


def test_assets_and_home_history(client, book):
    book.commit()
    p = client.post("/api/assets", json={"kind": "pension", "name": "Pensioen"}).json()
    client.post(f"/api/assets/{p['id']}/entries", json={"date": "2026-01-01", "value_cents": 1000000})
    client.post(f"/api/assets/{p['id']}/entries", json={"date": "2026-03-01", "value_cents": 1100000})
    pts = _pts(client, f"/api/networth/assets/{p['id']}/history")
    assert pts[0] == {"date": "2026-01-01", "value_cents": 1000000}
    assert pts[-1] == {"date": "2026-03-15", "value_cents": 1100000}
    item = next(x for x in client.get("/api/networth").json()["assets"] if x["id"] == p["id"])
    assert item["has_history"] is True
    one = client.post("/api/assets", json={"kind": "other", "name": "Kluis"}).json()
    client.post(f"/api/assets/{one['id']}/entries", json={"date": "2026-02-01", "value_cents": 5000})
    single = next(x for x in client.get("/api/networth").json()["assets"] if x["id"] == one["id"])
    assert single["has_history"] is False
    assert client.get("/api/networth/home/history").status_code == 404
    client.post("/api/mortgage/home-values", json={"date": "2026-02-01", "value_cents": 40000000})
    h = client.get("/api/networth/home/history?range=all").json()
    assert h["points"][0]["date"] == "2026-02-01"
    assert h["points"][-1]["home_cents"] == 40000000 and h["points"][-1]["value_cents"] == 40000000


def test_unknown_items_are_404(client, book):
    book.commit()
    assert client.get("/api/networth/accounts/999/history").status_code == 404
    assert client.get("/api/networth/securities/XX0000000000/history").status_code == 404
    assert client.get("/api/networth/assets/999/history").status_code == 404
    assert client.get("/api/networth/home/history").status_code == 404
    assert client.get("/api/networth/investments/history?range=2w").status_code == 422
    assert client.get("/api/networth/investments/history").json()["points"] == []


def test_invested_is_at_least_what_was_bought(client, book):
    """Deposits from before the bank export (or not recognised) must not turn a gain into a
    loss: ingelegd follows the deposits seen, but never below what the trades needed."""
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    deg = book.account("DEGIRO", "investment")
    _fund(book, VWRL, "Vanguard FTSE All-World")
    _trade(book, deg, "2026-01-05", VWRL, 10, 10000, fees=100)      # paid with an unseen deposit
    book.tx(chk, "2026-02-01", -50000, "beleggen", "DEGIRO", kind="transfer", to=deg, balance=100000)
    _trade(book, deg, "2026-02-03", VWRL, 4, 10000)
    _price(book, VWRL, "2026-03-01", 110.0)
    book.commit()
    pts = {p["date"]: p for p in _pts(client, f"/api/networth/accounts/{deg}/history")}
    assert pts["2026-01-10"]["invested_cents"] == 100100              # not 0
    last = list(pts.values())[-1]
    assert last["invested_cents"] == 140100 and last["value_cents"] == 154000
    assert last["value_cents"] - last["invested_cents"] > 0             # a gain stays a gain
    h = client.get(f"/api/accounts/{deg}/holdings").json()
    assert h["invested_cents"] == 140100 and h["cash_cents"] == 0
