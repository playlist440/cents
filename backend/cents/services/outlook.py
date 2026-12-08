"""The holistic "now" figures of the Overzicht (SPEC 9 "Nog te besteden, tempo, buffer,
betaalrekening").

- `free` ("Nog te besteden tot <salarisdatum>"): the checking balance(s) − fixed costs still
  due before the next salary (and those of this period that are overdue) − recurring savings
  transfers before payday − outstanding credit-card purchases − the expected next credit-card
  settlement (when it falls before payday) − typical daily spending for the days until payday.
  Not clamped: negative means the money on the checking account does not reach payday at a
  normal pace. Savings are not in it: `free.savings` reports the savings balance minus potjes
  and the buffer ("vrij spaargeld") next to it.
- Balance dates: per account `as_of` = the later of its latest balance and the end of the
  latest import that covered it. The oldest of the checking accounts drives `stale` and the
  start of the window for fixed costs and daily spending; payday is the next salary after the
  main checking account's date, so a salary that is expected but not imported yet
  (`salary_pending`) is still the upcoming payday.
- `tempo`: mean monthly result (income − fixed − daily) over the last three complete periods,
  plus up to twelve complete periods for a mini chart. Saving is not spending and money back
  from savings is not income (the ledger already does that). `None` with < 2 complete periods.
- `buffer`: what the buffer holds (a potje named "buffer", else savings not in potjes, at most
  the target) against the target from the `buffer` assumption.
- `checking_warning`: day-by-day projection of the main checking account until the next
  salary (upcoming fixed costs and savings transfers, other recurring income, typical daily
  spending per day). Only returned when the lowest point drops below the floor.

Assumptions (services/assumptions.py): `payday_day`, `buffer`, `checking_floor_cents`.
"""

from __future__ import annotations

import calendar
import math
import sqlite3
import statistics
from datetime import date, timedelta

from .. import db
from . import assumptions as assumptions_mod
from . import goals as goals_mod
from . import networth, periods, recurring
from . import ledger as ledger_mod
from .ledger import DAILY, FIXED, INCOME, SAVING, Ledger

STALE_DAYS = 5
TEMPO_MONTHS = 3
CHART_MONTHS = 12
TYPICAL_MONTHS = 6
PAYDAY_MAX_DAYS = 45
LOW_POINT_MIN = 2500     # the low point counts when it is at least € 25 below the end total    # a salary found further away than this is no salary: end of the period
SETTLEMENTS = 3


def _group(lg: Ledger, item: dict) -> str | None:
    return lg.categories.get(item["category_id"] or -1, {}).get("grp")


def _day_in_month(y: int, m: int, day: int) -> date:
    return date(y, m, min(day, calendar.monthrange(y, m)[1]))


def _next_month(d: date, day: int | None = None) -> date:
    y, m = (d.year + 1, 1) if d.month == 12 else (d.year, d.month + 1)
    return _day_in_month(y, m, day or d.day)


def balance_accounts(conn: sqlite3.Connection) -> list[dict]:
    """Visible checking/savings accounts with a balance; `as_of` = the later of the balance
    date and the latest import of a file for that account (that import's day, at most the
    latest imported transaction of any account): a quiet savings account whose file was
    imported together with a fresh checking file is not stale."""
    out = []
    last = periods.last_imported(conn)
    for a in networth.get(conn)["accounts"]:
        if a["type"] not in ("checking", "savings") or a["balance_cents"] is None \
                or a.get("role", "pots") != "pots":
            continue                       # a fixed account or someone else's money is not money you can use
        imported = db.value(conn, """
            SELECT MAX(substr(i.imported_at, 1, 10)) FROM imports i WHERE i.account_id = ? OR EXISTS (
                SELECT 1 FROM transactions t WHERE t.import_id = i.id AND t.account_id = ?)""",
                            (a["id"], a["id"]))
        covered = min(imported, last.isoformat()) if imported and last else None
        as_of = max(filter(None, [a["as_of"], covered]), default=None)
        out.append({**a, "as_of": as_of})
    return out


def main_checking(conn: sqlite3.Connection, accounts: list[dict] | None = None) -> dict | None:
    accounts = [a for a in (accounts if accounts is not None else balance_accounts(conn))
                if a["type"] == "checking"]
    if not accounts:
        return None
    counts = {r["account_id"]: r["n"] for r in db.rows(
        conn, "SELECT account_id, COUNT(*) AS n FROM transactions GROUP BY account_id")}
    return max(accounts, key=lambda a: (counts.get(a["id"], 0), a["balance_cents"]))


def salary_item(lg: Ledger, items: list[dict]) -> dict | None:
    # only vast inkomen: a yearly or half-yearly payment (vakantiegeld) is often bigger than one
    # month's salary but is never the payday
    income = [i for i in items if i["direction"] == "in" and i["status"] != "ended"
              and not i.get("own_account") and i["frequency"] in recurring.REGULAR_FREQUENCIES
              and _group(lg, i) == INCOME]
    return max(income, key=lambda i: i["amount_cents"]) if income else None


def _payday_base(conn: sqlite3.Connection, lg: Ledger) -> date:
    """The balance date payday counts from: the main checking account's (the salary lands
    there), else the latest balance date, else today."""
    accounts = balance_accounts(conn)
    chk = main_checking(conn, accounts)
    day = (chk or {}).get("as_of") or max((a["as_of"] for a in accounts if a["as_of"]), default=None)
    return min(lg.today, date.fromisoformat(day)) if day else lg.today


def next_payday(conn: sqlite3.Connection, lg: Ledger, items: list[dict],
                base: date) -> tuple[date, str]:
    """First salary date after `base` and how it was found: `setting`, `salary` or `period`."""
    setting = assumptions_mod.get(conn)["payday_day"]["day"]
    if isinstance(setting, int):
        d = _day_in_month(base.year, base.month, setting)
        return (d if d > base else _next_month(d, setting)), "setting"
    main = salary_item(lg, items)
    if main:
        nxt = recurring.occurrences(main, base + timedelta(days=1), base + timedelta(days=PAYDAY_MAX_DAYS))
        if nxt:
            return nxt[0], "salary"
    return lg.current().end, "period"


def payday(conn: sqlite3.Connection, lg: Ledger, items: list[dict]) -> tuple[date, str]:
    """Next salary after the balance date (not after today: a salary that is due but not
    imported yet is still the upcoming one)."""
    return next_payday(conn, lg, items, _payday_base(conn, lg))


def _spend_items(lg: Ledger, items: list[dict], start: date, end: date,
                 groups: tuple[str, ...], direction: str = "out") -> list[tuple[dict, date]]:
    """Expected payments from the checking account (card-paid items come in through the card's
    settlement, which is counted separately). A card subscription entered by hand is expected
    too: Cents adds its card purchase on the day (then it is outstanding on the card), and it is
    never part of the estimated settlement (that is the unexplained part only)."""
    out = []
    for i in items:
        if (i["direction"] == direction and _group(lg, i) in groups
                and (not i.get("via_card") or i.get("manual"))
                and not i.get("own_account")):
            out += [(i, d) for d in recurring.occurrences(i, start, end)]
    return out


def _own_moves(items: list[dict], start: date, end: date,
               pots: frozenset[int] = frozenset()) -> list[tuple[dict, date]]:
    """Transfers to and from your own accounts (potjes, terugstorten), both ways: together they
    are "sparen min opnemen", never income or a fixed cost. With bakjes linked to potjes
    (`pots`) money coming back from savings is left out: it pays for those bakjes, which are
    left out of the daily rate as well (pot_categories)."""
    return [(i, d) for i in items if i.get("own_account") and not i.get("via_card")
            and not (pots and i["amount_cents"] > 0)
            for d in recurring.occurrences(i, start, end)]


def pot_categories(conn: sqlite3.Connection) -> frozenset[int]:
    """Bakjes linked to a potje: what is spent there is paid from that potje (money moved back
    from the savings account), not from the checking budget. Only the bakje decides: transfers
    between checking and savings are never matched to a potje."""
    cats = ledger_mod.get(conn).categories
    return frozenset(g["category_id"] for g in goals_mod.overview(conn)["goals"]
                     if g.get("category_id") and cats.get(g["category_id"], {}).get("grp") == DAILY)


def monthly_fixed(lg: Ledger, items: list[dict]) -> float:
    """The one "vaste lasten per maand" (SPEC 9): the live recurring fixed costs per month, as
    on the Vaste lasten screen (the full mortgage payment, no one-off purchases); without any,
    the median of the previous up to six complete periods (one yearly insurance payment does not
    pull it up)."""
    live = -sum(i["per_month_cents"] for i in items if i["direction"] == "out" and not i.get("own_account")
                and i["status"] != "ended" and _group(lg, i) == FIXED)
    if live > 0:
        return live
    history = lg.complete_before(lg.current(), 6)
    if history:
        vals = sorted(lg.typical_for(p).fixed - lg.typical_for(p).spread_fixed for p in history)
        n = len(vals)
        return vals[n // 2] if n % 2 else (vals[n // 2 - 1] + vals[n // 2]) / 2
    return 0.0


def monthly_daily(lg: Ledger) -> float:
    """Normal daily spending per month: the median of the last up to six complete periods,
    without one-off purchases that are spread."""
    vals = sorted(lg.typical_for(p).daily - lg.typical_for(p).spread_daily
                  for p in lg.complete_before(lg.current(), TYPICAL_MONTHS))
    if not vals:
        return 0.0
    n = len(vals)
    return max(0.0, vals[n // 2] if n % 2 else (vals[n // 2 - 1] + vals[n // 2]) / 2)


def monthly_costs(lg: Ledger, items: list[dict]) -> float:
    """What a month costs when the income stops: fixed costs (the full mortgage payment) plus
    normal daily spending. The buffer counts in these months (audit 2026-12: groceries go on
    when the income stops)."""
    return monthly_fixed(lg, items) + monthly_daily(lg)


def is_buffer(name: str | None) -> bool:
    """A potje whose name contains "buffer" is the buffer."""
    return "buffer" in (name or "").lower()


def assumed_buffer_target(conn: sqlite3.Connection, lg: Ledger, items: list[dict]) -> tuple[int, str]:
    """The buffer from the `buffer` assumption: a fixed amount, else months × what a month costs
    (fixed costs with the mortgage repayment plus normal daily spending, without spread parts).
    Also the reason in words."""
    setting = assumptions_mod.get(conn)["buffer"]
    if setting.get("amount_cents") is not None:
        return max(0, int(setting["amount_cents"])), "je eigen bedrag"
    months = float(setting.get("months") or 0)
    word = f"{months:g} {'maand' if months == 1 else 'maanden'} uitgaven".replace(".", ",")
    return max(0, int(round(monthly_costs(lg, items) * months))), word


def buffer_target(conn: sqlite3.Connection, lg: Ledger, items: list[dict],
                  pots: list[dict] | None = None) -> tuple[int, str]:
    """The one buffer target (SPEC 9): the target of the buffer potje when it has one, else
    the assumption. Returns (cents, source) with source `potje` or `assumption`."""
    pots = pots if pots is not None else [g for g in goals_mod.overview(conn)["goals"] if g.get("kind") == "buffer"]
    pot_target = sum(g["target_cents"] or 0 for g in pots)
    if pot_target > 0:
        return pot_target, "potje"
    return assumed_buffer_target(conn, lg, items)[0], "assumption"


def buffer_status(conn: sqlite3.Connection, lg: Ledger, items: list[dict]) -> dict | None:
    """The buffer: a potje named "buffer" when there is one, else the savings balance that is
    not in potjes (at most the target). `months` = how many months of fixed costs it covers."""
    savings = sum(a["balance_cents"] for a in balance_accounts(conn) if a["type"] == "savings")
    active = goals_mod.overview(conn)["goals"]
    # the buffer potje (kind buffer) with the same balance Potjes shows; without one the
    # savings set aside for it in goals.free_savings (one definition, audit A3)
    pots = [g for g in active if g.get("kind") == "buffer"]
    target, target_source = buffer_target(conn, lg, items, pots)
    fs = goals_mod.free_savings(conn)
    if pots:
        saved, source = sum(max(0, g.get("balance_cents", g["saldo_cents"])) for g in pots), "potje"
    elif fs:
        saved, source = fs["buffer_cents"], "savings"
    else:
        free_savings = max(0, savings - sum(max(0, g["saldo_cents"]) for g in active))
        saved, source = (min(free_savings, target) if target else free_savings), "savings"
    if not target and not saved:
        return None
    monthly = monthly_costs(lg, items)
    return {"saved_cents": int(saved), "target_cents": target, "source": source,
            "target_source": target_source, "goal_id": pots[0]["id"] if pots else None,
            "monthly_fixed_cents": int(round(monthly_fixed(lg, items))),
            "monthly_costs_cents": int(round(monthly)),
            "months": round(saved / monthly, 1) if monthly > 0 else None,
            "target_months": round(target / monthly, 1) if monthly > 0 else None}


def _card_lump(r: dict) -> int:
    """The part of a ledger row that is a credit-card settlement counted as daily spending."""
    b = r["bucket"]
    return b[2] if b and b[0] == DAILY and r["category_key"] == "creditcard" else 0


def daily_rate(lg: Ledger, skip: frozenset[int] = frozenset(),
               keep: frozenset[int] | set[int] = frozenset()) -> float:
    """Typical daily spending per day (cents): the median of the per-day rate of the last six
    complete periods, without credit-card settlement lumps (estimated separately) and without
    the bakjes in `skip` (paid from a potje, see pot_categories) except the payments in `keep`
    (fuel: paid from the checking account, also when the bakje has an auto potje)."""
    rates = []
    for p in lg.complete_before(lg.current(), TYPICAL_MONTHS):
        f = lg.typical_for(p)
        from_pots = sum(max(0, goals_mod.spent_in(lg, c, p, keep, typical=True)) for c in skip)
        rates.append(max(0, f.daily - f.spread_daily - sum(_card_lump(r) for r in f.rows) - from_pots)
                     / p.days_total)
    return float(statistics.median(rates)) if rates else 0.0


def expected_settlement(lg: Ledger, after: date, before: date) -> dict | None:
    """The next credit-card settlement, estimated as the median unexplained part of the last
    three settlements (fully explained ones count as 0, audit 2026-12 H2: one forgotten purchase
    must not come back every month), on the same day one month after the latest settlement;
    only when it falls in (after, before)."""
    settles = sorted((r for r in lg.rows if r["category_key"] == "creditcard" and r["amount_cents"] < 0
                      and r["account_type"] == "checking"), key=lambda r: r["date"])
    rows = [r for r in settles if _card_lump(r)]
    if not rows:
        return None
    cents = int(round(statistics.median([_card_lump(r) for r in settles[-SETTLEMENTS:]])))
    last = date.fromisoformat(settles[-1]["date"])
    day = _next_month(last)
    while day <= after:
        day = _next_month(day, last.day)
    if cents <= 0 or day >= before:
        return None
    return {"date": day.isoformat(), "cents": cents}


OVERDUE_GRACE = 10     # a payment to the same merchant this close before the expected day counts


def overdue_fixed(lg: Ledger, items: list[dict], start: date) -> list[dict]:
    """The one "nog niet afgeschreven" (SPEC 9; Overzicht popup, tile, Binnenkort, Kalender):
    fixed costs of this period that were expected before `start` (the day after the checking
    balance date) but have not been paid (not ended): they may still come, so Nog te besteden
    keeps them aside. Any payment to that merchant from a little before the expected day on
    (another amount, another account) counts as paid."""
    lo = lg.current().start
    out = []
    for i in items:
        if i["direction"] != "out" or i["status"] == "ended" or _group(lg, i) != FIXED or i.get("via_card"):
            continue
        day = date.fromisoformat(i["next_date"])
        if not lo <= day < start:
            continue
        # paid: a payment to that merchant of about this amount, shortly before the expected day
        # (at most half the rhythm, so last week's payment does not count for a weekly cost)
        grace = min(OVERDUE_GRACE, recurring.FREQUENCIES[i["frequency"]][0] // 2)
        since = (day - timedelta(days=grace)).isoformat()
        typical = abs(i["amount_cents"])
        if any(r["merchant_key"] == i["merchant_key"] and r["amount_cents"] < 0 and r["date"] >= since
               and abs(-r["amount_cents"] - typical) <= max(0.3 * typical, 500) for r in lg.rows):
            continue
        out.append({"key": i["key"], "name": i["name"], "date": day.isoformat(),
                    "cents": -i["amount_cents"], "category_id": i["category_id"]})
    return sorted(out, key=lambda x: (x["date"], x["name"]))


_overdue_fixed = overdue_fixed


def checking_as_of(accounts: list[dict]) -> str | None:
    """The balance date Nog te besteden counts from: the oldest of the checking accounts."""
    return min((a["as_of"] for a in accounts if a["type"] == "checking" and a["as_of"]), default=None)


def due_until_payday(conn: sqlite3.Connection, lg: Ledger, items: list[dict], end: date | None = None) -> dict:
    """The one "still to come" (SPEC 9): one horizon for the Overzicht popup, the Vaste lasten
    tile ("nog"), Binnenkort and the Kalender ("Komt nog"): from the day after the checking
    balance date (`start`, today without a balance) up to, not including, payday.

    - `fixed`: fixed costs paid from the checking account in that window (card-paid ones come
      in through the card's settlement), `fixed_cents` their sum;
    - `overdue`: `overdue_fixed` (expected earlier this period, not paid yet), `overdue_cents`;
    - `saving_cents`: sparen min opnemen in that window (may be negative).
    `end`: another end than payday (the Overzicht tiles: the rest of the month, audit M1)."""
    as_of = checking_as_of(balance_accounts(conn))
    start = (date.fromisoformat(as_of) + timedelta(days=1)) if as_of else lg.today
    pay, source = payday(conn, lg, items)
    if end is not None:
        pay = end
    fixed = [{"key": i["key"], "name": i["name"], "date": d.isoformat(), "cents": -i["amount_cents"],
              "category_id": i["category_id"]}
             for i, d in sorted(_spend_items(lg, items, start, pay, (FIXED,)), key=lambda x: (x[1], x[0]["name"]))]
    overdue = overdue_fixed(lg, items, start)
    to_savings = -sum(i["amount_cents"] for i, _ in _spend_items(lg, items, start, pay, (SAVING,))
                      + _own_moves(items, start, pay, pot_categories(conn)))
    return {"start": start, "payday": pay, "payday_source": source, "as_of": as_of,
            "fixed": fixed, "fixed_cents": sum(x["cents"] for x in fixed),
            "overdue": overdue, "overdue_cents": sum(x["cents"] for x in overdue),
            "saving_cents": to_savings}


def daily_start(start: date, today: date) -> date:
    """The first day typical daily spending is still to come: the day after the balance date,
    or today when the balance is from today (one day count for the popup's "N ×", the per-day
    figure and the projection)."""
    return min(start, today)


def free(conn: sqlite3.Connection, lg: Ledger, items: list[dict], buf: dict | None) -> dict | None:
    """Nog te besteden (SPEC 9): the money on the checking account(s) that is not needed for
    what is still due before payday at a normal pace. Savings are reported next to it
    (`savings`: the balance minus potjes and the buffer = vrij spaargeld), never in it."""
    accounts = balance_accounts(conn)
    checking = [a for a in accounts if a["type"] == "checking"]
    saving_accounts = [a for a in accounts if a["type"] == "savings"]
    if not checking:
        return None
    balances = sum(a["balance_cents"] for a in checking)
    savings = sum(a["balance_cents"] for a in saving_accounts)
    credit = sum(a.get("outstanding_cents") or 0 for a in networth.get(conn)["accounts"]
                 if a["type"] == "credit")

    due = due_until_payday(conn, lg, items)
    pay, source, start, as_of = due["payday"], due["payday_source"], due["start"], due["as_of"]
    fixed = due["fixed_cents"]
    overdue, overdue_cents = due["overdue"], due["overdue_cents"]
    # sparen min opnemen: what goes to savings before payday, minus what comes back (a weekly
    # transfer back from a boodschappen potje); may be negative
    to_savings = due["saving_cents"]
    # other money that comes in every month before payday (toeslagen, kinderbijslag)
    # the salary itself never counts as "coming in before payday", also when it arrives a few
    # days before the payday setting (weekend): Nog te besteden runs until that salary
    main = salary_item(lg, items)
    incoming = [{"name": i["name"], "date": d.isoformat(), "cents": i["amount_cents"]}
                for i, d in _spend_items(lg, items, start, pay, (INCOME,), direction="in")
                if (not main or i["key"] != main["key"]) and not recurring.is_extra_income(lg, i)]
    income_cents = sum(x["cents"] for x in incoming)
    card = expected_settlement(lg, start - timedelta(days=1), pay)
    pots = pot_categories(conn)
    rate = daily_rate(lg, pots, goals_mod.fuel_ids(conn) if pots else frozenset())
    days = max(0, (pay - daily_start(start, lg.today)).days)
    daily = int(round(rate * days))
    total = (balances + income_cents - fixed - overdue_cents - to_savings - credit
             - (card["cents"] if card else 0) - daily)
    days_left = (pay - lg.today).days

    # savings: potjes live on the savings account(s), never more than is there; savings that
    # already form the buffer are set aside too (never the unfilled part of the target)
    active = goals_mod.overview(conn)["goals"]
    in_goals = sum(max(0, g["saldo_cents"]) for g in active)
    goals_cents = min(in_goals, max(0, savings)) if savings > 0 else 0
    reserved = 0
    if buf and buf["source"] == "savings":
        reserved = min(buf["saved_cents"], buf["target_cents"] or 0, max(0, savings - goals_cents))
    stale_of = lambda d: bool(d) and (lg.today - date.fromisoformat(d)).days > STALE_DAYS  # noqa: E731
    acc_json = lambda a: {"name": a["name"], "type": a["type"], "balance_cents": a["balance_cents"],  # noqa: E731
                          "as_of": a["as_of"], "stale": stale_of(a["as_of"])}
    fs = goals_mod.free_savings(conn)
    if fs:                      # the one vrij spaargeld, the same as on Potjes (audit A3)
        goals_cents, reserved = fs["pots_cents"], fs["buffer_cents"]
    savings_out = None
    if saving_accounts:
        savings_out = {"balance_cents": savings, "goals_cents": goals_cents,
                       "buffer_cents": reserved,
                       "free_cents": fs["free_cents"] if fs else max(0, savings - goals_cents - reserved),
                       "accounts": [acc_json(a) for a in saving_accounts]}
    return {"total_cents": total, "balances_cents": balances,
            "fixed_until_payday_cents": fixed, "fixed_overdue_cents": overdue_cents,
            "fixed_overdue": [{k: x[k] for k in ("name", "date", "cents")} for x in overdue],
            "saving_until_payday_cents": to_savings,
            "income_until_payday_cents": income_cents, "income_until_payday": incoming,
            "credit_cents": credit, "card_settlement": card,
            "daily_until_payday_cents": daily,
            "daily_rate_cents": int(round(rate)), "daily_days": days, "daily_without_pots": bool(pots),
            "floor_cents": assumptions_mod.get(conn)["checking_floor_cents"]["cents"],
            "start": start.isoformat(),
            "days_left": max(0, days_left),
            # what is left on top of normal daily spending, per day …
            "per_day_cents": int(total / days_left) if days_left > 0 else None,
            # … and the whole day budget for daily spending (normal pace + that extra)
            "day_budget_cents": max(0, int(round(rate + total / days_left))) if days_left > 0 else None,
            "payday": pay.isoformat(), "payday_source": source,
            "salary_pending": pay <= lg.today,
            "as_of": as_of, "stale": stale_of(as_of),
            "accounts": [acc_json(a) for a in checking],
            "savings": savings_out}


def result(lg: Ledger, p) -> int:
    """A period's result, the one definition of "over / tekort": income − fixed − daily.
    Saving is not spending, money back from savings is not income."""
    f = lg.flows_for(p)
    return f.income - f.fixed - f.daily


def _net(lg: Ledger, p) -> int:
    """`result` without the one-offs (Eenmalig): the tempo is an average (natelling H1 1.30)."""
    f = lg.typical_for(p)
    return f.income - f.fixed - f.daily


def tempo(lg: Ledger) -> dict | None:
    """The one "over / tekort per maand" (SPEC 9): `avg_net_cents` = the mean `result` of the
    last three complete periods (Overzicht hero, the tempo insight). `from`/`to` are the oldest
    and newest of those. "Sinds" is only said of an unbroken run of short months that holds all
    three (H6 audit 2026-12): `since` is the first month of that run and `run_avg_cents` the mean
    over exactly that run; otherwise `since` is None. One-offs (Eenmalig) are left out of every
    month (natelling H1 1.30): `once_cents` says how much that was in the three months."""
    complete = lg.complete_before(lg.current(), CHART_MONTHS)   # most recent first
    if len(complete) < 2:
        return None
    recent = complete[:TEMPO_MONTHS]
    avg = int(round(sum(_net(lg, p) for p in recent) / len(recent)))
    run = []
    for p in complete:
        if _net(lg, p) >= 0:
            break
        run.append(p)
    since = run_avg = None
    if len(run) >= len(recent):
        since = run[-1].id
        run_avg = int(round(sum(_net(lg, p) for p in run) / len(run)))
    return {"avg_net_cents": avg, "periods": len(recent), "since": since, "run_avg_cents": run_avg,
            "run_periods": len(run) if since else 0, "from": recent[-1].id, "to": recent[0].id,
            "once_cents": sum(_net(lg, p) - result(lg, p) for p in recent),
            "months": [{"period": p.id, "net_cents": _net(lg, p), "once_cents": _net(lg, p) - result(lg, p)}
                       for p in reversed(complete)]}


def monthly_net(lg: Ledger) -> int | None:
    """`tempo(lg)["avg_net_cents"]`: what is over (negative: short) per month, None with fewer
    than two complete periods."""
    t = tempo(lg)
    return t["avg_net_cents"] if t else None


def _projection(conn: sqlite3.Connection, lg: Ledger, items: list[dict], pay: date,
                f: dict | None = None) -> dict | None:
    """Day-by-day projection of the main checking account until the day before payday, with the
    same items as Nog te besteden (`f`): fixed costs (and overdue ones, on the first day),
    savings transfers and other income on their dates, the credit card (outstanding purchases
    and the expected settlement, on the settlement day or else the last day) and the typical
    daily rate. With one checking account its last day equals Nog te besteden."""
    acc = main_checking(conn)
    if acc is None or len(lg.complete_before(lg.current(), 6)) < 1:
        return None
    floor = assumptions_mod.get(conn)["checking_floor_cents"]["cents"]
    start = (date.fromisoformat(acc["as_of"]) + timedelta(days=1)) if acc["as_of"] else lg.today
    if pay <= start:
        return None
    due: dict[date, int] = {}
    moves = (_spend_items(lg, items, start, pay, (FIXED, SAVING))
             + [m for m in _spend_items(lg, items, start, pay, (INCOME,), direction="in")
                if (not (salary := salary_item(lg, items)) or m[0]["key"] != salary["key"])
                and not recurring.is_extra_income(lg, m[0])]
             + _own_moves(items, start, pay, pot_categories(conn)))
    for i, d in moves:
        due[d] = due.get(d, 0) + i["amount_cents"]
    if f:
        due[start] = due.get(start, 0) - f["fixed_overdue_cents"]
        card = f["card_settlement"]
        card_day = date.fromisoformat(card["date"]) if card else pay - timedelta(days=1)
        card_day = min(max(card_day, start), pay - timedelta(days=1))
        due[card_day] = due.get(card_day, 0) - f["credit_cents"] - (card["cents"] if card else 0)
    pots = pot_categories(conn)
    per_day = daily_rate(lg, pots, goals_mod.fuel_ids(conn) if pots else frozenset())
    balance, low, low_day = float(acc["balance_cents"]), None, None
    series: list[tuple[date, float]] = []
    day = daily_start(start, lg.today)
    while day < pay:
        balance += due.get(day, 0) - per_day
        if day >= lg.today:
            series.append((day, balance))
            if low is None or balance < low:
                low, low_day = balance, day
        day += timedelta(days=1)
    if low is None:
        return None
    first = next((d for d, b in series if b < floor), None)
    return {"low_cents": int(math.floor(low)), "low_exact": low, "date": low_day, "floor_cents": floor, "account_id": acc["id"],
            "balance_cents": acc["balance_cents"], "first_below": first, "series": series}


def checking_warning(conn: sqlite3.Connection, lg: Ledger, items: list[dict], pay: date,
                     f: dict | None = None, proj: dict | None = None) -> dict | None:
    """The projection's low point when it falls below the floor, with a transfer to suggest.
    `short_cents` = how far below the floor: the same amount (and date) as the hero's Tekort
    with one checking account (the floor only decides when this warning appears)."""
    proj = proj if proj is not None else _projection(conn, lg, items, pay, f)
    if proj is None or proj["low_cents"] >= proj["floor_cents"]:
        return None
    low_cents, low_day, floor = proj["low_cents"], proj["date"], proj["floor_cents"]
    need = floor - low_cents
    suggest = int(math.ceil(need / 5000) * 5000)
    savings = networth.balance_of_type(conn, "savings") or 0
    first = proj.get("first_below") or low_day
    # "date" is the low point (the amount); "first_date" the first day below the floor: from
    # then on it goes wrong, so that is the day to act before (audit 2026-12 H1)
    return {"date": low_day.isoformat(), "first_date": first.isoformat(), "low_cents": low_cents, "floor_cents": floor,
            "short_cents": need,
            "suggest_cents": suggest if savings >= suggest else None,
            "account_id": proj["account_id"], "payday": pay.isoformat()}


def _limit_to_low_point(lg: Ledger, f: dict, proj: dict | None) -> None:
    """Nog te besteden is what can be spent on top of the normal pace without the checking
    account dropping below the floor on any day before payday: the end total, or less when the
    account runs lower before payday (fixed costs early, other income late). Then the hero and
    the checking warning tell the same story. `end_cents` keeps the total at payday."""
    f["end_cents"] = f["total_cents"]
    f["low_date"] = None
    if not proj:
        return
    # other checking accounts (projected on the main one only) still count with their balance
    margin = proj["low_cents"] - proj["floor_cents"] + f["balances_cents"] - proj["balance_cents"]
    if margin >= 0 and margin >= f["total_cents"] - LOW_POINT_MIN:
        return              # a few euros of daily rounding is no low point worth a row
    # a shortfall is always the one at the low point: the checking warning's amount and date
    f["total_cents"] = margin
    f["low_date"] = proj["date"].isoformat()
    days = (proj["date"] - lg.today).days + 1
    f["per_day_cents"] = int(margin / days) if days > 0 else None
    f["day_budget_cents"] = max(0, int(round(f["daily_rate_cents"] + margin / days))) if days > 0 else None


# What to spend less on to keep the checking account above its floor (SPEC 9 "Voorkom een
# tekort"): what is spent is spent, so only the days until the low point count. Only the easy
# bakjes (eating out, shopping, clothes, leisure) are cut back, first to 60 % of their normal;
# necessities (groceries, care, transport) are never cut: a buffer is there for a dip like this
# (audit 2026-12 M1). What the cuts leave comes from the buffer or free savings; only when there
# is not enough of that the easy bakjes go further, all the way.
EASY = ("uit-eten", "winkelen", "kleding", "vrije-tijd", "overig", "cadeaus", "huis-tuin", "contant",
        "betaalverzoeken")
CUT_FIRST, CUT_MAX = 0.6, 1.0                 # share of an easy bakje's normal: first, at most
TOPUP_STEP = 5000                             # topping up is advised in fifties


def _bakje_rates(lg: Ledger, skip: frozenset[int]) -> dict[int, float]:
    """Typical spending per day per easy bakje: the median over the last six complete periods."""
    per: dict[int, list[float]] = {}
    periods = lg.complete_before(lg.current(), TYPICAL_MONTHS)
    for cid, cat in lg.categories.items():
        if cat.get("grp") != DAILY or cid in skip or cat.get("key") not in EASY:
            continue
        per[cid] = [max(0, goals_mod.spent_in(lg, cid, p, typical=True)) / p.days_total for p in periods]
    return {cid: float(statistics.median(v)) for cid, v in per.items() if v and statistics.median(v) > 0}


def _cut_step(cents: float) -> int:
    """Up to whole euros; from € 20 to fives (an advice, not a bookkeeping figure)."""
    step = 500 if cents >= 2000 else 100
    return int(math.ceil(cents / step) * step)


def _spare(f: dict) -> int:
    """Savings that may fill a dip: the buffer plus the free savings (the same figures as the
    savings block of Nog te besteden)."""
    sv = f.get("savings")
    return max(0, (sv["free_cents"] or 0) + (sv["buffer_cents"] or 0)) if sv else 0


def _uncovered(deficits: list[tuple[date, float, int]], cut: float, days: int) -> tuple[float, date | None]:
    """The most that is still short on any day when `cut` is saved evenly over `days`, and the
    first day it falls short. Cuts build up day by day: they do not help on an early dip."""
    worst, first = 0.0, None
    for d, deficit, k in deficits:
        gap = deficit - cut * k / days
        if gap > 0.5:
            worst = max(worst, gap)
            first = first or d
    return worst, first


def prevent(conn: sqlite3.Connection, lg: Ledger, f: dict, proj: dict | None = None) -> dict | None:
    """The spending cuts that avoid the shortfall, bakje by bakje, until the low point, and what
    has to be topped up from savings and before which day."""
    if not f or f["total_cents"] >= 0 or not f.get("low_date"):
        return None
    low = date.fromisoformat(f["low_date"])
    days = (low - lg.today).days + 1
    if days <= 0:
        return None
    short = -f["total_cents"]
    # what is short per day until the low point (other checking accounts count, as in the total)
    if proj and proj.get("series"):
        other = f["balances_cents"] - proj["balance_cents"]
        floor = proj["floor_cents"]
        deficits = [(d, floor - b - other, (d - lg.today).days + 1) for d, b in proj["series"] if d <= low]
    else:
        deficits = [(low, float(short), days)]
    rates = _bakje_rates(lg, pot_categories(conn))
    expected = {cid: r * days for cid, r in rates.items()}
    room = sum(expected.values())
    spare = _spare(f)

    def plan(limit: float) -> tuple[float, dict[int, float]]:
        part = min(1.0, short / (room * limit)) if room > 0 else 0.0
        return room * limit * part, {cid: e * limit * part for cid, e in expected.items()}

    total, cuts = plan(CUT_FIRST)
    rest, _ = _uncovered(deficits, total, days)
    step = 1
    if rest > spare and room > 0:            # not enough savings either: the easy bakjes go further
        total, cuts = plan(CUT_MAX)
        step = 2
    out = []
    for cid, c in sorted(cuts.items(), key=lambda x: -x[1]):
        cut = min(_cut_step(c), int(expected[cid]))
        if cut < 100:
            continue
        cat = lg.categories[cid]
        normal = int(round(expected[cid]))
        budget = max(0, normal - cut)
        out.append({"category_id": cid, "name": cat["name"], "emoji": cat.get("emoji"), "color": cat.get("color"),
                    "basic": False, "normal_cents": normal, "cut_cents": cut, "budget_cents": budget,
                    "share": round(cut / normal, 3) if normal else None,
                    "week_budget_cents": int(round(budget / days * 7)) if days >= 7 else None})
    total_cut = sum(x["cut_cents"] for x in out)
    rest, topup_day = _uncovered(deficits, total_cut, days)
    rest_cents = int(math.ceil(rest))
    topup = int(math.ceil(rest_cents / TOPUP_STEP) * TOPUP_STEP) if rest_cents > 0 else 0
    normal_total = sum(int(round(e)) for e in expected.values())
    return {"date": f["low_date"], "days": days, "short_cents": short, "cuts": out,
            "cut_cents": total_cut, "covered": rest_cents == 0, "rest_cents": rest_cents,
            "topup_cents": topup, "topup_date": topup_day.isoformat() if topup_day else None,
            "spare_cents": spare, "from_savings": topup > 0 and spare >= topup,
            "step": step, "normal_cents": normal_total,
            "floor_cents": f.get("floor_cents") or 0,
            "day_budget_cents": f.get("day_budget_cents"), "normal_day_cents": f.get("daily_rate_cents")}


def compute(conn: sqlite3.Connection, lg: Ledger) -> dict:
    """The figures about now for the current period."""
    items = recurring.items(conn)
    buf = buffer_status(conn, lg, items)
    f = free(conn, lg, items, buf)
    pay = date.fromisoformat(f["payday"]) if f else payday(conn, lg, items)[0]
    from . import checks, health             # local import: health reads networth
    h = health.compute(conn, lg, buf, monthly_fixed(lg, items))
    if h:
        cov = checks.coverage(lg)          # "kunnen we al onze uitgaven verantwoorden?"
        h["accounted"] = cov and {"share": cov["share"], "unknown_cents": cov["unknown_cents"],
                                  "months": cov["months"]}
    proj = _projection(conn, lg, items, pay, f)
    if f:
        _limit_to_low_point(lg, f, proj)
        f["prevent"] = prevent(conn, lg, f, proj)
    return {"free": f, "tempo": tempo(lg), "buffer": buf,
            "checking_warning": checking_warning(conn, lg, items, pay, f, proj), "health": h}
