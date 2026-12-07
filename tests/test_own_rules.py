"""Own rules (1.19, SPEC 13): match per kind, order, retroactive vs from now on, undo, and
sorting never overwriting an own rule."""

from datetime import date

from conftest import upload
from helpers import CHECKING, OTHER, Account, Tx, asn_csv, card


def cid(client, key):
    return next(c["id"] for c in client.get("/api/categories").json() if c["key"] == key)


def account() -> Account:
    d = date
    return Account(CHECKING, 100000, [
        Tx(d(2026, 1, 2), 1, -2345, "7916", "BEA", card("JUMBO 4321", "UTRECHT", d(2026, 1, 2))),
        Tx(d(2026, 1, 20), 2, -800, "7916", "BEA", card("JUMBO 4321", "UTRECHT", d(2026, 1, 20))),
        Tx(d(2026, 2, 2), 3, -3100, "7916", "BEA", card("JUMBO 4321", "UTRECHT", d(2026, 2, 2))),
        Tx(d(2026, 1, 5), 4, -95000, "9720", "NGI", "Huur januari woning", name="Verhuur Testbeheer",
           counterparty=OTHER),
        Tx(d(2026, 2, 5), 5, -95000, "9720", "NGI", "Huur februari woning", name="Verhuur Testbeheer",
           counterparty=OTHER),
        Tx(d(2026, 2, 9), 6, -1200, "9720", "NGI", "Contributie tennisclub", name="TV De Bal",
           counterparty="NL88FAKE0000000008"),
    ])


def txs(client):
    items = client.get("/api/transactions", params={"limit": 500}).json()["items"]
    return {t["amount_cents"] if t["amount_cents"] != -95000 else (t["date"][:7]): t for t in items}


def test_description_rule_preview_create_and_undo(client):
    upload(client, ("a.csv", asn_csv(account())))
    wonen = cid(client, "wonen") if any(c["key"] == "wonen" for c in client.get("/api/categories").json()) \
        else client.post("/api/categories", json={"name": "Wonen test", "emoji": "🏠", "group": "fixed"}).json()["id"]
    body = {"match_kind": "description", "pattern": "  Huur ", "category_id": wonen}
    p = client.post("/api/own-rules/preview", json=body).json()
    assert p["count"] == 2 and p["months"] == 2 and p["changed"] == 2
    assert len(p["examples"]) == 2 and p["examples"][0]["date"] == "2026-02-05"
    assert p["label"] == "Omschrijving bevat “huur”"
    assert client.get("/api/own-rules").json() == []               # preview saves nothing

    rule = client.post("/api/own-rules", json=body).json()
    assert rule["pattern"] == "huur" and rule["count"] == 2 and rule["since_date"] is None
    rows = txs(client)
    assert rows["2026-01"]["category_id"] == wonen and rows["2026-02"]["category_id"] == wonen
    d = client.get(f"/api/transactions/{rows['2026-01']['id']}").json()
    assert d["category_reason"] == f"own:{rule['id']}" and d["own_rule_id"] == rule["id"]
    assert d["category_reason_label"] == "Jouw regel: omschrijving bevat “huur”"

    assert client.delete(f"/api/own-rules/{rule['id']}").status_code == 200      # undo
    rows = txs(client)
    assert rows["2026-01"]["category_id"] != wonen


def test_from_now_on_leaves_existing(client):
    upload(client, ("a.csv", asn_csv(account())))
    sport = cid(client, "uit-eten")
    body = {"match_kind": "iban", "pattern": "nl88 fake 0000 0000 08", "category_id": sport, "retro": False}
    p = client.post("/api/own-rules/preview", json=body).json()
    assert p["count"] == 1 and p["changed"] == 0
    rule = client.post("/api/own-rules", json=body).json()
    assert rule["pattern"] == "NL88FAKE0000000008" and rule["since_date"] == date.today().isoformat()
    assert txs(client)[-1200]["category_id"] != sport
    # retroactive: it does move
    client.delete(f"/api/own-rules/{rule['id']}")
    rule = client.post("/api/own-rules", json={**body, "retro": True}).json()
    assert txs(client)[-1200]["category_id"] == sport and rule["count"] == 1


def test_order_threshold_tag_and_manual_choice(client):
    upload(client, ("a.csv", asn_csv(account())))
    boodschappen, uit, overig = cid(client, "boodschappen"), cid(client, "uit-eten"), cid(client, "overig")
    tag = client.post("/api/tags", json={"name": "Weekend", "emoji": "🎈"}).json()
    # merchant rule with a threshold and a tag
    merchant = client.post("/api/own-rules", json={"match_kind": "merchant", "pattern": "Jumbo",
                                                   "category_id": boodschappen, "below_cents": 1000,
                                                   "below_category_id": uit, "tag_id": tag["id"]}).json()
    assert merchant["pattern"] == "jumbo" and merchant["label"] == "Winkel Jumbo"
    rows = txs(client)
    assert rows[-800]["category_id"] == uit and rows[-2345]["category_id"] == boodschappen
    assert tag["id"] in rows[-2345]["tag_ids"]
    # a description rule wins over a merchant rule
    desc = client.post("/api/own-rules", json={"match_kind": "description", "pattern": "utrecht",
                                               "category_id": overig}).json()
    rows = txs(client)
    assert rows[-2345]["category_id"] == overig
    assert client.get("/api/own-rules").json()[0]["id"] == desc["id"]
    # a choice for one payment wins over every rule
    client.patch(f"/api/transactions/{rows[-3100]['id']}", json={"category_id": uit, "apply_scope": "one"})
    client.delete(f"/api/own-rules/{desc['id']}")
    rows = txs(client)
    assert rows[-3100]["category_id"] == uit and rows[-2345]["category_id"] == boodschappen
    # undo removes the tag the rule added
    client.delete(f"/api/own-rules/{merchant['id']}")
    assert tag["id"] not in txs(client)[-2345]["tag_ids"]


def test_sorting_never_overwrites_an_own_rule(client):
    upload(client, ("a.csv", asn_csv(account())))
    wonen = client.post("/api/categories", json={"name": "Huis test", "emoji": "🏠", "group": "fixed"}).json()["id"]
    uit = cid(client, "uit-eten")
    client.post("/api/own-rules", json={"match_kind": "description", "pattern": "huur", "category_id": wonen})
    feb = txs(client)["2026-02"]
    # learning "all of this merchant" via the sort endpoint or the sheet keeps the own rule
    r = client.post("/api/sort", json={"merchant_key": feb["merchant_key"], "category_id": uit}).json()
    assert r["updated_count"] == 0
    r = client.patch(f"/api/transactions/{feb['id']}", json={"category_id": uit, "apply_scope": "merchant"}).json()
    rows = txs(client)
    assert rows["2026-01"]["category_id"] == wonen
    # and a re-classification of everything too
    client.post("/api/reclassify")
    assert txs(client)["2026-01"]["category_id"] == wonen


def test_validation_and_patch(client):
    upload(client, ("a.csv", asn_csv(account())))
    uit, boodschappen = cid(client, "uit-eten"), cid(client, "boodschappen")
    assert client.post("/api/own-rules/preview", json={"match_kind": "description", "pattern": "ab",
                                                       "category_id": uit}).status_code == 400
    assert client.post("/api/own-rules", json={"match_kind": "iban", "pattern": "NL1",
                                               "category_id": uit}).status_code == 400
    rule = client.post("/api/own-rules", json={"match_kind": "merchant", "pattern": "jumbo", "category_id": uit}).json()
    assert txs(client)[-2345]["category_id"] == uit
    client.patch(f"/api/own-rules/{rule['id']}", json={"category_id": boodschappen})
    assert txs(client)[-2345]["category_id"] == boodschappen
    # same condition again replaces the rule
    client.post("/api/own-rules", json={"match_kind": "merchant", "pattern": "jumbo", "category_id": uit})
    assert len(client.get("/api/own-rules").json()) == 1


def test_preview_without_bakje_lists_matches(client):
    upload(client, ("a.csv", asn_csv(account())))
    p = client.post("/api/own-rules/preview", json={"match_kind": "merchant", "pattern": "jumbo"}).json()
    assert p["count"] == 3 and p["changed"] == 0 and len(p["examples"]) == 3
    every = client.post("/api/own-rules/preview?all=1", json={"match_kind": "description", "pattern": "jumbo"}).json()
    assert every["count"] == 3
    assert client.post("/api/own-rules", json={"match_kind": "merchant", "pattern": "jumbo"}).status_code == 400
