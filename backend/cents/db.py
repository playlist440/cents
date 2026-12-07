"""SQLite access: schema, forward-only migrations and a few small query helpers.

Conventions
- One connection per request (see `api/deps.py`), committed at the end of the request.
- Rows come back as plain dicts.
- Only parameterised SQL. Table and column names passed to `insert`/`update` come from code,
  never from the request.
"""

from __future__ import annotations

import json
import re
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from .config import LIBRARY_DIR

SCHEMA_V1 = """
CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE accounts (
    id INTEGER PRIMARY KEY,
    iban TEXT UNIQUE,
    name TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'checking',      -- checking|savings|credit|investment
    match TEXT NOT NULL DEFAULT '[]',           -- JSON list of lowercase keywords
    manual_balance_cents INTEGER,
    manual_balance_date TEXT,
    hidden INTEGER NOT NULL DEFAULT 0,
    sort INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE imports (
    id INTEGER PRIMARY KEY,
    filename TEXT,
    format TEXT,
    imported_at TEXT NOT NULL,
    account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    n_new INTEGER NOT NULL DEFAULT 0,
    n_duplicate INTEGER NOT NULL DEFAULT 0,
    n_enriched INTEGER NOT NULL DEFAULT 0,
    date_from TEXT,
    date_to TEXT
);

CREATE TABLE categories (
    id INTEGER PRIMARY KEY,
    key TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    emoji TEXT,
    color TEXT,
    grp TEXT NOT NULL,                          -- income|fixed|daily|saving|internal
    sort INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    builtin INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE tags (
    id INTEGER PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    emoji TEXT,
    color TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE goals (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    emoji TEXT,
    color TEXT,
    target_cents INTEGER,
    target_date TEXT,
    repeat TEXT NOT NULL DEFAULT 'none',        -- none|yearly
    code TEXT UNIQUE,
    keywords TEXT NOT NULL DEFAULT '[]',        -- JSON list
    archived INTEGER NOT NULL DEFAULT 0,
    sort INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE transactions (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    import_id INTEGER REFERENCES imports(id) ON DELETE SET NULL,
    dedupe_key TEXT UNIQUE NOT NULL,
    date TEXT NOT NULL,
    value_date TEXT,
    amount_cents INTEGER NOT NULL,
    balance_after_cents INTEGER,
    seq INTEGER,
    counterparty_name TEXT,
    counterparty_iban TEXT,
    description TEXT,
    raw_description TEXT,
    method TEXT,                                -- card|ideal|debit|transfer|atm|internal|fee|interest|other
    pay_type TEXT,
    bank_code TEXT,
    iso_family TEXT,
    iso_subfamily TEXT,
    mcc TEXT,
    wallet TEXT,
    city TEXT,
    end_to_end_id TEXT,
    mandate_id TEXT,
    creditor_id TEXT,
    bank_category TEXT,
    merchant_key TEXT,
    merchant_name TEXT,
    category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
    category_source TEXT NOT NULL DEFAULT 'none',  -- user|rule|merchant|mcc|keyword|bank|heuristic|none
    kind TEXT NOT NULL DEFAULT 'normal',        -- normal|transfer|settlement
    transfer_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    goal_id INTEGER REFERENCES goals(id) ON DELETE SET NULL,
    note TEXT,
    manual INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX ix_tx_date ON transactions(date);
CREATE INDEX ix_tx_account_date ON transactions(account_id, date);
CREATE INDEX ix_tx_merchant ON transactions(merchant_key);
CREATE INDEX ix_tx_category_date ON transactions(category_id, date);
CREATE INDEX ix_tx_import ON transactions(import_id);

CREATE TABLE transaction_tags (
    transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (transaction_id, tag_id)
);
CREATE INDEX ix_tt_tag ON transaction_tags(tag_id);

CREATE TABLE rules (
    id INTEGER PRIMARY KEY,
    merchant_key TEXT UNIQUE NOT NULL,
    category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
    tag_id INTEGER REFERENCES tags(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE goal_entries (
    id INTEGER PRIMARY KEY,
    goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    transaction_id INTEGER REFERENCES transactions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'manual',        -- auto|manual|adjust
    note TEXT
);
CREATE INDEX ix_goal_entries_goal ON goal_entries(goal_id);
CREATE INDEX ix_goal_entries_tx ON goal_entries(transaction_id);

CREATE TABLE account_values (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    value_cents INTEGER NOT NULL
);
CREATE INDEX ix_account_values ON account_values(account_id, date);

CREATE TABLE recurring_ignored (
    key TEXT PRIMARY KEY
);

CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
"""

# v2: remember whether an account's type and name were chosen automatically or by the user,
# so automatic re-typing ("checking" vs "savings") and renaming never override the user.
SCHEMA_V2 = """
ALTER TABLE accounts ADD COLUMN type_source TEXT NOT NULL DEFAULT 'auto';   -- auto|user
ALTER TABLE accounts ADD COLUMN name_source TEXT NOT NULL DEFAULT 'auto';   -- auto|user
"""

# v3: amount thresholds on rules ("below € X goes to another bakje") and an explanation of
# every automatic decision per transaction.
SCHEMA_V3 = """
ALTER TABLE rules ADD COLUMN below_cents INTEGER;
ALTER TABLE rules ADD COLUMN below_category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL;
ALTER TABLE transactions ADD COLUMN category_reason TEXT;
"""

# v4: holdings of investment accounts (DEGIRO import, manual trades) and daily prices.
# Quantities and per-unit prices are REAL (fractional units, 4+ decimals); money is cents.
SCHEMA_V4 = """
CREATE TABLE securities (
    isin TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    symbol TEXT,                                -- ticker from a portfolio export, if known
    currency TEXT,                              -- trading currency (EUR, USD, ...)
    exchange TEXT,                              -- DEGIRO exchange code (EAM, XET, ...)
    price_symbol TEXT,                          -- symbol at the price provider (auto or user)
    price_symbol_source TEXT                    -- auto|user|none
);

CREATE TABLE trades (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    import_id INTEGER REFERENCES imports(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    time TEXT,
    isin TEXT NOT NULL REFERENCES securities(isin),
    quantity REAL NOT NULL,                     -- + buy, - sell
    price REAL NOT NULL,                        -- per unit, in `currency`
    currency TEXT NOT NULL DEFAULT 'EUR',
    fx_rate REAL,                               -- units of `currency` per EUR (DEGIRO style)
    value_eur_cents INTEGER NOT NULL,           -- - for a buy, + for a sell (excl. fees)
    fees_cents INTEGER NOT NULL DEFAULT 0,      -- >= 0
    order_id TEXT,
    dedupe_key TEXT UNIQUE,
    manual INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX ix_trades_account ON trades(account_id, date);

CREATE TABLE cash_events (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    import_id INTEGER REFERENCES imports(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    isin TEXT,
    kind TEXT NOT NULL,                         -- dividend|dividend_tax|fee|deposit|withdrawal
    amount_cents INTEGER NOT NULL,              -- EUR, signed (+ received, - paid)
    currency TEXT NOT NULL DEFAULT 'EUR',
    amount_local REAL,
    description TEXT,
    dedupe_key TEXT UNIQUE
);
CREATE INDEX ix_cash_events_account ON cash_events(account_id, date);

CREATE TABLE prices (
    isin TEXT NOT NULL,
    date TEXT NOT NULL,
    source TEXT NOT NULL,                       -- yahoo|degiro_portfolio|etoro|trade
    close REAL NOT NULL,                        -- in `currency`
    currency TEXT NOT NULL,
    close_eur REAL NOT NULL,                    -- converted at that day's rate
    import_id INTEGER REFERENCES imports(id) ON DELETE CASCADE,
    PRIMARY KEY (isin, date, source)
);
"""

# v5: mortgage (hypotheek): loan parts, their yearly statements (jaaropgave) and home values.
SCHEMA_V5 = """
CREATE TABLE mortgage_parts (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE mortgage_years (
    part_id INTEGER NOT NULL REFERENCES mortgage_parts(id) ON DELETE CASCADE,
    year INTEGER NOT NULL,
    debt_end_cents INTEGER NOT NULL,            -- schuld op 31 december
    interest_cents INTEGER NOT NULL DEFAULT 0,  -- rente betaald dat jaar
    repaid_cents INTEGER NOT NULL DEFAULT 0,    -- afgelost dat jaar
    PRIMARY KEY (part_id, year)
);

CREATE TABLE home_values (
    id INTEGER PRIMARY KEY,
    date TEXT NOT NULL,
    value_cents INTEGER NOT NULL
);
"""

# v6: other assets and liabilities (SPEC 7.3): pension, debt (studieschuld, lening) and other
# possessions, each with dated value entries.
SCHEMA_V6 = """
CREATE TABLE assets (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,                         -- pension|debt|other|possession (v10)
    name TEXT NOT NULL,
    debt_kind TEXT,                             -- debt: studieschuld|lening|overig
    include INTEGER NOT NULL,                   -- counted in net worth
    merchant_key TEXT,                          -- debt: linked payment (split like the mortgage)
    sort INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE asset_entries (
    id INTEGER PRIMARY KEY,
    asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    value_cents INTEGER NOT NULL,               -- pension: opgebouwd; debt: restschuld; other: waarde
    interest_cents INTEGER,                     -- debt: rente over het jaar tot `date` (optional)
    repaid_cents INTEGER,                       -- debt: afgelost in dat jaar (optional)
    note TEXT
);
CREATE INDEX ix_asset_entries ON asset_entries(asset_id, date);
"""

# v7: a loan part that started during the year: restant op 1 januari is 0 and the amount at
# the start (hoofdsom) is kept, so the form shows what the statement says.
SCHEMA_V7 = """
ALTER TABLE mortgage_years ADD COLUMN principal_cents INTEGER;   -- hoofdsom, only for a new loan
"""

# v8: a savings account can be fixed (vast: deposit/term account, not freely withdrawable). It
# counts in net worth but not in vrij vermogen, Nog te besteden or the buffer.
SCHEMA_V8 = """
ALTER TABLE accounts ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;
"""

# v9: a payment can count in another month than its date (a direct debit that came a day late:
# kinderopvang on the 1st instead of the 31st). book_date is the day the overviews use.
SCHEMA_V9 = """
ALTER TABLE transactions ADD COLUMN book_date TEXT;
"""

# v10: costs over time (services/spread.py). A payment can be spread over months (uitsmeren),
# and a possession (bezitting, kind 'possession') counts its waardeverlies per month instead of
# the purchase: price, purchase day, life, expected resale value, bakje, and a sale.
SCHEMA_V10 = """
ALTER TABLE transactions ADD COLUMN spread_months INTEGER;      -- NULL = counts at once
ALTER TABLE assets ADD COLUMN tx_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL;
ALTER TABLE assets ADD COLUMN price_cents INTEGER;               -- possession: aankoopprijs
ALTER TABLE assets ADD COLUMN start_date TEXT;                   -- possession: aankoopdatum
ALTER TABLE assets ADD COLUMN life_months INTEGER;               -- possession: gebruiksduur
ALTER TABLE assets ADD COLUMN residual_cents INTEGER;            -- possession: verwachte verkoopprijs
ALTER TABLE assets ADD COLUMN category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL;
ALTER TABLE assets ADD COLUMN emoji TEXT;
ALTER TABLE assets ADD COLUMN sale_tx_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL;
ALTER TABLE assets ADD COLUMN sale_date TEXT;                    -- sale without a payment (inruil)
ALTER TABLE assets ADD COLUMN sale_cents INTEGER;
"""

# Forward-only. Append new migrations; never edit an old one.
# v11: how a possession loses value: 'linear' (equal parts) or 'front' (faster at first, like a
# car: sum-of-the-years'-digits). NULL = linear.
SCHEMA_V11 = """
ALTER TABLE assets ADD COLUMN curve TEXT;
"""

# v12: extra (one-off, boetevrij) aflossing within repaid_cents, so the share of a regular
# payment that is aflossing is not inflated by it. NULL = none.
SCHEMA_V12 = """
ALTER TABLE mortgage_years ADD COLUMN extra_repaid_cents INTEGER;
"""

# v13: subscriptions entered by hand (paid by credit card or from a private account). Shown in
# Vaste lasten and the subscriptions total, never in the budget figures (already paid from
# pocket money, or already in the credit-card file).
SCHEMA_V13 = """
CREATE TABLE manual_subscriptions (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,              -- positive: what it costs each time
    frequency TEXT NOT NULL,                    -- weekly | 4-weekly | monthly | yearly
    start_date TEXT NOT NULL,                   -- a payment day (anchor for the next dates)
    end_date TEXT,                              -- stopped (opgezegd) on this day
    category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
    paid_from TEXT,                             -- "Creditcard", "Privérekening", own text
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
"""

# v14: a payment marked as subscription ("Markeer als abonnement"): Cents follows exactly the
# payments with this name, counter account, amount and cleaned description, whatever the rules
# say. A new price is never taken over without asking.
SCHEMA_V14 = """
CREATE TABLE recurring_pins (
    id INTEGER PRIMARY KEY,
    merchant_key TEXT NOT NULL,
    iban TEXT,                                  -- counter account, when the payment has one
    amount_cents INTEGER NOT NULL,              -- signed, exact
    earlier_amounts TEXT NOT NULL DEFAULT '',   -- prices taken over before ("-1199,-1299")
    desc_key TEXT NOT NULL DEFAULT '',          -- description without dates, months, numbers
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
"""

# v15: potjes advise what they should hold. `kind`: pass (doorgeefpotje: in every month, spent in
# the month), season (a yearly pot with a spending pattern), goal (target amount and date) or
# buffer (fixed amount). An optional bakje to learn the pattern from, the monthly deposit when set
# by hand, the start of a goal, and the real balance typed over from the bank app with its date.
# Existing potjes: goal when they have a date, buffer by name, season when yearly, else goal.
SCHEMA_V15 = """
ALTER TABLE goals ADD COLUMN kind TEXT NOT NULL DEFAULT 'goal';
ALTER TABLE goals ADD COLUMN category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL;
ALTER TABLE goals ADD COLUMN monthly_cents INTEGER;
ALTER TABLE goals ADD COLUMN start_date TEXT;
ALTER TABLE goals ADD COLUMN real_cents INTEGER;
ALTER TABLE goals ADD COLUMN real_date TEXT;
UPDATE goals SET kind = CASE
    WHEN target_date IS NOT NULL THEN 'goal'
    WHEN lower(name) LIKE '%buffer%' THEN 'buffer'
    WHEN repeat = 'yearly' THEN 'season'
    ELSE 'goal' END;
"""

# v16: mortgage details per part for the projection (services/mortgage_plan.py): repayment form
# (annuity, linear, interest_only), the current nominal rate in percent, the end of the fixed-rate
# period, start and end date and the amount borrowed. A home value gets a kind: woz (date =
# peildatum), taxatie, koop (purchase price) or NULL (unknown, older entries).
SCHEMA_V16 = """
ALTER TABLE mortgage_parts ADD COLUMN kind TEXT NOT NULL DEFAULT 'annuity';
ALTER TABLE mortgage_parts ADD COLUMN rate REAL;
ALTER TABLE mortgage_parts ADD COLUMN fixed_until TEXT;
ALTER TABLE mortgage_parts ADD COLUMN start_date TEXT;
ALTER TABLE mortgage_parts ADD COLUMN end_date TEXT;
ALTER TABLE mortgage_parts ADD COLUMN amount_cents INTEGER;
ALTER TABLE home_values ADD COLUMN kind TEXT;
"""

# 1.13: per loan part whether its interest is deductible (box 1). NULL = the default: not for an
# aflossingsvrij part (after 2013 only under transitional law), yes for the others.
SCHEMA_V17 = """
ALTER TABLE mortgage_parts ADD COLUMN deductible INTEGER;
"""

# 1.13.6: a possession bought in more than one payment (aanbetaling + rest): the payments after
# the first (`assets.tx_id`). None of them counts as spending.
SCHEMA_V18 = """
CREATE TABLE asset_payments (
    asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    tx_id INTEGER NOT NULL UNIQUE REFERENCES transactions(id) ON DELETE CASCADE
);
CREATE INDEX asset_payments_asset ON asset_payments(asset_id);
"""

# v19: an investment account can claim the payments in bakje Beleggen that have no known target
# (a broker's bank under another account number) as its deposits (1.15.1)
SCHEMA_V19 = """
ALTER TABLE accounts ADD COLUMN beleggen_link INTEGER NOT NULL DEFAULT 0;
"""

# v20: Beoordelen (1.16.2): answered questions (a confirmed fixed cost, a seen price change, a
# transfer to savings that stays where it is), so they are not asked again
SCHEMA_V20 = """
CREATE TABLE reviewed (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,                         -- own|recurring|price
    created_at TEXT NOT NULL
);
"""

# v21 (1.17): a subscription entered by hand can be paid with a credit card (`card_account_id`):
# on every due day Cents adds the card purchase itself (`transactions.manual_sub_id`), so that
# part of the card's settlement is explained (services/manual_subs.py). `checklist_absent`:
# common fixed costs the household said it does not have (checklist in Vaste lasten).
SCHEMA_V21 = """
ALTER TABLE manual_subscriptions ADD COLUMN card_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL;
ALTER TABLE transactions ADD COLUMN manual_sub_id INTEGER REFERENCES manual_subscriptions(id) ON DELETE CASCADE;
CREATE INDEX transactions_manual_sub ON transactions(manual_sub_id);
CREATE TABLE checklist_absent (
    key TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
);
"""

# v22 (1.18): the role of a savings account (`role`): 'pots' holds the potjes (the default),
# 'fixed' is a deposito or other fixed account (own money: Vermogen and Gespaard, no potjes; the
# old `locked` flag, kept in step), 'other' is money held for someone else (a child's account: not
# in Gespaard, buffer or potjes; in Vermogen only with `in_networth`). A potje can sit on one
# savings account (`goals.account_id`, NULL = the savings in general).
SCHEMA_V22 = """
ALTER TABLE accounts ADD COLUMN role TEXT NOT NULL DEFAULT 'pots';
UPDATE accounts SET role = 'fixed' WHERE locked = 1;
ALTER TABLE accounts ADD COLUMN in_networth INTEGER NOT NULL DEFAULT 1;
ALTER TABLE goals ADD COLUMN account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL;
"""

# Own rules (1.19, SPEC 13): the user's own "if ... then bakje" rules, above learned rules.
# match_kind merchant (pattern = merchant_key), description (lowercase text the payment's
# name or description contains) or iban (counterparty account number, no spaces). since_date:
# only payments from that day on ("alleen vanaf nu"); NULL = also existing payments.
# added_tags: JSON list of transaction ids that got the rule's tag when it was made (undo).
SCHEMA_V23 = """
CREATE TABLE own_rules (
    id INTEGER PRIMARY KEY,
    match_kind TEXT NOT NULL CHECK (match_kind IN ('merchant', 'description', 'iban')),
    pattern TEXT NOT NULL,
    label TEXT,
    category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    below_cents INTEGER,
    below_category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
    tag_id INTEGER REFERENCES tags(id) ON DELETE SET NULL,
    since_date TEXT,
    added_tags TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (match_kind, pattern)
);
"""

# v24 (1.19.1): a subscription entered by hand keeps its price history (Netflix gets more expensive,
# or goes from one person to the family plan: still one subscription). One row per price, from
# the day it applies; manual_subscriptions.amount_cents stays the current price. Recognised
# fixed costs get a key without their first amount (merchant|direction|frequency), so a price
# change or a plan change keeps one item: stored answers move to the new key (_rekey_recurring).
SCHEMA_V24 = """
CREATE TABLE manual_sub_prices (
    id INTEGER PRIMARY KEY,
    sub_id INTEGER NOT NULL REFERENCES manual_subscriptions(id) ON DELETE CASCADE,
    from_date TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    UNIQUE (sub_id, from_date)
);
INSERT INTO manual_sub_prices (sub_id, from_date, amount_cents)
    SELECT id, start_date, amount_cents FROM manual_subscriptions;
"""

# v25 (1.24): a savings account is linked by its account number only (the user's decision of
# 2026-12-07). Rows linked to a savings account another way (keywords) are remembered in
# `unlinked_transfers` before everything is classified again (_relink_savings), so Beoordelen can
# show what is no longer linked; the keywords of savings accounts are cleared.
SCHEMA_V25 = """
CREATE TABLE unlinked_transfers (
    transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
);
INSERT INTO unlinked_transfers (transaction_id, account_id, created_at)
    SELECT t.id, t.transfer_account_id, datetime('now') FROM transactions t
    JOIN accounts a ON a.id = t.transfer_account_id
    WHERE a.type = 'savings'
      AND (a.iban IS NULL OR t.counterparty_iban IS NULL
           OR UPPER(REPLACE(t.counterparty_iban, ' ', '')) != UPPER(REPLACE(a.iban, ' ', '')));
UPDATE accounts SET match = '[]' WHERE type = 'savings';
"""

# v26 (1.27, the user's choices of 2026-12-07):
# - `transactions.once`: a large one-off (an extra aflossing, a car, a bonus onto the savings
#   account) that must not move averages: NULL = not asked, 1 = Eenmalig, 0 = Gewoon. It still
#   counts in its own month.
# - `categories.saving_kind`: a saving bakje of one's own counts as Gespaard or Belegd
#   ('saved' | 'invested', NULL = saved).
# - the account number leads: a checking row linked to an own savings account is saving, also
#   when a spending bakje was chosen by hand (_savings_lead classifies again).
SCHEMA_V26 = """
ALTER TABLE transactions ADD COLUMN once INTEGER;
ALTER TABLE categories ADD COLUMN saving_kind TEXT;
"""

# v27 (1.28): a fixed cost linked to a post of the checklist by hand (the user's wish of
# 2026-12-07: the waterschap collected by "BSOB"). By the counterparty, not one payment: the
# merchant and/or the account number, so the next payments count too. One counterparty belongs to
# one post.
SCHEMA_V27 = """
CREATE TABLE checklist_links (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL,
    merchant_key TEXT,
    iban TEXT,
    name TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX checklist_links_key ON checklist_links (key);
"""

MIGRATIONS: list[str] = [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8,
                         SCHEMA_V9, SCHEMA_V10, SCHEMA_V11, SCHEMA_V12, SCHEMA_V13, SCHEMA_V14,
                         SCHEMA_V15, SCHEMA_V16, SCHEMA_V17, SCHEMA_V18, SCHEMA_V19,
                         SCHEMA_V20, SCHEMA_V21, SCHEMA_V22, SCHEMA_V23, SCHEMA_V24, SCHEMA_V25,
                         SCHEMA_V26, SCHEMA_V27]
SCHEMA_VERSION = len(MIGRATIONS)

DEFAULT_SETTINGS: dict[str, Any] = {"month_start_day": 1, "household_name": ""}


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def connect(path: str | Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(path), check_same_thread=False, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 15000")
    return conn


def init_db(path: str | Path) -> None:
    """Create or migrate the database and seed builtin categories."""
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    conn = connect(path)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        migrate(conn)
        seed_categories(conn)
        conn.commit()
    finally:
        conn.close()


def migrate(conn: sqlite3.Connection) -> None:
    version = conn.execute("PRAGMA user_version").fetchone()[0]
    if version > SCHEMA_VERSION:
        raise RuntimeError(f"database schema {version} is newer than this app ({SCHEMA_VERSION})")
    for number in range(version, SCHEMA_VERSION):
        conn.executescript("BEGIN;" + MIGRATIONS[number] + f";PRAGMA user_version = {number + 1};COMMIT;")
        if number + 1 == 24:
            _rekey_recurring(conn)
        if number + 1 == 25:
            _relink_savings(conn)
        if number + 1 == 26:
            _savings_lead(conn)


def _relink_savings(conn: sqlite3.Connection) -> None:
    """Classify everything again with the account-number-only rule for savings accounts (a
    choice per payment stays), then keep only the remembered rows that really lost their link."""
    if conn.execute("SELECT 1 FROM transactions LIMIT 1").fetchone() is None:
        return
    from .classify import engine           # local import: the engine imports this module
    engine.classify_all(conn)
    conn.execute("""DELETE FROM unlinked_transfers WHERE transaction_id IN
                    (SELECT id FROM transactions WHERE transfer_account_id IS NOT NULL)""")
    set_setting(conn, "_state", uuid.uuid4().hex)      # derived data computed before is stale
    conn.commit()


def _savings_lead(conn: sqlite3.Connection) -> None:
    """Classify again: a transfer to an own savings account in a spending bakje becomes Sparen."""
    if conn.execute("SELECT 1 FROM transactions LIMIT 1").fetchone() is None:
        return
    from .classify import engine           # local import: the engine imports this module
    engine.classify_all(conn)
    set_setting(conn, "_state", uuid.uuid4().hex)
    conn.commit()


OLD_RECURRING_KEY = re.compile(r"(\|(?:out|in)\|(?:weekly|2-weekly|4-weekly|monthly|quarterly|half-year|yearly))\|\d+")


def rekey_recurring(text: str) -> str:
    """A key (or an id holding one) of a recognised fixed cost without the first amount (1.19.1)."""
    return OLD_RECURRING_KEY.sub(r"\1", text)


def _rekey_recurring(conn: sqlite3.Connection) -> None:
    """Move the stored answers (Geen vaste last, Beoordelen, dismissed insights) to the keys
    without an amount, so nothing is asked again."""
    for table in ("recurring_ignored", "reviewed"):
        for (key,) in conn.execute(f"SELECT key FROM {table}").fetchall():
            new = rekey_recurring(key)
            if new != key:
                conn.execute(f"UPDATE OR IGNORE {table} SET key = ? WHERE key = ?", (new, key))
                conn.execute(f"DELETE FROM {table} WHERE key = ?", (key,))
    raw = conn.execute("SELECT value FROM settings WHERE key = '_dismissed_insights'").fetchone()
    if raw and raw[0]:
        ids = json.loads(raw[0])
        if isinstance(ids, list):
            new = list(dict.fromkeys(rekey_recurring(i) if isinstance(i, str) else i for i in ids))
            conn.execute("UPDATE settings SET value = ? WHERE key = '_dismissed_insights'", (json.dumps(new),))
    conn.commit()


def seed_categories(conn: sqlite3.Connection) -> None:
    """Insert builtin categories that are missing (first start, or new ones in an update)."""
    builtin = json.loads((LIBRARY_DIR / "categories.json").read_text(encoding="utf-8"))
    existing = {r["key"] for r in rows(conn, "SELECT key FROM categories")}
    for index, cat in enumerate(builtin):
        if cat["key"] in existing:
            continue
        insert(conn, "categories", {
            "key": cat["key"], "name": cat["name"], "emoji": cat["emoji"], "color": cat["color"],
            "grp": cat["grp"], "sort": (index + 1) * 10, "hidden": 0, "builtin": 1,
        })
        if existing and cat["key"] == "betaalverzoeken":
            _move_payment_requests(conn)


def _move_payment_requests(conn: sqlite3.Connection) -> None:
    """1.5: the new bakje Betaalverzoeken. Tikkies the user sorted into Overig (or never sorted)
    move there once; their rules for Tikkie/Betaalverzoek that pointed to Overig go."""
    new = value(conn, "SELECT id FROM categories WHERE key = 'betaalverzoeken'")
    old = [r["id"] for r in rows(conn, "SELECT id FROM categories WHERE key IN ('overig', 'unsorted')")]
    if not new or not old:
        return
    marks = ",".join("?" for _ in old)
    conn.execute(
        f"UPDATE transactions SET category_id = ?, category_source = 'heuristic', "
        f"category_reason = 'heuristic:payment_request' WHERE category_id IN ({marks}) AND ("
        f"merchant_key LIKE 'via:%' OR raw_description LIKE '%tikkie%' "
        f"OR raw_description LIKE '%betaalverzoek%' OR counterparty_name LIKE '%tikkie%')",
        (new, *old))
    conn.execute(f"UPDATE rules SET category_id = NULL WHERE merchant_key LIKE 'via:%' AND category_id IN ({marks})",
                 tuple(old))


# ---------------------------------------------------------------- query helpers

def rows(conn: sqlite3.Connection, sql: str, params: Iterable[Any] = ()) -> list[dict]:
    return [dict(r) for r in conn.execute(sql, tuple(params)).fetchall()]


def row(conn: sqlite3.Connection, sql: str, params: Iterable[Any] = ()) -> dict | None:
    r = conn.execute(sql, tuple(params)).fetchone()
    return dict(r) if r is not None else None


def value(conn: sqlite3.Connection, sql: str, params: Iterable[Any] = ()) -> Any:
    r = conn.execute(sql, tuple(params)).fetchone()
    return r[0] if r is not None else None


def insert(conn: sqlite3.Connection, table: str, data: dict[str, Any]) -> int:
    cols = ", ".join(data)
    marks = ", ".join("?" for _ in data)
    cur = conn.execute(f"INSERT INTO {table} ({cols}) VALUES ({marks})", tuple(data.values()))
    return int(cur.lastrowid)


def update(conn: sqlite3.Connection, table: str, id_: int, data: dict[str, Any]) -> int:
    if not data:
        return 0
    sets = ", ".join(f"{c} = ?" for c in data)
    cur = conn.execute(f"UPDATE {table} SET {sets} WHERE id = ?", (*data.values(), id_))
    return cur.rowcount


def placeholders(items: Iterable[Any]) -> str:
    return ", ".join("?" for _ in items)


# ---------------------------------------------------------------- settings

def get_setting(conn: sqlite3.Connection, key: str, default: Any = None) -> Any:
    raw = value(conn, "SELECT value FROM settings WHERE key = ?", (key,))
    if raw is None:
        return DEFAULT_SETTINGS.get(key, default)
    return json.loads(raw)


def set_setting(conn: sqlite3.Connection, key: str, val: Any) -> None:
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, json.dumps(val, ensure_ascii=False)),
    )


def public_settings(conn: sqlite3.Connection) -> dict[str, Any]:
    """Settings visible to the UI. Keys starting with '_' (password hash etc.) stay private."""
    from .services import assumptions          # local import: assumptions uses db
    out = dict(DEFAULT_SETTINGS)
    out["dismissed_suggestions"] = []
    for r in rows(conn, "SELECT key, value FROM settings WHERE key NOT LIKE '\\_%' ESCAPE '\\'"):
        out[r["key"]] = json.loads(r["value"])
    out["assumptions"] = assumptions.get(conn)
    return out


# ---------------------------------------------------------------- categories

def category_ids(conn: sqlite3.Connection) -> dict[str, int]:
    """category key -> id"""
    return {r["key"]: r["id"] for r in rows(conn, "SELECT id, key FROM categories")}


def category_groups(conn: sqlite3.Connection) -> dict[int, str]:
    """category id -> grp (income|fixed|daily|saving|internal)"""
    return {r["id"]: r["grp"] for r in rows(conn, "SELECT id, grp FROM categories")}


def unsorted_id(conn: sqlite3.Connection) -> int:
    return int(value(conn, "SELECT id FROM categories WHERE key = 'unsorted'"))
