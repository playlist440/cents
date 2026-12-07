"""1.20.1: a credit-card purchase still open after two settlements no longer counts as open (on
the card, in Nog te besteden and Vermogen) and becomes a question in Beoordelen. Synthetic."""

from __future__ import annotations

from book import book, today  # noqa: F401  (fixtures)
from test_toets_1191 import card_household

from cents.services import ledger


def _purchases(book, card, extra=()):
    for m in range(1, 11):                                   # settled the month after
        book.tx(card, f"2026-{m:02d}-10", -20000, "boodschappen", "Supermarkt", manual=1, method="card")
    for day in extra:                                        # typed twice, never on a statement
        book.tx(card, day, -12000, "winkelen", "Dubbel ingetypt", manual=1, method="card")
    book.commit()


def test_a_normal_card_month_has_nothing_stale(client, book, today):
    today("2026-11-19")
    chk, card = card_household(book, bill=20000)
    _purchases(book, card)
    st = ledger.get(book.conn).credit[card]
    assert st["outstanding"] == 0 and st["stale"] == []
    assert not [i for i in client.get("/api/review").json()["items"] if i["kind"] == "card"]


def test_an_unsettled_purchase_stops_counting_as_open(client, book, today):
    today("2026-11-19")
    chk, card = card_household(book, bill=20000)
    _purchases(book, card, extra=("2026-01-15", "2026-02-15"))
    st = ledger.get(book.conn).credit[card]
    assert st["stale"], st
    stale = sum(x["open_cents"] for x in st["stale"])
    assert st["outstanding"] + stale == 24000                # nothing lost, only no longer open
    assert st["outstanding"] <= 20000                        # at most one cycle of purchases stays open
    acc = next(a for a in client.get("/api/networth").json()["accounts"] if a["id"] == card)
    assert acc["outstanding_cents"] == st["outstanding"]
    # its spending stays in its bakje
    lg = ledger.get(book.conn)
    assert lg.flows_for(lg.period("2026-02")).spent.get(book.cats["winkelen"]) == 12000
    q = client.get("/api/review").json()
    cards = [i for i in q["items"] if i["kind"] == "card"]
    assert q["counts"]["card"] == len(cards) == 1                # one question per card
    assert cards[0]["account_id"] == card and cards[0]["open_cents"] == stale
    assert set(cards[0]["tx_ids"]) == {x["id"] for x in st["stale"]}
    assert client.post("/api/review/done", json={"key": cards[0]["key"]}).status_code == 200
    assert not [i for i in client.get("/api/review").json()["items"] if i["kind"] == "card"]

def test_a_refund_before_the_purchase_still_lowers_the_card(client, book, today):
    today("2026-11-19")
    chk, card = card_household(book, bill=15000, months=[3])
    book.tx(card, "2026-02-01", 5000, "winkelen", "Retour", manual=1, method="card")
    book.tx(card, "2026-02-10", -20000, "boodschappen", "Supermarkt", manual=1, method="card")
    book.commit()
    st = ledger.get(book.conn).credit[card]
    assert st["outstanding"] == 0 and st["stale"] == []


def test_bank_fees_in_overig_are_no_looks_fixed_signal(client, book, today):
    """Cents puts bank fees in Overig itself; the checklist finds them, no "Lijkt een vaste last"."""
    today("2026-11-19")
    chk = book.account("Betaal", "checking")
    book.monthly(chk, "2026-01-20", 10, 300000, "salaris", "Werkgever")
    book.monthly(chk, "2026-01-01", 11, -295, "overig", "Bankkosten", method="fee")
    book.monthly(chk, "2026-01-05", 11, -1500, "overig", "Sportclub Sterk", method="debit")
    book.commit()
    cl = client.get("/api/checklist").json()
    names = [x["name"] for x in cl["signals"]["looks_fixed"]]
    assert "Bankkosten" not in names and "Sportclub Sterk" in names
    assert {i["key"]: i for s in cl["sections"] for i in s["items"]}["bankkosten"]["status"] == "found"
