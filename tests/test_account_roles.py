"""Account roles (1.18): a savings account holds potjes ('pots'), is fixed ('fixed', deposito:
own money, no potjes) or holds money for someone else ('other', a child's account: not own
money). And potjes per account: with two or more potjes accounts a potje is paid from its own
account first. Everything here is synthetic."""

from __future__ import annotations

import sqlite3

from book import book, today  # noqa: F401  (fixtures)
from test_potjes_advice import by_name, household

from cents import db


def test_migration_turns_locked_into_fixed(tmp_path):
    conn = sqlite3.connect(tmp_path / "old.db")
    conn.row_factory = sqlite3.Row
    for n, script in enumerate(db.MIGRATIONS[:21]):
        conn.executescript("BEGIN;" + script + f";PRAGMA user_version = {n + 1};COMMIT;")
    for name, locked in (("Spaar", 0), ("Deposito", 1)):
        conn.execute("INSERT INTO accounts (name, type, locked, created_at) VALUES (?, 'savings', ?, '2026-01-01')",
                     (name, locked))
    conn.commit()
    db.migrate(conn)
    rows = {r["name"]: (r["role"], r["in_networth"]) for r in conn.execute("SELECT * FROM accounts")}
    assert rows == {"Spaar": ("pots", 1), "Deposito": ("fixed", 1)}
    assert "account_id" in [r[1] for r in conn.execute("PRAGMA table_info(goals)")]
    conn.close()


def test_role_through_the_api(client, book):
    sav = book.account("Spaar", "savings")
    book.commit()
    a = client.patch(f"/api/accounts/{sav}", json={"role": "fixed"}).json()
    assert (a["role"], a["locked"], a["in_networth"]) == ("fixed", True, True)
    a = client.patch(f"/api/accounts/{sav}", json={"locked": False}).json()     # the old switch
    assert (a["role"], a["locked"]) == ("pots", False)
    a = client.patch(f"/api/accounts/{sav}", json={"role": "other"}).json()
    assert (a["role"], a["locked"], a["in_networth"]) == ("other", False, False)
    a = client.patch(f"/api/accounts/{sav}", json={"in_networth": True}).json()
    assert (a["role"], a["in_networth"]) == ("other", True)
    assert client.patch(f"/api/accounts/{sav}", json={"role": "kind"}).status_code == 422


def child_account(client, book, chk, kid_balance=250000):
    """A child's account: € 50 a month from checking, interest on it."""
    kid = book.account("Kind", "savings", "NL07TEST0000000007", match=["kind"])
    for m in ("08", "09", "10"):
        book.tx(chk, f"2026-{m}-05", -5000, "sparen", "Kind", kind="transfer", to=kid, source="heuristic")
        book.tx(kid, f"2026-{m}-05", 5000, "intern", "Betaal", kind="transfer", to=chk)
    book.tx(kid, "2026-10-31", 700, "intern", "Rente", method="interest", balance=kid_balance)
    book.commit()
    return kid


def test_money_for_someone_else_is_not_own_money(client, book, today):
    chk, sav = household(book, savings=1000000)
    book.conn.execute("UPDATE accounts SET match = '[\"spaar\"]' WHERE id = ?", (sav,))
    for m in ("08", "09", "10"):
        book.tx(chk, f"2026-{m}-20", -20000, "sparen", "Spaar", kind="transfer", to=sav)
        book.tx(sav, f"2026-{m}-20", 20000, "intern", "Betaal", kind="transfer", to=chk)
    kid = child_account(client, book, chk)
    today("2026-11-20")
    before = client.get("/api/goals").json()
    # as an ordinary savings account the child's account is own savings
    assert before["savings_balance_cents"] == 1000000 + 250000
    # "erbij" is the balance change (1.24): the interest on both accounts (1000 + 700) counts
    assert before["room"]["saved_cents"] == 25000 + round(1700 / 3)
    nw = client.get("/api/networth").json()["total_cents"]

    a = client.patch(f"/api/accounts/{kid}", json={"role": "other"}).json()
    assert a["in_networth"] is False
    data = client.get("/api/goals").json()
    assert data["savings_balance_cents"] == 1000000
    assert data["room"]["saved_cents"] == 20000 + round(1000 / 3)  # not Gespaard on Potjes
    assert data["room"]["misfiled_ids"] == []                    # spending is right for it
    assert data["free_savings"]["balance_cents"] == 1000000
    ov = client.get("/api/overview?period=2026-09").json()
    assert ov["saved_cents"] == 20000                            # not Gespaard
    # the transfers are now spending (bakje Kinderen), the interest is not income
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    rows = client.get(f"/api/transactions?account_id={chk}&category_id={cats['kinderen']}").json()
    assert len(rows["items"] if isinstance(rows, dict) else rows) == 3
    # Vermogen: listed, only counted with the switch
    net = client.get("/api/networth").json()
    assert net["total_cents"] == nw - 250000
    assert any(x["id"] == kid and x["role"] == "other" and not x["in_networth"] for x in net["accounts"])
    client.patch(f"/api/accounts/{kid}", json={"in_networth": True})
    assert client.get("/api/networth").json()["total_cents"] == nw
    # buffer and Nog te besteden do not use it
    assert client.get("/api/goals").json()["savings_balance_cents"] == 1000000


def test_a_deposit_account_is_own_money_without_potjes(client, book, today):
    chk, sav = household(book, savings=1000000)
    dep = book.account("Deposito", "savings", "NL09TEST0000000009", ["deposito"], manual_balance=3000000,
                       manual_date="2026-10-01")
    book.tx(chk, "2026-09-01", -3000000, "vakantie", "Deposito", kind="transfer", to=dep, source="user")
    book.commit()
    today("2026-11-20")
    client.patch(f"/api/accounts/{dep}", json={"role": "fixed"})
    data = client.get("/api/goals").json()
    assert data["savings_balance_cents"] == 1000000              # no potjes on it
    assert data["pots_accounts"] == [{"id": sav, "name": "Spaar"}]
    # the account number leads (natelling HOOG-3, 1.27): the transfer to it stays saving
    assert data["room"]["misfiled_ids"] == []
    row = client.get(f"/api/transactions?account_id={chk}").json()
    row = next(r for r in (row["items"] if isinstance(row, dict) else row) if r["amount_cents"] == -3000000)
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    assert row["category_id"] == cats["sparen"]


def plan_without(data):
    """The parts of GET /goals that must not change with one potjes account."""
    keep = ("allocated_cents", "shortfall_cents", "advised_cents", "status", "balance_cents", "progress")
    return ({g["name"]: {k: g[k] for k in keep} for g in data["goals"]},
            {k: v for k, v in data["plan"].items()}, data["free_savings"], data["room"])


def test_one_potjes_account_is_exactly_as_before(client, book, today):
    chk, sav = household(book, savings=150000)
    today("2026-11-03")
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    client.post("/api/goals", json={"name": "Cadeaus", "kind": "season", "category_id": cats["cadeaus"],
                                    "target_cents": 120000})
    keuken = client.post("/api/goals", json={"name": "Keuken", "kind": "goal", "target_cents": 1200000,
                                             "start_date": "2026-01-01", "target_date": "2027-01-01"}).json()
    before = plan_without(client.get("/api/goals").json())
    # linking a potje to the one account changes nothing; a fixed or someone else's account neither
    client.patch(f"/api/goals/{keuken['id']}", json={"account_id": sav})
    dep = book.account("Deposito", "savings", manual_balance=500000, manual_date="2026-10-01")
    kid = book.account("Kind", "savings", manual_balance=90000, manual_date="2026-10-01")
    # straight in the database: the API would sort the synthetic payments again
    book.conn.execute("UPDATE accounts SET role = 'fixed', locked = 1 WHERE id = ?", (dep,))
    book.conn.execute("UPDATE accounts SET role = 'other', in_networth = 0 WHERE id = ?", (kid,))
    book.commit()
    after = client.get("/api/goals").json()
    assert plan_without(after) == before
    assert after["plan"]["accounts"] is None and len(after["pots_accounts"]) == 1
    # a potje cannot sit on a fixed account
    assert client.patch(f"/api/goals/{keuken['id']}", json={"account_id": dep}).status_code == 400


def test_potjes_per_account(client, book, today):
    chk, sav = household(book, savings=150000)
    extra = book.account("Extra spaar", "savings", manual_balance=100000, manual_date="2026-11-01")
    book.commit()
    today("2026-11-03")
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    cad = client.post("/api/goals", json={"name": "Cadeaus", "kind": "season", "category_id": cats["cadeaus"],
                                          "target_cents": 120000}).json()
    client.post("/api/goals", json={"name": "Keuken", "kind": "goal", "target_cents": 1200000,
                                    "start_date": "2026-01-01", "target_date": "2027-01-01"})
    # without accounts on the potjes: the same as one balance of 250000
    data = client.get("/api/goals").json()
    assert data["savings_balance_cents"] == 250000
    g = by_name(data)
    assert g["Cadeaus"]["allocated_cents"] == 60000              # soon, comes first
    accs = {a["name"]: a for a in data["plan"]["accounts"]}
    assert accs.keys() == {"Spaar", "Extra spaar"}
    assert sum(a["free_cents"] for a in accs.values()) == data["free_savings"]["free_cents"]

    # Cadeaus on the extra account: paid from its own 100000 first; Keuken and the buffer share
    # what is left on both (150000 + 40000)
    client.patch(f"/api/goals/{cad['id']}", json={"account_id": extra})
    data = client.get("/api/goals").json()
    g = by_name(data)
    assert g["Cadeaus"]["allocated_cents"] == 60000
    assert g["Keuken"]["allocated_cents"] + data["plan"]["buffer"]["allocated_cents"] == 190000
    accs = {a["name"]: a for a in data["plan"]["accounts"]}
    assert accs["Extra spaar"]["goal_ids"] == [cad["id"]] and accs["Extra spaar"]["pots_cents"] == 60000
    assert sum(a["free_cents"] for a in accs.values()) == data["free_savings"]["free_cents"] == 0
    assert data["plan"]["allocated_cents"] == 250000

    # a potje on an account that is short takes what it misses from what is left on the other
    # account (in the order of the advice), with a real transfer (M3, 1.19.1)
    client.patch(f"/api/accounts/{extra}", json={"manual_balance_cents": 20000})
    data = client.get("/api/goals").json()
    g = by_name(data)
    assert g["Cadeaus"]["allocated_cents"] == 60000 and g["Cadeaus"]["shortfall_cents"] == 0
    move = next(m for m in data["plan"]["moves"] if m["to_id"] == cad["id"])
    assert move["cents"] == 40000 and move["from_account"] == "Spaar" and move["to_account"] == "Extra spaar"
    # the room verdict stays on both potjes accounts together
    assert data["room"]["source"] == "accounts"


def test_moves_between_accounts_are_real_transfers(client, book, today):
    chk, sav = household(book, savings=200000)
    extra = book.account("Extra spaar", "savings", manual_balance=100000, manual_date="2026-11-01")
    book.commit()
    today("2026-11-03")
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    cad = client.post("/api/goals", json={"name": "Cadeaus", "kind": "season", "category_id": cats["cadeaus"],
                                          "target_cents": 120000, "account_id": sav}).json()
    spul = client.post("/api/goals", json={"name": "Spulletjes", "kind": "goal", "target_cents": 50000,
                                           "account_id": extra}).json()
    buf = client.post("/api/goals", json={"name": "Buffer", "kind": "buffer", "target_cents": 50000,
                                          "account_id": sav}).json()
    data = client.put("/api/goals/balances", json={"date": "2026-11-02", "balances": [
        {"goal_id": cad["id"], "real_cents": 45000}, {"goal_id": spul["id"], "real_cents": 205000},
        {"goal_id": buf["id"], "real_cents": 50000}]}).json()
    moves = data["plan"]["moves"]
    between = [m for m in moves if m.get("from_account")]
    assert between and all(m["from_account"] != m["to_account"] for m in between)
    assert ("Spulletjes", "Cadeaus") in [(m["from_name"], m["to_name"]) for m in between]
