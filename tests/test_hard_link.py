"""Savings accounts are linked by their account number only (1.24, the user's decision of
2026-12-07: "enkel en alleen hard gekoppeld via rekeningnummer"), and Potjes "erbij" is how much
the balance of the potjes account(s) changed, over the app's one month. Everything here is synthetic."""

from __future__ import annotations

import sqlite3

from book import book, today  # noqa: F401  (fixtures)

from cents import db

SAV = "NL11TEST0000000011"
KID = "NL12TEST0000000012"


def link_of(book, tx_id):
    return db.value(book.conn, "SELECT transfer_account_id FROM transactions WHERE id = ?", (tx_id,))


def months(book, chk, first=(2026, 1), last=(2026, 11)):
    """Salary and rent every month, so no month is a gap in the imports."""
    y, m = first
    while (y, m) <= last:
        book.tx(chk, f"{y}-{m:02d}-01", 300000, "salaris", "Werkgever")
        book.tx(chk, f"{y}-{m:02d}-02", -100000, "wonen", "Verhuurder")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)


def test_a_keyword_no_longer_links_a_savings_account(client, book):
    chk = book.account("Betaal", "checking", "NL10TEST0000000010")
    sav = book.account("Spaar", "savings", SAV, match=["spaarrekening"])
    card = book.account("Creditcard", "credit", None, match=["international card services"])
    by_word = book.tx(chk, "2026-10-01", -5000, "unsorted", "Spaarrekening", source="heuristic", iban="")
    by_number = book.tx(chk, "2026-10-02", -6000, "unsorted", "Overboeking", source="heuristic", iban=SAV.replace("NL", "nl"))
    settle = book.tx(chk, "2026-10-03", -7000, "unsorted", "International Card Services", source="heuristic", iban="")
    book.commit()
    client.post("/api/reclassify")
    assert link_of(book, by_word) is None                 # text alone: no link to a savings account
    assert link_of(book, by_number) == sav                # its account number: linked (case, spaces)
    assert link_of(book, settle) == card                  # the credit card keeps its keywords


def test_the_childs_account_steals_no_transfers(client, book):
    chk = book.account("Betaal", "checking", "NL10TEST0000000010")
    sav = book.account("Spaar", "savings", SAV)
    kid = book.account("Kind", "savings", KID, match=["spaar"])
    book.conn.execute("UPDATE accounts SET role = 'other' WHERE id = ?", (kid,))
    own = book.tx(chk, "2026-10-01", -20000, "unsorted", "Spaar", description="spaar vakantie", source="heuristic", iban=SAV)
    loose = book.tx(chk, "2026-10-02", -3000, "unsorted", "Spaar", description="spaar", source="heuristic", iban="")
    book.commit()
    client.post("/api/reclassify")
    assert link_of(book, own) == sav
    assert link_of(book, loose) is None                   # before 1.24: pulled onto the child's account
    # and the API keeps a savings account free of keywords
    assert client.patch(f"/api/accounts/{kid}", json={"match": ["spaar"]}).json()["match"] == []


def test_erbij_is_the_sum_of_the_linked_transfers(client, book, today):
    chk = book.account("Betaal", "checking", "NL10TEST0000000010")
    sav = book.account("Spaar", "savings", SAV)
    months(book, chk)
    for m, amount in (("09", -30000), ("10", -10000), ("11", -20000)):
        book.tx(chk, f"2026-{m}-20", amount, "sparen", "Spaar", kind="transfer", to=sav)
    book.tx(chk, "2026-10-25", 15000, "sparen", "Spaar", kind="transfer", to=sav)       # back to checking
    book.tx(chk, "2026-10-26", -99900, "sparen", "Spaar", iban="")                    # Sparen, no link
    book.commit()
    today("2026-12-07")
    room = client.get("/api/goals").json()["room"]
    assert room["per_month"] == [
        {"period": "2026-09", "from": "2026-09-01", "to": "2026-09-30", "cents": 30000, "once_cents": 0},
        {"period": "2026-10", "from": "2026-10-01", "to": "2026-10-31", "cents": 10000 - 15000, "once_cents": 0},
        {"period": "2026-11", "from": "2026-11-01", "to": "2026-11-30", "cents": 20000, "once_cents": 0}]
    assert room["window"] == {"from": "2026-09-01", "to": "2026-11-30"}
    assert room["saved_cents"] == round((30000 - 5000 + 20000) / 3)
    assert room["accounts"] == [{"id": sav, "name": "Spaar", "iban": SAV}]
    # Gespaard counts only the linked transfers too (1.25): the Sparen row without a link is asked
    assert client.get("/api/overview?period=2026-10").json()["saved_cents"] == 10000 - 15000
    # Bekijk overboekingen: every row linked to the account
    rows = client.get("/api/transactions", params={"transfer_account_id": sav}).json()
    assert rows["count"] == 4


def test_the_window_follows_the_one_month_of_the_app(client, book, today):
    chk = book.account("Betaal", "checking", "NL10TEST0000000010")
    sav = book.account("Spaar", "savings", SAV)
    months(book, chk, last=(2026, 12))
    book.tx(chk, "2026-11-10", -40000, "sparen", "Spaar", kind="transfer", to=sav)
    book.commit()
    today("2026-12-07")
    assert client.get("/api/goals").json()["room"]["window"] == {"from": "2026-09-01", "to": "2026-11-30"}
    client.patch("/api/settings", json={"month_start_day": 25})
    room = client.get("/api/goals").json()["room"]
    # the month runs from the 25th: today (7 Dec) is in 25 Nov – 24 Dec, so the last three
    # complete ones run 25 Aug – 24 Nov
    assert room["window"] == {"from": "2026-08-25", "to": "2026-11-24"}
    assert [m["from"] for m in room["per_month"]] == ["2026-08-25", "2026-09-25", "2026-10-25"]
    assert room["per_month"][-1]["cents"] == 40000


def test_the_balances_of_an_imported_savings_file_are_the_check(client, book, today):
    chk = book.account("Betaal", "checking", "NL10TEST0000000010")
    sav = book.account("Spaar", "savings", SAV)
    months(book, chk)
    book.tx(sav, "2026-08-31", 0, "intern", "Saldo", balance=500000)
    for m, bal in (("09", 520000), ("10", 540000), ("11", 560000)):
        book.tx(chk, f"2026-{m}-20", -20000, "sparen", "Spaar", kind="transfer", to=sav)
        book.tx(sav, f"2026-{m}-20", 20000, "intern", "Betaal", kind="transfer", to=chk, balance=bal)
    book.tx(sav, "2026-10-01", 300, "inkomen-overig", "Rente", method="interest", balance=520300)
    book.commit()
    today("2026-12-07")
    room = client.get("/api/goals").json()["room"]
    assert room["saved_cents"] == round((60000 + 300) / 3)
    assert room["savings_flow"]["interest_cents"] == 100
    assert room["balance_check_cents"] == round((560000 - 500000) / 3)


def test_migration_remembers_what_lost_its_link(tmp_path):
    conn = sqlite3.connect(tmp_path / "old.db")
    conn.row_factory = sqlite3.Row
    for n, script in enumerate(db.MIGRATIONS[:24]):
        conn.executescript("BEGIN;" + script + f";PRAGMA user_version = {n + 1};COMMIT;")
    db.seed_categories(conn)
    chk = db.insert(conn, "accounts", {"name": "Betaal", "type": "checking", "iban": "NL10TEST0000000010",
                                        "match": "[]", "created_at": "2026-01-01"})
    sav = db.insert(conn, "accounts", {"name": "Spaar", "type": "savings", "iban": SAV,
                                        "match": '["spaarrekening"]', "created_at": "2026-01-01"})
    cats = db.category_ids(conn)

    def tx(n, iban, cat="sparen", source="heuristic"):
        return db.insert(conn, "transactions", {
            "account_id": chk, "dedupe_key": f"m:{n}", "date": f"2026-10-0{n}", "amount_cents": -1000 * n,
            "description": "Spaarrekening", "raw_description": "Spaarrekening", "merchant_name": "Spaarrekening",
            "merchant_key": "spaarrekening", "counterparty_iban": iban, "category_id": cats[cat],
            "category_source": source, "kind": "transfer", "transfer_account_id": sav, "method": "internal",
            "manual": 0, "created_at": "2026-10-01", "updated_at": "2026-10-01"})
    hard = tx(1, SAV)
    soft = tx(2, None)
    mine = tx(3, None, "vakantie", "user")
    conn.commit()
    db.migrate(conn)
    links = {r["id"]: r["transfer_account_id"] for r in conn.execute("SELECT id, transfer_account_id FROM transactions")}
    assert links == {hard: sav, soft: None, mine: None}
    assert {r[0] for r in conn.execute("SELECT transaction_id FROM unlinked_transfers")} == {soft, mine}
    assert conn.execute("SELECT match FROM accounts WHERE id = ?", (sav,)).fetchone()[0] == "[]"
    # a choice per payment stays
    assert conn.execute("SELECT category_id FROM transactions WHERE id = ?", (mine,)).fetchone()[0] == cats["vakantie"]
    conn.close()


def test_beoordelen_shows_what_is_not_linked(client, book):
    chk = book.account("Betaal", "checking", "NL10TEST0000000010")
    sav = book.account("Spaar", "savings", SAV)
    book.tx(chk, "2026-03-01", -5000, "sparen", "Spaar", kind="transfer", to=sav)       # linked: fine
    a = book.tx(chk, "2026-03-02", -7000, "sparen", "Overboeking", iban="")             # Sparen, no link
    b = book.tx(chk, "2026-03-03", -2000, "vakantie", "Spaarrekening", iban="", source="user")
    book.conn.execute("INSERT INTO unlinked_transfers (transaction_id, account_id, created_at) VALUES (?, ?, 'x')", (b, sav))
    book.commit()
    q = client.get("/api/review").json()
    card = next(i for i in q["items"] if i["kind"] == "unlinked")
    assert (card["count"], card["total_cents"], q["counts"]["unlinked"]) == (2, -9000, 1)
    rows = client.get("/api/transactions", params={"unlinked": 1}).json()
    assert {r["id"] for r in rows["items"]} == {a, b}
    client.post("/api/review/done", json={"key": card["key"]})
    assert client.get("/api/review").json()["counts"]["unlinked"] == 0
    # a new one asks again
    book.tx(chk, "2026-03-04", -1000, "sparen", "Overboeking", iban="")
    book.commit()
    assert client.get("/api/review").json()["counts"]["unlinked"] == 1
