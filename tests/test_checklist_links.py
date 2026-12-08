"""Checklist 1.28: link a counterparty to a post by hand, every fixed cost per post with the sum,
one fixed cost at one post only, unlink; and undo of "Is een uitgave" (bulk restore)."""

from __future__ import annotations

from book import book, today  # noqa: F401  (fixtures)


def _post(client, key: str) -> dict:
    cl = client.get("/api/checklist").json()
    return next(i for s in cl["sections"] for i in s["items"] if i["key"] == key)


def test_link_bsob_to_waterschap(client, book, today):
    today("2026-11-19")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.monthly(chk, "2026-01-20", 10, 300000, "salaris", "Werkgever")
    ids = book.monthly(chk, "2026-02-28", 9, -3150, "belastingen", "BSOB", method="debit", iban="NL99BSOB0000000001")
    book.commit()
    # a tax cooperation collects for both (1.30): counted at gemeente, waterschap "inbegrepen"
    assert _post(client, "gemeente")["items"][0]["name"] == "BSOB"
    assert _post(client, "waterschap")["included"] == {"key": "gemeente", "name": "Gemeentelijke belastingen", "party": "BSOB"}
    r = client.post("/api/checklist/waterschap/links", json={"transaction_id": ids[0]})
    assert r.status_code == 200
    post = _post(client, "waterschap")
    assert post["status"] == "found" and post["links"][0]["name"] == "BSOB"
    assert [i["name"] for i in post["items"]] == ["BSOB"] and post["per_month_cents"] != 0
    # the same counterparty belongs to one post: linking it elsewhere moves it
    client.post("/api/checklist/gemeente/links", json={"transaction_id": ids[1]})
    assert _post(client, "waterschap")["items"] == []
    assert _post(client, "waterschap")["included"]["key"] == "gemeente"     # a link keeps "inbegrepen"
    assert _post(client, "gemeente")["items"][0]["name"] == "BSOB"
    link_id = _post(client, "gemeente")["links"][0]["id"]
    assert client.delete(f"/api/checklist/links/{link_id}").json() == {"ok": True}
    assert _post(client, "gemeente")["links"] == []
    assert client.delete(f"/api/checklist/links/{link_id}").status_code == 404
    assert client.post("/api/checklist/bestaat-niet/links", json={"transaction_id": ids[0]}).status_code == 404


def test_three_health_insurances_sum_and_no_double_count(client, book, today):
    today("2026-11-19")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.monthly(chk, "2026-01-20", 10, 300000, "salaris", "Werkgever")
    book.monthly(chk, "2026-01-01", 11, -14250, "verzekeringen", "Zilveren Kruis", method="debit", iban="NL11ZILV0000000001")
    book.monthly(chk, "2026-01-02", 11, -13800, "verzekeringen", "VGZ", method="debit", iban="NL11VGZZ0000000001")
    book.monthly(chk, "2026-01-03", 11, -2500, "verzekeringen", "Menzis", method="debit", iban="NL11MENZ0000000001")
    book.monthly(chk, "2026-01-05", 11, -3000, "telecom", "KPN", method="debit", iban="NL11KPNN0000000001")
    book.commit()
    zorg = _post(client, "zorg")
    assert sorted(i["name"] for i in zorg["items"]) == ["Menzis", "VGZ", "Zilveren Kruis"]
    assert zorg["per_month_cents"] == sum(i["per_month_cents"] for i in zorg["items"])
    assert abs(zorg["per_month_cents"]) == 14250 + 13800 + 2500
    # KPN fits Mobiel and Internet: it counts at one post only (Internet en tv, unless answered)
    cl = client.get("/api/checklist").json()
    kpn = [i["key"] for s in cl["sections"] for i in s["items"] if any(x["name"] == "KPN" for x in i["items"])]
    assert kpn == ["internet"]
    assert _post(client, "mobiel")["status"] == "missing" and _post(client, "mobiel")["included"] is None


def test_is_een_uitgave_can_be_undone(client, book, today):
    today("2026-11-19")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    a = book.tx(chk, "2026-10-02", -5000, "boodschappen", "Winkel A", source="rule")
    b = book.tx(chk, "2026-10-03", -6000, "unsorted", "Winkel B", source="heuristic")
    book.commit()
    before = {t: client.get(f"/api/transactions/{t}").json() for t in (a, b)}
    cats = client.get("/api/categories").json()
    cats = cats.get("categories", cats) if isinstance(cats, dict) else cats
    overig = next(c["id"] for c in cats if c.get("key") == "overig")
    res = client.post("/api/transactions/bulk", json={"ids": [a, b], "category_id": overig}).json()
    assert len(res["previous"]) == 2
    assert client.post("/api/transactions/bulk/restore", json={"items": res["previous"]}).json()["updated_count"] == 2
    for t in (a, b):
        now = client.get(f"/api/transactions/{t}").json()
        tx0, tx1 = before[t].get("transaction", before[t]), now.get("transaction", now)
        assert (tx1["category_id"], tx1["category_source"]) == (tx0["category_id"], tx0["category_source"])


def test_extra_aflossing_in_the_regular_payment_only_the_extra_is_once(client, book, today):
    today("2026-11-15")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.monthly(chk, "2025-01-20", 23, 400000, "salaris", "Werkgever")
    ids = book.monthly(chk, "2025-01-01", 23, -120000, "wonen", "Venn Hypotheken", method="debit")
    book.commit()
    # June: one payment of the regular 1.200 plus 10.000 extra
    june = next(i for i in ids if book.conn.execute("SELECT date FROM transactions WHERE id = ?", (i,)).fetchone()[0] == "2026-06-01")
    book.conn.execute("UPDATE transactions SET amount_cents = -1120000 WHERE id = ?", (june,))
    book.commit()
    m = client.post("/api/mortgage", json={"parts": [{"name": "Deel 1"}]}).json()
    pid = m["parts"][0]["id"]
    client.put("/api/mortgage/years/2025", json={"parts": [{"part_id": pid, "debt_end_cents": 20000000,
                                                           "interest_cents": 720000, "repaid_cents": 720000}]})
    client.patch(f"/api/transactions/{june}", json={"once": True})
    jun = client.get("/api/overview?period=2026-06").json()
    assert jun["once"]["fixed_cents"] == 1000000             # only the extra part is a one-off
    health = client.get("/api/overview").json()["health"]
    # the regular 1.200 stays in the 12-month averages (without it June would count as 0)
    assert health["housing"]["cents"] == 120000 and health["fixed"]["cents"] == 120000
