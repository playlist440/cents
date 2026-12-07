"""Potjes advice (v15): what each potje should hold now per kind, dividing the real savings
balance, the transfers between potjes from typed balances, the one vrij spaargeld (audit A3),
room (A5) and the buffer suggestion (A10). Everything here is synthetic."""

from __future__ import annotations

import sqlite3

from book import book, today  # noqa: F401  (fixtures)

from cents import db
from cents.services import goals

RENT = 103333                                 # the buffer: 3 months, 309999 (not round)
CADEAUS = [5000] * 10 + [30000, 40000]          # € 50 a month, Sinterklaas and Kerst much more


def by_name(data):
    return {g["name"]: g for g in data["goals"]}


# ---------------------------------------------------------------------------- pure rules

def test_season_need_fills_before_the_peak():
    # cadeaus, € 1.200 a year, € 100 a month in
    # January: just emptied; only this month's deposit (already in) is kept for next December
    assert goals.season_need(CADEAUS, 10000, 1) == (10000, 11)
    june, _ = goals.season_need(CADEAUS, 10000, 6)
    october, peak = goals.season_need(CADEAUS, 10000, 10, spent_now=5000)
    assert (october, peak) == (50000, 2)                             # well filled by end of October
    assert goals.season_need(CADEAUS, 10000, 11) == (60000, 1)       # November: the December peak
    assert 0 < june < october
    # vakantie: all in July, € 200 a month in
    trip = [0] * 6 + [240000] + [0] * 5
    assert goals.season_need(trip, 20000, 1) == (120000, 6)          # half way in January
    assert goals.season_need(trip, 20000, 5) == (200000, 2)          # before summer: nearly all
    assert goals.season_need(trip, 20000, 8)[0] == 20000             # after the trip: this deposit only
    assert goals.season_need(trip, 20000, 8, deposit_due=True)[0] == 0
    # the deposit of this month is still to come: it does not count yet
    assert goals.season_need(trip, 20000, 5, deposit_due=True)[0] == 180000


def test_allocate_never_more_than_the_balance():
    wants = [(1, 30000), (2, 100000), (3, 50000), (3, 150000), (4, 999999)]
    assert goals.allocate(10 ** 7, wants) == [30000, 100000, 50000, 150000, 999999]
    # short: soon first, then the buffer, then the rest in proportion
    short = goals.allocate(180000, wants)
    assert short[:2] == [30000, 100000] and short[4] == 0
    assert short[2] + short[3] == 50000 and abs(short[2] - 12500) <= 1
    assert sum(goals.allocate(20000, wants)) == 20000 and goals.allocate(20000, wants)[0] == 20000
    assert goals.allocate(-5000, wants) == [0] * 5
    for balance in (0, 1, 999, 123457, 330001):
        assert sum(goals.allocate(balance, wants)) == min(balance, sum(c for _, c in wants))


def test_moves_between_potjes():
    pots = [
        {"id": 1, "name": "Spulletjes", "real_cents": 50000, "target_cents": 35000},
        {"id": 2, "name": "Cadeaus", "real_cents": 20000, "target_cents": 35000},
        {"id": 3, "name": "Hond", "real_cents": 10500, "target_cents": 10000},     # < € 10: left alone
    ]
    assert [(m["from_name"], m["to_name"], m["cents"]) for m in goals.moves(pots)] == [
        ("Spulletjes", "Cadeaus", 15000)]
    # rounded down to € 10 (from € 100) or € 5; never more than the extra
    pots = [{"id": 1, "name": "A", "real_cents": 23799, "target_cents": 0},
            {"id": 2, "name": "B", "real_cents": 0, "target_cents": 23799},
            {"id": 3, "name": "C", "real_cents": 8790, "target_cents": 0},
            {"id": 4, "name": "D", "real_cents": 0, "target_cents": 8790}]
    assert [(m["from_id"], m["to_id"], m["cents"]) for m in goals.moves(pots)] == [(1, 2, 23000), (3, 4, 8500)]
    # one giver, two takers: the shortest first
    pots = [{"id": 1, "name": "A", "real_cents": 60000, "target_cents": 10000},
            {"id": 2, "name": "B", "real_cents": 0, "target_cents": 20000},
            {"id": 3, "name": "C", "real_cents": 0, "target_cents": 30000}]
    assert [(m["to_id"], m["cents"]) for m in goals.moves(pots)] == [(3, 30000), (2, 20000)]
    # savings in no potje take last, whatever they miss
    pots[0]["real_cents"] = 30000
    pots.append({"id": None, "name": "Vrij", "real_cents": 0, "target_cents": 50000})
    assert [(m["to_id"], m["cents"]) for m in goals.moves(pots)] == [(3, 20000)]


def test_migration_defaults(tmp_path):
    conn = sqlite3.connect(tmp_path / "old.db")
    conn.row_factory = sqlite3.Row
    for n, script in enumerate(db.MIGRATIONS[:14]):
        conn.executescript("BEGIN;" + script + f";PRAGMA user_version = {n + 1};COMMIT;")
    old = [("Vakantie", "2027-07-01", "none"), ("Kerst", "2026-12-15", "yearly"), ("Buffer", None, "none"),
           ("Noodbuffer", None, "none"), ("Verjaardagen", None, "yearly"), ("Fiets", None, "none")]
    for i, (name, day, repeat) in enumerate(old):
        conn.execute("INSERT INTO goals (name, target_cents, target_date, repeat, code, created_at) "
                     "VALUES (?, 1000, ?, ?, ?, '2026-01-01')", (name, day, repeat, str(10001 + i)))
    conn.commit()
    db.migrate(conn)
    kinds = {r["name"]: r["kind"] for r in conn.execute("SELECT name, kind FROM goals")}
    assert kinds == {"Vakantie": "goal", "Kerst": "goal", "Buffer": "buffer", "Noodbuffer": "buffer",
                     "Verjaardagen": "season", "Fiets": "goal"}
    assert conn.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION == 26
    assert all(goals.default_kind(n, d, r) == kinds[n] for n, d, r in old)
    conn.close()


# ---------------------------------------------------------------------------- through the API

def household(book, savings=None):
    chk = book.account("Betaal", "checking")
    sav = book.account("Spaar", "savings")
    for i in range(12):
        y, m = (2025, i + 11) if i < 2 else (2026, i - 1)
        day = f"{y}-{m:02d}"
        book.tx(chk, f"{day}-01", 400000, "salaris", "Werkgever")
        book.tx(chk, f"{day}-02", -RENT, "wonen", "Verhuurder")
        book.tx(chk, f"{day}-12", -CADEAUS[m - 1], "cadeaus", "Bol")
    if savings is not None:
        book.tx(sav, "2026-10-20", 1000, "sparen", "Rente", method="interest", balance=savings)
    book.commit()
    return chk, sav


def test_season_potje_learns_the_bakje(client, book, today):
    household(book, savings=1000000)
    today("2026-11-03")
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    pot = client.post("/api/goals", json={"name": "Cadeaus", "kind": "season", "category_id": cats["cadeaus"],
                                          "target_cents": 120000}).json()
    assert pot["kind"] == "season" and pot["yearly_cents"] == 120000 and pot["monthly_cents"] == 10000
    # early November: the December peak has to be there already (Nov 300 + Dec 400 - Dec deposit)
    assert pot["advised_cents"] == 60000 and pot["peak"] == "2026-12" and pot["urgent"]
    assert pot["allocated_cents"] == 60000 and pot["status"] == "on_track"
    today("2026-07-03")
    summer = by_name(client.get("/api/goals").json())["Cadeaus"]
    assert 0 < summer["advised_cents"] < 60000 and not summer["urgent"]
    # a budget scales the learned pattern
    client.patch(f"/api/goals/{pot['id']}", json={"target_cents": 240000})
    today("2026-11-03")
    assert by_name(client.get("/api/goals").json())["Cadeaus"]["advised_cents"] == 120000


def test_season_without_bakje_saves_towards_its_date(client, book, today):
    household(book, savings=1000000)
    today("2026-05-03")
    vak = client.post("/api/goals", json={"name": "Vakantie", "kind": "season", "target_cents": 240000,
                                          "target_date": "2026-07-15"}).json()
    assert vak["repeat"] == "yearly"
    assert (vak["advised_cents"], vak["peak"]) == (200000, "2026-07")     # before summer: nearly all
    today("2026-08-03")
    after = by_name(client.get("/api/goals").json())["Vakantie"]
    assert after["advised_cents"] == 20000 and after["target_date"] == "2027-07-15"   # rolled over


def test_pass_potje_runs_down_without_a_shortfall(client, book, today):
    chk, sav = household(book, savings=1000000)
    today("2026-11-20")
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    book.tx(chk, "2026-11-05", -15000, "boodschappen", "Jumbo", method="card")
    book.commit()
    pot = client.post("/api/goals", json={"name": "Boodschappen", "kind": "pass", "monthly_cents": 60000,
                                          "category_id": cats["boodschappen"]}).json()
    assert (pot["advised_cents"], pot["used_cents"], pot["monthly_cents"]) == (45000, 15000, 60000)
    assert pot["status"] == "on_track" and pot["progress"] == 0.75
    # weekly transfers back to checking are no spending of the potje (never linked to it)
    for day in ("2026-11-02", "2026-11-09", "2026-11-16"):
        book.tx(chk, day, 10000, "sparen", "Spaar", kind="transfer", to=sav, description="boodschappen")
    book.commit()
    pot = by_name(client.get("/api/goals").json())["Boodschappen"]
    assert (pot["advised_cents"], pot["used_cents"]) == (45000, 15000)
    # never below zero
    client.patch(f"/api/goals/{pot['id']}", json={"monthly_cents": 10000})
    assert by_name(client.get("/api/goals").json())["Boodschappen"]["advised_cents"] == 0
    client.patch(f"/api/goals/{pot['id']}", json={"monthly_cents": 60000})
    # the bank app shows € 120 left halfway the month: that is what it should hold, no shortfall
    # and no transfer from another potje
    client.post("/api/goals", json={"name": "Spulletjes", "kind": "goal", "target_cents": 50000})
    g = client.get("/api/goals").json()
    ids = {x["name"]: x["id"] for x in g["goals"]}
    g = client.put("/api/goals/balances", json={"balances": [
        {"goal_id": ids["Boodschappen"], "real_cents": 12000},
        {"goal_id": ids["Spulletjes"], "real_cents": 50000}]}).json()
    pot = by_name(g)["Boodschappen"]
    assert pot["advised_cents"] == 12000 and pot["status"] == "on_track" and pot["progress"] == 0.2
    assert not any(m["to_id"] == ids["Boodschappen"] or m["from_id"] == ids["Boodschappen"]
                   for m in g["plan"]["moves"])


def test_fuel_is_no_car_maintenance(client, book, today):
    chk, _ = household(book, savings=1000000)
    garage = book.tx(chk, "2026-03-10", -60000, "vervoer", "Garage", method="card")
    fuel = book.tx(chk, "2026-04-10", -9000, "vervoer", "Tankstation", method="card")
    book.conn.execute("UPDATE transactions SET mcc = '5541' WHERE id = ?", (fuel,))
    book.commit()
    today("2026-11-03")
    assert garage and fuel in goals.fuel_ids(book.conn)
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    auto = client.post("/api/goals", json={"name": "Auto", "kind": "season", "category_id": cats["vervoer"]}).json()
    assert auto["yearly_cents"] == 60000 and auto["monthly_cents"] == 5000


def test_short_savings_soon_first_then_buffer(client, book, today):
    household(book, savings=100000)
    today("2026-11-03")
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    client.post("/api/goals", json={"name": "Cadeaus", "kind": "season", "category_id": cats["cadeaus"],
                                    "target_cents": 120000})
    client.post("/api/goals", json={"name": "Buffer", "kind": "buffer", "target_cents": 300000})
    client.post("/api/goals", json={"name": "Keuken", "kind": "goal", "target_cents": 1200000,
                                    "start_date": "2026-01-01", "target_date": "2027-01-01"})
    data = client.get("/api/goals").json()
    g = by_name(data)
    assert g["Cadeaus"]["allocated_cents"] == 60000 and g["Cadeaus"]["shortfall_cents"] == 0
    assert g["Buffer"]["allocated_cents"] == 40000 and g["Buffer"]["shortfall_cents"] == 260000
    assert g["Keuken"]["allocated_cents"] == 0 and g["Keuken"]["shortfall_cents"] == g["Keuken"]["advised_cents"] > 0
    assert g["Buffer"]["status"] == "short"
    plan = data["plan"]
    assert plan["allocated_cents"] == sum(x["allocated_cents"] for x in data["goals"]) == plan["balance_cents"]
    assert plan["shortfall_cents"] == sum(x["shortfall_cents"] for x in data["goals"])
    assert data["free_savings"]["free_cents"] == 0
    # no buffer suggestion when there is a buffer potje
    assert not [s for s in data["suggestions"] if s["kind"] == "buffer"]


def test_typed_balances_give_moves_and_the_difference(client, book, today):
    household(book, savings=200000)
    today("2026-11-03")
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    cad = client.post("/api/goals", json={"name": "Cadeaus", "kind": "season", "category_id": cats["cadeaus"],
                                          "target_cents": 120000}).json()
    spul = client.post("/api/goals", json={"name": "Spulletjes", "kind": "goal", "target_cents": 50000}).json()
    buf = client.post("/api/goals", json={"name": "Buffer", "kind": "buffer", "target_cents": 50000}).json()
    data = client.put("/api/goals/balances", json={"date": "2026-11-02", "balances": [
        {"goal_id": cad["id"], "real_cents": 45000}, {"goal_id": spul["id"], "real_cents": 105000},
        {"goal_id": buf["id"], "real_cents": 52000}]}).json()
    g = by_name(data)
    assert g["Cadeaus"]["real_cents"] == 45000 and g["Cadeaus"]["real_date"] == "2026-11-02"
    assert g["Cadeaus"]["balance_cents"] == 45000 and g["Cadeaus"]["status"] == "short"
    # advice: cadeaus 60000, buffer 50000, spulletjes (no date) the rest up to 50000
    assert [(m["from_name"], m["to_name"], m["cents"]) for m in data["plan"]["moves"]] == [
        ("Spulletjes", "Cadeaus", 15000)]
    assert data["plan"]["real_cents"] == 202000 and data["plan"]["real_difference_cents"] == 2000
    # vrij: the typed balances count; never more than the savings
    fs = data["free_savings"]
    assert fs["free_cents"] >= 0
    assert fs["pots_cents"] + fs["buffer_cents"] + fs["free_cents"] == 200000
    # savings in no potje at the bank (typed less than the balance) move like a potje
    data = client.put("/api/goals/balances", json={"balances": [
        {"goal_id": cad["id"], "real_cents": 45000}, {"goal_id": spul["id"], "real_cents": 50000},
        {"goal_id": buf["id"], "real_cents": 50000}]}).json()
    assert data["plan"]["real_difference_cents"] == -55000
    assert [(m["from_name"], m["from_id"], m["to_name"], m["cents"]) for m in data["plan"]["moves"]] == [
        ("Vrij", None, "Cadeaus", 15000)]
    # forgetting a balance
    data = client.put("/api/goals/balances", json={"balances": [{"goal_id": spul["id"], "real_cents": None}]}).json()
    assert by_name(data)["Spulletjes"]["real_cents"] is None and data["plan"]["real_difference_cents"] is None


def test_free_savings_is_one_number(client, book, today):
    household(book, savings=1000000)
    today("2026-11-03")
    client.post("/api/goals", json={"name": "Fiets", "kind": "goal", "target_cents": 100000,
                                    "start_date": "2026-01-01", "target_date": "2027-01-01"})
    data = client.get("/api/goals").json()
    fs = goals.free_savings(book.conn)
    assert fs == data["free_savings"] and data["unallocated_cents"] == fs["free_cents"]
    fiets = data["goals"][0]
    # no buffer potje: the buffer from the assumption (3 months of costs) is set aside too
    buf = client.get("/api/overview").json()["buffer"]
    target = 3 * buf["monthly_costs_cents"]
    assert abs(fs["buffer_target_cents"] - target) <= 2 and fs["buffer_target_cents"] == buf["target_cents"]
    assert buf["monthly_costs_cents"] > RENT
    assert fs["buffer_cents"] == buf["target_cents"] and fs["pots_cents"] == fiets["allocated_cents"]
    assert fs["free_cents"] == 1000000 - fiets["allocated_cents"] - buf["target_cents"]


def test_buffer_suggestion_only_when_not_covered(client, book, today):
    household(book, savings=1000000)
    today("2026-11-03")
    assert not [s for s in client.get("/api/goals").json()["suggestions"] if s["kind"] == "buffer"]
    book.tx(book.conn.execute("SELECT id FROM accounts WHERE type = 'savings'").fetchone()[0],
            "2026-10-25", -900000, "intern", "Betaal", balance=100000)
    book.commit()
    data = client.get("/api/goals").json()
    sugg = [s for s in data["suggestions"] if s["kind"] == "buffer"]
    target = client.get("/api/overview").json()["buffer"]["target_cents"]
    assert sugg and sugg[0]["target_cents"] == target                   # the same amount, no rounding
    assert data["plan"]["buffer"] == {"target_cents": target, "allocated_cents": 100000}


def test_goal_needs_more_per_month(client, book, today):
    household(book, savings=50000)
    today("2026-11-03")
    pot = client.post("/api/goals", json={"name": "Keuken", "kind": "goal", "target_cents": 1200000,
                                          "monthly_cents": 20000, "start_date": "2026-01-01",
                                          "target_date": "2027-11-01"}).json()
    assert pot["advised_cents"] == round(1200000 * 306 / 669)
    assert pot["allocated_cents"] == 0           # the buffer (from the assumption) comes first
    need = pot["needed_per_month_cents"]
    # 1 Dec 2026 to 1 Oct 2027: eleven deposits before 1 Nov 2027 (audit M8)
    assert need == -(-(1200000 - pot["allocated_cents"]) // 11 // 500) * 500
    assert pot["status"] == "behind" and pot["monthly_advice_cents"] == 20000 and need > 20000


def test_season_month_comes_back_every_year(client, book, today):
    """A Jaar-potje is a yearly cycle: of its date only the month counts, also a date in an
    earlier year (car maintenance in May, every May)."""
    household(book, savings=1000000)
    today("2026-03-03")
    auto = client.post("/api/goals", json={"name": "Auto", "kind": "season", "target_cents": 120000,
                                           "target_date": "2027-05-01"}).json()
    assert (auto["advised_cents"], auto["peak"]) == (100000, "2026-05")   # Mar 0, Apr −100, May +1100
    client.patch(f"/api/goals/{auto['id']}", json={"target_date": "2025-05-01"})
    again = by_name(client.get("/api/goals").json())["Auto"]
    assert (again["advised_cents"], again["peak"]) == (100000, "2026-05")



def test_room_advice_is_all_saving_but_maandpotjes(client, book, today):
    """1.15.1: Potjes is the savings account. A Maand-potje is budget (in and out within the
    month); Jaarpotjes, Spaardoelen and the buffer are saved there and are in the advice."""
    chk, sav = household(book, savings=1000000)
    for m in ("08", "09", "10"):
        book.tx(chk, f"2026-{m}-10", -70000, "boodschappen", "Jumbo", method="card")
    book.commit()
    today("2026-11-20")
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    client.post("/api/goals", json={"name": "Boodschappen", "kind": "pass", "monthly_cents": 60000,
                                    "category_id": cats["boodschappen"]})
    client.post("/api/goals", json={"name": "Huishoudgeld", "kind": "pass", "monthly_cents": 130000})
    client.post("/api/goals", json={"name": "Fiets", "kind": "goal", "target_cents": 120000,
                                    "target_date": "2027-11-01", "monthly_cents": 10000})
    room = client.get("/api/goals").json()["room"]
    # Fiets: € 1.200 in eleven deposits is € 110, more than the € 100 set (audit M8)
    assert (room["pass_cents"], room["advice_cents"]) == (190000, 11000)
    client.post("/api/goals", json={"name": "Cadeaus", "kind": "season", "category_id": cats["cadeaus"],
                                    "target_cents": 120000})
    room = client.get("/api/goals").json()["room"]
    assert room["advice_cents"] == 21000


def test_gespaard_is_how_much_the_savings_grew(client, book, today):
    """Saving € 200 a month and taking € 600 out for the holiday: that month the savings shrank
    by € 400, also with a jaarpotje for it (the user's choice, 1.15.1: no adding back)."""
    chk, sav = household(book, savings=1000000)
    for m in ("08", "09", "10"):
        book.tx(chk, f"2026-{m}-20", -20000, "sparen", "Spaarrekening", kind="transfer", to=sav)
        book.tx(sav, f"2026-{m}-20", 20000, "intern", "Betaalrekening", kind="transfer", to=chk)
    book.tx(sav, "2026-09-02", -60000, "intern", "Betaalrekening", kind="transfer", to=chk)
    book.tx(chk, "2026-09-02", 60000, "sparen", "Spaarrekening", kind="transfer", to=sav)
    book.tx(chk, "2026-09-05", -60000, "vakantie", "Reisbureau", method="debit")
    book.commit()
    today("2026-11-20")
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    client.post("/api/goals", json={"name": "Vakantie", "kind": "season", "category_id": cats["vakantie"],
                                    "target_cents": 240000})
    assert client.get("/api/overview?period=2026-09").json()["saved_cents"] == 20000 - 60000
    room = client.get("/api/goals").json()["room"]
    assert room["saved_cents"] == round((3 * 20000 - 60000 + 1000) / 3)      # + the interest (1.24)


def test_gespaard_reads_the_savings_account_and_finds_misfiled_transfers(client, book, today):
    """The user's case: the savings balance grows € 1.000 a month, but the transfers to it were
    sorted by hand into another bakje. "Gespaard" comes from the savings account itself; the
    transfers outside Sparen are listed, and once in Sparen, "over" no longer counts them as spending."""
    chk, sav = household(book, savings=1000000)
    for m in ("08", "09", "10"):
        book.tx(chk, f"2026-{m}-25", -100000, "vakantie", "Spaarrekening", kind="transfer", to=sav, source="user")
        book.tx(sav, f"2026-{m}-25", 100000, "intern", "Betaalrekening", kind="transfer", to=chk)
        book.tx(sav, f"2026-{m}-27", 30000, "intern", "Partner")               # from an account Cents does not know
    book.tx(sav, "2026-09-10", -20000, "intern", "Betaalrekening", kind="transfer", to=chk)
    back = book.tx(chk, "2026-09-10", 20000, "sparen", "Spaarrekening", kind="transfer", to=sav)
    # a transfer Cents did not recognise on the checking side (no account number): unsorted
    book.tx(sav, "2026-08-03", 5000, "intern", "Betaalrekening", kind="transfer", to=chk)
    unseen = book.tx(chk, "2026-08-03", -5000, "unsorted", "Overboeking")
    book.commit()
    today("2026-11-20")
    client.post("/api/goals", json={"name": "Fiets", "kind": "goal", "target_cents": 120000,
                                    "target_date": "2027-11-01", "monthly_cents": 10000})
    room = client.get("/api/goals").json()["room"]
    flow = room["savings_flow"]
    assert (flow["from_checking_cents"], flow["from_elsewhere_cents"], flow["to_checking_cents"]) == (101667, 30000, 6667)
    assert room["saved_cents"] == round((305000 + 90000 - 20000 + 1000) / 3)  # + the interest (1.24)
    wrong = room["misfiled_ids"]
    assert len(wrong) == 4 and unseen in wrong and back not in wrong
    over = client.get("/api/overview").json()["tempo"]["avg_net_cents"]
    # put them in Sparen (what the button does): no spending any more, the bakje shows the saving
    cats = {c["key"]: c["id"] for c in client.get("/api/categories").json()}
    client.post("/api/transactions/bulk", json={"ids": wrong, "category_id": cats["sparen"]})
    room = client.get("/api/goals").json()["room"]
    assert room["misfiled_ids"] == []
    assert abs(client.get("/api/overview").json()["tempo"]["avg_net_cents"] - (over + 305000 / 3)) <= 1
    assert room["saved_cents"] == round((305000 + 90000 - 20000 + 1000) / 3)  # + the interest (1.24)   # Gespaard did not depend on the bakje


def test_a_fixed_deposit_holds_no_potjes(client, book, today):
    """A deposit into a fixed (locked) savings account is Gespaard, but not "erbij" on Potjes:
    a fixed account holds no potjes (advisor 2026-12)."""
    chk, sav = household(book, savings=1000000)
    dep = book.account("Deposito", "savings", "NL09TEST0000000009")
    for m in ("08", "09", "10"):
        book.tx(chk, f"2026-{m}-20", -20000, "sparen", "Spaarrekening", kind="transfer", to=sav)
        book.tx(sav, f"2026-{m}-20", 20000, "intern", "Betaalrekening", kind="transfer", to=chk)
    book.tx(chk, "2026-09-01", -3000000, "sparen", "Deposito", kind="transfer", to=dep)
    book.tx(dep, "2026-09-01", 3000000, "intern", "Betaalrekening", kind="transfer", to=chk)
    book.commit()
    today("2026-11-20")
    client.patch(f"/api/accounts/{dep}", json={"locked": True})
    assert client.get("/api/goals").json()["room"]["saved_cents"] == 20000 + round(1000 / 3)
    assert client.get("/api/overview?period=2026-09").json()["saved_cents"] == 20000 + 3000000
