"""Simulated households with a known truth (test round 2026-12).

A household is generated day by day as *truth*: every payment with the bakje it belongs to and
the period it is meant for. The truth is written as real ASN bank files (plus credit-card
purchases entered by hand), imported through the API, and every figure Cents shows is compared
with what this module computes on its own. Nothing here imports Cents' own calculations: the
expected figures follow SPEC.md, written independently.

Everything is synthetic: names, IBANs and amounts are made up.
"""

from __future__ import annotations

import json
import random
import statistics
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path

from helpers import Account, Tx, asn_csv, card

CATS = {c["key"]: c["grp"] for c in json.loads(
    (Path(__file__).resolve().parents[1] / "backend/cents/data/categories.json").read_text())}


# ---------------------------------------------------------------------------- truth

@dataclass
class Pay:
    """One true payment."""
    day: date
    acct: str                    # chk | sav | cc
    cents: int                   # signed, as on the account
    bakje: str                   # category key
    name: str                    # merchant / counterparty
    method: str = "card"         # card | debit | in | own | ideal | manual
    meant: date | None = None    # the day it is meant for (a salary paid early)
    seq: int = 0
    repaid: int = 0              # mortgage: the repaid part ("waarvan aflossing", in fixed)
    series: str | None = None    # recurring series key (fixed costs, income, savings)
    desc: str | None = None      # the description word before the month (default: the name)


@dataclass
class Household:
    name: str
    start_day: int
    today: date
    opening: dict[str, int]
    pays: list[Pay] = field(default_factory=list)
    future: list[Pay] = field(default_factory=list)              # after today, not in the files
    floor: int = 0
    mortgage: dict | None = None         # {"merchant", "share", "debt_end", "year", "home"}
    recurring: dict[str, int] = field(default_factory=dict)   # series -> monthly cents (signed)

    # ------------------------------------------------------------ periods
    def period_start(self, day: date) -> date:
        s = self.start_day
        if day.day >= s:
            return date(day.year, day.month, s)
        y, m = (day.year - 1, 12) if day.month == 1 else (day.year, day.month - 1)
        return date(y, m, s)

    def period_id(self, day: date) -> str:
        st = self.period_start(day)
        if self.start_day <= 15:
            return f"{st.year:04d}-{st.month:02d}"
        y, m = (st.year + 1, 1) if st.month == 12 else (st.year, st.month + 1)
        return f"{y:04d}-{m:02d}"

    def bounds(self, pid: str) -> tuple[date, date]:
        """[start, end) of a period id."""
        y, m = int(pid[:4]), int(pid[5:])
        if self.start_day > 15:
            y, m = (y - 1, 12) if m == 1 else (y, m - 1)
        start = date(y, m, self.start_day)
        ny, nm = (y + 1, 1) if m == 12 else (y, m + 1)
        return start, date(ny, nm, self.start_day)

    def shift(self, pid: str, n: int) -> str:
        y, m = int(pid[:4]), int(pid[5:]) - 1 + n
        return f"{y + m // 12:04d}-{m % 12 + 1:02d}"

    # ------------------------------------------------------------ flows (SPEC 7, 9)
    def flows(self, pid: str) -> dict:
        f = {"income": 0, "fixed": 0, "daily": 0, "saved": 0, "repaid": 0, "cats": {}}
        for p in self.pays:
            if self.period_id(p.meant or p.day) != pid:
                continue
            grp = CATS[p.bakje]
            if p.acct == "sav" or grp == "internal":
                continue                  # the savings side of a transfer; card settlements
            if p.acct == "cc" and grp != "daily" and grp != "fixed":
                continue
            if grp == "income":
                f["income"] += p.cents
                f["cats"][p.bakje] = f["cats"].get(p.bakje, 0) + p.cents
            elif grp == "fixed":
                f["fixed"] += -p.cents            # the full payment: aflossing is a fixed cost (1.15)
                f["repaid"] += p.repaid
                f["cats"][p.bakje] = f["cats"].get(p.bakje, 0) - p.cents
            elif grp == "daily":
                f["daily"] += -p.cents
                f["cats"][p.bakje] = f["cats"].get(p.bakje, 0) - p.cents
            elif grp == "saving":
                f["saved"] += -p.cents
        f["result"] = f["income"] - f["fixed"] - f["daily"]
        return f

    def periods_with_data(self) -> list[str]:
        first = min(p.day for p in self.pays)
        fp = self.period_id(first)
        st, _ = self.bounds(fp)
        if first > st + timedelta(days=3):          # SPEC: the first period needs its first days
            fp = self.shift(fp, 1)
        out, pid = [], fp
        cur = self.period_id(self.today)
        while pid < cur:
            out.append(pid)
            pid = self.shift(pid, 1)
        return out                                   # complete periods, oldest first

    def complete_before(self, pid: str, n: int) -> list[str]:
        return [p for p in self.periods_with_data() if p < pid][-n:][::-1]

    def balance(self, acct: str, upto: date | None = None) -> int:
        return self.opening.get(acct, 0) + sum(p.cents for p in self.pays if p.acct == acct
                                               and (upto is None or p.day <= upto))

    def card_outstanding(self) -> int:
        bought = -sum(p.cents for p in self.pays if p.acct == "cc" and p.day <= self.today)
        settled = -sum(p.cents for p in self.pays if p.bakje == "creditcard" and p.acct == "chk"
                       and p.day <= self.today)
        return bought - settled

    def normal(self, bakje: str, pid: str) -> int:
        vals = [self.flows(q)["cats"].get(bakje, 0) for q in self.complete_before(pid, 6)]
        return int(round(statistics.median(vals))) if vals else 0


# ---------------------------------------------------------------------------- files

CODES = {"card": ("7916", "BEA"), "debit": ("9714", "EIC"), "in": ("8809", "OVS"),
         "own": ("3724", "NGI"), "ideal": ("9806", "IDE")}
CITY = "UTRECHT"
# the merchant category code a card terminal sends (supermarket 5411 is the default)
MCC = {"Shell": "5541", "Zara": "5651", "Kruidvat": "5912", "NS": "4111", "Pathe": "7832", "HEMA": "5311"}


def bank_files(h: Household, ibans: dict[str, str]) -> list[tuple[str, str]]:
    """ASN CSV per bank account, with the real description formats."""
    out = []
    for acct in ("chk", "sav"):
        txs = []
        for p in sorted((p for p in h.pays if p.acct == acct and p.day <= h.today), key=lambda p: (p.day, p.seq)):
            code, typ = CODES[p.method]
            if p.method == "card":
                desc, cp, name = card(p.name.upper()[:22], CITY, p.day, MCC.get(p.name, "5411")), "", ""
            elif p.method == "own":
                other = ibans["sav" if acct == "chk" else "chk"]
                desc, cp, name = f"{'Naar' if p.cents < 0 else 'Van'} eigen rekening Referentie: SIM{p.seq}", other, "Sim Huishouden"
            elif p.method == "debit":
                desc = f"Europese incasso: {p.name}-Incassant ID: NL00ZZZ{p.seq:012d}-Kenmerk Machtiging: M{p.seq}"
                cp, name = f"NL{p.seq % 89 + 10:02d}FAKE{p.seq:010d}"[:18], p.name
            else:
                desc, cp, name = f"{p.desc or p.name} {p.day:%B} Referentie: SIM{p.seq}", f"NL{p.seq % 89 + 10:02d}FAKE{p.seq:010d}"[:18], p.name
            txs.append(Tx(p.day, p.seq, p.cents, code, typ, desc, name=name, counterparty=cp, category="Overig"))
        out.append((f"{h.name}-{acct}.csv", asn_csv(Account(ibans[acct], h.opening.get(acct, 0), txs))))
    return out


# ---------------------------------------------------------------------------- households

def _weekday_back(d: date) -> date:
    while d.weekday() >= 5:              # paid on the Friday before a weekend
        d -= timedelta(days=1)
    return d


def _months(first: date, last: date):
    y, m = first.year, first.month
    while (y, m) <= (last.year, last.month):
        yield y, m
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)


def family(seed: int = 7) -> Household:
    """A family with a mortgage, two salaries around the 24th (sometimes early), a credit card
    with purchases entered by hand, an extra aflossing and a price rise."""
    rnd = random.Random(seed)
    h = Household("gezin", 24, date(2026, 11, 18), {"chk": 250000, "sav": 900000, "cc": 0}, floor=0)
    seq = iter(range(1000, 100000))
    first, last = date(2025, 9, 24), h.today
    share = 428_864 / (428_864 + 950_000)                   # jaaropgave 2025: repaid / payments
    h.mortgage = {"merchant": "Obvion", "share": share, "debt_end": 30_000_000, "year": 2025,
                  "home": 43_100_000, "interest": 950_000, "repaid": 428_864}

    def add(**kw):
        p = Pay(seq=next(seq), **kw)
        if first <= p.day <= last:
            h.pays.append(p)
        elif p.day > last:
            h.future.append(p)
        return p

    pay_m = 114_822
    for y, m in _months(first, last + timedelta(days=40)):
        d = lambda day: date(y, m, day)  # noqa: E731
        sal = d(24)
        add(day=_weekday_back(sal), meant=sal, acct="chk", cents=340_000, bakje="salaris", name="Techniek BV", desc="Salaris", method="in", series="sal1")
        sal2 = d(25)
        add(day=_weekday_back(sal2), meant=sal2, acct="chk", cents=195_000, bakje="salaris", name="Zorginstelling", desc="Salaris", method="in", series="sal2")
        p = add(day=d(1), acct="chk", cents=-pay_m, bakje="wonen", name="Obvion", method="debit", series="hyp")
        p.repaid = int(round(pay_m * share))
        add(day=d(1), acct="chk", cents=-32_140, bakje="verzekeringen", name="Zilveren Kruis", method="debit", series="zk")
        add(day=d(2), acct="chk", cents=-61_200, bakje="opvang-school", name="Kinderopvang De Vlinder", method="debit", series="kdv")
        add(day=d(28), acct="chk", cents=-(19_400 if (y, m) >= (2026, 3) else 17_800), bakje="energie", name="Vattenfall", method="debit", series="vf")
        add(day=d(23), acct="chk", cents=-6_750, bakje="telecom", name="Ziggo", method="debit", series="ziggo")
        add(day=d(12), acct="chk", cents=-1_599, bakje="abonnementen", name="Netflix", method="debit", series="nf")
        add(day=d(26), acct="chk", cents=-30_000, bakje="sparen", name="Spaarrekening", method="own", series="sparen")
        add(day=d(26), acct="sav", cents=30_000, bakje="sparen", name="Betaalrekening", method="own")
        # daily spending
        for day in range(1, 29, 3):
            add(day=d(day), acct="chk", cents=-rnd.randint(2_500, 12_000), bakje="boodschappen", name="Albert Heijn")
        add(day=d(9), acct="chk", cents=-rnd.randint(3_000, 9_000), bakje="boodschappen", name="Jumbo")
        add(day=d(19), acct="chk", cents=-rnd.randint(3_000, 9_000), bakje="boodschappen", name="Jumbo")
        add(day=d(7), acct="chk", cents=-rnd.randint(6_000, 8_000), bakje="vervoer", name="Shell")
        add(day=d(21), acct="chk", cents=-rnd.randint(6_000, 8_000), bakje="vervoer", name="Shell")
        add(day=d(14), acct="chk", cents=-rnd.randint(2_800, 4_500), bakje="uit-eten", name="Thuisbezorgd", method="ideal")
        if m % 3 == 0:
            add(day=d(16), acct="chk", cents=-rnd.randint(4_000, 12_000), bakje="kleding", name="Zara")
        add(day=d(11), acct="chk", cents=-rnd.randint(800, 2_500), bakje="verzorging", name="Kruidvat")
        # credit card: purchases entered by hand, settled in full on the 20th of the next month
        bought = 0
        for day in (5, 17):
            c = rnd.randint(2_000, 15_000)
            bought += c
            add(day=d(day), acct="cc", cents=-c, bakje="winkelen", name="Bol.com", method="manual")
        ny, nm = (y + 1, 1) if m == 12 else (y, m + 1)
        add(day=date(ny, nm, 20), acct="chk", cents=-bought, bakje="creditcard", name="International Card Services", method="debit")
    # one extra aflossing, paid on its own: all repayment
    p = add(day=date(2026, 6, 15), acct="chk", cents=-500_000, bakje="wonen", name="Obvion", method="ideal")
    p.repaid = 500_000
    # the settlement of a purchase before the data starts is not in the truth's first month
    h.pays = [p for p in h.pays if not (p.bakje == "creditcard" and p.day < date(2025, 10, 24))]
    h.recurring = {"hyp": -pay_m, "zk": -32_140, "kdv": -61_200, "vf": -19_400, "ziggo": -6_750, "nf": -1_599}
    return h


def renter(seed: int = 11) -> Household:
    """A single renter with calendar months, a salary on the 1st (paid early before a weekend),
    rent, a loan, savings and only daily spending by card."""
    rnd = random.Random(seed)
    h = Household("huurder", 1, date(2026, 11, 18), {"chk": 120000, "sav": 300000})
    seq = iter(range(200000, 300000))
    first, last = date(2025, 10, 1), h.today

    def add(**kw):
        p = Pay(seq=next(seq), **kw)
        if first <= p.day <= last:
            h.pays.append(p)
        elif p.day > last:
            h.future.append(p)
        return p

    for y, m in _months(first, last + timedelta(days=40)):
        d = lambda day: date(y, m, day)  # noqa: E731
        sal = d(1)
        add(day=_weekday_back(sal), meant=sal, acct="chk", cents=285_000, bakje="salaris", name="Gemeente Werkgever", method="in", series="sal")
        add(day=d(1), acct="chk", cents=-115_000, bakje="wonen", name="Woonstichting Thuis", method="debit", series="huur")
        add(day=d(15), acct="chk", cents=-4_500, bakje="telecom", name="KPN", method="debit", series="kpn")
        add(day=d(5), acct="chk", cents=-1_199, bakje="abonnementen", name="Spotify", method="debit", series="spot")
        add(day=d(20), acct="chk", cents=-2_450, bakje="verzekeringen", name="OHRA", method="debit", series="ohra")
        add(day=d(15), acct="chk", cents=-9_600, bakje="leningen", name="DUO", method="debit", series="duo")
        add(day=d(2), acct="chk", cents=-20_000, bakje="sparen", name="Spaarrekening", method="own", series="sparen")
        add(day=d(2), acct="sav", cents=20_000, bakje="sparen", name="Betaalrekening", method="own")
        for day in range(3, 29, 4):
            add(day=d(day), acct="chk", cents=-rnd.randint(1_500, 6_000), bakje="boodschappen", name="Lidl")
        add(day=d(10), acct="chk", cents=-rnd.randint(1_000, 4_000), bakje="vervoer", name="NS")
        add(day=d(24), acct="chk", cents=-rnd.randint(1_000, 4_000), bakje="vervoer", name="NS")
        add(day=d(18), acct="chk", cents=-rnd.randint(2_000, 6_000), bakje="vrije-tijd", name="Pathe")
        add(day=d(8), acct="chk", cents=-rnd.randint(1_500, 9_000), bakje="winkelen", name="HEMA")
    h.recurring = {"huur": -115_000, "kpn": -4_500, "spot": -1_199, "ohra": -2_450, "duo": -9_600}
    return h
