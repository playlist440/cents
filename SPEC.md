# Cents — specification

Cents is a self-hosted household-finance web app for one Dutch family. It replaces Firefly III,
which the owner found far too complex. The single reason Cents exists is a beautiful, effortless,
self-explanatory UI in Apple style. Dutch UI, English code.

This document is the contract between all builders. If something is ambiguous, choose the option
that is simplest for the family using the app, and note the choice in `docs/DECISIONS.md`.

## 1. Product principles

1. **Self-evident.** No onboarding, no manuals, almost no explanatory text. If a screen needs a
   paragraph of explanation, the design is wrong.
2. **Sort merchants, not transactions.** One decision ("Jumbo is Boodschappen") covers every past
   and future transaction of that merchant. The app learns from every correction.
3. **Zero configuration.** Import a file and everything works: accounts appear, categories are
   filled, fixed costs and savings are recognised. Settings are optional.
4. **One household.** One shared password, no user management.
5. **Private.** All data stays in one SQLite file on the owner's server. No external requests at
   runtime: no CDN, no fonts, no analytics, no telemetry. Everything is vendored.
6. **Dutch, plain words.** "bakje", "vaste lasten", "nog te besteden", "over". No finance jargon.

## 2. Architecture

- One Docker container. Python 3.12, FastAPI + uvicorn, stdlib `sqlite3` (WAL mode), no ORM.
- Frontend: static files served by FastAPI. **No build step**: ES modules, Preact + htm +
  @preact/signals (vendored in `frontend/js/vendor/`), hand-written CSS, custom SVG charts.
- Data dir: env `CENTS_DATA_DIR` (default `/data`), contains `cents.db`. Session secret and
  password hash live in the DB. **No required environment variables.**
- Port 8000 inside the container.
- Money is always integer **cents**, signed: negative = money out ("af"), positive = in ("bij").
- Dates are ISO `YYYY-MM-DD` strings. Timezone Europe/Amsterdam for "today".

```
cents-app/
  backend/cents/            python package
    main.py                 app factory, static mount, security headers
    config.py  db.py  auth.py  schemas.py
    importers/              asn_csv.py  camt053.py  detect.py  normalize.py
    classify/               engine.py  library.py
    data/                   categories.json  mcc.json  merchants.json  keywords.json
                            asn_categories.json  bank_codes.json
    services/               periods.py transfers.py summary.py recurring.py insights.py
                            goals.py networth.py
    api/                    one router module per resource
  frontend/                 index.html  manifest.webmanifest  icons/  css/  js/
  tests/                    pytest, synthetic fixtures only
  tools/make_demo_data.py   generates a synthetic household (ASN CSV + CAMT files)
  Dockerfile  docker-compose.yml  requirements.txt  .github/workflows/build.yml
```

Local development (no Docker and no Node on the dev machine; never create a venv inside the
project folder because it is cloud-synced):

```
CENTS_DATA_DIR=~/.cache/cents-dev uv run --python 3.12 --with-requirements requirements.txt \
  uvicorn cents.main:app --app-dir backend --port 8765
```

## 3. Privacy rules for builders (hard requirements)

- The parent folder contains the owner's real financial data. Never read anything outside
  `cents-app/` except the two sample files in `../Voorbeelden/` (format reference only).
- Never copy real names, IBANs, amounts or descriptions into code, tests, fixtures, docs or
  commit messages. All fixtures are synthetic (`tools/make_demo_data.py`).
- Nothing in `cents-app/` may contain personal data: this folder becomes a GitHub repository.

## 4. Data model (SQLite)

```sql
settings(key TEXT PRIMARY KEY, value TEXT)            -- JSON values
accounts(id INTEGER PK, iban TEXT UNIQUE NULL, name TEXT, type TEXT,   -- checking|savings|credit|investment
         match TEXT,            -- JSON list of lowercase keywords identifying transfers to this account
         manual_balance_cents INTEGER NULL, manual_balance_date TEXT NULL,
         hidden INTEGER DEFAULT 0, sort INTEGER, created_at TEXT)
imports(id PK, filename, format, imported_at, account_id, n_new, n_duplicate, n_enriched,
        date_from, date_to)
transactions(id PK, account_id, import_id NULL, dedupe_key TEXT UNIQUE,
  date, value_date, amount_cents, balance_after_cents NULL, seq INTEGER,   -- seq = bank sequence number
  counterparty_name, counterparty_iban, description, raw_description,
  method,            -- card|ideal|debit|transfer|atm|internal|fee|interest|other
  pay_type, bank_code, iso_family, iso_subfamily, mcc, wallet, city,
  end_to_end_id, mandate_id, creditor_id, bank_category,
  merchant_key, merchant_name,
  category_id, category_source,    -- user|rule|merchant|mcc|keyword|bank|heuristic|none
  kind,              -- normal|transfer|settlement   (transfer = between own accounts)
  transfer_account_id NULL, goal_id NULL, note, manual INTEGER DEFAULT 0,
  created_at, updated_at)
categories(id PK, key TEXT UNIQUE, name, emoji, color, grp, sort, hidden INTEGER, builtin INTEGER)
tags(id PK, name TEXT UNIQUE, emoji, color, archived INTEGER, created_at)
transaction_tags(transaction_id, tag_id, PRIMARY KEY(transaction_id, tag_id))
rules(id PK, merchant_key TEXT UNIQUE, category_id NULL, tag_id NULL, created_at)  -- learned from the user
goals(id PK, name, emoji, color, target_cents, target_date NULL, repeat TEXT,      -- none|yearly
      code TEXT UNIQUE, keywords TEXT, archived INTEGER, sort, created_at)
goal_entries(id PK, goal_id, date, amount_cents, transaction_id NULL, kind, note)  -- auto|manual|adjust
account_values(id PK, account_id, date, value_cents)       -- manual valuations (investments)
recurring_ignored(key TEXT PRIMARY KEY)
sessions(token_hash TEXT PRIMARY KEY, created_at, expires_at)
```

Indexes on `transactions(date)`, `(account_id, date)`, `(merchant_key)`, `(category_id, date)`.
Schema versioning with `PRAGMA user_version` and forward-only migrations in `db.py`.

### 4.1 Categories ("bakjes")

Fixed keys; names, emoji and colours are editable by the user, the user may add and hide bakjes.
`grp` drives every calculation and is not editable for builtin categories.

| key | name | emoji | grp | color |
|---|---|---|---|---|
| salaris | Salaris | 💼 | income | green |
| toeslagen | Toeslagen & uitkeringen | 🏛️ | income | mint |
| inkomen-overig | Overig inkomen | 💶 | income | teal |
| wonen | Wonen | 🏠 | fixed | indigo |
| energie | Energie & water | ⚡ | fixed | yellow |
| verzekeringen | Verzekeringen | 🛡️ | fixed | blue |
| telecom | Internet, tv & bellen | 📶 | fixed | cyan |
| abonnementen | Abonnementen | 🔁 | fixed | purple |
| belastingen | Belastingen & gemeente | 🧾 | fixed | brown |
| opvang-school | Opvang & school | 🎒 | fixed | orange |
| leningen | Leningen | 🏦 | fixed | gray |
| boodschappen | Boodschappen | 🛒 | daily | green |
| uit-eten | Uit eten & bezorgen | 🍽️ | daily | orange |
| vervoer | Auto & vervoer | 🚗 | daily | blue |
| huis-tuin | Huis & tuin | 🛠️ | daily | brown |
| kleding | Kleding | 👕 | daily | pink |
| verzorging | Gezondheid & verzorging | 💊 | daily | red |
| kinderen | Kinderen | 🧸 | daily | yellow |
| vrije-tijd | Vrije tijd | 🎟️ | daily | purple |
| vakantie | Vakantie | ✈️ | daily | cyan |
| cadeaus | Cadeaus & goede doelen | 🎁 | daily | pink |
| huisdieren | Huisdieren | 🐾 | daily | mint |
| winkelen | Winkelen | 🛍️ | daily | indigo |
| contant | Contant | 💵 | daily | gray |
| overig | Overig | 📦 | daily | gray |
| sparen | Sparen | 🐷 | saving | teal |
| beleggen | Beleggen | 📈 | saving | indigo |
| intern | Eigen rekeningen | 🔄 | internal | gray |
| creditcard | Creditcard | 💳 | internal | gray |
| unsorted | Nog te sorteren | ❔ | daily | gray |

Rules:
- A positive amount in a `fixed`/`daily` category is a refund: it reduces that bakje's spending.
- `unsorted`: negative amounts count as daily spending, positive amounts as income.
- `internal` never counts as income or spending.
- `saving`: money out of a checking account = saved (positive saving), money back in = withdrawn.

### 4.2 Tags

Free labels, many per transaction (e.g. "Verbouwing badkamer", "Vakantie Italië"). Tags never
affect totals; they give a cross-section. A tag has a name, an emoji and a colour.

## 5. Import

Formats, auto-detected from content (not from the file extension):

**ASN CSV** (`asn_csv`). Comma separated, optional header row. With header: 20 columns
`Datum, Je rekening, Van / naar, Naam, Adres, Postcode, Woonplaats, Valuta saldo,
Saldo voor boeking, Valuta, Bedrag bij / af, Verwerkingsdatum, Valutadatum, Code, Type,
Volgnummer, Betalingskenmerk, Omschrijving, Afschriftnummer, Categorie`. Older exports have no
header and 19 columns (no `Categorie`); detect a header by checking whether field 1 parses as a
date. Dates `dd-mm-yyyy`, possibly unpadded (`5-3-2025`). Amounts use a decimal point with a sign. `Omschrijving` and `Categorie`
are wrapped in literal single quotes that must be stripped; there are no double quotes.
UTF-8 with optional BOM; fall back to cp1252. `balance_after = Saldo voor boeking + Bedrag`.

**CAMT.053** (`camt053`, any `camt.053.001.xx` namespace, any bank). Per `Ntry`: `Amt` +
`CdtDbtInd` (which already gives the real direction; `RvslInd` only marks a reversal and must not flip the sign), `BookgDt`, `ValDt`, `BkTxCd/Domn` codes,
`BkTxCd/Prtry/Cd` (ASN: the same 4-digit code as CSV `Code`), `NtryRef`, `AcctSvcrRef`,
`NtryDtls/TxDtls` (party names and IBANs, `EndToEndId`, `MndtId`, creditor id, `RmtInf/Ustrd`
and structured remittance), `AddtlNtryInf`. The counterparty is `Cdtr` for DBIT and `Dbtr` for
CRDT. Running balance: `OPBD` balance plus cumulative entries in file order. Multiple `Stmt`
and multiple `TxDtls` per entry must not crash (batch entries: one transaction per entry).
Parse with `defusedxml` (XXE / entity-expansion safe).

Sample pattern facts (ASN): card payments carry no counterparty name or IBAN; the description is
`MERCHANT NAME  >CITY dd.mm.yyyy HHuMM KV002 <terminal> MCC:5411 Apple Pay betaling   NLNEDERLAND`.
Direct debits: `Europese incasso: <text>-Incassant ID: <creditor id>-Kenmerk Machtiging: <mandate>`.
iDEAL: `<ref> <ref> <merchant text> Referentie: <timestamp> <ref>`. Internal transfers between
own ASN accounts: ISO `ICDT/BOOK` or `RCDT/BOOK`, free text typed by the user, then
`Referentie: <uuid>`. In CAMT, `AddtlNtryInf` equals the CSV description and `Ustrd` is the same
text without the `Referentie:` tail. `NtryRef` has the form `<8 digits>-<7 digits>`, the second
part is the CSV `Volgnummer` zero-padded.

**Duplicates.** `dedupe_key = iban | booking date | sequence number` when a bank sequence number
exists (CSV `Volgnummer`, CAMT second half of `NtryRef`). The same transaction imported once as
CSV and once as CAMT must produce the same key (verify against `../Voorbeelden/`: 9 of 9 must
match). Otherwise `sha1(iban, date, amount, counterparty iban, AcctSvcrRef or EndToEndId,
description)`. On a duplicate, **enrich**: fill fields that the stored row lacks (bank category,
MCC, balance, counterparty) and re-classify if the category was not set by the user or a rule.
**Manual entry, then the bank** (`imports._merge_manual`): a new bank row with the same account
and amount as a hand-entered transaction, at most three days apart, is that payment: the manual
row takes the bank's facts (date, description, dedupe key, `manual = 0`) and keeps its bakje,
note, tags and links; the new row goes. The import result counts it as `merged`.

**Accounts** are created automatically from the IBAN in the file. First account → `checking`.
A new IBAN that already appears as counterparty of transactions that the bank labels `Sparen`
(or with ISO sub-family `BOOK`) → `savings`. Default name: "Betaalrekening" / "Spaarrekening"
(+ last 4 IBAN digits when there is more than one). The import response reports new accounts so
the UI can offer a one-tap rename/type change.

After every import: run transfer detection, classification, goal matching.

Reference data researched for this project is in `docs/research/asn-format.md` (official ASN
type list, the 4-digit code table, ISO families, MCC source). Facts from it:
- ASN `Type` codes (official list): ACC, AFB, BEA, BIJ, BVZ, EFF, EIC, GEA, IDE, IDM, IIC, IOI,
  IOM, IOS, ITP, KAS, MSC, NGI, NGM, NUL, OVS, PCQ, POV, RTI, TPP (+ AGI, AGM).
- 4-digit codes starting with 0/2/6/8 are credits, 1/3/7/9 debits. 3724/2724 (type NGI) and
  3754/2754 (NGM) are transfers between own accounts; periodic transfers use POV
  (3700/2700, 9802, 8706/8746); 9806 iDEAL; 9714 SEPA core direct debit; 79xx card payments;
  8809 incoming SEPA transfer.
- `Volgnummer` can be up to 8 digits. Compare sequence numbers as integers.

### 5.1 Normalisation (`normalize.py`)

Produces `method`, `merchant_name`, `merchant_key`, `city`, `mcc`, `wallet`, `mandate_id`,
`creditor_id`, a clean `description`.

- `method` from ASN type / ISO codes: BEA or CCRD/POSD → `card`; GEA or CWDL → `atm`;
  IDE or iDEAL pattern → `ideal`; INC/EIC or RDDT/IDDT → `debit`; BOOK sub-family or own IBAN →
  `internal`; RNT/interest → `interest`; KST/fees → `fee`; other credit transfers → `transfer`.
- Card merchant = text before `>`; city = text after `>` up to the date.
- Strip from merchant names: surrounding quotes, payment-terminal prefixes (`CCV*`, `BCK*`,
  `SumUp *`, `Zettle_*`, `MOL*`, `PAY.nl*`, `iZ *`, `TMC*`, `PAYPAL *`, generally
  `^[A-Za-z.]{2,8}\s?\*`), payment-provider wrappers in counterparty names (`X via Mollie`,
  `X by Buckaroo`, `X via Adyen`, `via Stripe`, `via MultiSafepay`, `via Pay.nl`,
  `via Online Betaalplatform`), legal forms (B.V., N.V., VOF), trailing branch numbers,
  country suffixes, repeated whitespace. Keep `Thuisbezorgd.nl via Takeaway.com` → Thuisbezorgd.
- `merchant_name` is a tidy display name (sensible capitalisation: "ALBERT HEIJN 1234" →
  "Albert Heijn"). If the library recognises a brand, use the brand's key and name.
- `merchant_key` is the stable grouping key: lowercase, accents removed, alphanumerics and single
  spaces only. Persons (private counterparties) get a key too, prefixed `p:`; detect with
  initials / "eo" / "Hr" / "Mw" patterns and absence of company words.

### 5.x Creditcard by hand (added later; additive)

`GET /creditcard/template` returns `cents-creditcard.xlsx`: sheet Creditcard (Datum | Winkel |
Bedrag | Bakje (mag leeg), date and euro formats, a bakje drop-down), sheet Uitleg, hidden sheet
Bakjes. Import recognises it by the header (format `card_xlsx`, `services/cardfile.py`):
- rows become manual transactions on the only credit account (else a new "Creditcard", whose
  `match` keywords come from the payments sorted as Creditcard, so the monthly settlement is a
  `settlement` linked to it and only its unexplained part counts);
- a positive amount is a purchase, a negative one money back; a typed bakje is the user's choice,
  an empty one is classified like any payment;
- the file is leading for its period: rows of an earlier version between its first and last
  date that are gone are removed (`removed`), equal rows are kept untouched, new ones added
  (dedupe key `card:<account>:<date>:<amount>:<winkel>:<n>`).

### 5.y Subscriptions by hand (added later; additive)

`manual_subscriptions` (name, amount, frequency weekly | 4-weekly | monthly | yearly, start and
end date, bakje, `card_account_id`), POST/PATCH/DELETE `/subscriptions` (`services/manual_subs.py`).
- **Paid with a credit card** (`card_account_id` = a credit account, 1.17): on every due day up to
  today Cents adds the card purchase (a manual row on that card, `manual_sub_id`, dedupe key
  `sub:<id>:<date>`, in the subscription's bakje). It counts like a purchase typed over from the
  ICS overview: that part of the settlement is explained, the amount is in its bakje instead of
  Creditcard, and the subscription is a recurring item (`manual`, `via_card`) in Vaste lasten per
  maand. Before it is due it is expected before payday in Nog te besteden; once added it is
  outstanding on the card; never in the estimated settlement (only the unexplained part).
  A card purchase typed or imported on that card (about the same amount: ≤ max(€ 1, 5 %); same
  shop, the names overlap, ≤ 7 days apart; or whatever its name the only one of that amount ≤ 3
  days apart) takes the place of the generated one; it is then the subscription's payment, not a
  recurring item of its own. No purchases before the first day of the month of the first real
  transaction (the checking account's), and generated rows do not move the data range (1.19.1).
  Stopped on a due day: that payment still counts. Changing or stopping the subscription
  rewrites its generated rows; a generated row cannot be deleted alone.
- **Price history** (1.19.1, `manual_sub_prices`: from_date, amount): PATCH with another
  `amount_cents` and `price_from` adds a price from that day; without `price_from` (or on/before
  the start) it corrects every price. Each due day is made at the price of that day;
  `amount_cents` is the current price. Items carry `prices` and `price_history`.
  Synced after every write and at `GET /bootstrap` (`manual_subs.materialize`, idempotent).
- **Paid privately**: listed and in the subscriptions total, never in the budget figures.

## 6. The library (classification)

Data file formats (all in `backend/cents/data/`, loaded once at start, missing file = empty):
```jsonc
// merchants.json   — list, see step 4
// mcc.json         — { "5411": { "label": "Supermarkt", "category": "boodschappen" }, "5311": { "label": "Warenhuis", "category": null } }
// keywords.json    — [ { "match": ["bakkerij", "bakker"], "category": "boodschappen", "sign": "out" } ]   sign optional
// asn_categories.json — { "Boodschappen": "boodschappen", "Overig": null }
// bank_codes.json  — { "types": { "BEA": { "label": "Pinbetaling", "method": "card" } },
//                      "codes": { "7916": { "label": "Contactloos betalen", "method": "card", "direction": "out" } } }
// categories.json  — the table of §4.1
```
The engine takes the library as an injectable object so tests can use tiny inline libraries.

`classify/engine.py` assigns a category in this order; the first hit wins:

1. `user` — the transaction was set individually by the user. Never overwritten.
2. `rule` — a learned rule for this `merchant_key`.
3. Transfers: counterparty IBAN is an own account, or text matches an account's `match`
   keywords → `kind=transfer` (see §7), category `sparen` / `beleggen` / `intern` / `creditcard`.
4. `merchant` — `data/merchants.json`: several hundred Dutch brands and creditors
   (supermarkets, energy, water companies, insurers, telecom, streaming, municipalities and
   tax offices, fuel, charging, parking, public transport, DIY, fashion, drugstores, web shops,
   food delivery, brokers, lenders, charities, childcare chains…). Entry:
   `{"key": "albert-heijn", "name": "Albert Heijn", "match": ["albert heijn", "ah to go"],
     "category": "boodschappen"}`; matching is on word boundaries of the normalised text,
   longest match first. Direction-specific entries are allowed with `"sign": "in"|"out"`
   (Belastingdienst out → `belastingen`, in → `toeslagen`).
5. `mcc` — `data/mcc.json` (ISO 18245 code → category + Dutch label). Broad codes (department
   and variety stores: 5300, 5310, 5311, 5331, 5399, 5999) map to nothing and fall through.
6. `keyword` — `data/keywords.json`: generic Dutch words in the merchant name or description
   ("bakkerij", "slagerij", "tandarts", "apotheek", "garage", "kapsalon", "pizzeria",
   "tuincentrum", "kinderopvang", "hypotheek", "premie", "contributie", …).
7. `bank` — `data/asn_categories.json` maps ASN's own `Categorie` to a bakje (`Overig` → none).
8. `heuristic` — ATM → `contant`; bank fees → `overig`; savings interest → `inkomen-overig`;
   a monthly credit with "salaris"/"loon" in the text, or the largest stable monthly credit from
   a company → `salaris`.
9. Otherwise `unsorted`. Private persons are always `unsorted` unless a rule exists.

**Learning.** `PATCH /api/transactions/{id}` with a new category and `apply_to_merchant=true`
(the default) upserts a rule for the `merchant_key` and updates every transaction of that
merchant whose source is not `user`. With `apply_to_merchant=false` only this transaction
changes (source `user`). Tags work the same way with `tag_always=true`.

`POST /api/reclassify` re-runs the engine on everything that is not `user`.

## 7. Own accounts, savings, investments, credit card

- **Transfer** = counterparty IBAN equals an own account's IBAN (compared without spaces and
  case), or the text matches the `match` keywords of an own checking, investment or credit-card
  account. `kind=transfer`, `transfer_account_id` set.
- **Savings accounts link by account number only (1.24).** A row is linked to a savings account
  (any role) only when its `counterparty_iban` is that account's IBAN; a savings account has no
  keywords (`match` is always `[]`, also via the API). Without an IBAN nothing links to it. The
  v25 migration emptied the keywords, reclassified everything (choices per payment stay) and
  remembered the rows that lost their link in `unlinked_transfers`. Those rows, plus checking
  rows in bakje Sparen without a link, are one Beoordelen card `{kind: "unlinked", key:
  "unlinked:<n>|<cents>", name, count, total_cents, since, until}`: Bekijk
  (`/transacties?unlinked=1`) / Klopt.
- Cash-flow figures are computed from **checking accounts and manual credit-card purchases
  only**. Transactions on a savings account are never counted twice: its transfers are internal;
  only interest counts (as income).
- Checking → savings: category `sparen`. Checking → investment account: `beleggen`.
  Checking → checking: `intern`.
- **Role of a savings account (1.18, `accounts.role`):** `pots` (default) holds the potjes;
  `fixed` (deposito, termijnrekening; the old `locked`, kept in step) is own money: Vermogen and
  Gespaard, no potjes, not in the buffer or Nog te besteden; `other` is money held for someone
  else (a child's account): not own money. Checking → `other` is `kinderen` (back from it:
  `inkomen-overig`), so spending; its interest is no income; it is not in Gespaard, the buffer,
  vrij spaargeld, potjes or Beoordelen, and it is no "own account" for recurring items. It is
  listed in Vermogen and counts in the total only with `in_networth` (default off). A row to or
  from it in a saving or internal bakje (put in Sparen by hand) counts as `kinderen` /
  `inkomen-overig` all the same (1.19.1, `ledger._for_someone_else`).
- **Suggest accounts.** If transfers the bank labels `Sparen` go to an IBAN that is not an own
  account, `GET /api/bootstrap` returns a suggestion `{type:"savings", iban, name}`; if a
  library merchant with category `beleggen` appears, suggest an investment account with `match`
  keywords from that brand. One tap in the UI creates it.
- **Investment accounts** are manual: the user enters a value now and then
  (`account_values`). Invested = sum of transfers out of checking to that account minus
  transfers back. Result = latest value − invested.
- **Holdings (7.1, added later).** An investment account with trades (DEGIRO import or
  manual "Aankoop toevoegen") is valued from its holdings: market value = Σ quantity × latest
  EUR price (fetched daily, else the latest DEGIRO portfolio export, else the last trade price),
  plus estimated cash (bank deposits − net bought − fees + net dividends, ≥ 0, only when bank
  deposits are known). Invested = bank deposits as above, at least net bought + fees − net
  dividends; without deposits exactly that, so value − invested = result. Result
  (with dividend and costs) = price result + dividends − dividend tax − fees; price result
  (without) = value − average-cost basis of what is held + realised, both excluding fees.
  Tables `securities`, `trades`, `cash_events`, `prices` (schema v4). Trades never touch
  `transactions`, so buys/sells never count as spending and Nog te besteden ignores them.
  Imports: DEGIRO Transacties (dedupe Order ID + ISIN + date + quantity + occurrence),
  Rekeningoverzicht (only dividend, dividend tax, connection/service fees), Portefeuille
  (prices for the export date; quantity differences are reported, never auto-corrected).
  Prices: services/prices.py, provider interface (default Yahoo Finance, keyless), ECB rates
  for FX; assumption `prices_auto.enabled` (default on; off = nothing leaves the server).
- **Credit card** (manual): the user adds purchases by hand (they count as spending in their
  bakje on the purchase date). The card company's monthly direct debit (matched via the account's
  `match` keywords, default `["international card services", "ics"]`) is `kind=settlement`,
  category `creditcard`. For each settlement: `explained = min(amount, outstanding before)`,
  taken from the oldest open purchases first; the unexplained rest counts as spending in bakje
  `creditcard`'s stand-in "Creditcard" line of that month, so totals are right even if nobody
  enters purchases. A purchase still (partly) open after two settlements no longer counts as
  outstanding (Nog te besteden, Vermogen; its spending stays in its bakje) and the card becomes
  one Beoordelen card `{kind: "card", key: "card:<account_id>|<cents>", account_id, name,
  open_cents, count, since, until, tx_ids}`: Klopt / Bekijk (1.20.1).
- **Balances.** Checking/savings: `balance_after_cents` of the latest transaction, else the
  manual balance. Net-worth history uses month-end balances carried forward.
- **Draggable history charts** (1.31, frontend only). The Vermogen hero and every history card
  (account, investments, fund, home, other possession) show the whole series on a draggable time
  axis; the period chips are quick jumps to a window of that width ending now. A history card
  loads `range=all`, `1j` and `3m` once and lays them over each other by date (the finer point
  wins), so the last 3 months are per day, the last year per week and older years per week or
  month (the API has no from/to). The change under the value runs from the first to the last
  visible point (or the scrubbed one).

### 7.2 Mortgage (hypotheek, added later; additive)

- **Data.** One mortgage with 1..n parts (`mortgage_parts`: name, e.g. "Deel 1 – annuïtair").
  Yearly statement per part per year (`mortgage_years`): `debt_end_cents` (debt on 31 December),
  `interest_cents` (paid that year), `repaid_cents` (repaid that year; 0 for aflossingsvrij).
  A statement always describes a finished year: the current year is refused
  (`year_not_finished`); the form defaults to last year. Older years may be entered. Home values
  (`home_values`: date, value_cents, e.g. WOZ). Settings `mortgage_include_home` (default true)
  and `mortgage_merchant_key` (absent = automatic, `""` = no link).
- **Details and projection** (v16, `services/mortgage_plan.py`). Per part: `kind` (annuity,
  linear, interest_only), `rate` (nominal %, current), `fixed_until`, `start_date`, `end_date`,
  `amount_cents` (hoofdsom; wins over the first statement as "geleend"). Home values get a `kind`
  (woz with date = peildatum, taxatie, koop). With rate and end date for every part, the plan
  projects each part monthly in arrears (monthly rate = rate / 12) from the Estimator's debt of
  today (no statement: the schedule from start date and hoofdsom) to the end date; after
  `fixed_until` at the scenario rate with the annuity recalculated. It reports per part and in
  total the payment now (rente/aflossing), remaining interest, debt-free date or restschuld,
  renteherzieningen with the payment change, debt and payments per year (statements, then the
  running year as a whole calendar year, months gone at today's payment, then the
  projection), LTV against the latest home value with the risk bands 60–100 %, the amount and
  month to reach the next lower band, the eigenwoningforfait (WOZ of peildatum 1 January of the
  year before; brackets per year) and the refund at the aftrektarief (Hillen when the forfait
  is higher), an extra aflossing simulation (lower payment or months shorter, interest saved,
  net return = the first year's interest saved minus the refund it costs, boetevrij room; the
  default part is the one with the highest net return) and WOZ changes. The tax is per calendar
  year (months already gone count at today's interest); only parts with `deductible` count
  (column v17, null = `kind != interest_only`: aflossingsvrij since 2013 gives no aftrek; set by
  hand for overgangsrecht). Figures of a year that is not final (2027) are marked `provisional`.
  LTV uses the latest taxatie when there is one, else the latest home value. A rate fixed
  "until" the first of a month applies the new rate from that month's payment. Assumptions (settings, null = default):
  `mortgage_scenario_rate` (4.3), `mortgage_tax_rate` (the year's maximum), `mortgage_free_repay_pct`
  (10). WOZ values are entered by hand (the WOZ-waardeloket may not be read automatically,
  art. 40a Wet WOZ); the UI links to it.
- **Linked payment.** The lender's direct debit: a merchant paid from a checking account in
  bakje `wonen`. Automatic: the merchant whose name or descriptions contain "hypothe", else the
  Wonen merchant with the most payments (≥ 3). The user can pick another or none.
- **Split.** `share = Σ repaid / Σ (repaid + interest)` of the most recent entered year (all
  parts); for payments after that year the share of the schedule (debt, rate and end date) when
  known. Each linked payment (in group `fixed`) splits into `repaid = round(amount × share)` and
  interest = the rest. A payment above 1,5 × the merchant's median payment holds an extra
  aflossing: paid on its own within 20 days of a regular payment it is repayment only; else one
  regular payment of it splits and the rest is repaid. Since 1.15 the full payment is a fixed
  cost in its bakje ("over" is what is really left); `repaid` is noted (`Flows.repaid`,
  `repaid_cents`: "waarvan aflossing", part of `fixed_cents`) and shows as vermogensgroei
  ("Afgelost") on Vermogen and Terugblik, not as saving. Nog te
  besteden, recurring items, the expected checking balance and the buffer's "months of
  uitgaven" keep the full payment (cash leaves). Year mode sums the months.
- **Estimated debt** per part on a day: the latest statement on or before it, minus the part's
  share of the repaid amounts of linked payments after that 31 December (share = the part's
  repaid amount in the latest year / all repaid; aflossingsvrij gets 0); before the first
  statement, that statement plus the repaid amounts until it. Never below 0. A new statement
  resets the estimate exactly.
- **Net worth.** Overwaarde = home value (latest on or before the day, else the first) − debt.
  Included in `total_cents` and the series (`home_cents`) when the setting is on and a home
  value exists.
- **Insight** `mortgage` (only in April, current period): "Jaaropgave hypotheek <jaar>
  invullen?" (id `mortgage:<jaar>`) when last year's statement is missing; without a mortgage but
  with payments that look like a mortgage: "Hypotheek toevoegen aan je vermogen?" (id
  `mortgage:setup`, once: dismissable).

### 7.3 Pension, debt, other possessions (added later; additive)

- **Data.** `assets` (kind `pension|debt|other`, name, `debt_kind` studieschuld|lening|overig
  for debt, `include` 0/1, `merchant_key` for debt) and `asset_entries` (date ≤ today,
  `value_cents`: pension = opgebouwd, debt = restschuld, other = waarde; debt only:
  optional `interest_cents`, `repaid_cents` over the year up to that date; optional `note`).
  Nothing is shown until the user adds an item via `+` on Vermogen.
- **Net worth.** `include` defaults: pension off, debt and other on (switch "Meetellen in
  vermogen" per item). Included items count in `total_cents` and the series (`assets_cents`,
  only when at least one item is included); debt counts negative. Pension/other on a day = the
  latest entry on or before it, 0 before the first. GET /networth adds `assets` and
  `pension_excluded_cents` (the not-counted pension with a known value, else null), shown as
  "Pensioen (later beschikbaar) € X" under the total.
- **Debt split.** With a linked payment and a ratio (the latest entry with rente and/or
  afgelost: `share = repaid / (repaid + interest)`), every linked payment in group `fixed` from
  a checking account is split exactly like the mortgage (§7.2): repaid = saving
  (`Flows.repaid` sums mortgage and debts), interest stays a fixed cost. One merchant belongs to
  one loan (409 `merchant_linked`); the mortgage keeps its own. A new studieschuld without a
  chosen payment links a DUO merchant when one is found.
- **Estimated debt** = latest entry on or before the day minus the repaid amounts of linked
  payments after its date; before the first entry, the first entry plus the repaid amounts until
  then. Never below 0.
- **Cash.** Nog te besteden, outlook and recurring items ignore all of these items.
- **Insight** `pension` (April, current period): "Pensioenoverzicht bijwerken?" (id
  `pension:<jaar>`, dismissable) when a pension item exists whose last entry is more than 11
  months old (or that has none).

### 7.4 Costs over time: uitsmeren and bezittingen (added later; additive)

A big purchase you use for years should not distort the month you paid it (services/spread.py).

- **Uitsmeren.** `transactions.spread_months` (2..240, null = at once), set in the transaction
  sheet under "Kosten" (In één keer · Verdelen · Bezitting; open from € 250, smaller amounts
  via Details → "Kosten verdelen over maanden…"). Only spending: money out of a checking or
  manual credit-card account in a fixed/daily bakje (400 `spread_not_spending`), not a
  possession's purchase (400 `spread_possession`). The payment counts in `spread_months` equal
  parts (the first parts take leftover cents) from its own period (boekdatum respected).
- **Bezitting** (`assets` kind `possession`): something you sell again later, like a car.
  Fields: `tx_id` (purchase, optional), `price_cents`, `start_date`, `life_months` (6..360,
  default 96), `residual_cents` (expected resale value, ≤ price), `category_id` (bakje of the
  waardeverlies: the purchase's spending bakje, else Auto & vervoer), `emoji` (from the name),
  and a sale: `sale_tx_id` (money in, after the purchase) or `sale_date` + `sale_cents`
  (inruil). The purchase and sale payments do not count as spending or income. `price −
  residual` counts in equal parts over `life_months` from the purchase period in its bakje; on a
  sale the parts stop and in the sale's period `book value − sale price` counts once (negative
  = gain). Possessions also work without a payment in Cents (bought earlier). Value on a day:
  from the price down to the residual value, linear per day within each period; 0 from the sale
  date; counted in net worth when `include` (default on). Vermogen shows them under
  "Bezittingen".
- **Ledger.** Parts are rows with `part` = {kind, index, months, role part|sale, total_cents,
  name, asset_id}; `Flows.spread_fixed/spread_daily` sum them and `Flows.real` counts the other
  rows, so a period with only parts is no imported month (`Ledger.has_data`; complete periods,
  averages and the year list ignore it). Rows on a savings or investment account (interest) do
  not count either, and the data range (`periods.data_range`, `has_data` of /bootstrap) is the
  checking account's (1.25, H3): interest alone makes no month. GET /categories/{id}/summary returns `parts` and leaves
  spread and possession payments out of `transactions`.
- **Cash.** Saldo, buffer, Nog te besteden and the checking projection follow the real money;
  `outlook` leaves parts out of typical daily spending and monthly fixed costs.
- **API.** Tx adds `spread_months` and `possession` ({asset_id, name, role purchase|sale});
  GET /transactions/{id} adds `spread` (kind spread: months, monthly_cents, from, to; kind
  possession: value, monthly, sale). GET /assets adds per possession its plan, `monthly_cents`,
  `lost_cents`, `end_period`, `purchase`, `sale` (with `result_cents`), `sale_candidates`, and
  `purchase_candidates` (payments ≥ € 500 of the last three years, one per merchant, no
  merchant paid that much three times).

## 8. Periods

Setting `month_start_day` (1–28, default 1). A period is `[start, next start)`. Its id is
`YYYY-MM` of the calendar month that contains most of its days. One helper in
`services/periods.py` is the only place that computes period boundaries. The "current" period
is the one containing today; "data today" for projections is `min(today, latest transaction
date + 3 days)` so that stale data does not look like a quiet month.

## 9. Calculations

**Recurring** (`services/recurring.py`), separately for money out and money in, computed on the
fly and cached until the next write:
- Group by `merchant_key` and, for payments to a person or an own account, by the receiving
  account (one name with a pocket-money and an investment account gives two items, named
  "<naam> · <rekening>"); within a group, cluster by amount (sorted; same cluster while
  `amount ≤ previous × 1.15 + €0.50`) so two policies with one insurer become two items.
- A cluster is recurring when it has ≥ 3 payments, the median gap fits a frequency window
  (weekly 5–9 days, 2-weekly 12–16, monthly 24–38, every gap 26–29 = 4-weekly, quarterly
  80–102, half-yearly 165–200, yearly 340–390; yearly needs only 2 payments), ≥ 70 % of gaps lie
  within ±35 % of the median, and the last six amounts differ ≤ 25 %. Monthly direct debits
  with ≥ 4 payments also qualify with varying amounts (flag `variable`).
- In a daily bakje only a stable amount (≤ 5 %) at a subscription rhythm (monthly, quarterly,
  half-yearly, yearly) counts, plus 2-weekly and 4-weekly when not paid by card (a cleaner, a
  window cleaner). A yearly pair of card payments in a daily bakje is a coincidence, and so is
  any pair with two or more other payments to that merchant in between.
- `status`: `active`; `new` (first payment < 75 days ago); `ended` (overdue by more than
  1.6 × the median gap, relative to "data today"); ended items are listed for 3 more periods.
- `next_date` = last date + median gap (monthly: same day-of-month as usual; around the turn
  of the month read circularly, also for the Kalender slots, 1.25 H7).
- `change`: latest amount differs from the median of the three before by > 2 % and > €0.50.
- Amount clusters of one merchant that follow each other (the next starts about one gap after
  the last payment of the one before, at 1/3 to 3 × its amount) are one item: a price rise or
  another plan (one person → family). Clusters that run at the same time stay two items.
- Item key = `merchant_key|direction|frequency` (1.19.1: no amount, so a price or plan change
  keeps the item and its answers); equal keys are numbered `#2`, `#3` by their first payment.
  Stored answers with an old key (`…|<euros>`) moved once in SCHEMA_V24.

**Overview** (`services/summary.py`) for a period:
- `income`, `fixed`, `daily` from category groups (§4.1), transfers per §7.
- **Eenmalig** (1.27, `transactions.once`): a one-off counts in its own month (`once` in
  /overview, /trends, /recap) and in no average, median, norm, tempo, health or 12-month figure
  (`Ledger.typical_for`). Review kind `once` (Eenmalig / Gewoon / Uitsmeren). The account number
  leads: a row linked to an own savings account is always saving. Left (Nog te besteden) and
  net subtract only what left the checking account (`Flows.aside`).
  Since 1.30 one-offs count on both sides of the savings account (`saving.once_ids`: marked
  rows and possession payments; a transfer is once when either side is), money in can be
  Eenmalig, the tempo leaves one-offs out (`tempo.once_cents`), `/trends.categories[].once_cents`
  and Potjes `per_month[].once_cents`. Review `once` may carry `pair_tx_id` (a withdrawal from
  savings ±14 days, ±10 %) or `reason: withdrawal | income`.
- **Bezitting gekocht** (1.30, `Flows.bought`, `/overview.bought_cents`): a possession bought
  (− sold) from checking is no spending, but `net` and `left` subtract it; averages do not.
- **Vermogensopbouw** (1.25, `services/saving.py`, one definition everywhere): `built_cents` =
  `saved_cents` (Gespaard) + `invested_cents` (Belegd) + `repaid_cents` (Afgelost).
  Gespaard = net onto the savings and deposito accounts, by account number only, read from their
  own rows (checking-side transfers fill in a missing mirror), without interest; a saving bakje
  of the user's own counts too. Without any savings account: bakje Sparen. Belegd = bakje
  Beleggen or a transfer to an investment account, plus savings → investment (Gespaard −X,
  Belegd +X). Afgelost = the repaid part of the mortgage and linked debts (still a fixed cost).
  A Sparen row without the link counts nowhere in the opbouw (`Flows.unlinked`, asked in
  Beoordelen) but is taken off `net` and `left`. An investment account can claim the payments in
  bakje Beleggen without a known target as its deposits (`accounts.beleggen_link`).
  /overview, the year, /trends, /recap totals and months carry `invested_cents` and `built_cents`.
- `expected_income`: recurring income expected in the period, else the average of the last
  three complete periods; `fixed_upcoming`: recurring `fixed` items whose `next_date` falls in
  the rest of the period, never past its last day (1.26, M1: the month tiles; Binnenkort, the
  hero popup and the Kalender keep the horizon until payday); `saving_upcoming` likewise for
  recurring transfers to savings. `unsorted_income_cents` (1.26, M12): the part of `income` that
  is unsorted money in of € 500 or more; the hero of a past month or year and the Inkomen tile
  say "waarvan € X niet gesorteerd".
- Current period: `left = max(income, expected_income) − fixed − fixed_upcoming − saved −
  invested − unlinked − saving_upcoming − daily`; `per_day_left = left / days remaining`. With fewer than two
  complete periods of history `left` is `null`. *(Kept in the API for compatibility; the
  UI no longer shows it: it counted this month's salary before it arrived and looked at one
  account only. Replaced by `free`, `tempo`, `checking_warning` below.)*
- `net = income − fixed − daily − saved − invested − unlinked` (cash flow after saving; kept for trends/recap).
  `result = income − fixed − daily` is the one definition of **over / tekort** (hero of a past
  month or a year, the year read-out, Tempo, the `left_over` insight): saving is not spending,
  money back from savings is not income.
- `fixed_upcoming`: only expected payments dated today or later; an expected payment of this
  period whose date passed without showing up is `fixed_overdue` (UI "achterstallig?", in
  `upcoming[]` with `overdue: true`). `salary_expected`: next date of the largest recurring
  income in this period (Inkomen tile "salaris verwacht 27 nov" while income is 0).
- **Nog te besteden** (`free`, current period only; `services/outlook.py`): the balance of the
  visible checking account(s) − recurring `fixed` items expected after the balance date and
  before payday − `fixed` items of this period whose expected date passed before the balance
  date without a payment to that merchant from ten days before it on (`fixed_overdue`, "nog
  niet afgeschreven") + recurring income other than the salary expected before payday
  (`income_until_payday`, toeslagen, kinderbijslag) − recurring savings and investment
  transfers before payday − outstanding manual credit-card purchases − the expected
  next credit-card settlement (`card_settlement`: median unexplained part of the last three
  settlements, fully explained ones counting 0, one month after the latest; only when it falls before payday) − typical daily
  spending for the days from the balance date to payday (`daily_rate` = median per-day daily
  spending of the last six complete periods, without credit-card settlement lumps and spread
  parts). Savings are **not** in it (expert review 2026-11: spaargeld is not "te besteden"):
  `free.savings = {balance_cents, goals_cents, buffer_cents, free_cents, accounts}` reports the
  savings balance − money in active potjes (at most the balance) − savings that form the buffer
  (never the unfilled target) = **vrij spaargeld**, shown next to it. Not clamped: negative is
  shown negative; the UI then says "Tekort tot <payday>" with the amount and whether vrij
  spaargeld covers it. `per_day` = total ÷ days from today to payday (`null` on/after payday);
  `day_budget` = typical daily rate + `per_day` (at least 0): what can go to daily spending per
  day until payday; the UI shows it with "normaal € X". Moving money from checking to savings
  lowers it by that amount and raises vrij spaargeld by the same.
  Balance dates: per account `as_of` = the later of its latest balance and the day a file for
  that account was last imported (at most the latest imported transaction of any account).
  The oldest `as_of` of the checking accounts is `free.as_of`; it drives `stale` (> 5 days) and
  the start of the fixed-cost and daily-spending window (an older savings balance does not move
  it); each account carries its own `stale`. Payday = the first salary after the main checking account's `as_of` (not after
  today): assumption `payday_day` when set (clamped to month end), else the next expected date
  of the largest live recurring income, else the end of the current period. When that date is
  already today or earlier the salary is due but not imported: `salary_pending` (UI "salaris
  nog niet verwerkt — importeer"); it is still the upcoming payday.
- **Buffer** (`buffer`, current period): one definition everywhere (buffer bar, `buffer`
  insight, vrij spaargeld, the potje suggestion, Hoe staan we ervoor, Slimme aannames).
  `saved_cents` = the saldo of a potje whose name contains "buffer", else the savings balance
  outside potjes capped at the target; `target_cents` = the target of that buffer potje when it
  has one (`target_source: "potje"`, Slimme aannames then shows the potje's target and links to
  it), else assumption `buffer` (`amount_cents`, else `months` × **uitgaven per maand** = vaste
  lasten per maand + normal daily spending per month (median of daily − spread parts over the
  last six complete periods); `target_source: "assumption"`); `months` / `target_months` = in
  months of uitgaven (`monthly_costs_cents`); `goal_id` = the buffer potje.
- **Vaste lasten per maand** (`outlook.monthly_fixed`, `buffer.monthly_fixed_cents`): the
  list figure (Vaste lasten screen total, buffer months); Hoe staan we ervoor and the current
  `fixed_share` insight use what was really paid (1.25, H4): the live recurring fixed-bakje items per month (the full mortgage
  payment, no one-off purchases); without recurring items the average of the previous up to
  six complete periods (with the repayment, without spread parts). "x % van je inkomen" always
  divides by the real income averaged over the last up to twelve complete periods (at least
  two; holiday pay and a thirteenth month count): `GET /recurring` returns it as
  `income_cents`, `share_of_income` and the average `repaid_cents` ("waarvan aflossing").
- **Tempo** (`tempo`): mean of `income − fixed − daily` over the last three complete periods
  (saving is not spending, money back from savings is not income), plus the series of up to
  twelve complete periods. `null` with fewer than two complete periods. `from`/`to` = the
  oldest and newest of the three. `since` (1.25, H6) only for an unbroken run of short months
  that holds all three: its first month, with `run_avg_cents` over exactly that run; else null.
- **Waarschuwing betaalrekening** (`checking_warning`): the main checking account (most
  transactions) projected day by day from its balance date until the day before payday with
  the same items as Nog te besteden: recurring fixed costs, recurring savings transfers and
  other recurring income on their expected dates, overdue fixed costs on the first day, the
  credit card (outstanding purchases + expected settlement) on the settlement day or else the
  last day, minus the typical daily rate per day. With one checking account its last day is
  Nog te besteden, so the two never tell different stories. If the lowest point from
  today on is below assumption `checking_floor_cents` (default 0) →
  `{date, first_date, low_cents, floor_cents, suggest_cents, account_id, payday}`; `first_date` =
  the first day below the floor; `suggest_cents` = the shortfall rounded up to € 50, `null` when
  the savings balance does not cover it. Else `null`.
- **Voorkom een tekort** (`free.prevent`, `services/outlook.py prevent`): with a shortfall, what
  to do until the low point (what is already spent stays spent). Per easy bakje (eating out,
  shopping, clothes, leisure, gifts, home and garden, cash, other) its typical spending per day
  (median of the last six complete periods) × the days until the low point. Necessities
  (groceries, care, transport) are never cut: a buffer is there for a dip like this. Step 1:
  the easy bakjes to 60 % of their normal; what that leaves comes from the buffer or free
  savings (`spare_cents`). Step 2, only when that is not enough: the easy bakjes all the way.
  Coverage is checked per day (a dip before the cuts add up stays uncovered). Bakjes paid from a
  potje stay out. `{date, days, short_cents, cuts: [{category_id, name, emoji, color,
  normal_cents, cut_cents, budget_cents, share, week_budget_cents}], cut_cents, covered,
  rest_cents, topup_cents (rest rounded up to € 50), topup_date (first uncovered day),
  spare_cents, from_savings, step, normal_cents, floor_cents, day_budget_cents,
  normal_day_cents}`. The UI says "Minder uitgeven tot …" when the cuts cover it, else
  "Bijvullen vóór …" with one amount (`topup_cents`) from the buffer or free savings; the card
  opens a popup per bakje.
- `pace`: cumulative daily-spending series for this period and the typical series (median of
  the previous up to six complete periods at the same day index). The UI shows it as
  "Dagelijkse uitgaven – nog over" (normal month's total minus spending; may go below zero),
  or as plain cumulative "Uitgegeven" when there is no typical series.
- Per category: spent, "normaal" (`avg_cents`) = the median of the previous six complete
  periods (the same everywhere: Overzicht, bakje, meldingen), count. The current period also
  has `normal_so_far_cents` ("normaal tot nu toe", 1.25, H5) = the median of what those periods
  spent up to the same day, without quarterly/yearly bills (`summary.normal_until`); the chip
  in "Waar het heen ging" and `category_spike` use it (null for other periods). `irregular_cents` = the part
  of Dagelijks in Vakantie, Kleding, Cadeaus and Huis & tuin (shown as "waarvan … onregelmatig").

**Jaar** (`build_year_overview`, `GET /overview?period=2026`): the periods whose id lies in the
year (`2026-01` … `2026-12`, so with `month_start_day` 24 the year starts on 24 December) and
that have started on today. The running year is year to date (`period.ytd`, label "2026 tot
nu", `to` = today; the running month counts as far as it goes); a past year has all twelve.
A year that has not started is a 400 (`future_year`). Totals (`income`, `fixed`, `daily`,
`saved`, `net`, per bakje, income per category) are the sums of those periods, so they always
equal the sum of the month overviews. `per_month` divides by the complete months that have data
(the running month is left out; `months` = that count).
"Normaal" for a year is the same months one year earlier (`previous_year`, per bakje
`avg_cents`), only when the data covers all of them (else `null` / 0). Now-only figures
(`free`, `tempo`, `checking_warning`, `left`, `per_day_left`, `expected_end`, `pace`,
`upcoming`, `insights`, `buffer`) are `null` / empty for a year; `result` and per-month
`result_cents` are included.

**Hoe staan we ervoor** (`health`, current period only; `services/health.py`): five calm
read-outs for people without a financial background, each with one plain sentence in the UI and
no traffic lights. Averages over the last up to twelve complete periods (at least two), with
unsorted money in of € 500 or more left out of income until it is sorted (1.26, M12): `buffer`
(as above, in months of uitgaven), `housing` (what was really paid in bakjes Wonen with the full
mortgage payment, Energie & water, Belastingen & gemeente, spread parts included; per month and
as a share of income), `fixed` (1.25, H4: what was really paid in fixed bakjes, the same window,
so `housing ≤ fixed`; the Vaste lasten screen keeps its list figure), `saving` (the
Vermogensopbouw: `cents` = gespaard + belegd + afgelost, share, and `saved_cents`,
`invested_cents`, `repaid_cents`; the UI mentions 10 % as a common rule of thumb), `debts` (the
mortgage and the debts on Vermogen; `known: false` invites adding a loan or achteraf betalen;
`unlisted` = recurring payments in bakje Leningen whose merchant is not linked to a debt, named
so the family adds them). The UI gives a common rule of thumb where one exists: woonlasten at
most a third of income, vaste lasten above 60 % is tight (the `fixed_share` insight's warn
level), sparen 10 %.

**Aflossing in the bakje.** The repaid part of a mortgage or linked debt payment is in its bakje
(a fixed cost since 1.15), shown as "waarvan aflossing". Every place that shows the bakje or the payment says so:
`/overview` categories and `/categories/{id}/summary` carry `repaid_cents`, `/recurring` items
of a split merchant carry `repaid_per_month_cents` ("waarvan € 451 aflossing"), and top winkels
(bakje, Jaaroverzicht, Terugblik) show what was paid to the merchant, the repayment included.

**Zelfcontrole** ("Controle", `GET /checks`, `services/checks.py`): what Cents cannot see,
computed on the household's own server. `coverage` (the verantwoordingsmeter, also
`health.accounted`): of the fixed + daily spending in the last up to twelve complete periods,
the share outside the bakjes that do not say what money was for (Nog te sorteren, Contant,
Overig, the unexplained part of credit-card bills), with those listed per month. `accounts`:
per visible checking, savings and credit account the first and last transaction, the last
import, months without any transaction between them (checking only) and balance breaks (a day
whose end balance is not the previous end balance plus the day's payments; order inside a day
is not trusted). `transfers`: transfers to an own checking or savings account that has data
around that date without the opposite payment within four days. `issues` = breaks + missing
months + unmatched transfers.

**Bespaarlijst** ("Besparen", `GET /besparen`, `services/besparen.py`): one place for "waar
kunnen we besparen?". Cents does not know prices elsewhere, so it never promises a saving; it
lists per year: `subscriptions` (live items in Abonnementen and Internet, tv & bellen, the same
total as `/recurring` subscriptions), `price_rises` (live items that became more expensive in
the last twelve months, extra per year), `contracts` (energie, verzekeringen, telecom running
longer than a year: worth comparing), `fees` (bank costs and identifiable exchange-rate costs in
the last twelve months), `higher` (daily bakjes whose last six complete months cost ≥ € 25 a
month and ≥ 15 % more than the same months a year earlier) and `later` (payments to Klarna,
Riverty/Afterpay, in3, Billink in the last three months; also `health.debts.later`). The bakje
screen of the current month says how much is left of a normal month ("Nog € 28 tot een normale
maand") in daily bakjes.

**Waardeverlies** of a possession: `assets.curve` (schema v11) `linear` (equal parts) or `front`
(sum of the years' digits: the first month weighs most, like a car). New possessions default to
`front` in the UI.

**Insights** (`services/insights.py`): each returns `{id, kind, tone, emoji, title, value_cents?,
detail?, link}` with one short Dutch sentence as `title`. Compute all, rank, return at most five.
Only show an insight when the data really supports it (minimum history per rule). The
Overzicht shows only actionable kinds: `fixed_share`, `last_year`, `savings_rate`, `pace`,
`buffer`, `goal_reached`, `bank_fees`, `fx_costs` are left out there (`OVERZICHT_HIDDEN`).
1. `pace` — daily spending at this point vs typical ("Dagelijkse uitgaven € 85 boven normaal
   tot nu toe" / "op koers").
2. `category_spike` — a bakje ≥ € 25 and > 20 % above normal (`insights.more_than_normal`, also
   Jaaroverzicht, 1.29) (median of the previous six
   periods); at most two per period. The word in the UI is "normaal", never "gemiddelde".
3. `price_change` — a recurring item changed price ("Netflix is € 2 duurder geworden"), on or after
   `periods.recent_since` (the last 3 full periods and the running one; also Beoordelen, the
   Vaste lasten badge and the mock, 1.29).
4. `new_recurring` — a new subscription appeared.
5. `ended_recurring` — a fixed payment stopped ("Spotify: laatst betaald op 14 november").
6. `duplicate` — same merchant and amount twice within three days (debit or card). The running
   period looks back 45 days; a group that starts before the period links without `period`.
7. `large` — an unusually large single expense (> 3× the merchant's or bakje's typical amount
   and > €150).
8. `savings_rate` — the Vermogensopbouw as a share of income, a finished period or this year's
   finished periods: "In november 26% van je inkomen naar vermogensopbouw" (1.25).
9. `buffer` — the buffer (as `buffer` above) in months of uitgaven; warn below the target.
10. `left_over` — a finished period's `result` ≥ € 50: "€ X over in <maand>"; a potje is
    suggested only for the part not yet put aside (gespaard, belegd or Sparen without link),
    never when the month drew on savings.
11. `unsorted` — merchants waiting to be sorted (links to Sorteren).
12. `yearly_bill` — a yearly payment is due within 60 days ("Wegenbelasting € 412 komt eraan
    in maart").
13. `goal_behind` / `goal_reached`.
14. `stale` — the last import is more than 10 days ago ("Laatste import 12 dagen geleden");
    without import records the newest payment ("Nieuwste betaling is 12 dagen oud"). Links to import.
15. `fixed_share` — fixed costs as a share of income; info below 50 %, warn above 60 %.
16. `last_year` — this period's daily spending vs the same period last year ("… meer aan
    dagelijkse uitgaven dan …"; needs 13 periods).
17. `overdrawn` — a checking account below zero on its latest balance ("Betaalrekening staat € 2.831
    rood"), warn, shown on the Overzicht.
18. `tempo` — the three-month mean result (`tempo`) is € 25 or more negative: "€ X per maand
    tekort, gem. sep–nov", or for an unbroken run "€ X per maand tekort sinds <maand>" (H6).
    Id `tempo:<since or from>`.
Tone: `good`, `warn`, `info`. Never moralise.

**Goals** (`services/goals.py`):
- `saldo = sum(goal_entries)`. Entries come from (a) manual top-up, (b) "saldo aanpassen" (kind
  `adjust`, stores the delta so that the saldo equals what the user typed) and (c) transfers
  linked before 1.7 (history only).
- Transfers between checking and savings are never linked to a goal (since 1.7: no code, no
  name or keyword matching, no learned links, no manual assignment). A potje is followed through
  the balance typed over from the bank app and through the bakje it pays for.
- A Maand potje (`pass`) is filled once a month and emptied during it: being under the month's
  amount is never a shortfall and never a transfer between potjes. It should hold its typed
  balance, else the month's amount minus what its bakje spent this period.
- `monthly_advice = max(0, target − saldo) / months left` (rounded up to a multiple of €5, at
  least one month). When behind, also return `catch_up_cents`: the monthly amount that still
  reaches the target in time. `status`: `reached`, `on_track` (average contribution of the last three periods ≥
  90 % of the advice), `behind` (also without any deposit when the saldo is short of the advice
  by more than 10 %), `no_date`. A `yearly` goal rolls its date forward one year
  after it passes and keeps the saldo above zero that remains.
- `room` (1.15.1, 1.24): Potjes are the savings account(s). `saved_cents` ("erbij") = how much
  their balance changed: the transfers linked to them by account number plus their own imported
  rows, with interest (mirror rows counted once; no fallback via bakje Sparen; moves between
  potjes accounts cancel out, a child's account or deposito is elsewhere), a month on average
  over the last three complete periods by `month_start_day` (`window: {from, to}`, `per_month:
  [{period, from, to, cents}]`, `accounts: [{id, name, iban}]`, `balance_check_cents` = the
  imported savings balances over the same window, or null). Gespaard (Overzicht) differs: it is
  the household's saving, without interest, and also counts saving bakjes without a link.
  Compared against `advice_cents` = the advice of all potjes but Maandpotjes (budget, in and out within the month: `pass_cents`). `difference_cents` = saved − advice.
  Nothing of the checking account. Also `savings_flow` (from checking / elsewhere, to checking /
  elsewhere), `source` and `misfiled_ids` (checking rows to or from a savings account sorted in
  a spending or income bakje, same months). Only the `pots` accounts, all together.
- **Potjes per account (1.18):** `goals.account_id` (NULL = the savings in general, only `pots`
  accounts). With one potjes account nothing changes. With two or more (`plan.accounts`): the
  potjes on an account are divided over that account's own balance first (`allocate`); what such
  a potje still misses, the potjes without an account and the virtual buffer share what is left
  on all of them (in the order of the advice). A potje paid from another account that way gets a
  move `Vrij → potje` with `from_account` / `to_account` (1.19.1): "niet gedekt" only when there
  is not enough anywhere. Per
  account: `balance_cents`, `pots_cents` (its own potjes) and `free_cents` (the general potjes
  and the buffer taken from what is left, account by account); the free amounts add up to
  `free_savings.free_cents`. A move between potjes on two accounts carries `from_account` and
  `to_account` (a real transfer at the bank). The buffer is one household target.
  Screen (1.20, the user's choice): always the three blocks Maandpotjes / Jaarpotjes /
  Spaardoelen; with two or more accounts every card names its account ("Zonder rekening" when it
  has none) and the summary lists balance and vrij per account.
- `suggestions`: a buffer goal (the assumed buffer target above, rounded up to € 100, reason
  e.g. "3 maanden uitgaven") when no potje's name contains "buffer"; a "Jaarlijkse
  rekeningen" goal summing yearly recurring items ÷ 12; `irregular` goals (at most two) for
  Vakantie, Kleding, Cadeaus and Huis & tuin when last year's total was ≥ € 300 and one month
  carried ≥ 35 % of it, with that total as target ("vorig jaar € 1.800: € 150 per maand
  opzij"), unless a potje with that name exists.
- Goal codes: random 5 digits, unique, first digit not 0.

## 10. API

JSON everywhere, `snake_case`, cents as integers. All routes under `/api`. Every route except
`GET /api/session`, `POST /api/setup`, `POST /api/login` requires a session cookie
(`cents_session`, HttpOnly, SameSite=Lax, 180 days, rolling). Errors:
`{"error": {"code": "…", "message": "Dutch sentence"}}` with a fitting HTTP status. Mutating
requests must carry header `X-Cents: 1` (CSRF guard); reject otherwise.

Auth: `GET /session` → `{setup_required, authenticated, version}` · `POST /setup {password}`
(only while no password exists; min 8 chars) · `POST /login {password}` (scrypt; 5 failures per
5 minutes per IP → 429) · `POST /logout` · `POST /password {current, new}`.

`GET /bootstrap` → `{settings, accounts[], categories[], tags[], periods:{first,last,current},
has_data, unsorted_merchants, suggestions:{accounts:[…]}}`.

Types used below:
```ts
Tx = { id, account_id, date, amount_cents, merchant_name, merchant_key, counterparty_iban,
       description, method, city, category_id, category_source, kind, transfer_account_id,
       tag_ids: number[], goal_id, note, manual, balance_after_cents }
Period = { id: "2026-11", label: "november 2026", label_dates /* "november 2026 (25 okt – 24 nov)"
           when the month does not start on the 1st, else = label (1.25) */, from, to, is_current,
           day_index, days_total, prev: string|null, next: string|null }
```

Import: `POST /import` (multipart, field `files`, many) → `{files:[{filename, format, ok, error,
account_id, account_name, is_new_account, new, duplicates, enriched, date_from, date_to}],
totals:{new, duplicates, enriched}, unsorted_merchants}` · `GET /imports` ·
`DELETE /imports/{id}` (removes that import's transactions; undo).

Transactions: `GET /transactions?period&from&to&account_id&category_id&tag_id&merchant_key&q&
method&kind&unsorted&transfer_account_id&unlinked&min_cents&max_cents&limit=100&cursor` → `{items: Tx[], next_cursor,
count, sum_in_cents, sum_out_cents}` (newest first; `q` searches merchant, description, note,
tag names, and amounts typed as "12,50"); `transfer_account_id`: the rows linked to that own account (chip "Overboekingen met
{rekening}"), `unlinked=1`: the rows of the Beoordelen card "Niet gekoppeld" (1.24) · `GET /transactions/{id}` → `Tx & {raw_description,
counterparty_name, pay_type, bank_code, mcc, mcc_label, wallet, bank_category, mandate_id,
merchant:{count, count_all, total_12m_cents, typical_cents, months: int[13], since, recurring:
RecurringItem|null}}` (1.26, M11: one window for every figure: the 12 full periods before this
one plus this one so far, by booking date, visible accounts only; `months` = net spending per
period, refunds lower it; `typical_cents` = median of the payments out; `count_all` = every
payment ever, for "eerste keer") ·
`PATCH /transactions/{id} {category_id?, apply_to_merchant?, tag_ids?, tag_always?, note?,
goal_id?, …manual fields}` → `{transaction: Tx, updated_count}` · `POST /transactions`
(manual: `account_id, date, amount_cents, merchant_name, category_id?, tag_ids?, note?`) ·
`DELETE /transactions/{id}` (manual only) · `POST /transactions/bulk {ids, category_id?,
add_tag_ids?, remove_tag_ids?}`.

Sorting: `GET /sort/queue` → `{items:[{merchant_key, merchant_name, count, total_cents,
last_date, method, city, sample_description, is_person, suggestions: number[]  /* ≤ 4 category
ids, best first */}], remaining}` ordered by total amount · `POST /sort {merchant_key,
category_id}` → `{updated_count, remaining}`.

Categories: `POST /categories {name, emoji, color, grp}` · `PATCH /categories/{id}` ·
`DELETE /categories/{id}` (custom only; its transactions become `unsorted`) ·
`GET /categories/{id}/summary?period` → `{spent_cents, avg_cents, count, series:[{period,
cents}] /* 12 */, merchants:[{merchant_key, merchant_name, cents, count}], transactions: Tx[]}`.

Tags: `POST /tags {name, emoji?, color?}` · `PATCH /tags/{id}` · `DELETE /tags/{id}` ·
`GET /tags/{id}/summary` → `{total_out_cents, total_in_cents, count, first_date, last_date,
by_category:[{category_id, cents}], by_month:[{month, cents}], transactions: Tx[]}`.

Rules: `GET /rules` → `[{id, merchant_key, merchant_name, category_id, tag_id, count}]` ·
`DELETE /rules/{id}`.

Overview: `GET /overview?period` →
```ts
{ period: Period,
  income_cents, expected_income_cents, fixed_cents, fixed_upcoming_cents, daily_cents,
  saved_cents, saving_upcoming_cents,
  left_cents: number|null, per_day_left_cents: number|null,   // legacy, not shown in the UI
  net_cents, result_cents /* income − fixed − daily */,
  fixed_overdue_cents, salary_expected: string|null,
  free: { total_cents /* may be negative */, balances_cents /* checking */,
          fixed_until_payday_cents, fixed_overdue_cents,
          fixed_overdue: [{ name, date, cents }], saving_until_payday_cents, credit_cents,
          card_settlement: { date, cents } | null,
          daily_until_payday_cents, daily_rate_cents, daily_days, days_left,
          per_day_cents: number|null, day_budget_cents: number|null,
          payday: string, payday_source: "setting"|"salary"|"period", salary_pending: boolean,
          as_of: string|null /* oldest checking */, stale: boolean,
          accounts: [{ name, type, balance_cents, as_of, stale }],          // checking
          savings: { balance_cents, goals_cents, buffer_cents, free_cents,
                     accounts: [...] } | null } | null,                    // current only
  buffer: { saved_cents, target_cents, source: "potje"|"savings",
            target_source: "potje"|"assumption", goal_id: number|null, monthly_fixed_cents,
            months: number|null, target_months: number|null } | null,  // current period only
  health: { months, income_cents, buffer: {...} | null, housing: { cents, share },
            fixed: { cents, share }, saving: { cents, share, saved_cents, invested_cents, repaid_cents },
            debts: { known, total_cents, items: [{ kind, name, cents }] } } | null,
  tempo: { avg_net_cents, periods, from, to, since: string|null, run_avg_cents, run_periods,
           months: [{ period, net_cents }] /* oldest first, ≤ 12 */ } | null,
  checking_warning: { date, low_cents, floor_cents, suggest_cents: number|null,
                      account_id, payday } | null,
  pace: { days: string[], actual: number[] /* cumulative cents, up to today */,
          typical: number[] /* cumulative cents, full period */ } | null,
  categories: [{ category_id, spent_cents, avg_cents, normal_so_far_cents, count }],   // fixed + daily, spent desc
  income: [{ category_id, cents }],
  upcoming: [{ key, name, date, amount_cents, category_id }],
  insights: Insight[],
  unsorted: { merchants, transactions, cents },
  balance: { checking_cents, expected_end_cents: number|null } }
```
`GET /overview?period=YYYY` (a year, §9 "Jaar") returns the same shape with
`period: { id: "2026", kind: "year", label: "2026 tot nu"|"2025", year, from, to, is_current,
ytd, months /* started periods */, first_period, last_period, day_index, days_total,
prev: "2025"|null, next: "2027"|null }`, `expected_income_cents` = `income_cents`, upcoming
amounts 0, plus `per_month: {income_cents, fixed_cents, daily_cents, saved_cents, net_cents}`,
`previous_year: {income_cents, fixed_cents, daily_cents, saved_cents, net_cents, from, to} |
null`, `months: [{period, label, income_cents, fixed_cents, daily_cents, saved_cents,
net_cents, partial}]` and `categories[].per_month_cents`.
`GET /transactions` also takes `sort` (`date`, `amount`, `merchant`, `category`, `account`;
`-` = descending; default `-date`, newest first with keyset paging; other orders page by
offset, cursor `o:<n>`, ties newest first) and `sign` (`in` | `out`). The Transacties screen
sorts on every column (Mac: click the column header; phone: "Sorteer") and filters on amount
("Bedrag": uitgaven/inkomsten, vanaf € X). The other tables (Waar het heen ging, Jaaroverzicht
bakjes, Terugblik bakjes, Vaste lasten) sort on every column and have a filter field
(`components/SortableTable.js`); the choice is remembered per table in the browser.

`GET /trends?periods=12` → `{periods:[{period: Period-id, label, income_cents, fixed_cents,
daily_cents, saved_cents, repaid_cents, net_cents, result_cents, partial}], categories:[{category_id,
cents: number[]}], top_merchants:[{merchant_key, merchant_name, category_id, cents, count}],
top_merchants_months}`. Top winkels always cover the last (up to) twelve periods, also when more
periods are asked for (the Jaaroverzicht asks 24 for "zelfde maand vorig jaar").

Recurring: `GET /recurring` → `{monthly_out_cents, monthly_in_cents, yearly_out_cents,
items: RecurringItem[]}` with `RecurringItem = {key, name, merchant_key, category_id, direction:
"out"|"in", amount_cents, frequency: "weekly"|"monthly"|"quarterly"|"half-year"|"yearly",
per_month_cents, last_date, next_date, status, variable, count, change:{from_cents, to_cents,
date}|null}` · `POST /recurring/ignore {key}`.

Goals: `GET /goals` → `{goals:[{id, name, emoji, color, target_cents, target_date, repeat,
code, keywords, saldo_cents, progress /* 0..1 */, monthly_advice_cents, catch_up_cents,
months_left /* deposits still possible before target_date: one at each start of a period after
today, plus this period's own when today is its first day (1.26, M8) */, projected_date, status,
avg_contribution_cents, entries:[{id, date, amount_cents, kind, note, transaction_id}] /* last
20 */}], unassigned:[{transaction_id, date, amount_cents, description}], total_advice_cents,
room:{avg_over_cents, fits, difference_cents}|null, savings_balance_cents: number|null,
unallocated_cents: number|null, suggestions:[{kind, name, emoji, target_cents, target_date,
reason}]}` · `POST /goals` · `PATCH /goals/{id}` · `DELETE /goals/{id}` ·
`POST /goals/{id}/entries {amount_cents, date?, note?, transaction_id?}` ·
`POST /goals/{id}/saldo {saldo_cents}` · `DELETE /goal-entries/{id}`.
A bakje belongs to at most one active potje: `POST /goals`, and `PATCH /goals/{id}` that sets
another bakje or un-archives, answer 409 `category_taken` when another active potje holds it.
An older double link is a Beoordelen card `{kind: "pots", key: "pots:<category_id>", name,
category_id, goals:[{id, name, emoji}]}`; choosing a potje sets `category_id` null on the others (1.19.1).

Net worth: `GET /networth` → `{total_cents, accounts:[{id, name, type, iban, balance_cents,
as_of, invested_cents?, result_cents?, outstanding_cents?, unexplained_cents?, values?:
[{id, date, value_cents}]}], series:[{month, checking_cents, savings_cents, investment_cents,
credit_cents, total_cents, home_cents?}], home: {home_cents, debt_cents, equity_cents, included}
| null}` · `POST /accounts {name, type, iban?, match?}` ·
`PATCH /accounts/{id}` · `DELETE /accounts/{id}` (only without imported transactions, or with
`?force=1`) · `POST /accounts/{id}/values {date, value_cents}` · `DELETE /account-values/{id}`.
Investment accounts with holdings add to their `/networth` account: `has_holdings,
market_value_cents, cash_cents, result_pct, price_result_cents, dividends_cents, costs_cents,
price_stale, holdings_count` (`balance_cents` = market value + cash, `as_of` = oldest price date).

Mortgage (7.2): `GET /mortgage` → `{exists, parts:[{id, name, debt_cents, years:[{year,
debt_end_cents, interest_cents, repaid_cents}]}], years, latest_year, form_year, missing_year,
repaid_share, debt_cents, repaid_this_year_cents, home_cents, home_values:[{id, date,
value_cents}], equity_cents, include_in_networth, payment: {merchant_key, merchant_name,
amount_cents, auto} | null, candidates:[{merchant_key, merchant_name, amount_cents, count,
last_date, likely}]}` (parts also carry kind, rate, fixed_until, start_date, end_date,
amount_cents) · `GET /mortgage/plan?extra_cents&extra_part` → the projection above ·
`PATCH /mortgage/parts/{id} {name?, kind?, rate?, fixed_until?, start_date?, end_date?,
amount_cents?}` (422 when the end is not after the start) · `PATCH /mortgage` also takes
`scenario_rate`, `tax_rate`, `free_repay_pct` (null = default) · `POST /mortgage/home-values`
takes `kind` · `POST /mortgage {parts:[{name}]}` (409 when one exists) ·
`PATCH /mortgage {include_in_networth?, merchant_key?}` · `DELETE /mortgage` ·
`PATCH /mortgage/parts/{id} {name}` · `PUT /mortgage/years/{year} {parts:[{part_id,
debt_end_cents, interest_cents, repaid_cents}]}` (422 `year_not_finished` for this year or later)
· `DELETE /mortgage/years/{year}` · `POST /mortgage/home-values {date, value_cents}` ·
`DELETE /mortgage/home-values/{id}`. Every write returns the `GET /mortgage` shape.

Pension, debt, other (7.3): `GET /assets` → `{items:[{id, kind, name, debt_kind, include,
value_cents, signed_cents, as_of, estimated, repaid_since_cents, repaid_share, payment:
{merchant_key, merchant_name}|null, entries:[{id, date, value_cents, interest_cents,
repaid_cents, note}]}], candidates:[{merchant_key, merchant_name, amount_cents, count, likely}]}` ·
`POST /assets {kind, name, debt_kind?, include?, merchant_key?}` (adds `id`) ·
`PATCH /assets/{id} {name?, debt_kind?, include?, merchant_key?}` · `DELETE /assets/{id}` ·
`POST /assets/{id}/entries {date, value_cents, interest_cents?, repaid_cents?, note?}` ·
`DELETE /assets/{id}/entries/{entry_id}`. Every write returns the `GET /assets` shape.
`/overview` (period and year, `months[]`, `per_month`) and `/trends` periods carry
`repaid_cents`.

Holdings (7.1): `GET /accounts/{id}/holdings` → `{holdings:[{isin, name, symbol, price_symbol,
currency, quantity, avg_price_cents, price_cents, price_date, price_source:
"yahoo"|"degiro_portfolio"|"trade", value_cents, cost_cents, realised_cents, result_cents,
price_result_cents, dividends_cents, fees_cents, trades:[{id, date, quantity, price, currency,
value_eur_cents, fees_cents, manual}]}], market_value_cents, cash_cents, value_cents,
invested_cents, invested_source: "bank"|"trades", net_bought_cents, result_cents, result_pct,
price_result_cents, price_result_pct, dividends_cents, dividend_tax_cents, costs_cents,
price_date, price_stale, events:[…], chart:[{date, value_cents, invested_cents}] /* weekly */,
prices: PriceStatus}` · `POST /accounts/{id}/trades {date, isin, name?, side: "buy"|"sell",
quantity, price_cents, fees_cents}` · `DELETE /trades/{id}` (manual only) ·
`GET /securities?q` · `PATCH /securities/{isin} {price_symbol}` (override the provider symbol) ·
`GET /prices/status` → `PriceStatus = {enabled, source, source_key, last_run, last_ok, error,
last_price_date, running, held}` · `POST /prices/refresh` ("Nu bijwerken"; 409 when off).
`POST /import?investment_account_id=` picks the investment account for DEGIRO files; without
it: the only investment account, else one named "DEGIRO", else a new "DEGIRO" account; with
several the file result has `error_code: "choose_account", choices:[{id, name}]` and nothing
is stored. File results gain `investment: {kind, mismatch?:[{isin, name, quantity,
file_quantity}]}`.

Settings & data: `GET /settings` · `PATCH /settings {month_start_day?, household_name?}` ·
`GET /export/transactions.csv` · `GET /export/backup` (consistent SQLite copy) ·
`POST /restore` (upload a backup) · `POST /reclassify` · `DELETE /data {password}`.

Health: `GET /healthz` (no auth) → `{ok:true}`.

## 11. Security

scrypt password hash; random 32-byte session tokens stored hashed; login rate limit; CSRF header;
upload limit 250 MB per file (five years of history in one file must work; uploads are streamed to disk and parsed incrementally); `defusedxml`; parameterised SQL only; security headers
(`Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self'
'unsafe-inline'; frame-ancestors 'none'`, `X-Content-Type-Options`, `Referrer-Policy:
no-referrer`); cookies not `Secure` (the app is served over plain HTTP inside a private
network) unless the request arrived over HTTPS; run as a non-root user in the container.

## 12. Frontend

See `docs/DESIGN.md` for the full design system and screen designs (authoritative for the UI).
Glass (1.21): only the navigation layer is translucent (`css/glass.css`), at most three blur layers
at once; it honours reduced transparency, reduced motion and increased contrast. In a Safari tab on
the iPhone the tab bar sits right above Safari's own bar and slides away when Safari folds it.
Motion (1.22): five spring tokens (`linear()` with fixed durations) drive every animation; only
transform and opacity animate (the sheet's medium↔large morph is the one exception). View
Transitions are the default for push/pop on the iPhone since 1.23 (off with `?vt=0`, remembered);
the Mac and reduced motion keep the outlet's own transitions. Reduced motion leaves fades only.
See DECISIONS 1.22 and 1.23.

## 13. Adjustable assumptions (added later; additive to §6, §9, §10)

Every smart assumption must be visible and correctable by the family.

- **Amount-dependent bakjes.** A rule may carry a threshold (`rules.below_cents`,
  `rules.below_category_id`): amounts below it go to the below-category, larger ones to the main
  category. Library entries may carry a default `"small": {"below_cents", "category"}`; it is
  set for staffed fuel stations (MCC 5541 and fuel brands): small amounts are food, large ones
  fuel. Unattended pumps (MCC 5542) are always fuel. Setting
  `assumptions.small_amount_at_fuel = {enabled, below_cents}` switches or tunes the default.
- **Reason.** Each transaction stores `category_reason`; `GET /transactions/{id}` returns it with
  a short Dutch `category_reason_label` ("Shell · klein bedrag").
- **Scope when correcting.** `PATCH /transactions/{id}` takes `apply_scope`:
  `one` | `merchant` | `merchant_below` (+ `below_cents`). `PATCH /rules/{id}` edits a rule.
- **Insights** have stable ids and can be dismissed one by one
  (`POST /insights/dismiss {id}`) or muted per kind (`POST /insights/mute {kind, muted}`).
- **Nog te besteden assumptions** in setting `assumptions` (PATCH /settings): `payday_day =
  {day: null|1–31}` (null = from the salary), `buffer = {months: 0–24, amount_cents:
  null|≥0}` (an amount wins over months), `checking_floor_cents = {cents}`. Shown and editable
  on "Slimme aannames".
- **Overview.** `GET /assumptions` lists what the app assumed (salary series, account types,
  ignored recurring items, learned goal links, suggested month start day, `payday: {date,
  source}` = the next salary date Nog te besteden counts to (after the balance date)) for the settings
  screen "Slimme aannames"; each item can be undone there.
- **Own rules (1.19).** Slimme aannames is one list in three parts: Eigen regels (+), Geleerd
  (the rules learned from sorting, `rules`) and Automatisch (the items above). An own rule
  (`own_rules`) reads "als [winkel | omschrijving bevat | tegenrekening] dan bakje X [, onder
  € Y bakje Z] [en tag T]": `match_kind` merchant (pattern = `merchant_key`; a typed name is
  resolved to the key of a payment with that name), description (lowercase text that the name,
  counterparty or description contains, ≥ 3 characters) or iban (no spaces, upper case).
  Order in the engine: a choice per payment > own account number > own rule (iban >
  description > merchant; a longer text before a shorter one, then the newest) > learned rule
  > library. `category_reason` is `own:<id>[:below]`, labelled "Jouw regel: omschrijving bevat
  “huur”". Sorting and Beoordelen write learned rules or per-payment choices only, so they never
  overwrite an own rule (their counts leave its payments out); on a payment that follows an own
  rule the transaction sheet changes only that payment.
  An own or learned rule applies only to `kind = normal`: a transfer between own accounts or a
  card settlement stays what it is (1.19.1); a rule on an own account number is refused.
  `POST /own-rules/preview[?all=1]` (nothing saved) → `{count, changed, months, from, examples,
  label, skipped}` (`skipped`: transfers and settlements it fits but never moves): payments that fit, how many would move in how many months, the newest 3 (or all,
  max 500; moving ones first). `POST /own-rules {…, retro}`: by default also on existing
  payments; `retro: false` ("alleen vanaf nu") stores `since_date` = today and leaves earlier
  payments alone. The same condition again replaces the rule. `PATCH /own-rules/{id}`
  (bakje, threshold, tag), `DELETE /own-rules/{id}` = undo: the engine puts every payment back
  and the tags the rule added (`added_tags`) are removed. Second entry: "Maak regel…" in the
  transaction sheet and the context menu, prefilled (merchant, else counter account, else
  text). The + also offers "Rekening van ons" (the account sheet, role afterwards) and "Vaste
  last" (an abonnement met de hand). Transfers to a potje are not a rule kind: potjes are never
  linked to transfers (DECISIONS 2026-12-05).

## 14. Calendar, yearly cost, recap (added later; additive)

**Payment calendar.** `GET /api/calendar?period=YYYY-MM` →
```ts
{ period: Period,
  days: [{ date, items: [{ key, name, merchant_key, category_id, direction: "out"|"in",
                           amount_cents /* signed like the payment */,
                           status: "paid"|"expected"|"missed",
                           transaction_id: number|null }] }],   // only days that have items
  out: { paid_cents, expected_cents, missed_cents },             // positive totals
  in:  { paid_cents, expected_cents } }
```
Items are the recurring items (fixed-group expenses, recurring income, recurring savings
transfers) that fall in the period: `paid` when a matching payment exists in the period
(`transaction_id` set, date = the payment's date), `expected` when the next date lies after
"data today", `missed` when it lies more than 5 days before "data today" without a payment.
An item with a frequency shorter than the period appears once per occurrence.

**Vaste lasten screen (1.20).** Three views: Alle (the items, hero), Abonnementen and Checklist
(`?view=abo|checklist`; `controle` and `kijk` still open them), the segments always right under
the Transacties segments on the phone; Kalender is a button (toolbar, phone nav bar,
`?view=kalender`). Abonnementen: total without privately paid ones ("+ € x privé" apart), yearly
items as /jaar with ≈ /mnd, "↑ +x %" on a price change of the last 92 days, contracts > 1 year
without the subscriptions above. The detail of a subscription shows its `price_history`: a step
line from the start to today, every step with date and %, "+x % sinds start", "Totaal betaald
sinds …". Checklist: the status is the row's value, orange only for `basic` posts.

**Abonnementen and Checklist (1.17; "Controle" until 1.20).** `GET /subscriptions` (`recurring.subscriptions_json`):
the one list of running subscriptions (`recurring.subscription_items`: live items in Abonnementen
and Telecom plus every subscription entered by hand), totals equal to `/recurring` subscriptions,
per item `since`, `prices` (each new amount paid, when it changed), `paid` (bank | card |
private), `price_history` (1.19.1) `{steps:[{from_date, amount_cents, change_pct}], start_cents,
current_cents, change_cents, change_pct, since, paid_cents}` (amounts positive; a step is a real
change, > 2 % and > € 0.50; `paid_cents` = everything paid since the start; for a subscription
by hand from its price history and due days); `stopped`: recognised subscriptions that seem to
have ended ("Gestopt?").
`GET /checklist` (`services/checklist.py`, list in `classify/checklist.py`, sources: Nibud budget
examples, CBS, KvK, NN): per common fixed cost `found` (a live recurring item or private
subscription whose name has a keyword as whole word, or any item in its `bakje`; else a payment
in the last year by name or `methods`; generic words (`weak`: gemeente, kosten, ns, …) count
only for a recurring item or a payment in a fixed bakje), `missing` or `absent` (PUT/DELETE
`/checklist/{key}/absent`, table `checklist_absent`); `basic` marks the posts of almost every
household. Since 1.28 a post lists every fixed cost that fits (`items`, `per_month_cents` their
sum, `item` the first): linked by hand first (table `checklist_links`: key → merchant_key and/or
counterparty IBAN; `POST /checklist/{key}/links {transaction_id | recurring_key}`, `DELETE
/checklist/links/{id}`; one counterparty belongs to one post, so a new link moves it), then by
keyword in list order, then by bakje for a post still empty; a fixed cost counts at one post only.
A linked counterparty is also the post's payment when it has no fixed cost; `links` lists them.
Parties that bill for more posts (1.30, `checklist.PARTIES`: KPN, Odido, Ziggo, Delta → Internet
en tv; BSOB, BghU, SVHW, GBLT → both, at Gemeentelijke belastingen) count at the post the
household chose (review kind `party`, `PUT /checklist/parties/{party} {choice}`, `DELETE` to ask
again); with "both" the other post is `included` ("inbegrepen bij {post} ({partij})", found).
`signals.once_in_fixed`: payments in a fixed bakje in the last year that belong to no
recurring item and are the only payment to that name in all history, not when they may be
yearly (they fit a checklist post, or there are less than 13 months of history before them); `signals.looks_fixed`: live recurring
payments at a monthly to yearly rhythm, not variable, in a daily bakje (not Nog te sorteren).

**Yearly cost.** Every `RecurringItem` gets `per_year_cents` (positive, 12 × per month, or
the sum of a full year for non-monthly frequencies) and `GET /recurring` gets
`subscriptions: {per_month_cents, per_year_cents, private_per_month_cents, count}` for items in bakje `abonnementen`
and `telecom` and the subscriptions entered by hand. New insights `bank_fees` ("Dit jaar € 86 aan bankkosten", once the year's fee
total is ≥ €10, links to the payments) and `fx_costs` (currency-conversion costs found in card
payments abroad, only when the bank's text makes them identifiable; otherwise never shown).

**Recap ("Terugblik").** `GET /api/recap?period=YYYY-MM` and `GET /api/recap?year=YYYY` →
```ts
{ kind: "period"|"year", label, from, to, complete: boolean,
  totals: { income_cents, fixed_cents, daily_cents, saved_cents, repaid_cents, result_cents,
            net_cents, invested_cents, built_cents },     // result = over / tekort (§9); net (after saving) for compatibility
  previous: { label, ...the same fields } | null,
  categories: [{ category_id, cents, previous_cents|null, share }],      // spent desc
  movers: { up: [{ category_id, cents, previous_cents }], down: [...] }, // top 3 each
  merchants: [{ merchant_key, merchant_name, category_id, cents, count }],   // top 10
  largest: [Tx],                       // five largest single expenses, recurring ones excluded
  counts: { payments, merchants, days_without_spending },
  recurring: { per_month_cents /* what was really paid in fixed bakjes, averaged over the full
               periods of the range (1.26, M10); the total so far when none is full */, months,
               new: RecurringItem[], ended: RecurringItem[],
               changed: RecurringItem[] },
  savings: { saved_cents, invested_cents, repaid_cents, built_cents,
             rate /* built / income, 0..1 */, goals: [{ id, name, emoji, added_cents,
             saldo_cents, target_cents, reached: boolean }] },
  networth: { start_cents, end_cents, start_date, end_date } | null,   // the day before `from`
             // and the last day (or today): the period's own days (1.25, H1)
  months: [{ period, label, ...the totals fields }] | null,      // year recap only
  highlights: [{ emoji, title, detail|null }] }   // 3–6 short Dutch sentences
```
A recap exists for every complete period and for every calendar year with data; the current
period or year may be requested and has `complete: false`. A potje's `saldo_cents` is the
balance Potjes shows for a running period or year; for a past one the balance typed over from the
bank app when typed before the end (plus later entries), else the tracked entries; `reached`
only with a target. `GET /api/recap/index` →
`{periods: [{id, label}], years: [number]}` (newest first).
