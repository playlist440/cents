"""The cash-flow ledger: every transaction that counts for income, spending or saving, put in
its group once per database state, with per-period totals. Shared by summary, insights, goals
and net worth.

Rules (SPEC 4.1 and 7):
- Cash flow = checking accounts + manual credit-card purchases. Interest on a savings or
  investment account counts as income (nothing else on those accounts counts).
- `income` group: income. `fixed`/`daily`: spending, a positive amount is a refund.
  `unsorted`: money out is daily spending, money in is income. `saving`: money out of checking
  is saved, money back in is withdrawn. `internal` never counts.
- Credit card: a settlement is explained by the manual purchases outstanding before it (oldest
  first; one still open after two settlements stops counting as open, 1.20.1); only
  the unexplained rest counts as daily spending in bakje `creditcard`. Payments to the card
  company without a credit-card account are fully unexplained.
- Mortgage (services/mortgage.py): the full linked payment of the lender is a fixed cost, as it
  leaves the account (1.15: "over" is what is really left). The repaid part (`row["repaid"]`) is
  noted for "waarvan aflossing" and the debt estimate (`Flows.repaid`, part of `fixed`); it shows
  as vermogensgroei on Vermogen, not as saving. Linked debts (services/assets.py) likewise.
- Costs over time (services/spread.py): a spread payment counts in equal parts in the periods
  it covers; a possession's waardeverlies counts per period in its bakje, its purchase and
  sale payments do not count. Parts are rows with `part`; `Flows.real` counts the other rows,
  so a period with only parts is no imported month (`has_data`).

Eenmalig (1.27, the user's choice 2026-12-07): a payment marked as a one-off (`once = 1`: an
extra aflossing, a car, a bonus onto the savings account) counts in its own month (`Flows.once`,
"waarvan eenmalig") but not in averages, medians and norms: those read `Ledger.typical_for`, the
same flows without the one-offs.

All totals in `Flows` are positive magnitudes: `fixed` = money spent on fixed costs, `saved` =
Gespaard, `invested` = Belegd, `repaid` = Afgelost; together the Vermogensopbouw (`built`,
services/saving.py; Gespaard and Belegd are negative when more was taken out than put in).
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass, field
from datetime import date, timedelta

from .. import db
from . import cache, periods
from .periods import Period

INCOME, FIXED, DAILY, SAVING = "income", "fixed", "daily", "saving"
SPENDING = (FIXED, DAILY)
UNSORTED_INCOME_FROM = 50000      # € 500: unsorted money in from this amount counts as income
EXTRA_NEAR_DAYS = 20              # an extra paid this close to a regular payment is repayment only
EXTRA_PAYMENT = 1.5               # a linked payment above 1,5 × the usual one holds an extra aflossing
FIRST_GRACE_DAYS = 3               # the first period counts when the data starts at most this late


@dataclass
class Flows:
    period: Period
    income: int = 0
    fixed: int = 0
    daily: int = 0
    saved: int = 0
    repaid: int = 0                                            # part of `fixed`: mortgage + debt repaid (Afgelost)
    invested: int = 0                                          # Belegd (services/saving.py)
    unlinked: int = 0                                          # bakje Sparen without a linked savings account
    bought: int = 0                                            # possessions bought (− sold) from checking: no spending (1.30)
    unsorted_income: int = 0                                   # part of `income`: unsorted money in ≥ € 500 (M12)
    aside: int = 0                                             # what left the checking account for saving/investing
    once: int = 0                                              # part of fixed + daily: one-offs (Eenmalig, 1.27)
    once_built: int = 0                                        # part of the opbouw: one-offs (extra aflossing, a bonus saved)
    once_income: int = 0                                       # part of income: one-offs
    once_fixed: int = 0                                        # part of `once`: in a fixed bakje
    spent: dict[int, int] = field(default_factory=dict)        # fixed + daily, per bakje
    counts: dict[int, int] = field(default_factory=dict)       # transactions per bakje
    income_by_cat: dict[int, int] = field(default_factory=dict)
    saved_by_cat: dict[int, int] = field(default_factory=dict)
    daily_by_day: list[int] = field(default_factory=list)
    result_by_day: list[int] = field(default_factory=list)     # income − fixed − daily, per day
    rows: list[dict] = field(default_factory=list)
    real: int = 0                                              # rows that are no spread part
    spread_fixed: int = 0                                      # parts of spread costs / waardeverlies
    spread_daily: int = 0
    saving: dict = field(default_factory=dict)                 # breakdown of `saved` (services/saving.py)

    @property
    def net(self) -> int:
        """What is left on the checking account after everything put aside from it (Gespaard,
        Belegd and Sparen without a link, as far as it left the checking account: money taken
        straight from the savings account to elsewhere never was on it, natelling HOOG-1)."""
        return self.income - self.fixed - self.daily - self.aside - self.bought

    @property
    def built(self) -> int:
        """Vermogensopbouw (1.25): Gespaard + Belegd + Afgelost."""
        return self.saved + self.invested + self.repaid

    def daily_cumulative(self, days: int | None = None) -> list[int]:
        out, total = [], 0
        for value in self.daily_by_day[:days if days is not None else len(self.daily_by_day)]:
            total += value
            out.append(total)
        return out

    def result_cumulative(self, days: int | None = None) -> list[int]:
        """Over of tekort through the period, day by day: ends at income − fixed − daily."""
        out, total = [], 0
        for value in self.result_by_day[:days if days is not None else len(self.result_by_day)]:
            total += value
            out.append(total)
        return out


@dataclass
class Ledger:
    start_day: int
    today: date
    data_today: date
    first: date | None
    last: date | None
    categories: dict[int, dict]
    cat_ids: dict[str, int]
    rows: list[dict]
    flows: dict[str, Flows]
    credit: dict[int, dict]          # credit account id -> {outstanding, events, last_unexplained, stale}
    unsorted_cat: int
    last_imported: date | None = None     # latest imported transaction date (not in the future)
    last_import_at: date | None = None    # day of the latest import
    early_income: dict[int, str] = field(default_factory=dict)  # tx id -> period it counts in
    typical: dict[str, Flows] = field(default_factory=dict)     # flows without the one-offs (1.27)

    # -- periods -----------------------------------------------------------------------
    def period(self, period_id: str) -> Period:
        return periods.period_by_id(period_id, self.start_day)

    def period_of(self, day: date) -> Period:
        return periods.period_for(day, self.start_day)

    def current(self) -> Period:
        return periods.period_for(self.today, self.start_day)

    def shift(self, p: Period, n: int) -> Period:
        return periods.shift(p, n, self.start_day)

    def has_data(self, period_id: str) -> bool:
        """A period with imported transactions (not only parts of spread costs)."""
        f = self.flows.get(period_id)
        return f is not None and f.real > 0

    def flows_for(self, p: Period) -> Flows:
        found = self.flows.get(p.id)
        if found is not None:
            return found
        return Flows(p, daily_by_day=[0] * p.days_total, result_by_day=[0] * p.days_total)

    def typical_for(self, p: Period) -> Flows:
        """The period without its one-offs (Eenmalig): for averages, medians and norms."""
        found = self.typical.get(p.id)
        if found is not None:
            return found
        return self.flows_for(p)

    def first_complete(self) -> Period | None:
        """The first period fully covered by data. Fixed costs come right after payday, so data
        that starts more than a few days into a period misses them (audit 2026-12)."""
        if self.first is None:
            return None
        p = self.period_of(self.first)
        if self.first > p.start + timedelta(days=FIRST_GRACE_DAYS):
            p = self.shift(p, 1)
        return p

    def complete_before(self, p: Period, n: int) -> list[Period]:
        """Up to n complete periods before `p` (most recent first), never the current period
        or later. Periods without any cash-flow transaction are gaps in the imports, not quiet
        months, and are skipped."""
        fc = self.first_complete()
        if fc is None:
            return []
        current = self.current()
        out = []
        q = self.shift(p, -1)
        while len(out) < n and q.start >= fc.start:
            if q.start < current.start and self.has_data(q.id):
                out.append(q)
            q = self.shift(q, -1)
        return out

    def category(self, category_id: int | None) -> dict:
        return self.categories.get(category_id or -1) or self.categories[self.unsorted_cat]


# ---------------------------------------------------------------------------- building

_SELECT = """
    SELECT t.id, COALESCE(t.book_date, t.date) AS date, t.amount_cents, t.category_id, t.merchant_key, t.merchant_name,
           t.method, t.kind, t.account_id, t.transfer_account_id, t.manual, t.manual_sub_id, t.description,
           t.counterparty_iban, ta.name AS transfer_account_name, ta.role AS transfer_account_role,
           ta.type AS transfer_account_type,
           a.type AS account_type, c.key AS category_key, c.grp AS grp, t.once, c.saving_kind
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN accounts ta ON ta.id = t.transfer_account_id
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE a.hidden = 0 AND (a.type = 'checking' OR (a.type = 'credit' AND t.manual = 1)
       OR (a.type IN ('savings', 'investment') AND t.method = 'interest' AND a.role != 'other'))
    ORDER BY COALESCE(t.book_date, t.date), t.id
"""


STALE_CYCLES = 2     # a card purchase still open after two settlements no longer counts as open


def _credit_card(rows: list[dict], credit_ids: set[int]) -> tuple[dict[int, int], dict[int, dict]]:
    """Unexplained part per settlement transaction id, and the state per credit account.
    A settlement explains the oldest open purchases first. A purchase still (partly) open after
    STALE_CYCLES settlements no longer counts as open (1.20.1): it is listed in `stale` and asked
    in Beoordelen. Its spending stays in its bakje."""
    events: dict[int, list[tuple[str, int, dict]]] = {a: [] for a in credit_ids}
    for r in rows:
        if r["account_type"] == "credit":
            events[r["account_id"]].append((r["date"], 0, r))
        elif r["category_key"] == "creditcard" and r["transfer_account_id"] in credit_ids:
            events[r["transfer_account_id"]].append((r["date"], 1, r))
    unexplained: dict[int, int] = {}
    state: dict[int, dict] = {}
    for account_id, evs in events.items():
        open_: list[list] = []                 # [row, remaining cents, settlements seen]
        history, last_unexplained, stale = [], None, []
        spare = 0                              # a refund before anything was open: lowers what comes

        def take(cents: int) -> int:
            used = 0
            while open_ and used < cents:
                x = open_[0]
                part = min(x[1], cents - used)
                x[1] -= part
                used += part
                if x[1] <= 0:
                    open_.pop(0)
            return used

        for day, is_settlement, r in sorted(evs, key=lambda e: (e[0], e[1], e[2]["id"])):
            if not is_settlement:
                if r["amount_cents"] < 0:
                    cents = -r["amount_cents"]
                    use = min(spare, cents)
                    spare -= use
                    if cents > use:
                        open_.append([r, cents - use, 0])
                else:                          # a refund on the card lowers what is open
                    spare += r["amount_cents"] - take(r["amount_cents"])
            else:
                pay = -r["amount_cents"]
                explained = take(pay) if pay > 0 else 0
                unexplained[r["id"]] = pay - explained
                last_unexplained = pay - explained
                for x in open_:
                    x[2] += 1
                for x in [x for x in open_ if x[2] >= STALE_CYCLES]:
                    open_.remove(x)
                    stale.append({"id": x[0]["id"], "date": x[0]["date"], "open_cents": x[1]})
            history.append((day, sum(x[1] for x in open_) - spare))
        state[account_id] = {"outstanding": sum(x[1] for x in open_) - spare, "events": history,
                             "last_unexplained": last_unexplained, "stale": stale}
    return unexplained, state


def bucket(r: dict, cat_ids: dict[str, int], unexplained: dict[int, int],
           unsorted_cat: int) -> tuple[str, int, int] | None:
    """(group, bakje id, value) for one ledger row, or None when it does not count.
    value: income -> amount in; fixed/daily -> amount spent; saving -> amount saved."""
    amount = r["amount_cents"]
    key, grp = r["category_key"], r["grp"]
    cat = r["category_id"] if key else unsorted_cat
    if r["account_type"] in ("savings", "investment"):         # interest only
        if amount <= 0:
            return None
        return INCOME, (cat if grp == INCOME else cat_ids.get("inkomen-overig", cat)), amount
    if r["account_type"] == "checking" and r.get("transfer_account_type") == "investment":
        # to or from the investment account is Belegd, whatever its bakje (natelling M1, 1.27)
        return SAVING, (cat if grp == SAVING else cat_ids.get("beleggen", cat)), -amount
    if key == "creditcard":
        return DAILY, cat, unexplained.get(r["id"], -amount)
    if key is None or key == "unsorted":
        # unsorted money in (a tikkie, a refund, a Marktplaats sale) lowers daily spending until
        # it is sorted; it is not income. A large unsorted amount (a salary Cents did not
        # recognise yet) still counts as income, so a new household does not see negative spending.
        if amount > 0 and amount >= UNSORTED_INCOME_FROM:
            return INCOME, cat, amount
        return DAILY, cat, -amount
    if grp == INCOME:
        return INCOME, cat, amount
    if grp in SPENDING:
        return grp, cat, -amount
    if grp == SAVING:
        return SAVING, cat, -amount
    return None


def _for_someone_else(rows: list[dict], categories: dict, cat_ids: dict[str, int]) -> None:
    """Money to an account held for someone else (role 'other', a child's account) has left the
    household: spending in Kinderen (back from it: other income), also when it was put in
    Sparen or Eigen rekeningen by hand (the user's choice, 1.19.1). So Overzicht, Gespaard and
    Potjes tell the same story."""
    for r in rows:
        if r["transfer_account_role"] != "other" or r["grp"] not in (SAVING, "internal"):
            continue
        key = "kinderen" if r["amount_cents"] < 0 else "inkomen-overig"
        cid = cat_ids.get(key)
        if cid is None:
            continue
        r.update(category_id=cid, category_key=key, grp=categories[cid]["grp"])


EARLY_DAYS = 3


def _early_income(rows: list[dict], pid_by_date: dict[str, Period], sd: int) -> set[int]:
    """Income that usually arrives in the first week of a period but this time came up to
    three days before it (a salary paid early because of a weekend) counts in the period it is
    meant for. Only for series of three or more payments of one payer."""
    series: dict[str, list[dict]] = {}
    for r in rows:
        b = r["bucket"]
        if b and b[0] == INCOME and r["grp"] == INCOME and r["amount_cents"] > 0 and r["merchant_key"]:
            series.setdefault(r["merchant_key"], []).append(r)
    early: set[int] = set()
    for txs in series.values():
        if len(txs) < 3:
            continue
        offsets = [(date.fromisoformat(t["date"]) - pid_by_date[t["date"]].start).days for t in txs]
        if sum(o <= 6 for o in offsets) < 0.6 * len(txs):
            continue
        for t in txs:
            p = pid_by_date[t["date"]]
            if (p.end - date.fromisoformat(t["date"])).days <= EARLY_DAYS:
                early.add(t["id"])
    return early


def build(conn: sqlite3.Connection) -> Ledger:
    sd = periods.start_day_of(conn)
    today = periods.today()
    first, last = periods.data_range(conn)
    data_today = periods.data_today(conn, today)
    categories = {r["id"]: r for r in db.rows(conn, "SELECT id, key, name, emoji, color, grp FROM categories")}
    cat_ids = {c["key"]: cid for cid, c in categories.items()}
    unsorted_cat = cat_ids["unsorted"]
    rows = db.rows(conn, _SELECT)
    _for_someone_else(rows, categories, cat_ids)
    credit_ids = {r["id"] for r in db.rows(conn, "SELECT id FROM accounts WHERE type = 'credit'")}
    unexplained, credit = _credit_card(rows, credit_ids)

    pid_by_date: dict[str, Period] = {}
    for r in rows:
        p = pid_by_date.get(r["date"])
        if p is None:
            p = pid_by_date[r["date"]] = periods.period_for(date.fromisoformat(r["date"]), sd)
        r["period"] = p.id
        r["bucket"] = bucket(r, cat_ids, unexplained, unsorted_cat)
    early = _early_income(rows, pid_by_date, sd)
    from . import assets, mortgage               # local import: both read ledger rows
    splits = {k: (v, v, "") for k, v in assets.split_configs(conn).items()}   # linked debts (SPEC 7.3)
    m_split = mortgage.split_config(conn)
    if m_split:
        splits[m_split[0]] = m_split[1:]          # the mortgage wins a shared merchant
    if splits:
        linked_rows = [r for r in rows if r["merchant_key"] in splits and r["bucket"]
                       and r["bucket"][0] == FIXED and r["bucket"][2] > 0 and r["account_type"] == "checking"]
        regular: dict[str, int] = {}
        for key in splits:
            amounts = sorted(r["bucket"][2] for r in linked_rows if r["merchant_key"] == key)
            if amounts:
                regular[key] = amounts[len(amounts) // 2]
        def is_extra(r: dict) -> bool:
            return r["bucket"][2] > EXTRA_PAYMENT * regular.get(r["merchant_key"], r["bucket"][2])
        regular_days = {key: [date.fromisoformat(r["date"]) for r in linked_rows
                              if r["merchant_key"] == key and not is_extra(r)] for key in splits}
        for r in linked_rows:
            b = r["bucket"]
            now, before, cutoff = splits[r["merchant_key"]]
            share = before if r["date"] <= cutoff else now
            # an extra aflossing (well above the usual payment) is repaid in full: only the
            # regular payment holds interest. Paid on its own next to the month's regular
            # payment it is repayment only; one payment with both holds one month's interest
            # (audit 2026-12 K2)
            base = b[2]
            if is_extra(r):
                day = date.fromisoformat(r["date"])
                alone = any(abs((d - day).days) <= EXTRA_NEAR_DAYS for d in regular_days[r["merchant_key"]])
                base = 0 if alone else regular[r["merchant_key"]]
            repaid = int(round(base * share)) + (b[2] - base)
            if b[2] > base:
                r["extra"] = b[2] - base           # the extra aflossing in it (a one-off suggestion)
            if repaid:
                r["repaid"] = repaid               # stays a fixed cost: only a note for "waarvan aflossing"

    from . import spread as spread_mod
    spreads = spread_mod.spread_plans(conn)
    owned = spread_mod.possessions(conn)
    linked = spread_mod.links(conn)
    entries: list[tuple[dict, Period]] = []
    bought: dict[str, int] = {}
    for r in rows:
        link = linked.get(r["id"])
        if link:                                  # buying or selling a possession is no spending/income
            r["possession"] = link
            r["bucket"] = None
            r.pop("repaid", None)
            if r.get("account_type") == "checking":   # it did leave the checking account (M3 1.30)
                q = pid_by_date[r["date"]].id
                bought[q] = bought.get(q, 0) - r["amount_cents"]
        b = r["bucket"]
        if b is None:
            continue
        p = pid_by_date[r["date"]]
        if r["id"] in early:
            p = periods.shift(p, 1, sd)
            r["period"] = p.id
        plan = spreads.get(r["id"])
        if plan and b[0] in SPENDING and b[2] > 0:
            r["spread"] = {"months": plan.months}
            for q, k, v, role in spread_mod.schedule(plan, b[2], p, sd):
                entries.append((_part(r, q, k, v, role, plan, b[2], b[0], b[1]), q))
            continue
        entries.append((r, p))
    for a, plan in owned:
        if not plan.start or not plan.total:
            continue
        cat = plan.category_id if plan.category_id in categories else unsorted_cat
        grp = categories[cat]["grp"] if categories[cat]["grp"] in SPENDING else DAILY
        base = {"id": plan.tx_id if plan.tx_id else -a["id"], "date": plan.start, "amount_cents": 0,
                "category_id": cat, "merchant_key": None, "merchant_name": plan.name, "method": None,
                "kind": "normal", "account_id": None, "transfer_account_id": None, "manual": 0,
                "description": None, "account_type": "checking",
                "category_key": categories[cat]["key"], "grp": categories[cat]["grp"]}
        start = periods.period_for(date.fromisoformat(plan.start), sd)
        for q, k, v, role in spread_mod.schedule(plan, plan.total, start, sd):
            entries.append((_part(base, q, k, v, role, plan, plan.total, grp, cat), q))

    flows = _accumulate(entries, unsorted_cat)
    from . import saving                         # Gespaard from the accounts themselves (1.15)
    saving.apply(conn, flows, sd, cat_ids, SAVING)
    for q, v in bought.items():
        if q in flows:
            flows[q].bought = v
    once_ids = {r["id"] for r, _ in entries if r.get("once") == 1 and r.get("part") is None}
    if once_ids or bought or saving.once_ids(conn):   # one-offs on the savings side too (H2 1.30)
        def regular_part(r: dict) -> dict | None:
            # one payment with the regular mortgage payment and an extra aflossing: Eenmalig is
            # only the extra part, the regular payment stays a fixed cost in every average (1.28)
            extra, b = r.get("extra") or 0, r["bucket"]
            if not extra or not b or b[2] <= extra:
                return None
            c = dict(r)
            c["bucket"] = type(b)([*b[:2], b[2] - extra, *b[3:]])
            if c.get("repaid"):
                c["repaid"] = c["repaid"] - extra
            return c
        kept = []
        for r, p in entries:
            if r["id"] not in once_ids or r.get("part"):
                kept.append((r, p))
            elif (c := regular_part(r)) is not None:
                kept.append((c, p))
        typical = _accumulate(kept, unsorted_cat)
        saving.apply(conn, typical, sd, cat_ids, SAVING, skip=once_ids)
        for pid, f in flows.items():
            t = typical.get(pid)
            if t is None:
                t = typical[pid] = Flows(f.period, daily_by_day=[0] * f.period.days_total,
                                         result_by_day=[0] * f.period.days_total, real=f.real)
            f.once = (f.fixed + f.daily) - (t.fixed + t.daily)
            f.once_fixed = f.fixed - t.fixed
            f.once_built = f.built - t.built
            f.once_income = f.income - t.income
            t.real = f.real                        # a month with only one-offs is still a month
    else:
        typical = flows
    last_import = db.value(conn, "SELECT MAX(imported_at) FROM imports")
    return Ledger(sd, today, data_today, first, last, categories, cat_ids, rows, flows, credit,
                  unsorted_cat, periods.last_imported(conn, today),
                  date.fromisoformat(last_import[:10]) if last_import else None,
                  {r["id"]: r["period"] for r in rows if r["id"] in early}, typical)


def _accumulate(entries: list[tuple[dict, Period]], unsorted_cat: int) -> dict[str, Flows]:
    flows: dict[str, Flows] = {}
    for r, p in entries:
        b = r["bucket"]
        f = flows.get(p.id)
        if f is None:
            f = flows[p.id] = Flows(p, daily_by_day=[0] * p.days_total, result_by_day=[0] * p.days_total)
        grp, cat, value = b
        f.rows.append(r)
        part = r.get("part")
        # a month is known from its checking account rows: interest on a savings account whose
        # file goes back further makes no month (H3 audit 2026-12)
        if (part is None or (part["kind"] == "spread" and part["index"] == 1)) and not r.get("manual_sub_id") \
                and r["account_type"] not in ("savings", "investment"):
            f.real += 1
        if part is not None:
            if grp == FIXED:
                f.spread_fixed += value
            elif grp == DAILY:
                f.spread_daily += value
        f.counts[cat] = f.counts.get(cat, 0) + 1
        # early income (a few days before the period) counts from its first day: a negative
        # index would land at the end of the month (audit 2026-12 M4)
        day = max(0, (date.fromisoformat(r["date"]) - p.start).days)
        if grp == INCOME:
            f.income += value
            f.income_by_cat[cat] = f.income_by_cat.get(cat, 0) + value
            if cat == unsorted_cat:
                f.unsorted_income += value
            f.result_by_day[day] += value
        elif grp == SAVING:
            f.saved += value
            f.saved_by_cat[cat] = f.saved_by_cat.get(cat, 0) + value
        else:
            f.result_by_day[day] -= value
            if grp == FIXED:
                f.fixed += value
            else:
                f.daily += value
                f.daily_by_day[day] += value
            f.spent[cat] = f.spent.get(cat, 0) + value
        if r.get("repaid"):
            f.repaid += r["repaid"]
    return flows


def _part(r: dict, q: Period, k: int, value: int, role: str, plan, total: int, grp: str,
          cat: int) -> dict:
    """One period's share of a spread payment or of a possession's waardeverlies."""
    x = dict(r)
    x.pop("repaid", None)
    if role == "sale" and plan.sale_date:
        day = plan.sale_date
    else:
        day = r["date"] if k == 0 else q.start.isoformat()
    x.update(bucket=(grp, cat, value), period=q.id, amount_cents=-value, date=day,
             part={"kind": plan.kind, "index": k + 1, "months": plan.months, "role": role,
                   "total_cents": total, "name": plan.name or r.get("merchant_name"),
                   "asset_id": plan.asset_id})
    return x


def get(conn: sqlite3.Connection) -> Ledger:
    return cache.memo(conn, "ledger", lambda: build(conn))
