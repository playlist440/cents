"""Vaste lasten checklist (1.17): found / not found / "hebben we niet", quality signals, and the
same list in the demo (mock.js)."""

from __future__ import annotations

import json
import re
from pathlib import Path

from book import book, today  # noqa: F401  (fixtures)

from cents.classify.checklist import CHECKLIST


def _status(cl: dict) -> dict:
    return {i["key"]: i for s in cl["sections"] for i in s["items"]}


def test_checklist_found_missing_absent(client, book, today):
    today("2026-11-19")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.monthly(chk, "2026-01-20", 10, 300000, "salaris", "Werkgever")
    book.monthly(chk, "2026-01-01", 11, -100000, "wonen", "Woonstichting Thuis", method="debit")
    book.monthly(chk, "2026-01-05", 11, -1399, "abonnementen", "Netflix", method="debit")
    book.monthly(chk, "2026-01-08", 11, -14250, "verzekeringen", "Zilveren Kruis", method="debit")
    book.tx(chk, "2026-03-02", -38000, "belastingen", "Gemeente Ergens", method="debit")   # once a year
    book.commit()
    client.post("/api/subscriptions", json={"name": "iCloud", "amount_cents": 299, "frequency": "monthly",
                                            "start_date": "2025-02-10"})
    cl = client.get("/api/checklist").json()
    st = _status(cl)
    assert st["huur-hypotheek"]["status"] == "found" and st["huur-hypotheek"]["item"]
    assert st["streaming"]["item"]["name"] == "Netflix"
    assert st["zorg"]["status"] == "found"
    assert st["cloud"]["item"]["manual"]                     # entered by hand counts too
    assert st["gemeente"]["status"] == "found" and st["gemeente"]["payment"]["amount_cents"] == -38000
    assert st["energie"]["status"] == "missing" and st["energie"]["basic"]
    assert client.put("/api/checklist/energie/absent").json() == {"ok": True}
    st = _status(client.get("/api/checklist").json())
    assert st["energie"]["status"] == "absent"
    client.delete("/api/checklist/energie/absent")
    assert _status(client.get("/api/checklist").json())["energie"]["status"] == "missing"
    assert client.put("/api/checklist/bestaat-niet/absent").status_code == 404
    counts = client.get("/api/checklist").json()["counts"]
    assert sum(counts.values()) == len(CHECKLIST)


def test_quality_signals(client, book, today):
    today("2026-11-19")
    chk = book.account("Betaal", "checking", "NL01TEST0000000001")
    book.monthly(chk, "2025-01-20", 22, 300000, "salaris", "Werkgever")   # more than 13 months of history
    book.tx(chk, "2026-06-12", -45000, "verzekeringen", "Fietsenmaker Snel", method="card")  # one-off in a fixed bakje
    book.monthly(chk, "2026-01-15", 11, -2999, "vrije-tijd", "Sportclub Vooruit", method="debit")  # fixed in a daily bakje
    book.commit()
    sig = client.get("/api/checklist").json()["signals"]
    assert [x["name"] for x in sig["once_in_fixed"]] == ["Fietsenmaker Snel"]
    assert [x["name"] for x in sig["looks_fixed"]] == ["Sportclub Vooruit"]


def test_mock_has_the_same_list():
    src = (Path(__file__).parents[1] / "frontend/js/mock/mock.js").read_text()
    m = re.search(r"// CHECKLIST-BEGIN\n(.*?)// CHECKLIST-END", src, re.S)
    assert m, "CHECKLIST markers missing in mock.js"
    body = m.group(1)
    body = body[body.index("const CHECKLIST = ") + len("const CHECKLIST = "):]
    assert json.loads(body[:body.index(";\n")]) == CHECKLIST
