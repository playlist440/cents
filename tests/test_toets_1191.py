"""1.19.1: findings of the financial review of 1.16-1.19 and smart subscriptions (one subscription
through price and plan changes, with its price history). Everything here is synthetic."""

from __future__ import annotations

import json
import sqlite3

from book import book, today  # noqa: F401  (fixtures)
from test_account_roles import child_account
from test_potjes_advice import by_name, household

from cents import db
from cents.services import ledger


def card_household(book, bill=21299, months=range(2, 12), ics="ICS"):
    """Checking from January 2026, a credit card settled each month (other card spending plus a
    subscription of the month before)."""
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    card = book.account("Creditcard", "credit")
    book.monthly(chk, "2026-01-20", 11, 300000, "salaris", "Werkgever")
    book.monthly(chk, "2026-01-01", 11, -100000, "wonen", "Verhuurder", method="debit")
    for m in months:
        book.tx(chk, f"2026-{m:02d}-02", -bill, "creditcard", ics, to=card, kind="settlement", method="debit")
    book.commit()
    return chk, card


def sub(client, book, card, **kw):
    body = {"name": "Streamflix", "amount_cents": 1299, "frequency": "monthly", "start_date": "2026-01-03",
            "category_id": book.cats["abonnementen"], "card_account_id": card, **kw}
    r = client.post("/api/subscriptions", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def made(book, sid):
    return [r[0] for r in book.conn.execute("SELECT date FROM transactions WHERE manual_sub_id = ? ORDER BY date", (sid,))]


# ---------------------------------------------------------------- card subscriptions

def test_no_card_purchases_before_the_bank_history(client, book, today):
    """H1: "sinds 2022" does not fill months without data, nor empty the Creditcard bakje."""
    today("2026-11-19")
    chk, card = card_household(book)
    s = sub(client, book, card, start_date="2022-01-03")
    days = made(book, s["id"])
    assert days[0] == "2026-01-03" and len(days) == 11
    lg = ledger.get(book.conn)
    assert lg.first.isoformat() == "2026-01-01"
    cc = book.cats["creditcard"]
    for m in ("2026-03", "2026-04", "2026-05"):
        assert lg.flows_for(lg.period(m)).spent.get(cc) == 20000, m          # the € 200 not explained
    assert client.get("/api/subscriptions").json()["items"][0]["price_history"]["since"] == "2022-01-03"


def test_a_card_purchase_with_another_name_replaces_the_generated_one(client, book, today):
    """H2: the card file calls it "DPG MEDIA BV", the subscription is "Krant": same card, same
    amount, the only one within three days."""
    today("2026-11-19")
    chk, card = card_household(book)
    s = sub(client, book, card, name="Krant")
    for m in range(1, 12):
        book.tx(card, f"2026-{m:02d}-04", -1299, "abonnementen", "DPG MEDIA BV", manual=1, method="card")
        book.tx(card, f"2026-{m:02d}-10", -20000, "boodschappen", "Supermarkt", manual=1, method="card")
    book.commit()
    client.patch(f"/api/subscriptions/{s['id']}", json={"paid_from": None})
    assert made(book, s["id"]) == []
    lg = ledger.get(book.conn)
    assert lg.flows_for(lg.period("2026-10")).spent.get(book.cats["abonnementen"]) == 1299
    assert lg.credit[card]["outstanding"] == 21299                   # November's purchases only
    # with the same name a week off still counts; two candidates of that amount: not guessed
    from datetime import date
    from cents.services import manual_subs
    t = {"merchant_name": "Krant", "description": "", "merchant_key": "krant", "amount_cents": -1299}
    assert manual_subs._match({"name": "Krant"}, 1299, date(2026, 11, 3), [{**t, "date": "2026-11-09", "id": 1}])
    other = {"merchant_name": "X", "description": "", "merchant_key": "x", "amount_cents": -1299}
    assert manual_subs._match({"name": "Krant"}, 1299, date(2026, 11, 3),
                              [{**other, "date": "2026-11-03", "id": 1}, {**other, "date": "2026-11-04", "id": 2}]) is None


def test_card_file_and_manual_subscription_are_one_fixed_cost(client, book, today):
    """H3: the real card purchases that stand for the subscription are its payments."""
    today("2026-11-19")
    chk, card = card_household(book, bill=1199)
    for m in range(1, 11):
        book.tx(card, f"2026-{m:02d}-05", -1199, "abonnementen", "Spotify", manual=1, method="card")
    book.commit()
    before = client.get("/api/recurring").json()
    s = sub(client, book, card, name="Spotify", amount_cents=1199, start_date="2026-01-05")
    rec = client.get("/api/recurring").json()
    spotify = [i for i in rec["items"] if "spotify" in i["name"].lower()]
    assert [i["key"] for i in spotify] == [f"manual:{s['id']}"]
    assert spotify[0]["count"] == 11                                  # 10 real + November made by Cents
    assert rec["monthly_out_cents"] == before["monthly_out_cents"]
    assert rec["subscriptions"]["per_month_cents"] == before["subscriptions"]["per_month_cents"] == 1199


def test_price_history_keeps_old_months(client, book, today):
    """M2 and the user's wish: one subscription keeps its prices; old months keep their price."""
    today("2026-11-19")
    chk, card = card_household(book)
    s = sub(client, book, card)
    r = client.patch(f"/api/subscriptions/{s['id']}", json={"amount_cents": 1999, "price_from": "2026-09-01"})
    assert r.status_code == 200, r.text
    lg = ledger.get(book.conn)
    ab = book.cats["abonnementen"]
    assert lg.flows_for(lg.period("2026-03")).spent.get(ab) == 1299
    assert lg.flows_for(lg.period("2026-10")).spent.get(ab) == 1999
    item = client.get("/api/subscriptions").json()["items"][0]
    ph = item["price_history"]
    assert [(x["from_date"], x["amount_cents"]) for x in ph["steps"]] == [("2026-01-03", 1299), ("2026-09-01", 1999)]
    assert ph["steps"][1]["change_pct"] == 53.9 and ph["change_pct"] == 53.9
    assert (ph["start_cents"], ph["current_cents"]) == (1299, 1999)
    assert ph["paid_cents"] == 8 * 1299 + 3 * 1999
    assert item["amount_cents"] == -1999 and item["per_year_cents"] == 1999 * 12
    # without a date (or from the start): a correction of every price
    client.patch(f"/api/subscriptions/{s['id']}", json={"amount_cents": 1499})
    lg = ledger.get(book.conn)
    assert lg.flows_for(lg.period("2026-03")).spent.get(ab) == 1499


def test_stopped_on_the_due_day_keeps_that_payment(client, book, today):
    """L1: "Opgezegd" on the payment day: that payment was still made."""
    today("2026-11-03")
    chk, card = card_household(book)
    s = sub(client, book, card)
    s = client.patch(f"/api/subscriptions/{s['id']}", json={"end_date": "2026-11-03"}).json()
    assert made(book, s["id"])[-1] == "2026-11-03"
    assert s["status"] == "active" and s["next_date"] is None or s["status"] == "ended"


# ---------------------------------------------------------------- recognised subscriptions

def _items(client, name):
    return [i for i in client.get("/api/recurring").json()["items"] if i["name"] == name]


def test_price_rise_stays_one_item_with_a_stable_key(client, book, today):
    today("2026-11-19")
    chk = book.account("Betaal", "checking")
    book.monthly(chk, "2026-01-05", 6, -1099, "abonnementen", "Streamdienst", method="debit")
    book.monthly(chk, "2026-07-05", 5, -1299, "abonnementen", "Streamdienst", method="debit")
    book.commit()
    items = _items(client, "Streamdienst")
    assert [i["key"] for i in items] == ["streamdienst|out|monthly"] and items[0]["count"] == 11
    sub_ = next(i for i in client.get("/api/subscriptions").json()["items"] if i["name"] == "Streamdienst")
    ph = sub_["price_history"]
    assert [x["amount_cents"] for x in ph["steps"]] == [1099, 1299] and ph["paid_cents"] == 6 * 1099 + 5 * 1299
    # older history imported later: the key does not move (it held the first amount before)
    book.monthly(chk, "2025-09-05", 4, -999, "abonnementen", "Streamdienst", method="debit")
    book.commit()
    assert [i["key"] for i in _items(client, "Streamdienst")] == ["streamdienst|out|monthly"]


def test_plan_change_from_one_person_to_the_family_is_one_item(client, book, today):
    today("2026-11-19")
    chk = book.account("Betaal", "checking")
    book.monthly(chk, "2026-01-05", 6, -1099, "abonnementen", "Muziekdienst", method="debit")
    book.monthly(chk, "2026-07-05", 5, -1799, "abonnementen", "Muziekdienst", method="debit")     # +64 %
    book.commit()
    items = _items(client, "Muziekdienst")
    assert len(items) == 1 and items[0]["amount_cents"] == -1799 and items[0]["count"] == 11
    assert items[0]["change"]["from_cents"] == -1099


def test_two_subscriptions_at_one_shop_stay_two(client, book, today):
    today("2026-11-19")
    chk = book.account("Betaal", "checking")
    book.monthly(chk, "2026-01-05", 11, -1099, "abonnementen", "Muziekdienst", method="debit")
    book.monthly(chk, "2026-01-20", 11, -599, "abonnementen", "Muziekdienst", method="debit")
    book.commit()
    keys = sorted(i["key"] for i in _items(client, "Muziekdienst"))
    assert keys == ["muziekdienst|out|monthly", "muziekdienst|out|monthly#2"]


def test_migration_moves_answers_to_the_new_keys(tmp_path):
    conn = sqlite3.connect(tmp_path / "old.db")
    conn.row_factory = sqlite3.Row
    for n, script in enumerate(db.MIGRATIONS[:23]):
        conn.executescript("BEGIN;" + script + f";PRAGMA user_version = {n + 1};COMMIT;")
    conn.execute("INSERT INTO recurring_ignored (key) VALUES ('kwf|out|monthly|10'), ('energie|out|monthly')")
    conn.executemany("INSERT INTO reviewed (key, kind, created_at) VALUES (?, ?, '2026-01-01')", [
        ("netflix|out|monthly|14", "recurring"), ("insurer@0702|out|monthly|48#2", "recurring"),
        ("price:netflix|out|monthly|14|-1599", "price"), ("own:12", "own")])
    conn.execute("INSERT INTO settings (key, value) VALUES ('_dismissed_insights', ?)",
                 (json.dumps(["price_change:netflix|out|monthly|14:2026-01-09", "other"]),))
    conn.execute("INSERT INTO manual_subscriptions (name, amount_cents, frequency, start_date) "
                 "VALUES ('iCloud', 299, 'monthly', '2025-02-10')")
    conn.commit()
    db.migrate(conn)
    assert {r[0] for r in conn.execute("SELECT key FROM recurring_ignored")} == {"kwf|out|monthly", "energie|out|monthly"}
    assert {r[0] for r in conn.execute("SELECT key FROM reviewed")} == {
        "netflix|out|monthly", "insurer@0702|out|monthly#2", "price:netflix|out|monthly|-1599", "own:12"}
    raw = conn.execute("SELECT value FROM settings WHERE key = '_dismissed_insights'").fetchone()[0]
    assert json.loads(raw) == ["price_change:netflix|out|monthly:2026-01-09", "other"]
    assert [tuple(r) for r in conn.execute("SELECT from_date, amount_cents FROM manual_sub_prices")] == [("2025-02-10", 299)]
    conn.close()


def test_old_price_rises_are_not_asked(client, book, today):
    """B3: a price rise older than about three months is no news."""
    chk = book.account("Betaal", "checking")
    book.monthly(chk, "2026-01-05", 2, -1099, "abonnementen", "Streamdienst", method="debit")
    book.monthly(chk, "2026-03-05", 9, -1299, "abonnementen", "Streamdienst", method="debit")
    book.commit()
    today("2026-11-20")
    q = client.get("/api/review").json()
    assert not [i for i in q["items"] if i["kind"] == "price"]


# ---------------------------------------------------------------- own rules

def test_an_own_rule_never_moves_a_settlement(client, book, today):
    """H4: the settlement would count next to the card purchases."""
    today("2026-11-19")
    chk, card = card_household(book, bill=30000, ics="International Card Services")
    for m in range(1, 11):
        book.tx(card, f"2026-{m:02d}-10", -30000, "boodschappen", "Supermarkt", manual=1, method="card")
    book.conn.execute("UPDATE transactions SET description = 'incasso ICS' WHERE category_id = ?", (book.cats["creditcard"],))
    book.conn.execute("UPDATE accounts SET match = '[\"international card services\"]' WHERE id = ?", (card,))
    book.commit()
    lg = ledger.get(book.conn)
    before = lg.flows_for(lg.period("2026-09")).daily
    body = {"match_kind": "description", "pattern": "incasso", "category_id": book.cats["overig"]}
    prev = client.post("/api/own-rules/preview", json=body).json()
    assert prev["skipped"] == 10 and prev["changed"] == 0
    client.post("/api/own-rules", json=body)
    lg = ledger.get(book.conn)
    assert lg.flows_for(lg.period("2026-09")).daily == before


def test_a_rule_on_an_own_account_number_is_refused(client, book):
    book.account("Spaar", "savings", "NL22TEST0000000002")
    book.commit()
    r = client.post("/api/own-rules", json={"match_kind": "iban", "pattern": "NL22 TEST 0000 0000 02",
                                            "category_id": book.cats["overig"]})
    assert r.status_code == 400 and "eigen rekening" in r.json()["error"]["message"]


# ---------------------------------------------------------------- money for someone else

def test_money_for_someone_else_put_in_sparen_is_spending(client, book, today):
    """The user's choice: always spending (Kinderen), also when put in Sparen by hand."""
    chk, sav = household(book, savings=1000000)
    kid = child_account(client, book, chk)
    book.conn.execute("UPDATE transactions SET category_source = 'user' WHERE transfer_account_id = ?", (kid,))
    book.commit()
    today("2026-11-03")
    client.patch(f"/api/accounts/{kid}", json={"role": "other"})
    lg = ledger.get(book.conn)
    f = lg.flows_for(lg.period("2026-09"))
    assert f.spent.get(book.cats["kinderen"]) == 5000
    assert f.saved == 0
    ov = client.get("/api/overview", params={"period": "2026-09"}).json()
    assert ov["saved_cents"] == 0


# ---------------------------------------------------------------- potjes on two accounts

def test_short_on_one_account_while_free_on_the_other(client, book, today):
    """M3: the potje takes from what is free on the other account, with a real transfer."""
    chk, sav = household(book, savings=600000)
    extra = book.account("Extra spaar", "savings", manual_balance=20000, manual_date="2026-11-01")
    book.commit()
    today("2026-11-03")
    cad = client.post("/api/goals", json={"name": "Cadeaus", "kind": "season", "category_id": book.cats["cadeaus"],
                                          "target_cents": 120000, "account_id": extra}).json()
    d = client.get("/api/goals").json()
    g = by_name(d)["Cadeaus"]
    assert g["shortfall_cents"] == 0 and g["status"] != "short"
    move = next(m for m in d["plan"]["moves"] if m["to_id"] == cad["id"])
    assert (move["from_account"], move["to_account"]) == ("Spaar", "Extra spaar")
    assert move["cents"] == g["allocated_cents"] - 20000
    accs = {a["name"]: a for a in d["plan"]["accounts"]}
    assert sum(a["free_cents"] for a in accs.values()) == d["free_savings"]["free_cents"]


# ---------------------------------------------------------------- checklist

def _status(cl):
    return {i["key"]: i for s in cl["sections"] for i in s["items"]}


def test_checklist_generic_words_need_a_fixed_bakje(client, book, today):
    """M5: a passport at the gemeente (Overig) is no gemeentelijke belasting; DUO, VvE, alimentatie."""
    today("2026-11-19")
    chk = book.account("Betaal", "checking")
    book.tx(chk, "2026-03-02", -8000, "overig", "Gemeente Ergens", method="ideal")
    book.tx(chk, "2026-04-02", -9000, "overig", "UMC Ergens", method="ideal")
    book.commit()
    st = _status(client.get("/api/checklist").json())
    assert st["gemeente"]["status"] == "missing" and st["zorg"]["status"] == "missing"
    assert {"vve", "studieschuld", "alimentatie"} <= st.keys()
    book.tx(chk, "2026-05-02", -38000, "belastingen", "Gemeente Ergens", method="debit")
    book.commit()
    assert _status(client.get("/api/checklist").json())["gemeente"]["status"] == "found"


def test_a_yearly_payment_is_no_once_in_fixed_signal(client, book, today):
    """M4: with less than 13 months of history, or a checklist post, it may be yearly."""
    today("2026-11-19")
    chk = book.account("Betaal", "checking")
    book.monthly(chk, "2026-01-20", 10, 300000, "salaris", "Werkgever")
    book.tx(chk, "2026-03-02", -9500, "verzekeringen", "Reisverzekering Zon", method="debit")
    book.tx(chk, "2026-06-12", -45000, "verzekeringen", "Fietsenmaker Snel", method="card")
    book.commit()
    assert client.get("/api/checklist").json()["signals"]["once_in_fixed"] == []
    book.monthly(chk, "2025-01-20", 12, 300000, "salaris", "Werkgever")
    book.commit()
    names = [x["name"] for x in client.get("/api/checklist").json()["signals"]["once_in_fixed"]]
    assert names == ["Fietsenmaker Snel"]


# ---------------------------------------------------------------- one bakje, one potje

def _pot(client, book, name, **kw):
    return client.post("/api/goals", json={"name": name, "kind": "season", "category_id": book.cats["cadeaus"],
                                           "target_cents": 60000, **kw})


def test_a_bakje_belongs_to_one_potje(client, book, today):
    """A second active potje on the same bakje is refused; an archived one lets go of it."""
    household(book, savings=600000)
    today("2026-11-03")
    a = _pot(client, book, "Cadeaus").json()
    r = _pot(client, book, "Sinterklaas")
    assert r.status_code == 409 and r.json()["error"]["code"] == "category_taken"
    assert "Cadeaus" in r.json()["error"]["message"]
    b = _pot(client, book, "Sinterklaas", category_id=None).json()
    r = client.patch(f"/api/goals/{b['id']}", json={"category_id": book.cats["cadeaus"]})
    assert r.status_code == 409
    assert client.patch(f"/api/goals/{a['id']}", json={"name": "Cadeautjes"}).status_code == 200  # own bakje: fine
    assert client.patch(f"/api/goals/{a['id']}", json={"archived": True}).status_code == 200
    assert client.patch(f"/api/goals/{b['id']}", json={"category_id": book.cats["cadeaus"]}).status_code == 200
    r = client.patch(f"/api/goals/{a['id']}", json={"archived": False})          # back: the bakje is taken now
    assert r.status_code == 409


def test_an_old_double_link_becomes_a_review_card_and_a_choice_resolves_it(client, book, today):
    household(book, savings=600000)
    today("2026-11-03")
    a = _pot(client, book, "Cadeaus").json()
    b = _pot(client, book, "Sinterklaas", category_id=None).json()
    book.conn.execute("UPDATE goals SET category_id = ? WHERE id = ?", (book.cats["cadeaus"], b["id"]))
    book.conn.commit()
    q = client.get("/api/review").json()
    card = next(i for i in q["items"] if i["kind"] == "pots")
    assert q["counts"]["pots"] == 1 and card["category_id"] == book.cats["cadeaus"]
    assert {g["name"] for g in card["goals"]} == {"Cadeaus", "Sinterklaas"}
    assert client.patch(f"/api/goals/{b['id']}", json={"category_id": None}).status_code == 200   # keep Cadeaus
    q = client.get("/api/review").json()
    assert q["counts"]["pots"] == 0 and not any(i["kind"] == "pots" for i in q["items"])
    cats = {g["name"]: g["category_id"] for g in client.get("/api/goals").json()["goals"]}
    assert cats == {"Cadeaus": book.cats["cadeaus"], "Sinterklaas": None}
    assert a["id"] != b["id"]
