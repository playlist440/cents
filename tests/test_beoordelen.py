"""Beoordelen (1.16.2): one queue — own money, unsorted merchants, new fixed costs, price changes —
and one counter. What was recognised before the queue existed is never asked."""

from __future__ import annotations

import sqlite3

from book import book, today  # noqa: F401  (fixtures)
from cents import db


def _queue(client):
    r = client.get("/api/review")
    assert r.status_code == 200, r.text
    return r.json()


def _setup(book):
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    sav = book.account("Spaar", "savings", "NL01TEST0000000002")
    book.monthly(chk, "2026-01-25", 10, 300000, "salaris", "Werkgever")
    book.monthly(chk, "2026-01-02", 10, -90000, "wonen", "Verhuurder")
    # a subscription that has been there all year, 8x € 10,99 and from September € 12,99 (a
    # price rise of the last three months is asked)
    book.monthly(chk, "2026-01-05", 8, -1099, "abonnementen", "Streamdienst", method="debit")
    book.monthly(chk, "2026-09-05", 2, -1299, "abonnementen", "Streamdienst", method="debit")
    book.commit()
    return chk, sav


def test_existing_items_start_confirmed_new_ones_are_asked(client, book, today):
    chk, sav = _setup(book)
    today("2026-10-20")
    first = _queue(client)
    # rent and the subscription were known before: not asked; only the price rise is
    assert not [i for i in first["items"] if i["kind"] == "recurring"]
    price = [i for i in first["items"] if i["kind"] == "price"]
    assert len(price) == 1 and price[0]["name"] == "Streamdienst"
    assert (price[0]["from_cents"], price[0]["to_cents"], price[0]["pin_id"]) == (1099, 1299, None)
    assert price[0]["extra_per_year_cents"] == 200 * 12

    # a new fixed cost after the baseline: asked, once
    book.monthly(chk, "2026-08-14", 4, -4500, "verzekeringen", "Verzekeraar")
    book.monthly(chk, "2026-11-02", 1, -90000, "wonen", "Verhuurder")
    book.monthly(chk, "2026-11-05", 1, -1299, "abonnementen", "Streamdienst", method="debit")
    book.commit()
    today("2026-11-20")
    q = _queue(client)
    rec = [i for i in q["items"] if i["kind"] == "recurring"]
    assert [i["name"] for i in rec] == ["Verzekeraar"]
    assert rec[0]["amount_cents"] == -4500 and rec[0]["frequency"] == "monthly"
    assert q["counts"] == {"own": 0, "pots": 0, "card": 0, "unlinked": 0, "merchants": 0, "recurring": 1, "once": 0, "party": 0, "price": 1} and q["total"] == 2
    assert client.get("/api/bootstrap").json()["review_count"] == 2

    # Ja: confirmed and gone; undo brings it back
    assert client.post("/api/review/done", json={"key": rec[0]["key"]}).json() == {"ok": True}
    assert not [i for i in _queue(client)["items"] if i["kind"] == "recurring"]
    client.request("DELETE", "/api/review/done", json={"key": rec[0]["key"]})
    assert [i["name"] for i in _queue(client)["items"] if i["kind"] == "recurring"] == ["Verzekeraar"]
    # Geen vaste last: ignored (the existing list of ignored items), also gone from Vaste lasten
    client.post("/api/recurring/ignore", json={"key": rec[0]["key"]})
    assert not [i for i in _queue(client)["items"] if i["kind"] == "recurring"]
    assert not [i for i in client.get("/api/recurring").json()["items"] if i["name"] == "Verzekeraar"]

    # the price change seen: not asked again (a next change would be)
    client.post("/api/review/done", json={"key": price[0]["key"]})
    q = _queue(client)
    assert q["items"] == [] and q["total"] == 0
    assert client.get("/api/bootstrap").json()["review_count"] == 0


def test_own_money_in_a_spending_bakje_comes_first(client, book, today):
    chk, sav = _setup(book)
    out = book.tx(chk, "2026-10-10", -25000, "vakantie", "Spaarrekening", kind="transfer", to=sav)
    book.tx(sav, "2026-10-10", 25000, "intern", "Betaalrekening", kind="transfer", to=chk)
    ok = book.tx(chk, "2026-09-10", -10000, "sparen", "Spaarrekening", kind="transfer", to=sav)
    book.tx(chk, "2026-10-12", -2500, "unsorted", "Kiosk", method="card")
    book.commit()
    today("2026-10-20")
    q = _queue(client)
    own = [i for i in q["items"] if i["kind"] == "own"]
    assert [i["tx_id"] for i in own] == [out] and ok not in [i.get("tx_id") for i in q["items"]]
    assert own[0]["counts_as"] == "spending" and own[0]["account_name"] == "Spaar"
    # the card names the account and the end of its IBAN (1.20): which of two savings accounts
    assert own[0]["account_iban"] == "NL01TEST0000000002"
    assert q["items"][0]["kind"] == "own"
    assert q["counts"]["merchants"] == 1 and q["total"] == 3          # own, Kiosk, price rise
    # to Sparen (what the card's button does): no longer asked
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    client.post("/api/transactions/bulk", json={"ids": [out], "category_id": cats["sparen"]})
    assert _queue(client)["counts"]["own"] == 0


def test_pinned_new_price_overnemen_or_klopt_niet(client, book, today):
    chk = book.account("Betaal", "checking")
    for d in ("2026-01-03", "2026-02-19", "2026-03-04", "2026-05-28", "2026-06-02", "2026-08-30"):
        book.tx(chk, d, -1199, "abonnementen", "Speelgoedclub", method="ideal", description=f"Lid {d[5:7]} 2026 ref 77{d[8:]}")
    book.tx(chk, "2026-10-01", -1299, "abonnementen", "Speelgoedclub", method="ideal", description="Lid 10 2026 ref 7701")
    book.commit()
    today("2026-10-20")
    txs = client.get("/api/transactions", params={"merchant_key": "speelgoedclub", "limit": 50}).json()["items"]
    pin = client.post("/api/recurring/pins", json={"transaction_id": next(t for t in txs if t["date"] == "2026-08-30")["id"]}).json()
    price = [i for i in _queue(client)["items"] if i["kind"] == "price"]
    assert len(price) == 1 and price[0]["pin_id"] == pin["id"] and price[0]["to_amount_cents"] == -1299
    # Klopt niet: not asked again for this price
    client.post("/api/review/done", json={"key": price[0]["key"]})
    assert not [i for i in _queue(client)["items"] if i["kind"] == "price"]
    client.request("DELETE", "/api/review/done", json={"key": price[0]["key"]})
    # Overnemen: the existing endpoint; the question is answered by the new amount itself
    client.post(f"/api/recurring/pins/{pin['id']}/amount", json={"amount_cents": -1299})
    assert not [i for i in _queue(client)["items"] if i["kind"] == "price"]


def test_migration_v20_adds_the_reviewed_table(tmp_path):
    conn = sqlite3.connect(tmp_path / "old.db")
    conn.row_factory = sqlite3.Row
    for n, script in enumerate(db.MIGRATIONS[:19]):
        conn.executescript("BEGIN;" + script + f";PRAGMA user_version = {n + 1};COMMIT;")
    db.migrate(conn)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION == 27
    assert conn.execute("SELECT COUNT(*) FROM reviewed").fetchone()[0] == 0
    conn.close()


def test_no_data_no_questions(client):
    assert client.get("/api/bootstrap").json()["review_count"] == 0
    assert _queue(client) == {"items": [], "counts": {"own": 0, "pots": 0, "card": 0, "unlinked": 0, "merchants": 0, "recurring": 0, "once": 0, "party": 0, "price": 0}, "total": 0}


def test_pinned_price_undo_asks_again(client, book, today):
    chk = book.account("Betaal", "checking")
    for d in ("2026-01-03", "2026-02-19", "2026-03-04", "2026-05-28", "2026-06-02", "2026-08-30"):
        book.tx(chk, d, -1199, "abonnementen", "Speelgoedclub", method="ideal", description=f"Lid {d[5:7]} 2026 ref 77{d[8:]}")
    book.tx(chk, "2026-10-01", -1299, "abonnementen", "Speelgoedclub", method="ideal", description="Lid 10 2026 ref 7701")
    book.commit()
    today("2026-10-20")
    txs = client.get("/api/transactions", params={"merchant_key": "speelgoedclub", "limit": 50}).json()["items"]
    pin = client.post("/api/recurring/pins", json={"transaction_id": next(t for t in txs if t["date"] == "2026-08-30")["id"]}).json()
    client.post(f"/api/recurring/pins/{pin['id']}/amount", json={"amount_cents": -1299})
    client.post(f"/api/recurring/pins/{pin['id']}/amount", json={"amount_cents": -1199, "undo": True})
    price = [i for i in _queue(client)["items"] if i["kind"] == "price"]
    assert len(price) == 1 and price[0]["to_amount_cents"] == -1299
