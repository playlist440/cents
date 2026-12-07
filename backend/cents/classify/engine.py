"""The classification engine (SPEC 6). First hit wins:

user > own account number > own rule (iban > description > merchant) > learned rule > transfer > interest > strong merchant > mcc > keyword > weak merchant > bank >
heuristic > unsorted

`kind` (normal/transfer/settlement) and `transfer_account_id` are facts about own accounts and
are always recomputed (except for manual transactions); the category order above decides only
the category.
"""

from __future__ import annotations

import copy
import re
import sqlite3
import statistics
from dataclasses import dataclass, field
from datetime import date, timedelta

from .. import db
from ..services import assumptions as assumptions_service
from ..services import transfers
from .library import Library, get_library

EARLY_PAY_DAYS = 3       # as ledger.EARLY_DAYS: a salary paid early because of a weekend
SALARY_RE = re.compile(r"\b(salaris|loon|salary|loonbetaling|netto loon|vakantiegeld)\b", re.I)


@dataclass
class Context:
    lib: Library
    accounts: list[dict]
    cat_ids: dict[str, int]
    rules: dict[str, dict] = field(default_factory=dict)
    own_rules: list[dict] = field(default_factory=list)
    assumptions: dict = field(default_factory=lambda: copy.deepcopy(assumptions_service.DEFAULTS))
    cat_grp: dict[int, str] = field(default_factory=dict)

    @classmethod
    def load(cls, conn: sqlite3.Connection, lib: Library | None = None) -> "Context":
        rules = {r["merchant_key"]: r for r in db.rows(conn, "SELECT * FROM rules")}
        return cls(lib=lib or get_library(), accounts=transfers.load_accounts(conn),
                   cat_ids=db.category_ids(conn), rules=rules,
                   own_rules=sort_own_rules(db.rows(conn, "SELECT * FROM own_rules")),
                   assumptions=assumptions_service.get(conn), cat_grp=db.category_groups(conn))

    def own_rule_for(self, tx: dict) -> dict | None:
        return next((r for r in self.own_rules if own_rule_matches(r, tx)), None)

    def own_ibans(self) -> set[str]:
        return {a["iban"] for a in self.accounts if a["iban"]}


@dataclass
class Result:
    category_id: int | None
    category_source: str
    kind: str = "normal"
    transfer_account_id: int | None = None
    reason: str = "none"          # short machine string, see reason_label()


OWN_KIND_ORDER = {"iban": 0, "description": 1, "merchant": 2}


def sort_own_rules(rules: list[dict]) -> list[dict]:
    """Own rules in the order they are tried: account number, then text, then merchant; a
    longer text before a shorter one ("albert heijn to go" before "albert heijn"), else newest."""
    return sorted(rules, key=lambda r: (OWN_KIND_ORDER.get(r["match_kind"], 9), -len(r["pattern"]), -r["id"]))


def norm_iban(text: str | None) -> str:
    return re.sub(r"\s+", "", text or "").upper()


def own_rule_text(tx: dict) -> str:
    return " ".join(tx.get(k) or "" for k in ("merchant_name", "counterparty_name", "description",
                                              "raw_description")).lower()


def own_rule_matches(rule: dict, tx: dict, ignore_since: bool = False) -> bool:
    if not ignore_since and rule.get("since_date") and (tx.get("date") or "") < rule["since_date"]:
        return False
    kind, pattern = rule["match_kind"], rule["pattern"]
    if kind == "iban":
        return bool(pattern) and norm_iban(tx.get("counterparty_iban")) == pattern
    if kind == "description":
        return bool(pattern) and pattern in own_rule_text(tx)
    return (tx.get("merchant_key") or "") == pattern


PRIVATE_PREFIXES = ("p:", "via:")
UNATTENDED_FUEL_MCC = "5542"      # automated pumps: always fuel, never split by amount


def is_person(tx: dict) -> bool:
    """Private counterparties (p:) and payment-request intermediaries without a named person
    (via:, e.g. Tikkie) are only sorted by the user."""
    return (tx.get("merchant_key") or "").startswith(PRIVATE_PREFIXES)


PAYMENT_REQUEST_RE = re.compile(r"\b(tikkie|betaalverzoek)\b", re.I)


def is_payment_request(tx: dict) -> bool:
    return (tx.get("merchant_key") or "").startswith("via:") or any(
        PAYMENT_REQUEST_RE.search(tx.get(k) or "") for k in ("counterparty_name", "raw_description"))


def _small(entry: dict | None, tx: dict, ctx: Context) -> str | None:
    """The small-amount bakje of a library entry when the split applies, else None.
    abs(amount) < below_cents (equal is the main bakje); a refund follows the same split."""
    small = (entry or {}).get("small")
    setting = ctx.assumptions.get("small_amount_at_fuel", {})
    if not small or not setting.get("enabled", True) or str(tx.get("mcc") or "") == UNATTENDED_FUEL_MCC:
        return None
    below = setting.get("below_cents") or small.get("below_cents")
    return small.get("category") if abs(tx.get("amount_cents") or 0) < below else None


def _merchant_entry(tx: dict, lib: Library, weak: bool) -> dict | None:
    amount, method = tx.get("amount_cents"), tx.get("method")
    entry = lib.brand(tx.get("merchant_key"), amount, method, weak=weak)
    if entry:
        return entry
    texts = [tx.get("merchant_name"), tx.get("counterparty_name")]
    if method in ("ideal", "debit"):
        texts.append(tx.get("description"))
    for text in texts:
        entry = lib.match_merchant(text, amount, method, weak=weak) if text else None
        if entry:
            return entry
    return None


def _merchant_category(tx: dict, lib: Library, weak: bool) -> str | None:
    entry = _merchant_entry(tx, lib, weak)
    return entry.get("category") if entry else None


HEURISTIC_REASONS = {"contant": "atm", "overig": "fee", "inkomen-overig": "interest", "salaris": "salary"}


def _heuristic(tx: dict) -> str | None:
    method = tx.get("method")
    amount = tx.get("amount_cents") or 0
    if method == "atm":
        return "contant"
    if method == "fee":
        return "overig"
    if method == "interest":
        return "inkomen-overig" if amount > 0 else "overig"
    text = f"{tx.get('description') or ''} {tx.get('counterparty_name') or ''}"
    if amount > 0 and not is_person(tx) and SALARY_RE.search(text):
        return "salaris"
    return None


def _heuristic_reason(tx: dict, key: str) -> str:
    method = tx.get("method")
    if method in ("atm", "fee", "interest"):
        return f"heuristic:{method}"
    return f"heuristic:{HEURISTIC_REASONS.get(key, 'other')}"


def classify(tx: dict, ctx: Context) -> Result:
    """Decide category, kind and transfer account for one transaction (a dict of columns)."""
    kind, transfer_account_id, transfer_category = "normal", None, None
    if not tx.get("manual"):
        target = transfers.find_transfer_account(tx, ctx.accounts)
        if target is not None:
            kind, transfer_category = transfers.transfer_result(tx, target, ctx.accounts)
            transfer_account_id = target["id"]

    def done(key: str | None, source: str, reason: str) -> Result | None:
        cid = ctx.cat_ids.get(key) if key else None
        if cid is None:
            return None
        return Result(cid, source, kind, transfer_account_id, reason)

    # The account number leads (1.27, the user's choice 2026-12-07): money to or from an own savings
    # or deposito account is saving, never spending or income, also when a bakje was chosen by
    # hand (it would count twice: as spending and as Gespaard). A saving bakje of one's own stays.
    if transfer_category == "sparen":
        if tx.get("category_source") == "user" and ctx.cat_grp.get(tx.get("category_id")) == "saving":
            return Result(tx["category_id"], "user", kind, transfer_account_id, "user")
        result = done("sparen", "heuristic", "transfer")
        if result:
            return result

    if tx.get("category_source") == "user" and tx.get("category_id"):
        return Result(tx["category_id"], "user", kind, transfer_account_id, "user")

    # A payment to the account number of one of your own accounts is a transfer to that account,
    # whatever a rule for the name says: your pocket-money account and DEGIRO can share one name
    # ("p:<jullie naam>"), only the account number tells them apart.
    if transfer_category and tx.get("counterparty_iban") and transfer_account_id and any(
            a["id"] == transfer_account_id and norm_iban(a["iban"]) == norm_iban(tx["counterparty_iban"])
            for a in ctx.accounts):
        result = done(transfer_category, "heuristic", "transfer")
        if result:
            return result

    amount = tx.get("amount_cents") or 0
    # an own rule or a learned one is about shops and people: a transfer between own accounts
    # or a credit-card settlement stays what it is (it would count twice, H4 1.19.1)
    own = ctx.own_rule_for(tx) if ctx.own_rules and kind == "normal" else None
    if own:
        below, below_cat = own.get("below_cents"), own.get("below_category_id")
        if below and below_cat and abs(amount) < below:
            return Result(below_cat, "rule", kind, transfer_account_id, f"own:{own['id']}:below")
        return Result(own["category_id"], "rule", kind, transfer_account_id, f"own:{own['id']}")

    rule = ctx.rules.get(tx.get("merchant_key") or "") if kind == "normal" else None
    if rule:
        below, below_cat = rule.get("below_cents"), rule.get("below_category_id")
        if below and below_cat and abs(amount) < below:
            return Result(below_cat, "rule", kind, transfer_account_id, "rule:below")
        if rule.get("category_id"):
            return Result(rule["category_id"], "rule", kind, transfer_account_id, "rule")

    if transfer_category:
        # own-account transfers carry source "heuristic" (SPEC has no separate source)
        result = done(transfer_category, "heuristic", "transfer")
        if result:
            return result

    # Interest is a fact from the bank code, stronger than any name or bank label (ASN labels
    # savings interest "Sparen", which would otherwise land in bakje sparen).
    if tx.get("method") == "interest":
        result = done(_heuristic(tx), "heuristic", "heuristic:interest")
        if result:
            return result

    # Tikkie and bank payment requests (paid or received): their own bakje, also when the
    # requester is a named person
    if is_payment_request(tx):
        result = done("betaalverzoeken", "heuristic", "heuristic:payment_request")
        if result:
            return result

    if not is_person(tx):
        lib = ctx.lib
        for weak in (False, None):
            if weak is None:            # mcc and keyword come between strong and weak brands
                mcc = lib.mcc_entry(tx.get("mcc"))
                if mcc and mcc.get("category"):
                    small = _small(mcc, tx, ctx)
                    code = str(tx.get("mcc"))
                    result = done(small, "mcc", f"mcc:{code}:small") if small else \
                        done(mcc["category"], "mcc", f"mcc:{code}")
                    if result:
                        return result
                found = lib.match_keyword_full(
                    f"{tx.get('merchant_name') or ''} {tx.get('description') or ''}", amount,
                    tx.get("method"))
                if found:
                    result = done(found[0], "keyword", f"keyword:{found[1]}")
                    if result:
                        return result
                weak = True
            entry = _merchant_entry(tx, lib, weak)
            if entry:
                small = _small(entry, tx, ctx)
                key = entry.get("key") or "?"
                result = done(small, "merchant", f"merchant:{key}:small") if small else \
                    done(entry.get("category"), "merchant", f"merchant:{key}")
                if result:
                    return result
        bank = lib.bank_category(tx.get("bank_category"), amount)
        result = done(bank, "bank", f"bank:{tx.get('bank_category')}")
        if result:
            return result
        heuristic = _heuristic(tx)
        result = done(heuristic, "heuristic", _heuristic_reason(tx, heuristic or ""))
        if result:
            return result

    return Result(ctx.cat_ids.get("unsorted"), "none", kind, transfer_account_id, "none")


# ---------------------------------------------------------------- persistence

def classify_all(conn: sqlite3.Connection, lib: Library | None = None,
                 ids: list[int] | None = None, ctx: Context | None = None) -> int:
    """Run the engine over transactions (all, or `ids`) and store changes. Returns the number
    of transactions whose category, kind or transfer account changed."""
    ctx = ctx or Context.load(conn, lib)
    if ids is not None and not ids:
        return 0
    changed = 0
    now = db.now_iso()
    for chunk in _chunks(conn, ids):          # bounded memory, also for 100k+ transactions
        for tx in chunk:
            res = classify(tx, ctx)
            updates: dict = {}
            if res.category_id != tx["category_id"]:
                updates["category_id"] = res.category_id
            if res.category_source != tx["category_source"]:
                updates["category_source"] = res.category_source
            if res.reason != tx.get("category_reason"):
                updates["category_reason"] = res.reason
            if res.kind != tx["kind"]:
                updates["kind"] = res.kind
            if res.transfer_account_id != tx["transfer_account_id"]:
                updates["transfer_account_id"] = res.transfer_account_id
            if res.transfer_account_id and tx["method"] in (None, "transfer", "other"):
                updates["method"] = "internal"
            if updates:
                updates["updated_at"] = now
                db.update(conn, "transactions", tx["id"], updates)
                changed += 1
            rule = ctx.rules.get(tx["merchant_key"] or "")
            if rule and rule.get("tag_id"):
                conn.execute("INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)",
                             (tx["id"], rule["tag_id"]))
            own = ctx.own_rule_for(tx) if ctx.own_rules else None
            if own and own.get("tag_id") and tx.get("category_source") != "user":
                conn.execute("INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)",
                             (tx["id"], own["tag_id"]))
    changed += detect_salary(conn, ctx)
    return changed


CHUNK = 2000


def _chunks(conn: sqlite3.Connection, ids: list[int] | None):
    """Transactions in id order, CHUNK rows at a time (all, or only `ids`)."""
    if ids is not None:
        ordered = sorted(set(ids))
        for start in range(0, len(ordered), CHUNK):
            part = ordered[start:start + CHUNK]
            yield db.rows(conn, f"SELECT * FROM transactions WHERE id IN ({db.placeholders(part)})", part)
        return
    last = 0
    while True:
        rows = db.rows(conn, "SELECT * FROM transactions WHERE id > ? ORDER BY id LIMIT ?", (last, CHUNK))
        if not rows:
            return
        yield rows
        last = rows[-1]["id"]


def detect_salary(conn: sqlite3.Connection, ctx: Context) -> int:
    """The largest stable monthly credit from a company that is still unsorted -> salaris.
    Only when nothing is in `salaris` yet."""
    salary_id, unsorted = ctx.cat_ids.get("salaris"), ctx.cat_ids.get("unsorted")
    if not salary_id or not unsorted:
        return 0
    if db.value(conn, "SELECT 1 FROM transactions WHERE category_id = ? LIMIT 1", (salary_id,)):
        return 0
    rows = db.rows(conn, """
        SELECT t.id, t.merchant_key, t.date, t.amount_cents FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        WHERE t.category_id = ? AND t.category_source = 'none' AND t.amount_cents > 0
          AND t.kind = 'normal' AND t.manual = 0 AND a.type = 'checking'
          AND t.merchant_key NOT LIKE 'p:%' AND t.method IN ('transfer', 'other')
    """, (unsorted,))
    groups: dict[str, list[dict]] = {}
    for r in rows:
        groups.setdefault(r["merchant_key"], []).append(r)
    best_key, best_amount = None, 0
    for key, items in groups.items():
        # a salary on the 1st is paid early before a weekend (Friday 31 October for Saturday
        # 1 November): counted a few days ahead it still is one payment per month
        months = max(({r["date"][:7] for r in items},
                      {(date.fromisoformat(r["date"]) + timedelta(days=EARLY_PAY_DAYS)).isoformat()[:7]
                       for r in items}), key=len)
        amounts = [r["amount_cents"] for r in items]
        if len(months) < 3 or len(items) > len(months) + 1:
            continue
        median = statistics.median(amounts)
        if median < 50000 or max(amounts) > median * 1.3 or min(amounts) < median * 0.7:
            continue
        if median > best_amount:
            best_key, best_amount = key, median
    if not best_key:
        return 0
    ids = [r["id"] for r in groups[best_key]]
    conn.execute(f"UPDATE transactions SET category_id = ?, category_source = 'heuristic', "
                 f"category_reason = 'heuristic:salary', updated_at = ? WHERE id IN ({db.placeholders(ids)})", (salary_id, db.now_iso(), *ids))
    return len(ids)


def classify_merchant(conn: sqlite3.Connection, merchant_key: str, lib: Library | None = None) -> int:
    ids = [r["id"] for r in db.rows(conn, "SELECT id FROM transactions WHERE merchant_key = ?",
                                    (merchant_key,))]
    return classify_all(conn, lib, ids)
