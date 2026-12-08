// In-browser mock of the complete SPEC §10 API. Mutations live in memory until reload.
// Calculations follow SPEC §8–9 closely enough to exercise every screen; they are not the
// reference implementation (the backend is).
//
// Start states (URL): ?mock=1 (logged in, 18 months of data), ?mock=login, ?mock=setup,
// ?mock=empty (logged in, no data; importing any .csv/.xml file loads the demo household).
// Mock password: demo1234. Latency: ?latency=ms (default 90–220 ms random).

import { generate } from './data.js';
import { mortgagePlan, annuity, isDeductible } from './mortgage-plan.js';
import { addDays, daysBetween, parseISO, shiftPeriod, monthLabel, todayISO, MONTHS, money, euros } from '../format.js';

const VERSION = '1.31.0-mock';
const PASSWORD = 'demo1234';

let db;
let auth;
let version = 0; // bumps on every mutation, invalidates caches
const memo = new Map();
const cached = (key, fn) => {
  const k = version + ':' + key;
  if (!memo.has(k)) { if (memo.size > 400) memo.clear(); memo.set(k, fn()); }
  return memo.get(k);
};
const touch = () => { version++; };

export function createMockHandler({ state = '1', latency = null } = {}) {
  const today = todayISO();
  db = generate({ today, empty: state === 'empty' || state === 'setup' });
  auth = { setup_required: state === 'setup', authenticated: state === '1' || state === 'empty' || state === 'true' || state === '' };
  return async (req) => {
    const delay = latency != null ? Number(latency) : 90 + Math.random() * 130;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    try {
      return handle(req);
    } catch (e) {
      if (e && e.status) return { status: e.status, data: { error: { code: e.code, message: e.message } } };
      console.error('[mock]', e);
      return { status: 500, data: { error: { code: 'internal', message: 'Er ging iets mis.' } } };
    }
  };
}

const fail = (status, code, message) => { const e = new Error(message); e.status = status; e.code = code; throw e; };
const ok = (data, status = 200) => ({ status, data });

/* ======================================================================================
   Lookups
   ====================================================================================== */

const catById = (id) => db.categories.find((c) => c.id === id);
const catByKey = (key) => db.categories.find((c) => c.key === key);
const accById = (id) => db.accounts.find((a) => a.id === id);
// the role of a savings account (db.SCHEMA_V22): pots | fixed (deposito) | other (for someone else)
const roleOf = (a) => (a?.type === 'savings' ? a.role || (a.locked ? 'fixed' : 'pots') : 'pots');
const tagIdsOf = (txId) => db.tx_tags.filter(([t]) => t === txId).map(([, g]) => g);

function isCashflow(tx) {
  const a = accById(tx.account_id);
  if (!a || a.hidden) return false;
  return a.type === 'checking' || (a.type === 'credit' && tx.manual);
}

// marked as subscription: cleaned description (services/recurring.py _potje)
const descKey = (d) => (d || '').toLowerCase().replace(/referentie.*$|kenmerk.*$|\d+|[^\p{L}\s]/gu, ' ')
  .replace(/\b(jan(uari)?|feb(ruari)?|maart|mrt|apr(il)?|mei|jun(i)?|jul(i)?|aug(ustus)?|sep(t(ember)?)?|okt(ober)?|nov(ember)?|dec(ember)?)\b/g, ' ').split(/\s+/).filter(Boolean).join(' ').slice(0, 40);
const pinAmounts = (pin) => new Set([pin.amount_cents, ...(pin.earlier || [])]);
const pinLike = (pin, t) => t.merchant_key === pin.merchant_key && (!pin.iban || (t.counterparty_iban || null) === pin.iban) && descKey(t.description) === pin.desc_key && !t.manual && t.kind !== 'settlement';
const pinMatch = (pin, t) => pinAmounts(pin).has(t.amount_cents) && pinLike(pin, t);
const pinFields = (t) => ({ merchant_key: t.merchant_key, iban: t.counterparty_iban || null, amount_cents: t.amount_cents, desc_key: descKey(t.description) });

// subscriptions entered by hand (services/manual_subs.py); with a credit card (1.17) Cents adds
// the card purchase on every due day (`manual_sub_id`), so that part of the settlement is explained
const SUB_FREQ = { weekly: [7, 52], '4-weekly': [28, 13], monthly: [0, 12], yearly: [0, 1] };
function subStep(r, n) {
  if (r.frequency === 'weekly' || r.frequency === '4-weekly') return addDays(r.start_date, SUB_FREQ[r.frequency][0] * n);
  const months = (r.frequency === 'yearly' ? 12 : 1) * n; const d0 = Number(r.start_date.slice(8, 10)); const [y, mo] = r.start_date.split('-').map(Number);
  const t = new Date(Date.UTC(y, mo - 1 + months, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d0, last)).padStart(2, '0')}`;
}
/** Payment days from the start (not before `floor`) up to and including `until` and the end date. */
function subDueDates(r, until, floor = null) {
  const out = [];
  for (let n = 0, d = r.start_date; d <= until && (!r.end_date || d <= r.end_date) && n < 5000; d = subStep(r, ++n)) if (!floor || d >= floor) out.push(d);
  return out;
}
// the price history of a subscription (db manual_sub_prices, 1.19.1): [{from_date, amount_cents}]
const subPrices = (r) => (r.prices && r.prices.length ? r.prices : [{ from_date: r.start_date, amount_cents: r.amount_cents }]);
function subPriceOn(r, d) {
  let found = subPrices(r)[0].amount_cents;
  for (const p of subPrices(r)) if (p.from_date <= d) found = p.amount_cents;
  return found;
}
/** A new price from `from` on (null, or on/before the start: a correction of every price). */
function subSetPrice(r, cents, from) {
  const prices = subPrices(r).map((p) => ({ ...p }));
  if (!from || from <= r.start_date) r.prices = [{ from_date: r.start_date, amount_cents: cents }];
  else r.prices = [...prices.filter((p) => p.from_date < from), { from_date: from, amount_cents: cents }];
  r.amount_cents = r.prices.at(-1).amount_cents;
}
const pct = (a, b) => (b ? Math.round(((a - b) / b) * 1000) / 10 : null);
/** recurring.price_summary: every price with its start and change, first/current, paid since start. */
function priceSummary(steps, paid) {
  const out = [];
  for (const [d, c0] of steps) {
    const c = Math.abs(c0);
    if (out.length && out.at(-1).amount_cents === c) continue;
    out.push({ from_date: d, amount_cents: c, change_pct: out.length ? pct(c, out.at(-1).amount_cents) : null });
  }
  const start = out[0]?.amount_cents ?? 0; const current = out.at(-1)?.amount_cents ?? 0;
  return { steps: out, start_cents: start, current_cents: current, change_cents: current - start, change_pct: pct(current, start),
    since: out[0]?.from_date ?? null, paid_cents: Math.abs(paid) };
}
const subCard = (r) => (r.card_account_id && accById(r.card_account_id)?.type === 'credit' ? r.card_account_id : null);
function manualSubItem(r) {
  const today = db.today;
  const card = subCard(r);
  const from = card ? addDays(today, 1) : today;   // on the card today's purchase is already there
  let n = 0, next = r.start_date;
  while (next < from) next = subStep(r, ++n);
  const ended = (!!r.end_date && r.end_date < today) || (!!r.end_date && next > r.end_date);
  const hits = card ? (cached('subplan', subPlan).get(r.id)?.hits || []) : [];
  const txs = card ? db.transactions.filter((t) => t.manual_sub_id === r.id || hits.includes(t.id)).sort((a, b) => (a.date < b.date ? -1 : 1)) : [];
  const price = subPriceOn(r, today);
  const perYear = price * SUB_FREQ[r.frequency][1];
  return { key: `manual:${r.id}`, id: r.id, manual: true, name: r.name, merchant_key: txs.at(-1)?.merchant_key ?? null, category_id: r.category_id, direction: 'out',
    amount_cents: -price, frequency: r.frequency, per_month_cents: -Math.round(perYear / 12), per_year_cents: perYear,
    start_date: r.start_date, end_date: r.end_date, paid_from: r.paid_from, card_account_id: card,
    last_date: txs.at(-1)?.date ?? (ended ? r.end_date : null), next_date: ended ? null : next,
    day_of_month: r.frequency === 'monthly' ? Number(r.start_date.slice(8, 10)) : null, status: ended ? 'ended' : 'active',
    variable: false, count: card ? txs.length : null, change: null, own_account: false, via_card: !!card, tx_ids: txs.map((t) => t.id),
    prices: subPrices(r).map((p) => ({ ...p })),
    price_history: priceSummary(subPrices(r).map((p) => [p.from_date, p.amount_cents]), subDueDates(r, today).reduce((sum, d) => sum + subPriceOn(r, d), 0)) };
}
const manualSubItems = () => (db.manual_subs || []).slice().sort((a, b) => a.name.localeCompare(b.name)).map(manualSubItem);
const privateSubItems = () => manualSubItems().filter((i) => !i.via_card);
const subSameAmount = (amount, t) => Math.abs(-t.amount_cents - amount) <= Math.max(100, 0.05 * amount);
function subSameName(name, t) {
  const a = merchantKeyOf(name); const b = merchantKeyOf([t.merchant_name, t.description, t.merchant_key].filter(Boolean).join(' '));
  if (!a || !b) return false;
  const m = merchantKeyOf(t.merchant_name || '');
  if (b.includes(a) || (m && a.includes(m))) return true;
  const first = a.split(' ')[0];
  return first.length >= 3 && b.split(' ').includes(first);
}
/** A real card purchase with the subscription's name that is its payment of `day` (manual_subs.same_purchase). */
const samePurchase = (name, amount, day, t) => Math.abs(daysBetween(day, t.date)) <= 7 && subSameAmount(amount, t) && subSameName(name, t);
/** By name within a week, else the only one of about that amount within three days (manual_subs._match). */
function subMatch(r, amount, d, real) {
  const named = real.filter((t) => samePurchase(r.name, amount, d, t));
  if (named.length) return named.sort((x, y) => Math.abs(daysBetween(d, x.date)) - Math.abs(daysBetween(d, y.date)))[0];
  const near = real.filter((t) => Math.abs(daysBetween(d, t.date)) <= 3 && subSameAmount(amount, t));
  return near.length === 1 ? near[0] : null;
}
/** First day of the month of the first real transaction (the checking account's when there is one). */
function subHistoryStart() {
  const real = db.transactions.filter((t) => !t.manual_sub_id);
  const chk = real.filter((t) => accById(t.account_id)?.type === 'checking');
  const first = (chk.length ? chk : real).reduce((m, t) => (!m || t.date < m ? t.date : m), null);
  return first ? first.slice(0, 8) + '01' : null;
}
/** sub id -> {acc, want: Map(day -> cents), hits: [real ids]} (manual_subs._plan). */
function subPlan() {
  const floor = subHistoryStart() || db.today.slice(0, 8) + '01';
  const realBy = new Map();
  const out = new Map();
  for (const r of db.manual_subs || []) {
    const acc = subCard(r); if (!acc) continue;
    if (!realBy.has(acc)) realBy.set(acc, db.transactions.filter((t) => t.account_id === acc && !t.manual_sub_id && t.amount_cents < 0 && (t.kind || 'normal') === 'normal').sort((a, b) => (a.date < b.date ? -1 : 1)));
    const real = realBy.get(acc);
    const want = new Map(); const hits = [];
    for (const d of subDueDates(r, db.today, floor)) {
      const amount = subPriceOn(r, d);
      const hit = subMatch(r, amount, d, real);
      if (hit) { real.splice(real.indexOf(hit), 1); hits.push(hit.id); } else want.set(d, amount);
    }
    out.set(r.id, { acc, want, hits });
  }
  return out;
}
/** Card purchases of the card subscriptions up to today: add what is missing, remove what no
 *  longer fits (manual_subs.materialize). Returns the number of changes. */
function materializeSubs() {
  if (!db) return 0;
  let changed = 0;
  const plan = subPlan();
  const subs = new Map((db.manual_subs || []).map((r) => [r.id, r]));
  const drop = new Set(db.transactions.filter((t) => t.manual_sub_id && !plan.has(t.manual_sub_id)).map((t) => t.id));
  for (const [sid, { acc, want }] of plan) {
    const r = subs.get(sid);
    const have = db.transactions.filter((t) => t.manual_sub_id === sid);
    for (const t of have) {
      if (!want.has(t.date) || t.account_id !== acc || t.amount_cents !== -want.get(t.date) || t.description !== r.name) drop.add(t.id);
      else if (r.category_id && t.category_id !== r.category_id) { t.category_id = r.category_id; t.category_source = 'user'; changed++; }
    }
    const keep = new Set(have.filter((t) => !drop.has(t.id)).map((t) => t.date));
    for (const d of [...want.keys()].filter((d) => !keep.has(d)).sort()) {
      const id = ++db.seq.tx;
      db.transactions.push({ id, account_id: acc, date: d, value_date: d, amount_cents: -want.get(d), balance_after_cents: null,
        merchant_name: r.name, merchant_key: merchantKeyOf(r.name), counterparty_name: null, counterparty_iban: null, description: r.name,
        raw_description: null, method: 'card', city: null, category_id: r.category_id ?? catByKey('unsorted').id,
        category_source: r.category_id ? 'user' : 'none', kind: 'normal', transfer_account_id: null, goal_id: null, note: null, manual: 1,
        manual_sub_id: r.id, mcc: null, pay_type: null, bank_code: null, wallet: null, bank_category: null, mandate_id: null, import_id: null, seq: id });
      changed++;
    }
  }
  if (drop.size) { db.transactions = db.transactions.filter((t) => !drop.has(t.id)); changed += drop.size; }
  if (changed) touch();
  return changed;
}


function serializeTx(tx) {
  return {
    id: tx.id, account_id: tx.account_id, date: tx.date, amount_cents: tx.amount_cents,
    merchant_name: tx.merchant_name, merchant_key: tx.merchant_key, counterparty_iban: tx.counterparty_iban,
    description: tx.description, method: tx.method, city: tx.city, category_id: tx.category_id,
    category_source: tx.category_source, kind: tx.kind, transfer_account_id: tx.transfer_account_id,
    tag_ids: tagIdsOf(tx.id), goal_id: tx.goal_id, note: tx.note, manual: tx.manual, manual_sub_id: tx.manual_sub_id ?? null,
    balance_after_cents: tx.balance_after_cents, book_date: tx.book_date ?? null,
    spread_months: possessionLinks().get(tx.id)?.role === 'purchase' ? null : tx.spread_months ?? null,
    possession: possessionLinks().get(tx.id) || null,
    once: tx.once == null ? null : !!tx.once,
  };
}
// api/transactions.savings_linked (natelling HOOG-3): a checking row linked to an own savings account
// the same accounts as Gespaard: hidden ones count nowhere (L1 1.30)
const savingsLinked = (t) => accById(t.account_id)?.type === 'checking' && !accById(t.account_id).hidden
  && accById(t.transfer_account_id)?.type === 'savings' && !accById(t.transfer_account_id).hidden
  && roleOf(accById(t.transfer_account_id)) !== 'other';

/* ======================================================================================
   Periods (SPEC §8)
   ====================================================================================== */

const startDay = () => db.settings.month_start_day || 1;

function periodStart(id) {
  const sd = startDay();
  const startMonth = sd <= 15 ? id : shiftPeriod(id, -1);
  return `${startMonth}-${String(sd).padStart(2, '0')}`;
}
function periodOf(date) {
  const sd = startDay();
  const day = Number(date.slice(8, 10));
  const startMonth = day >= sd ? date.slice(0, 7) : shiftPeriod(date.slice(0, 7), -1);
  return sd <= 15 ? startMonth : shiftPeriod(startMonth, 1);
}
/** periods.recent_since (1.29): the running month and the 3 full months before it. */
function recentSince() { return periodStart(shiftPeriod(currentPeriod(), -3)); }
// periods.months_since: "de laatste n maanden" = the running month and the n full months before it (L4 1.30)
function monthsSince(n) { return periodStart(shiftPeriod(currentPeriod(), -n)); }
function periodBounds(id) {
  const from = periodStart(id);
  const to = addDays(periodStart(shiftPeriod(id, 1)), -1);
  return { from, to };
}
function dataToday() {
  // periods.last_imported (natelling L6): imported checking rows, never after today; savings only without them
  const latest = (types) => db.transactions.reduce((m, t) => (!t.manual && t.date <= db.today && t.date > m && types.includes(accById(t.account_id)?.type) && !accById(t.account_id)?.hidden ? t.date : m), '0000');
  let last = latest(['checking']);
  if (last === '0000') last = latest(['checking', 'savings']);
  if (last === '0000') return db.today;
  const d = addDays(last, 3);
  return d < db.today ? d : db.today;
}
// the data range is the checking account's (periods.data_range, H3 audit 2026-12): interest on a
// savings account alone makes no month
const onChecking = (t) => accById(t.account_id)?.type === 'checking';
const MONTHS_SHORT = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
const dayText = (d) => `${Number(d.slice(8, 10))} ${MONTHS_SHORT[Number(d.slice(5, 7)) - 1]}`;
// periods.label_with_dates: "november 2026 (25 okt – 24 nov)" when the month does not start on the 1st
function labelWithDates(id) {
  if ((db.settings.month_start_day || 1) === 1) return monthLabel(id);
  const { from, to } = periodBounds(id);
  return `${monthLabel(id)} (${dayText(from)} – ${dayText(to)})`;
}
function firstPeriod() {
  const first = db.transactions.reduce((m, t) => (!t.manual_sub_id && onChecking(t) && t.date < m ? t.date : m), '9999');
  return first === '9999' ? periodOf(db.today) : periodOf(first);
}
const currentPeriod = () => periodOf(db.today);

function periodObj(id) {
  const { from, to } = periodBounds(id);
  const cur = currentPeriod();
  const days_total = daysBetween(from, to) + 1;
  const is_current = id === cur;
  const day_index = is_current ? daysBetween(from, db.today) + 1 : days_total;
  const first = firstPeriod();
  return {
    id, label: monthLabel(id), label_dates: labelWithDates(id), from, to, is_current, day_index, days_total,
    data_until: dataToday() < to ? dataToday() : to,      // summary._period_json (L8, 1.29)
    prev: id > first ? shiftPeriod(id, -1) : null,
    next: id < cur ? shiftPeriod(id, 1) : null,
  };
}

/** The first period fully covered by data: fixed costs come right after payday, so data that
 *  starts more than three days in misses them (services/ledger.py first_complete). */
const FIRST_GRACE_DAYS = 3;
function firstComplete() {
  const first = db.transactions.reduce((m, t) => (!t.manual_sub_id && onChecking(t) && t.date < m ? t.date : m), '9999');
  if (first === '9999') return null;
  const p = periodOf(first);
  return first > addDays(periodStart(p), FIRST_GRACE_DAYS) ? shiftPeriod(p, 1) : p;
}
/** Periods with a cash-flow transaction; one without is a gap in the imports, not a quiet month. */
function periodsWithData() {
  // a generated card-abo purchase (manual_sub_id) makes no month (ledger Flows.real, natelling L7)
  return cached('withData', () => new Set(db.transactions.filter((t) => isCashflow(t) && !t.manual_sub_id && !['savings', 'investment'].includes(accById(t.account_id)?.type)).map((t) => periodOf(t.book_date ?? t.date))));
}
/** Complete periods before `id` that have data, most recent first (max n). */
function previousComplete(id, n = 6) {
  const fc = firstComplete();
  if (!fc) return [];
  const out = [];
  const cur = currentPeriod();
  const withData = periodsWithData();
  let p = shiftPeriod(id, -1);
  while (p >= fc && out.length < n) {
    if (p < cur && withData.has(p)) out.push(p);
    p = shiftPeriod(p, -1);
  }
  return out;
}

/** Next date of a monthly payment: the usual day of the month, read around the turn of the
 *  month when it falls there (28, 30, 1, 2), at least 15 days on (services/recurring.py). */
function usualDay(dates) {
  let days = dates.slice(-6).map((d) => Number(d.slice(8, 10)));
  if (Math.max(...days) - Math.min(...days) > 15) days = days.map((d) => (d > 15 ? d : d + 31));
  const usual = Math.trunc(median(days));
  return usual > 31 ? usual - 31 : usual;
}
function nextMonthly(dates) {
  const usual = usualDay(dates);
  const last = dates.at(-1);
  let ym = last.slice(0, 7);
  for (let k = 0; k < 3; k++) {
    const dim = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).getUTCDate();
    const cand = `${ym}-${String(Math.min(usual, dim)).padStart(2, '0')}`;
    if (cand > addDays(last, 15)) return cand;
    ym = shiftPeriod(ym, 1);
  }
  return addDays(last, 30);
}

/** Income that usually comes in the first week of a period but this time came up to three days
 *  before it counts in the period it is meant for (services/ledger.py _early_income). */
const EARLY_DAYS = 3;
function earlyIncome() {
  return cached('early', () => {
    const series = new Map();
    for (const t of db.transactions) {
      if (!isCashflow(t) || t.amount_cents <= 0 || !t.merchant_key || catById(t.category_id)?.grp !== 'income') continue;
      if (!series.has(t.merchant_key)) series.set(t.merchant_key, []);
      series.get(t.merchant_key).push(t);
    }
    const early = new Map();
    for (const txs of series.values()) {
      if (txs.length < 3) continue;
      const d = (t) => t.book_date ?? t.date;
      const near = txs.filter((t) => daysBetween(periodStart(periodOf(d(t))), d(t)) <= 6).length;
      if (near < 0.6 * txs.length) continue;
      for (const t of txs) {
        const p = periodOf(d(t));
        if (daysBetween(d(t), periodBounds(p).to) <= EARLY_DAYS) early.set(t.id, shiftPeriod(p, 1));
      }
    }
    return early;
  });
}

/* ======================================================================================
   Cash flow (SPEC §7, §9)
   ====================================================================================== */

function settlementUnexplained() {
  return cached('settle', () => {
    // per credit card: a settlement explains that card's oldest open manual purchases first; one
    // still open after two settlements no longer counts as open (services/ledger.py STALE_CYCLES)
    const map = new Map();
    const byAccount = new Map();
    const isSettle = (t) => t.kind === 'settlement';
    const list = db.transactions
      .filter((t) => (accById(t.account_id)?.type === 'credit' && t.manual) || isSettle(t))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (isSettle(a) - isSettle(b)) || a.id - b.id));
    for (const t of list) {
      const acc = isSettle(t) ? t.transfer_account_id : t.account_id;
      const st = byAccount.get(acc) || { outstanding: 0, unexplained: 0, last: null, open: [], spare: 0, stale: [] };
      const take = (cents) => {
        let used = 0;
        while (st.open.length && used < cents) {
          const x = st.open[0];
          const part = Math.min(x.left, cents - used);
          x.left -= part; used += part;
          if (x.left <= 0) st.open.shift();
        }
        return used;
      };
      if (isSettle(t)) {
        const pay = -t.amount_cents;
        const explained = pay > 0 ? take(pay) : 0;
        st.unexplained += pay - explained;
        st.last = pay - explained;
        map.set(t.id, pay - explained);
        for (const x of st.open) x.seen += 1;
        for (const x of st.open.filter((y) => y.seen >= 2)) {
          st.open.splice(st.open.indexOf(x), 1);
          st.stale.push({ id: x.tx.id, date: x.tx.date, open_cents: x.left });
        }
      } else if (t.amount_cents < 0) {
        const use = Math.min(st.spare, -t.amount_cents);
        st.spare -= use;
        if (-t.amount_cents > use) st.open.push({ tx: t, left: -t.amount_cents - use, seen: 0 });
      } else {
        st.spare += t.amount_cents - take(t.amount_cents);
      }
      st.outstanding = st.open.reduce((s2, x) => s2 + x.left, 0) - st.spare;
      byAccount.set(acc, st);
    }
    return { map, byAccount };
  });
}

/* Costs over time (SPEC §7.4; services/spread.py): spread payments and possessions */
const pIndex = (pid) => { const [y, m] = pid.split('-').map(Number); return y * 12 + m - 1; };
function spreadAmounts(total, months, keep = 0, curve = null) {
  const base = Math.max(0, total - Math.max(0, Math.min(keep || 0, total)));
  if (curve === 'front' && months > 1) {
    // services/spread.py: sum of the years' digits, leftover cents to the first parts
    const whole = (months * (months + 1)) / 2;
    const parts = Array.from({ length: months }, (_, i) => Math.floor((base * (months - i)) / whole));
    let left = base - parts.reduce((a, b) => a + b, 0);
    for (let i = 0; left > 0; i++, left--) parts[i] += 1;
    return parts;
  }
  const q = Math.floor(base / months); const r = base % months;
  return Array.from({ length: months }, (_, i) => q + (i < r ? 1 : 0));
}
/** The purchase payments of a possession: the first (tx_id), then the others by date (asset_payments). */
function purchasePayments(a) {
  const extra = (a.extra_tx_ids || []).map((id) => db.transactions.find((t) => t.id === id)).filter(Boolean)
    .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.id - y.id)).map((t) => t.id);
  return [...(a.tx_id ? [a.tx_id] : []), ...extra];
}
const paidFor = (a) => -purchasePayments(a).reduce((s, id) => s + (db.transactions.find((t) => t.id === id)?.amount_cents || 0), 0);
function assetOwnerOf(txId) {
  return db.assets.find((a) => a.kind === 'possession' && (a.sale_tx_id === txId || purchasePayments(a).includes(txId)))?.id ?? null;
}
function possessionLinks() {
  return cached('poss:links', () => {
    const m = new Map();
    for (const a of db.assets) if (a.kind === 'possession') {
      for (const t of purchasePayments(a)) m.set(t, { asset_id: a.id, name: a.name, role: 'purchase' });
      if (a.sale_tx_id) m.set(a.sale_tx_id, { asset_id: a.id, name: a.name, role: 'sale' });
    }
    return m;
  });
}
function possessionPlan(a) {
  const sale = a.sale_tx_id ? db.transactions.find((t) => t.id === a.sale_tx_id) : null;
  return { months: a.life_months || 96, total: a.price_cents || 0, keep: a.residual_cents || 0, curve: a.curve || null, start: a.start_date,
    sale_date: sale ? sale.date : a.sale_date || null, sale_cents: sale ? sale.amount_cents : a.sale_cents ?? null };
}
function spreadSchedule(plan, startPid) {
  const parts = spreadAmounts(plan.total, plan.months, plan.keep, plan.curve);
  const saleK = plan.sale_date && plan.sale_cents != null ? Math.max(0, pIndex(periodOf(plan.sale_date)) - pIndex(startPid)) : null;
  const upto = saleK == null ? parts.length : Math.min(saleK, parts.length);
  const out = [];
  for (let k = 0; k < upto; k++) out.push({ pid: shiftPeriod(startPid, k), k, cents: parts[k], role: 'part' });
  if (saleK != null) out.push({ pid: shiftPeriod(startPid, saleK), k: saleK, role: 'sale', cents: plan.total - parts.slice(0, upto).reduce((s, v) => s + v, 0) - plan.sale_cents });
  return out;
}
const isSpread = (t) => t.spread_months > 1 && t.amount_cents < 0 && !possessionLinks().has(t.id);
function periodParts(pid) {
  return cached('parts:' + pid, () => {
    const out = [];
    for (const t of db.transactions) {
      if (!isSpread(t) || !isCashflow(t) || !['fixed', 'daily'].includes(catById(t.category_id)?.grp)) continue;
      for (const s of spreadSchedule({ months: t.spread_months, total: -t.amount_cents, keep: 0 }, periodOf(t.date))) {
        if (s.pid === pid) out.push({ kind: 'spread', index: s.k + 1, months: t.spread_months, role: s.role, cents: s.cents, total_cents: -t.amount_cents,
          name: t.merchant_name, asset_id: null, tx_id: t.id, date: s.k === 0 ? t.date : periodBounds(pid).from, period: pid, category_id: t.category_id });
      }
    }
    for (const a of db.assets) {
      if (a.kind !== 'possession') continue;
      const plan = possessionPlan(a);
      if (!plan.start || !plan.total) continue;
      const cat = catById(a.category_id) && ['fixed', 'daily'].includes(catById(a.category_id).grp) ? a.category_id : catByKey('unsorted').id;
      for (const s of spreadSchedule(plan, periodOf(plan.start))) {
        if (s.pid === pid) out.push({ kind: 'possession', index: s.k + 1, months: plan.months, role: s.role, cents: s.cents, total_cents: plan.total,
          name: a.name, asset_id: a.id, tx_id: a.tx_id || -a.id, date: s.role === 'sale' ? plan.sale_date : s.k === 0 ? plan.start : periodBounds(pid).from,
          period: pid, category_id: cat });
      }
    }
    return out;
  });
}
function possessionValue(a, day) {
  const plan = possessionPlan(a);
  if (!plan.start || day < plan.start) return null;
  if (plan.sale_date && day >= plan.sale_date) return 0;
  const parts = spreadAmounts(plan.total, plan.months, plan.keep, plan.curve);
  const p = periodOf(day);
  const k = pIndex(p) - pIndex(periodOf(plan.start));
  if (k >= parts.length) return plan.total - parts.reduce((s, v) => s + v, 0);
  const { from, to } = periodBounds(p);
  const begin = k === 0 ? plan.start : from;
  const frac = daysBetween(begin, day) / Math.max(1, daysBetween(begin, addDays(to, 1)));
  return plan.total - parts.slice(0, k).reduce((s, v) => s + v, 0) - Math.round(parts[k] * frac);
}
function spreadInfo(t) {
  const link = possessionLinks().get(t.id);
  if (link) {
    const a = db.assets.find((x) => x.id === link.asset_id);
    const plan = possessionPlan(a);
    const first = periodOf(plan.start);
    return { kind: 'possession', role: link.role, asset_id: a.id, name: a.name, emoji: a.emoji, months: plan.months, residual_cents: plan.keep,
      price_cents: plan.total, monthly_cents: spreadAmounts(plan.total, plan.months, plan.keep, plan.curve)[0], value_cents: possessionValue(a, db.today),
      from: first, to: shiftPeriod(first, plan.months - 1), sold: !!plan.sale_date, sale_date: plan.sale_date, sale_cents: plan.sale_cents, category_id: a.category_id, payments: purchasePayments(a).length };
  }
  if (!isSpread(t)) return null;
  const first = periodOf(t.date);
  return { kind: 'spread', months: t.spread_months, monthly_cents: spreadAmounts(-t.amount_cents, t.spread_months)[0], from: first, to: shiftPeriod(first, t.spread_months - 1) };
}

// Eenmalig (ledger.py, 1.27): `typical` leaves the one-offs out, for every average, median and norm
function flows(pid, typical = false) {
  return cached('flows:' + pid + (typical ? ':t' : ''), () => {
    const { from, to } = periodBounds(pid);
    const splits = allSplits();
    const savingRows = [];
    const res = { income: 0, unsortedIncome: 0, fixed: 0, daily: 0, saved: 0, invested: 0, unlinked: 0, repaid: 0, aside: 0, bought: 0, once: 0, onceFixed: 0, onceBuilt: 0, onceIncome: 0, card: 0, spreadFixed: 0, spreadDaily: 0, cats: new Map(), incomeCats: new Map(), savedCats: new Map(), dailyByDay: new Map(), resultByDay: new Map(), repaidCats: new Map() };
    const unexplained = settlementUnexplained().map;
    const ccCat = catByKey('creditcard');
    const addCat = (map, id, cents) => {
      const e = map.get(id) || { cents: 0, count: 0 };
      e.cents += cents; e.count += 1; map.set(id, e);
    };
    res.spendRows = [];          // fixed and daily spending by day (summary.spent_until)
    const spend = (date, id, cents, txId) => { addCat(res.cats, id, cents); res.spendRows.push({ date, id, cents, txId }); };
    const links = possessionLinks();
    // income − fixed − daily per day (services/ledger.py result_by_day)
    const res_ = (date, cents) => res.resultByDay.set(date, (res.resultByDay.get(date) || 0) + cents);
    for (const p of periodParts(pid)) {
      res_(p.date, -p.cents);
      const c = catById(p.category_id);
      if (c.grp === 'fixed') { res.fixed += p.cents; res.spreadFixed += p.cents; } else { res.daily += p.cents; res.spreadDaily += p.cents; res.dailyByDay.set(p.date, (res.dailyByDay.get(p.date) || 0) + p.cents); }
      spend(p.date, c.id, p.cents, null);
    }
    const early = earlyIncome();
    for (const t0 of db.transactions) {
      // the ledger counts a transaction on its book date; early income in the period it is for
      const ep = early.get(t0.id);
      const d = t0.book_date ?? t0.date;
      if (ep ? ep !== pid : (d < from || d > to)) continue;
      let t = ep ? { ...t0, date: from } : (d === t0.date ? t0 : { ...t0, date: d });
      // interest on a savings or investment account is income (services/ledger.py bucket)
      const acc = accById(t.account_id);
      if (acc && (acc.type === 'savings' || acc.type === 'investment') && !acc.hidden && roleOf(acc) !== 'other' && t.method === 'interest' && t.amount_cents > 0) {
        const c = catById(t.category_id);
        const ic = c?.grp === 'income' ? c : catByKey('inkomen-overig');
        res.income += t.amount_cents; addCat(res.incomeCats, ic.id, t.amount_cents); res_(t.date, t.amount_cents);
        continue;
      }
      if (!isCashflow(t)) continue;
      // a possession bought (or sold) from checking: no spending, but the money is gone (M3 1.30)
      if (links.has(t.id)) { if (!typical && acc?.type === 'checking') res.bought -= t.amount_cents; continue; }
      if (isSpread(t)) continue;
      if (typical && t.once === 1) {
        // one payment with the regular mortgage payment and an extra aflossing: only the extra
        // part is Eenmalig, the regular payment stays a fixed cost (ledger.py regular_part, 1.28)
        const x = extraOf(t0);
        if (!(x > 0 && -t.amount_cents > x)) continue;
        t = { ...t, amount_cents: t.amount_cents + x };
      }
      const amt = t.amount_cents;
      if (t.kind === 'settlement') {
        const u = unexplained.get(t.id) || 0;
        if (u > 0) { res_(t.date, -u); res.daily += u; res.card += u; spend(t.date, ccCat.id, u, t.id); res.dailyByDay.set(t.date, (res.dailyByDay.get(t.date) || 0) + u); }
        continue;
      }
      let c = catById(t.category_id) || catByKey('unsorted');
      // money to an account for someone else has left the household: Kinderen (back: other
      // income), also when put in Sparen by hand (ledger._for_someone_else, 1.19.1)
      if (t.transfer_account_id && roleOf(accById(t.transfer_account_id)) === 'other' && ['saving', 'internal'].includes(c.grp)) {
        c = catByKey(amt < 0 ? 'kinderen' : 'inkomen-overig') || c;
      }
      // a payment to an investment account is Belegd, whatever its bakje (natelling M1, 1.27)
      if (acc?.type === 'checking' && accById(t.transfer_account_id)?.type === 'investment' && c.grp !== 'saving') c = catByKey('beleggen') || c;
      if (c.grp === 'internal') continue;
      // unsorted money in lowers daily spending (a tikkie); from € 500 it is income (services/ledger.py)
      if (c.key === 'unsorted' && amt >= 50000) { res_(t.date, amt); res.income += amt; res.unsortedIncome += amt; addCat(res.incomeCats, c.id, amt); continue; }
      if (c.key === 'unsorted' && amt > 0) { res_(t.date, amt); res.daily -= amt; spend(t.date, c.id, -amt, t.id); res.dailyByDay.set(t.date, (res.dailyByDay.get(t.date) || 0) - amt); continue; }
      if (c.grp === 'income') { res.income += amt; addCat(res.incomeCats, c.id, amt); res_(t.date, amt); }
      else if (c.grp === 'fixed') {
        // Mortgage and linked debts (SPEC §7.2, §7.3): the full payment is a fixed cost (1.15); the
        // repaid share is only noted as "waarvan aflossing"
        const rep = amt < 0 && accById(t.account_id)?.type === 'checking' && splits.has(t.merchant_key) ? repaidOf(t) : 0;
        res.fixed += -amt; spend(t.date, c.id, -amt, t.id); res_(t.date, amt);
        if (rep) { res.repaid += rep; res.repaidCats.set(c.id, (res.repaidCats.get(c.id) || 0) + rep); }
      }
      else if (c.grp === 'daily') {
        res.daily -= amt; spend(t.date, c.id, -amt, t.id); res_(t.date, amt);
        res.dailyByDay.set(t.date, (res.dailyByDay.get(t.date) || 0) - amt);
      } else if (c.grp === 'saving') { res.savedCats.set(c.id, (res.savedCats.get(c.id) || 0) - amt); savingRows.push(t); }
    }
    applySaving(pid, res, savingRows, typical);
    if (!typical && (db.transactions.some((t) => t.once === 1) || possessionLinks().size)) {
      const t = flows(pid, true);
      res.once = (res.fixed + res.daily) - (t.fixed + t.daily);
      res.onceFixed = res.fixed - t.fixed;
      res.onceBuilt = builtOf(res) - builtOf(t);
      res.onceIncome = res.income - t.income;
    }
    return res;
  });
}
const typ = (pid) => flows(pid, true);
const onceJson = (f) => ({ spent_cents: f.once, fixed_cents: f.onceFixed, daily_cents: f.once - f.onceFixed, built_cents: f.onceBuilt, income_cents: f.onceIncome });

// Gespaard, the one definition (services/saving.py): net onto the savings accounts from their own
// rows (checking-side transfers fill in a missing mirror) plus the rest of the saving bakjes:
// how much the savings grew (no adding back of withdrawals, 1.15.1)
const SAVING_KEYS = ['from_checking', 'from_elsewhere', 'to_checking', 'to_elsewhere'];
const day0 = (t) => t.book_date ?? t.date;
// txquery.UNLINKED_WHERE (1.24): not (or no longer) linked to a savings account by its number
function isUnlinked(t) {
  const to = accById(t.transfer_account_id);
  if (t.transfer_account_id != null && !(to?.type === 'savings' && to.hidden)) return false;   // L3: a hidden one is no link
  if ((db.unlinked || []).includes(t.id)) return true;
  return accById(t.account_id)?.type === 'checking' && !accById(t.account_id).hidden && t.category_id === catByKey('sparen')?.id;   // L2 1.30
}
// transfers.find_transfer_account (1.24): a checking row is linked to a savings account by the
// account number only; a link that does not match it is dropped (engine.classify_all)
function relinkSavings() {
  const norm = (x) => (x || '').replace(/\s+/g, '').toUpperCase();
  const savings = db.accounts.filter((a) => a.type === 'savings');
  for (const t of db.transactions) {
    if (accById(t.account_id)?.type !== 'checking' || t.manual) continue;
    const hit = savings.find((a) => a.iban && norm(a.iban) === norm(t.counterparty_iban));
    const cur = accById(t.transfer_account_id);
    if (hit && t.transfer_account_id !== hit.id) {
      t.transfer_account_id = hit.id; t.kind = 'transfer';
      if (t.category_source !== 'user') t.category_id = catByKey(roleOf(hit) === 'other' ? (t.amount_cents < 0 ? 'kinderen' : 'inkomen-overig') : 'sparen').id;
    } else if (!hit && cur?.type === 'savings') {
      t.transfer_account_id = null; t.kind = 'normal';
    }
    // the account number leads (engine.classify, natelling HOOG-3): own savings stay saving
    if (hit && roleOf(hit) !== 'other' && !(t.category_source === 'user' && catById(t.category_id)?.grp === 'saving')) {
      t.category_id = catByKey('sparen').id;
      if (t.category_source === 'user') t.category_source = 'heuristic';
    }
  }
}

function savingAccounts(potjesOnly = false) {
  return cached('saving:accounts:' + potjesOnly, () => {
    // never money for someone else; potjesOnly: without fixed accounts either; a move to or from
    // one is "elsewhere" (saving.py)
    const roles = potjesOnly ? ['pots'] : ['pots', 'fixed'];
    const accType = (id) => {
      const a = id == null ? null : db.accounts.find((x) => x.id === id && !x.hidden);
      return !a ? null : a.type === 'savings' && !roles.includes(roleOf(a)) ? 'elsewhere' : a.type;
    };
    if (!db.accounts.some((a) => a.type === 'savings' && !a.hidden && roles.includes(roleOf(a)))) return null;
    // only rows linked to the account (by its account number, 1.24): no Sparen row without the link
    const day = (t) => t.book_date ?? t.date;
    const byDate = (a, b) => (day(a) < day(b) ? -1 : day(a) > day(b) ? 1 : a.id - b.id);
    const side = db.transactions.filter((t) => accType(t.account_id) === 'savings').sort(byDate);
    const checking = db.transactions.filter((t) => accType(t.account_id) === 'checking' && accType(t.transfer_account_id) === 'savings').sort(byDate);
    const out = new Map();
    const gone = new Map();             // the one-offs among it (saving.once_minus, natelling H2 1.30)
    const once = onceIds();
    const add = (d, key, cents, isOnce = false) => {
      const pid = periodOf(d);
      for (const target of isOnce ? [out, gone] : [out]) {
        const e = target.get(pid) || Object.fromEntries([...SAVING_KEYS, 'interest', 'to_investment', 'from_investment'].map((k) => [k, 0]));
        e[key] += cents; target.set(pid, e);
      }
    };
    const mirrors = [];
    for (const t of side) {
      const other = accType(t.transfer_account_id);
      if (other === 'savings') continue;
      if (t.method === 'interest' && t.amount_cents > 0) { add(day(t), 'interest', t.amount_cents); continue; }
      const as = (t.amount_cents > 0 ? 'from_' : 'to_') + (other === 'checking' ? 'checking' : 'elsewhere');
      const isOnce = once.has(t.id);
      add(day(t), as, Math.abs(t.amount_cents), isOnce);
      // part of to/from elsewhere: Belegd counts it (saving.py, 1.25)
      if (other === 'investment') add(day(t), (t.amount_cents > 0 ? 'from_' : 'to_') + 'investment', Math.abs(t.amount_cents), isOnce);
      mirrors.push({ t, as, once: isOnce });
    }
    const counted = new Set();
    for (const c of checking) {
      counted.add(c.id);
      const key = c.amount_cents < 0 ? 'from_checking' : 'to_checking';
      const i = mirrors.findIndex((m) => m.t.amount_cents === -c.amount_cents
        && m.t.account_id === c.transfer_account_id
        && Math.abs(daysBetween(day(m.t), day(c))) <= 3);
      if (i < 0) { add(day(c), key, Math.abs(c.amount_cents), once.has(c.id)); continue; }
      const m = mirrors.splice(i, 1)[0];
      const v = Math.abs(m.t.amount_cents);
      // a transfer counts once: when either side is a one-off, the pair is
      const pairOnce = once.has(c.id) || m.once;
      if (pairOnce && !m.once) { add(day(m.t), m.as, -v); add(day(m.t), m.as, v, true); }
      if (m.as !== key) { add(day(m.t), m.as, -v, pairOnce); add(day(m.t), key, v, pairOnce); }
    }
    return { out, counted, gone };
  });
}
// Vermogensopbouw (saving.py apply, 1.25): Gespaard (savings accounts, by account number), Belegd
// (bakje Beleggen or to an investment account), Afgelost (res.repaid). A Sparen row without the
// link counts nowhere (`unlinked`); without any savings account bakje Sparen is the source.
function applySaving(pid, res, rows, typical = false) {
  const acc = savingAccounts();
  const sparen = catByKey('sparen')?.id, beleggen = catByKey('beleggen')?.id;
  let rest = 0, invested = 0, unlinked = 0;
  for (const t of rows) {
    if (acc && acc.counted.has(t.id)) continue;
    const v = -t.amount_cents;
    if (t.category_id === beleggen || accById(t.transfer_account_id)?.type === 'investment' || catById(t.category_id)?.saving_kind === 'invested') invested += v;
    else if (t.category_id === sparen && acc) unlinked += v;
    else rest += v;
  }
  const got = acc?.out.get(pid) || {};
  const s = Object.fromEntries([...SAVING_KEYS, 'to_investment', 'from_investment'].map((k) => [k, got[k] || 0]));
  if (typical && acc) {                 // saving.once_minus: one-offs on both sides (1.30)
    const gone = acc.gone.get(pid) || {};
    for (const k of Object.keys(s)) s[k] -= gone[k] || 0;
  }
  const net = s.from_checking + s.from_elsewhere - s.to_checking - s.to_elsewhere;
  res.saved = net + rest;
  res.invested = invested + s.to_investment - s.from_investment;
  res.unlinked = unlinked;
  // what left the checking account for it (natelling HOOG-1): not what went from savings to elsewhere
  res.aside = s.from_checking - s.to_checking + rest + invested + unlinked;
  res.saving = { ...Object.fromEntries(SAVING_KEYS.map((k) => [k, s[k]])), net, other: rest, unlinked,
    to_investment: s.to_investment, from_investment: s.from_investment, source: acc ? 'accounts' : 'bakjes' };
}
// Flows.built and Flows.net (ledger.py): the opbouw, and what is left after putting money aside
const builtOf = (f) => f.saved + f.invested + f.repaid;
const netOf = (f) => f.income - f.fixed - f.daily - f.aside - (f.bought || 0);
// saving.once_ids: rows marked Eenmalig and every payment linked to a possession (1.30)
function onceIds() {
  const ids = new Set(db.transactions.filter((t) => t.once === 1).map((t) => t.id));
  for (const id of possessionLinks().keys()) ids.add(id);
  return ids;
}

// goals.py _balance_check: the bank's own balances of an imported savings file, as a check on "erbij"
function balanceCheck(accounts, months) {
  if (!accounts.length) return null;
  const start = addDays(months[0].from, -1);
  let total = 0;
  for (const a of accounts) {
    const pts = db.transactions.filter((t) => t.account_id === a.id && t.balance_after_cents != null).sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.id - y.id));
    if (!pts.length || pts[0].date > start) return null;
    const at = (d) => { let v = null; for (const t of pts) { if (t.date > d) break; v = t.balance_after_cents; } return v; };
    total += at(months.at(-1).to) - at(start);
  }
  return Math.round(total / months.length);
}

function cumulativeDaily(pid, upToIndex = null) {
  const p = periodObj(pid);
  const f = typ(pid);                          // tempo leaves one-offs out (1.27)
  const out = [];
  let sum = 0;
  const n = upToIndex ?? p.days_total;
  for (let i = 0; i < n; i++) {
    sum += f.dailyByDay.get(addDays(p.from, i)) || 0;
    out.push(sum);
  }
  return out;
}

function cumulativeResult(pid) {
  const p = periodObj(pid);
  const f = flows(pid);
  const out = [];
  let sum = 0;
  for (let i = 0; i < p.days_total; i++) {
    sum += f.resultByDay.get(addDays(p.from, i)) || 0;
    out.push(sum);
  }
  return out;
}

/* ======================================================================================
   Recurring detection (SPEC §9, simplified: card/atm payments are never recurring here)
   ====================================================================================== */

const WINDOWS = [
  ['weekly', 5, 9, 52 / 12], ['2-weekly', 12, 16, 26 / 12], ['monthly', 24, 38, 1], ['quarterly', 80, 102, 1 / 3],
  ['half-year', 165, 200, 1 / 6], ['yearly', 340, 390, 1 / 12],
];
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

const PER_YEAR = { weekly: 52, '2-weekly': 26, '4-weekly': 13, monthly: 12, quarterly: 4, 'half-year': 2, yearly: 1 };
let recTx = new Map(); // item key -> its payments (oldest first), filled by recurringItems()

function recurringItems() {
  return cached('recurring', () => {
    recTx = new Map();
    const today = dataToday();
    const groups = new Map();
    // marked as subscription (services/recurring.py pins): exact matches, out of the detection
    const pinItems = [];
    const pinned = new Set();
    for (const pin of db.recurring_pins || []) {
      const txs = db.transactions.filter((t) => !pinned.has(t.id) && pinMatch(pin, t)).sort((a, b) => (a.date < b.date ? -1 : 1));
      if (!txs.length) continue;
      txs.forEach((t) => pinned.add(t.id));
      const last = txs[txs.length - 1];
      const newer = db.transactions.filter((t) => pinLike(pin, t) && !pinAmounts(pin).has(t.amount_cents) && t.date > last.date);
      pinItems.push({ key: `pin:${pin.id}`, pin_id: pin.id, pinned: true, name: pin.name, merchant_key: pin.merchant_key, category_id: last.category_id,
        direction: pin.amount_cents < 0 ? 'out' : 'in', amount_cents: pin.amount_cents, frequency: 'monthly', per_month_cents: pin.amount_cents,
        per_year_cents: Math.abs(pin.amount_cents) * 12, last_date: last.date, next_date: addDays(last.date, 30), day_of_month: Number(last.date.slice(8, 10)),
        status: 'active', variable: false, count: txs.length, change: null, iban: pin.iban, own_account: !!last.transfer_account_id && roleOf(accById(last.transfer_account_id)) !== 'other', via_card: false,
        price_suggestion: newer.length ? { to_cents: newer[newer.length - 1].amount_cents, date: newer[newer.length - 1].date, transaction_id: newer[newer.length - 1].id } : null,
        tx_ids: txs.map((t) => t.id) });
    }
    // purchases typed over from a credit-card statement count too (recurring.candidate_rows), but
    // not the ones Cents made for a card subscription, nor real ones that took a due date's place:
    // those belong to the subscription's own item (H3, 1.19.1)
    const replaced = new Set([...cached('subplan', subPlan).values()].flatMap((x) => x.hits));
    const typedOnCard = (t) => t.manual && accById(t.account_id)?.type === 'credit' && !t.manual_sub_id && !replaced.has(t.id);
    for (const t of db.transactions) {
      if (pinned.has(t.id)) continue;
      if (!isCashflow(t) || (t.manual && !typedOnCard(t)) || (t.method === 'card' && !typedOnCard(t)) || t.method === 'atm' || t.kind === 'settlement') continue;
      const c = catById(t.category_id);
      if (!c || c.grp === 'internal') continue;
      const dir = t.amount_cents < 0 ? 'out' : 'in';
      const k = t.merchant_key + '|' + dir;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(t);
    }
    const items = [];
    for (const [, list] of groups) {
      const byAmt = [...list].sort((a, b) => Math.abs(a.amount_cents) - Math.abs(b.amount_cents));
      const clusters = [];
      let cur = [];
      for (const t of byAmt) {
        const a = Math.abs(t.amount_cents);
        if (cur.length && a > Math.abs(cur.at(-1).amount_cents) * 1.15 + 50) { clusters.push(cur); cur = []; }
        cur.push(t);
      }
      if (cur.length) clusters.push(cur);
      // chain clusters that follow each other: a new price or another plan (up to 3x) is the same
      // item; two at the same time stay apart (recurring._link, 1.19.1)
      const chains = [];
      for (const seg of clusters.map((c) => c.sort((a, b) => (a.date < b.date ? -1 : 1))).sort((a, b) => (a[0].date < b[0].date ? -1 : 1))) {
        const target = chains.find((ch) => {
          const flat = ch.flat();
          if (flat.length < 2 || flat.at(-1).date >= seg[0].date) return false;
          const g = median(flat.slice(1).map((t, i) => daysBetween(flat[i].date, t.date)));
          const step = daysBetween(flat.at(-1).date, seg[0].date);
          const ratio = Math.abs(seg[0].amount_cents) / Math.max(1, Math.abs(flat.at(-1).amount_cents));
          return step >= 0.5 * g && step <= 1.6 * g && ratio >= 1 / 3 && ratio <= 3;
        });
        if (target) target.push(seg); else chains.push([seg]);
      }
      for (const chain of chains) {
        const txs = chain.flat();
        if (txs.length < 2) continue;
        const ref = chain.at(-1).length >= 2 || chain.length === 1 ? chain.at(-1) : chain.at(-2);
        const gaps = txs.slice(1).map((t, i) => daysBetween(txs[i].date, t.date));
        const mg = median(gaps);
        // Every gap 26–29 days: four-weekly (13 times a year), not monthly (DECISIONS, Analytics review).
        const win = gaps.length >= 2 && gaps.every((g) => g >= 26 && g <= 29)
          ? ['4-weekly', 26, 29, 13 / 12]
          : WINDOWS.find(([, lo, hi]) => mg >= lo && mg <= hi);
        if (!win) continue;
        if (win[0] !== 'yearly' && txs.length < 3) continue;
        const within = gaps.filter((g) => Math.abs(g - mg) <= mg * 0.35).length / gaps.length;
        if (within < 0.7) continue;
        const last6 = ref.slice(-6).map((t) => Math.abs(t.amount_cents));
        let variable = false;
        if (Math.max(...last6) > Math.min(...last6) * 1.25) {
          if (win[0] === 'monthly' && txs.length >= 4) variable = true; else continue;
        }
        // daily bakjes (services/recurring.py): only a stable amount at a subscription rhythm,
        // or every two/four weeks when not paid by card; a yearly card pair is a coincidence
        const grp = catById(txs.at(-1).category_id)?.grp;
        if (grp === 'daily' || catById(txs.at(-1).category_id)?.key === 'unsorted') {
          const byCard = txs.every((t) => t.method === 'card');
          const sorted = catById(txs.at(-1).category_id)?.key !== 'unsorted';
          const rhythm = ['monthly', 'quarterly', 'half-year', 'yearly', ...(sorted && !byCard ? ['2-weekly', '4-weekly'] : [])];
          const whole6 = txs.slice(-6).map((t) => Math.abs(t.amount_cents));
          if (!rhythm.includes(win[0]) || variable || Math.max(...whole6) > Math.min(...whole6) * 1.05) continue;
          if (win[0] === 'yearly' && txs.length === 2 && byCard) continue;
        }
        const last = txs.at(-1);
        const first = txs[0];
        const sinceLast = daysBetween(last.date, today);
        let status = 'active';
        if (daysBetween(first.date, today) < 75) status = 'new';
        if (sinceLast > mg * 1.6) status = 'ended';
        // listed while it ended in the recent window (periods.recent_since, L4 1.30)
        if (status === 'ended' && addDays(last.date, Math.floor(mg * 1.6)) < periodStart(shiftPeriod(periodOf(today), -3))) continue;
        let next = addDays(last.date, Math.round(mg));
        if (win[0] === 'monthly') next = nextMonthly(txs.map((t) => t.date));
        else if (OCC_STEP_MONTHS[win[0]]) next = addMonthsKeep(last.date, OCC_STEP_MONTHS[win[0]]);   // recurring.add_months (L11)
        // services/recurring.py _change: the run at the latest price against the three before it
        let change = null;
        if (!variable && chain.length > 1) {
          const before = median(chain.at(-2).slice(-3).map((t) => Math.abs(t.amount_cents)));
          const latest = Math.abs(last.amount_cents);
          if (Math.abs(latest - before) > 0.02 * before && Math.abs(latest - before) > 50 && chain.at(-1)[0].date >= periodStart(shiftPeriod(periodOf(today), -12))) {
            change = { from_cents: Math.round(before) * Math.sign(last.amount_cents), to_cents: last.amount_cents, date: chain.at(-1)[0].date };
          }
        } else if (!variable) {
          const amts = txs.map((t) => Math.abs(t.amount_cents));
          const latest = amts.at(-1);
          const same = (x, y) => Math.abs(x - y) <= Math.max(0.02 * y, 50);
          let i = amts.length - 1;
          while (i > 0 && same(amts[i - 1], latest)) i--;
          if (i > 0) {
            const m = median(amts.slice(Math.max(0, i - 3), i));
            if (!(Math.abs(latest - m) <= 0.02 * m || Math.abs(latest - m) <= 50) && txs[i].date >= periodStart(shiftPeriod(periodOf(today), -12))) {
              change = { from_cents: Math.round(m) * Math.sign(last.amount_cents), to_cents: last.amount_cents, date: txs[i].date };
            }
          }
        }
        const typical = Math.round(median(ref.slice(-6).map((t) => t.amount_cents)));
        // same key as services/recurring.py: merchant|direction|frequency, no amount (a price or
        // plan change keeps the item, 1.19.1); two at one shop are numbered below
        const key = `${last.merchant_key}|${last.amount_cents < 0 ? 'out' : 'in'}|${win[0]}`;
        items.push({ _first: txs[0].date, _txs: txs,
          key, name: last.merchant_name, merchant_key: last.merchant_key, category_id: last.category_id, iban: last.counterparty_iban || null, own_account: !!last.transfer_account_id && roleOf(accById(last.transfer_account_id)) !== 'other', tx_ids: txs.map((t) => t.id),
          direction: last.amount_cents < 0 ? 'out' : 'in', amount_cents: last.amount_cents, frequency: win[0],
          day_of_month: win[0] === 'monthly' ? usualDay(txs.map((t) => t.date)) : null, via_card: accById(last.account_id)?.type === 'credit',
          per_month_cents: Math.round(Math.abs(variable ? typical : last.amount_cents) * win[3]) * Math.sign(last.amount_cents),
          per_year_cents: Math.abs(variable ? typical : last.amount_cents) * PER_YEAR[win[0]],
          last_date: last.date, next_date: next, status, variable, count: txs.length, change,
        });
      }
    }
    // equal keys (two subscriptions at one shop) numbered by their first payment (detect_full)
    const seen = new Map();
    const found = [];
    for (const it of items.sort((a, b) => (a._first === b._first ? a.name.localeCompare(b.name) : a._first < b._first ? -1 : 1))) {
      const n = seen.get(it.key) || 0;
      seen.set(it.key, n + 1);
      if (n) it.key = `${it.key}#${n + 1}`;
      const { _first, _txs, ...pub } = it;
      if (db.recurring_ignored.includes(pub.key)) continue;
      recTx.set(pub.key, _txs);
      found.push(pub);
    }
    // subscriptions entered by hand and paid with a credit card: fixed costs like any other (1.17)
    const card = manualSubItems().filter((i) => i.via_card);
    for (const c of card) recTx.set(c.key, db.transactions.filter((t) => t.manual_sub_id === c.id).sort((a, b) => (a.date < b.date ? -1 : 1)));
    return [...pinItems, ...found, ...card].sort((a, b) => Math.abs(b.per_month_cents) - Math.abs(a.per_month_cents));
  });
}

/** The one list of running subscriptions (recurring.subscription_items). */
function subscriptionItems(items = recurringItems()) {
  return items.filter((i) => i.direction === 'out' && i.status !== 'ended' && (i.manual || ['abonnementen', 'telecom'].includes(catById(i.category_id)?.key)))
    .concat(privateSubItems().filter((i) => i.status !== 'ended'));
}
/** Abonnementen (recurring.subscriptions_json). */
function subscriptionsData() {
  const items = recurringItems();
  const subs = subscriptionItems(items);
  const shape = (i) => {
    const hist = [];
    for (const t of recTx.get(i.key) || []) if (!hist.length || hist.at(-1).amount_cents !== t.amount_cents) hist.push({ date: t.date, amount_cents: t.amount_cents });
    const txs = recTx.get(i.key) || [];
    const steps = [];
    for (const t of txs) { const a = Math.abs(t.amount_cents); if (!steps.length || Math.abs(a - steps.at(-1)[1]) > Math.max(0.02 * steps.at(-1)[1], 50)) steps.push([t.date, a]); }
    return { ...i, since: i.start_date || txs[0]?.date || null, prices: hist.length > 1 ? hist : [],
      paid: i.via_card ? 'card' : i.manual ? 'private' : 'bank',
      price_history: i.manual ? i.price_history : priceSummary(steps, txs.reduce((sum, t) => sum + Math.abs(t.amount_cents), 0)) };
  };
  const stopped = items.filter((i) => i.direction === 'out' && i.status === 'ended' && !i.own_account && ['abonnementen', 'telecom'].includes(catById(i.category_id)?.key));
  return { per_month_cents: subs.reduce((s, i) => s - i.per_month_cents, 0), per_year_cents: subs.reduce((s, i) => s + i.per_year_cents, 0), count: subs.length,
    items: subs.map(shape).sort((a, b) => b.per_year_cents - a.per_year_cents), stopped: stopped.map(shape) };
}

/* Vaste lasten checklist (classify/checklist.py; the same list, tests/test_checklist.py) */
// CHECKLIST-BEGIN
const CHECKLIST_SECTIONS = ["Wonen", "Verzekeringen", "Vervoer", "Telefoon en internet", "Abonnementen", "Overig"];
const CHECKLIST = [{"key": "huur-hypotheek", "name": "Huur of hypotheek", "section": "Wonen", "basic": true, "bakje": "wonen", "keywords": ["huur", "hypotheek", "woningcorporatie", "woonstichting", "verhuur"]}, {"key": "energie", "name": "Energie", "section": "Wonen", "basic": true, "bakje": "energie", "keywords": ["energie", "eneco", "vattenfall", "essent", "greenchoice", "vandebron", "engie", "oxxio", "budget energie", "frank energie", "zonneplan", "tibber", "energiedirect", "pure energie"]}, {"key": "water", "name": "Drinkwater", "section": "Wonen", "basic": true, "keywords": ["vitens", "evides", "dunea", "pwn", "brabant water", "waternet", "wml", "oasen", "wmd", "waterbedrijf", "drinkwater"]}, {"key": "gemeente", "name": "Gemeentelijke belastingen", "section": "Wonen", "basic": true, "keywords": ["gemeentelijke belastingen", "belastingsamenwerking", "bsgw", "svhw", "bghu", "gbtwente", "afvalstoffenheffing", "rioolheffing", "ozb"], "weak": ["gemeente", "gbt"]}, {"key": "vve", "name": "VvE-bijdrage", "section": "Wonen", "keywords": ["vereniging van eigenaren", "vve bijdrage", "servicekosten vve"], "weak": ["vve"]}, {"key": "waterschap", "name": "Waterschapsbelasting", "section": "Wonen", "basic": true, "keywords": ["waterschap", "hoogheemraadschap", "wetterskip", "waterschapsbelasting"]}, {"key": "zorg", "name": "Zorgverzekering", "section": "Verzekeringen", "basic": true, "keywords": ["zorgverzekering", "zilveren kruis", "vgz", "menzis", "ditzo", "zekur", "dsw", "unive zorg", "fbto zorg", "ohra zorg", "a s r zorg", "anderzorg", "salland", "zorg en zekerheid", "stad holland"], "weak": ["iza", "cz"]}, {"key": "aansprakelijkheid", "name": "Aansprakelijkheidsverzekering", "section": "Verzekeringen", "basic": true, "keywords": ["aansprakelijkheid", "aansprakelijkheidsverzekering", "avp"]}, {"key": "inboedel", "name": "Inboedel- en opstalverzekering", "section": "Verzekeringen", "basic": true, "keywords": ["inboedel", "opstal", "woonverzekering", "inboedelverzekering", "opstalverzekering"]}, {"key": "autoverzekering", "name": "Autoverzekering", "section": "Verzekeringen", "keywords": ["autoverzekering", "casco", "wa verzekering"]}, {"key": "reis", "name": "Reisverzekering", "section": "Verzekeringen", "keywords": ["reisverzekering", "doorlopende reisverzekering"]}, {"key": "rechtsbijstand", "name": "Rechtsbijstand", "section": "Verzekeringen", "keywords": ["rechtsbijstand", "arag", "achmea rechtsbijstand"], "weak": ["das"]}, {"key": "uitvaart", "name": "Uitvaart- of overlijdensrisicoverzekering", "section": "Verzekeringen", "keywords": ["uitvaart", "uitvaartverzekering", "overlijdensrisico", "dela", "monuta", "yarden"]}, {"key": "huisdier", "name": "Huisdierverzekering", "section": "Verzekeringen", "keywords": ["huisdierverzekering", "petplan", "dierenverzekering"]}, {"key": "wegenbelasting", "name": "Wegenbelasting", "section": "Vervoer", "keywords": ["motorrijtuigenbelasting", "wegenbelasting", "mrb"]}, {"key": "lease", "name": "Autolease", "section": "Vervoer", "keywords": ["private lease", "leaseplan", "ayvens", "directlease", "justlease"], "weak": ["lease"]}, {"key": "ov", "name": "OV-abonnement", "section": "Vervoer", "keywords": ["ns reizigers", "ov chipkaart", "translink", "ovpay", "gvb", "arriva", "qbuzz", "connexxion", "keolis"], "weak": ["ns", "ret", "htm"]}, {"key": "mobiel", "name": "Mobiel abonnement", "section": "Telefoon en internet", "basic": true, "keywords": ["kpn", "vodafone", "t mobile", "odido", "simyo", "lebara", "tele2", "youfone", "hollandsnielsen", "budget mobiel", "lycamobile"], "weak": ["ben", "mobiel", "simpel"]}, {"key": "internet", "name": "Internet en tv", "section": "Telefoon en internet", "basic": true, "keywords": ["ziggo", "kpn", "odido", "caiway", "freedom internet", "canal digitaal", "solcon", "glaspoort"], "weak": ["internet", "delta"]}, {"key": "streaming", "name": "Streaming (films en series)", "section": "Abonnementen", "keywords": ["netflix", "disney", "videoland", "hbo max", "prime video", "amazon prime", "viaplay", "skyshowtime", "npo plus", "apple tv"], "weak": ["max"]}, {"key": "muziek", "name": "Muziek", "section": "Abonnementen", "keywords": ["spotify", "apple music", "deezer", "tidal", "youtube premium", "youtube"]}, {"key": "cloud", "name": "Cloudopslag (iCloud, Google One)", "section": "Abonnementen", "keywords": ["icloud", "apple com bill", "google one", "google storage", "dropbox", "onedrive", "microsoft 365", "proton"]}, {"key": "apps", "name": "Apps, software en games", "section": "Abonnementen", "keywords": ["adobe", "1password", "chatgpt", "openai", "playstation", "xbox", "nintendo", "microsoft", "app store", "google play"]}, {"key": "krant", "name": "Krant of tijdschrift", "section": "Abonnementen", "keywords": ["volkskrant", "nrc", "telegraaf", "trouw", "parool", "algemeen dagblad", "dpg media", "mediahuis", "fd mediagroep", "blendle", "readly", "tijdschrift"], "weak": ["krant"]}, {"key": "maaltijdbox", "name": "Maaltijdbox", "section": "Abonnementen", "keywords": ["hellofresh", "marley spoon", "ekomenu", "factor"]}, {"key": "scheermesjes", "name": "Scheermesjes en verzorging", "section": "Abonnementen", "keywords": ["gillette", "dollar shave", "harrys", "wilkinson", "scheermes", "scheermesjes"]}, {"key": "sport", "name": "Sport (sportschool, club)", "section": "Overig", "keywords": ["basic fit", "sportcity", "anytime fitness", "fit for free", "trainmore", "sportschool", "fitness", "tennis", "voetbal", "hockey", "golf", "zwembad"]}, {"key": "contributie", "name": "Contributies en lidmaatschappen", "section": "Overig", "keywords": ["contributie", "lidmaatschap", "anwb", "fnv", "cnv", "vakbond"], "weak": ["vereniging"]}, {"key": "kinderopvang", "name": "Kinderopvang", "section": "Overig", "bakje": "opvang-school", "keywords": ["kinderopvang", "bso", "gastouder", "kdv", "kinderdagverblijf"]}, {"key": "school", "name": "School en studie", "section": "Overig", "keywords": ["ouderbijdrage", "schoolgeld", "collegegeld", "wijsneus"], "weak": ["school"]}, {"key": "studieschuld", "name": "Studieschuld (DUO)", "section": "Overig", "keywords": ["dienst uitvoering onderwijs", "studieschuld", "studielening"], "weak": ["duo"]}, {"key": "alimentatie", "name": "Alimentatie", "section": "Overig", "keywords": ["alimentatie", "kinderalimentatie", "partneralimentatie"]}, {"key": "goede-doelen", "name": "Goede doelen", "section": "Overig", "keywords": ["unicef", "kwf", "rode kruis", "artsen zonder grenzen", "greenpeace", "wnf", "natuurmonumenten", "amnesty", "war child", "hartstichting", "oxfam", "novib", "goede doel", "donatie"]}, {"key": "loterij", "name": "Loterij", "section": "Overig", "keywords": ["postcode loterij", "staatsloterij", "vriendenloterij", "bankgiro loterij", "lotto"]}, {"key": "bankkosten", "name": "Bankkosten", "section": "Overig", "basic": true, "methods": ["fee"], "keywords": ["bankkosten", "kosten betaalrekening", "betaalpakket"], "weak": ["kosten", "bank"]}];
// CHECKLIST-END
const clWords = (...xs) => ' ' + xs.filter(Boolean).map(merchantKeyOf).join(' ') + ' ';
// weak: generic words only for a recurring item or a payment in a fixed bakje (checklist.matches)
const clMatch = (e, text, weak = true) => [...e.keywords, ...(weak ? e.weak || [] : [])].some((k) => text.includes(` ${merchantKeyOf(k)} `));
// checklist.PARTIES (natelling M4 1.30): a party that bills for more than one post
const CL_PARTIES = {
  kpn: ['KPN', ['internet', 'mobiel'], 'internet'], odido: ['Odido', ['internet', 'mobiel'], 'internet'],
  ziggo: ['Ziggo', ['internet', 'mobiel'], 'internet'], delta: ['Delta', ['internet', 'mobiel'], 'internet'],
  bsob: ['BSOB', ['gemeente', 'waterschap'], 'both'], bghu: ['BghU', ['gemeente', 'waterschap'], 'both'],
  svhw: ['SVHW', ['gemeente', 'waterschap'], 'both'], gblt: ['GBLT', ['gemeente', 'waterschap'], 'both'],
};
const partyOf = (text) => Object.keys(CL_PARTIES).find((p) => text.includes(` ${p} `)) || null;
const partyChoice = (p) => {
  const got = (db.checklist_parties || {})[p];
  return got === 'both' || CL_PARTIES[p][1].includes(got) ? [got, true] : [CL_PARTIES[p][2], false];
};
function partyQuestions() {
  const since = periodStart(shiftPeriod(periodOf(dataToday()), -12));
  const seen = new Map();
  const rows = db.transactions.filter((t) => isCashflow(t) && t.amount_cents < 0 && t.date >= since && ['checking', 'credit'].includes(accById(t.account_id)?.type))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
  for (const t of rows) {
    const p = partyOf(clWords(t.merchant_name, t.merchant_key));
    if (p && !partyChoice(p)[1] && !seen.has(p)) seen.set(p, t);
  }
  const names = Object.fromEntries(CHECKLIST.map((e) => [e.key, e.name]));
  return [...seen].map(([p, t]) => ({ kind: 'party', key: 'party:' + p, party: p, name: CL_PARTIES[p][0], category_id: t.category_id, date: t.date, amount_cents: t.amount_cents,
    choices: [...CL_PARTIES[p][1].map((k) => ({ key: k, name: names[k] })), { key: 'both', name: 'Allebei' }], default: CL_PARTIES[p][2] }));
}
const clBrief = (i) => ({ key: i.key, name: i.name, per_month_cents: i.per_month_cents, amount_cents: i.amount_cents, frequency: i.frequency, category_id: i.category_id, manual: !!i.manual });
function checklistData() {
  const absent = new Set(db.checklist_absent || []);
  const rec = recurringItems();
  const items = rec.filter((i) => i.direction === 'out' && !i.own_account && i.status !== 'ended').concat(privateSubItems().filter((i) => i.status !== 'ended'));
  const since = periodStart(shiftPeriod(periodOf(dataToday()), -12));   // periods.months_since (L4 1.30)
  const pays = db.transactions.filter((t) => isCashflow(t) && t.amount_cents < 0 && t.date >= since && !['internal', 'saving'].includes(catById(t.category_id)?.grp))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const words = new Map(pays.map((t) => [t.id, clWords(t.merchant_name, t.merchant_key, t.description)]));
  // 1.28: every fixed cost that fits, linked by hand first (by counterparty), then by keywords in
  // the order of the posts, then by bakje; one fixed cost counts at one post only
  const normIban = (x) => (x || '').replace(/ /g, '').toUpperCase();
  const ibanOf = new Map(db.transactions.map((t) => [t.id, normIban(t.counterparty_iban)]));
  const itemTxIds = (i) => i.tx_ids || (recTx.get(i.key) || []).map((t) => t.id);
  const itemIbans = new Map(items.map((i) => [i.key, new Set(itemTxIds(i).map((id) => ibanOf.get(id)).filter(Boolean))]));
  const linkedTo = (lk, mk, ibans) => !!((lk.merchant_key && mk === lk.merchant_key) || (lk.iban && ibans.has(lk.iban)));
  const byKey = new Map();
  for (const lk of db.checklist_links || []) byKey.set(lk.key, [...(byKey.get(lk.key) || []), lk]);
  const assigned = new Map(CHECKLIST.map((e) => [e.key, []]));
  const used = new Set();
  const take = (e, fits) => { for (const i of items) if (!used.has(i.key) && fits(i)) { used.add(i.key); assigned.get(e.key).push(i); } };
  for (const e of CHECKLIST) { const own = byKey.get(e.key) || []; if (own.length) take(e, (i) => own.some((lk) => linkedTo(lk, i.merchant_key, itemIbans.get(i.key)))); }
  const linkedAny = new Set((db.checklist_links || []).map((lk) => lk.merchant_key).filter(Boolean));
  // a party that bills for more than one post: the post the household chose (M4 1.30)
  const choice = Object.fromEntries(Object.keys(CL_PARTIES).map((p) => [p, partyChoice(p)[0]]));
  const firstPost = Object.fromEntries(Object.keys(CL_PARTIES).map((p) => [p, choice[p] !== 'both' ? choice[p] : CL_PARTIES[p][1][0]]));
  const party = new Map(items.map((i) => [i.key, partyOf(clWords(i.name, i.merchant_key))]));
  for (const e of CHECKLIST) take(e, (i) => !linkedAny.has(i.merchant_key) && party.get(i.key) != null && firstPost[party.get(i.key)] === e.key);
  for (const e of CHECKLIST) take(e, (i) => !linkedAny.has(i.merchant_key) && party.get(i.key) == null && clMatch(e, clWords(i.name, i.merchant_key)));
  for (const e of CHECKLIST) if (e.bakje && !assigned.get(e.key).length) take(e, (i) => catById(i.category_id)?.key === e.bakje);
  // "inbegrepen": a party paid for both posts counts at the first; the other says so
  const names = Object.fromEntries(CHECKLIST.map((e) => [e.key, e.name]));
  const included = new Map();
  for (const e of CHECKLIST) for (const i of assigned.get(e.key)) {
    const p = party.get(i.key);
    if (p && choice[p] === 'both') for (const other of CL_PARTIES[p][1]) if (other !== e.key && !included.has(other)) included.set(other, { key: e.key, name: names[e.key], party: CL_PARTIES[p][0] });
  }
  const fitsPay = (e, t) => {
    const p = partyOf(words.get(t.id));
    if (p) return CL_PARTIES[p][1].includes(e.key);       // a party: only at its own posts
    return clMatch(e, words.get(t.id), catById(t.category_id)?.grp === 'fixed') || (e.methods || []).includes(t.method);
  };
  const sections = new Map(CHECKLIST_SECTIONS.map((x) => [x, []]));
  const counts = { found: 0, missing: 0, absent: 0 };
  for (const e of CHECKLIST) {
    const own = byKey.get(e.key) || [];
    const hits = assigned.get(e.key).map(clBrief);
    const out = { key: e.key, name: e.name, basic: !!e.basic, items: hits, item: hits[0] || null,
      per_month_cents: hits.reduce((sum, i) => sum + (i.per_month_cents || 0), 0),
      links: own.map((lk) => ({ id: lk.id, name: lk.name || lk.merchant_key || lk.iban, merchant_key: lk.merchant_key, iban: lk.iban })), payment: null, included: null };
    if (!hits.length) {
      const rev = [...pays].reverse();
      let pay = rev.find((t) => own.some((lk) => linkedTo(lk, t.merchant_key, new Set([ibanOf.get(t.id)]))));
      if (!pay && included.has(e.key)) out.included = included.get(e.key);
      else if (!pay) {
        pay = rev.find((t) => !linkedAny.has(t.merchant_key) && fitsPay(e, t));
        const p = pay ? partyOf(words.get(pay.id)) : null;
        if (p && choice[p] !== 'both' && choice[p] !== e.key) pay = null;
        else if (p && choice[p] === 'both' && e.key !== firstPost[p]) { out.included = { key: firstPost[p], name: names[firstPost[p]], party: CL_PARTIES[p][0] }; pay = null; }
      }
      if (pay) out.payment = { id: pay.id, date: pay.date, amount_cents: pay.amount_cents, name: pay.merchant_name, category_id: pay.category_id };
    }
    out.status = out.items.length || out.payment || out.included ? 'found' : absent.has(e.key) ? 'absent' : 'missing';
    counts[out.status]++;
    sections.get(e.section).push(out);
  }
  // signals: a one-off payment in a fixed bakje; a steady recurring payment in a daily bakje
  const inItem = new Set([...recTx.values()].flat().map((t) => t.id));
  // over all history (a yearly payment shows up twice); not when it may be yearly: it fits a
  // post of the checklist, or there are no 13 months of history before it (M4, 1.19.1)
  const perName = new Map();
  const outs = db.transactions.filter((t) => isCashflow(t) && t.amount_cents < 0 && !t.manual_sub_id);
  for (const t of outs) perName.set(t.merchant_key || '', (perName.get(t.merchant_key || '') || 0) + 1);
  const first = outs.reduce((m, t) => (!m || t.date < m ? t.date : m), null);
  const maybeYearly = (t) => !first || daysBetween(first, t.date) < 395 || CHECKLIST.some((e) => clMatch(e, words.get(t.id)));
  const once = pays.filter((t) => catById(t.category_id)?.grp === 'fixed' && !inItem.has(t.id) && !t.manual_sub_id && t.merchant_key && perName.get(t.merchant_key) === 1 && !maybeYearly(t))
    .sort((a, b) => a.amount_cents - b.amount_cents).slice(0, 20)
    .map((t) => ({ id: t.id, date: t.date, name: t.merchant_name, amount_cents: t.amount_cents, category_id: t.category_id }));
  // bank fees: Cents itself puts them in Overig (classify/engine.py); the checklist finds them
  const fee = new Set(db.transactions.filter((t) => t.method === 'fee').map((t) => t.id));
  const looks = rec.filter((i) => !((i.tx_ids || []).length && i.tx_ids.every((id) => fee.has(id))) && i.direction === 'out' && i.status !== 'ended' && !i.own_account && !i.manual && !i.variable
      && ['monthly', 'quarterly', 'half-year', 'yearly'].includes(i.frequency) && catById(i.category_id)?.grp === 'daily'
      && !['unsorted'].includes(catById(i.category_id)?.key))
    .sort((a, b) => a.per_month_cents - b.per_month_cents).slice(0, 20).map((i) => ({ ...clBrief(i), tx_ids: i.tx_ids || [] }));
  return { sections: [...sections].map(([name, list]) => ({ name, items: list })), counts, signals: { once_in_fixed: once, looks_fixed: looks } };
}

/* ======================================================================================
   Overview, insights, trends
   ====================================================================================== */

const MONTHS_SHORT_NL = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
/** Part of Dagelijks that comes a few times a year (services/summary.py irregular_in). */
function irregularIn(f) {
  return ['vakantie', 'kleding', 'cadeaus', 'huis-tuin'].reduce((s, k) => s + Math.max(0, f.cats.get(catByKey(k)?.id)?.cents || 0), 0);
}

/** What a bakje shows for a period: income in, saved, or spent (services/summary.py category_value). */
function catValue(f, catId) {
  const grp = catById(catId)?.grp;
  if (grp === 'income') return f.incomeCats.get(catId)?.cents || 0;
  if (grp === 'saving') return f.savedCats.get(catId) || 0;
  return f.cats.get(catId)?.cents || 0;
}
function categoryAvg(catId, pid) {
  const prev = previousComplete(pid, 6);
  if (!prev.length) return 0;
  // "normaal" = the median of the previous complete months (services/summary.py _normal)
  return Math.round(median(prev.map((p) => catValue(typ(p), catId))));
}

/** summary.spent_until / normal_until (H5): spending per bakje in the first `days` days of a
 *  period, without quarterly or yearly bills; the median over `history` per bakje. */
function spentUntil(pid, days, typical = true) {
  const nonMonthly = new Set();
  for (const it of recurringItems()) if (['quarterly', 'half-year', 'yearly'].includes(it.frequency)) for (const t of recTx.get(it.key) || []) nonMonthly.add(t.id);
  const limit = addDays(periodBounds(pid).from, days);
  const out = new Map();
  for (const r of flows(pid, typical).spendRows) {
    if (r.txId != null && nonMonthly.has(r.txId)) continue;
    if (r.date < limit) out.set(r.id, (out.get(r.id) || 0) + r.cents);
  }
  return out;
}
function normalUntil(history, days) {
  const before = history.map((h) => spentUntil(h, days));
  const ids = new Set(before.flatMap((b) => [...b.keys()]));
  return new Map([...ids].map((id) => [id, Math.round(median(before.map((b) => b.get(id) || 0)))]));
}

function overview(pid) {
  const p = periodObj(pid);
  const f = flows(pid);
  const prev = previousComplete(pid, 6);
  const last3 = prev.slice(0, 3);
  const avgIncome = last3.length ? Math.round(last3.reduce((s, x) => s + typ(x).income, 0) / last3.length) : 0;
  const rec = recurringItems();
  const dt = dataToday();
  const rest = (it) => it.status !== 'ended' && it.next_date > dt && it.next_date <= p.to;
  const isGrp = (it, g) => catById(it.category_id)?.grp === g;
  // the one "still to come" until payday and the one "nog niet afgeschreven" (dueUntilPayday)
  const dueNow = p.is_current ? dueUntilPayday() : null;
  const fixedUp = !p.is_current && p.from > db.today ? rec.filter((it) => it.direction === 'out' && isGrp(it, 'fixed') && rest(it)) : [];
  const savingUp = !p.is_current && p.from > db.today ? rec.filter((it) => it.direction === 'out' && isGrp(it, 'saving') && rest(it)) : [];
  // the month tiles count the rest of this month, never past its end (audit M1)
  const dueMonth = p.is_current ? dueUntilPayday(addDays(p.to, 1)) : null;
  const fixed_upcoming_cents = dueMonth ? dueMonth.fixed_cents : fixedUp.reduce((s, it) => s - it.amount_cents, 0);
  const fixed_overdue_cents = dueNow ? dueNow.overdue_cents : 0;
  const incomeItems = rec.filter((it) => it.direction === 'in' && REGULAR_FREQS.includes(it.frequency) && isGrp(it, 'income') && it.status !== 'ended');
  const mainSalary = incomeItems.length ? incomeItems.reduce((x, y) => (y.amount_cents > x.amount_cents ? y : x)) : null;
  const salaryUp = p.is_current && mainSalary && mainSalary.next_date >= p.from && mainSalary.next_date <= p.to ? [mainSalary.next_date] : [];
  const saving_upcoming_cents = dueMonth ? Math.max(0, dueMonth.saving_cents) : savingUp.reduce((s, it) => s - it.amount_cents, 0);
  // expected income (services/summary.py): what came in + the recurring income still expected
  // this period; without recurring income the mean of the last three months
  const liveIncome = rec.filter((it) => it.direction === 'in' && it.status !== 'ended' && isGrp(it, 'income'));
  const incomeUp = rec.filter((it) => it.direction === 'in' && !isExtraIncome(it) && (isGrp(it, 'income') || catById(it.category_id)?.key === 'unsorted'))
    .flatMap((it) => occurrences(it, p.from, addDays(p.to, 1)).map(() => it.amount_cents));
  const expected_income_cents = !(p.is_current || p.from > db.today) ? f.income
    : liveIncome.length ? f.income + incomeUp.reduce((s, x) => s + x, 0)
      : last3.length ? Math.max(f.income, avgIncome) : f.income;
  const enoughHistory = prev.length >= 2;
  let left = null;
  let perDay = null;
  if (p.is_current && enoughHistory) {
    left = Math.max(f.income, expected_income_cents || 0) - f.fixed - fixed_upcoming_cents - f.aside - saving_upcoming_cents - f.daily - f.bought;
    const remaining = p.days_total - p.day_index + 1;
    perDay = Math.round(left / Math.max(1, remaining));
  }
  const net = netOf(f);

  let pace = null;
  if (prev.length) {
    const typical = [];
    const series = prev.map((x) => cumulativeDaily(x));
    for (let i = 0; i < p.days_total; i++) {
      typical.push(Math.round(median(series.map((arr) => arr[Math.min(i, arr.length - 1)] || 0))));
    }
    const upto = p.is_current ? Math.max(1, daysBetween(p.from, dt) + 1) : p.days_total;
    pace = {
      days: Array.from({ length: p.days_total }, (_, i) => addDays(p.from, i)),
      actual: cumulativeDaily(pid, Math.min(upto, p.days_total)),
      typical,
      // a past month: Over of tekort day by day, ending at result_cents (services/summary.py)
      result: p.is_current ? null : cumulativeResult(pid),
    };
  }

  // the one "normaal tot nu toe" per bakje (summary.normal_until, H5): median of the previous
  // complete months up to the same day
  const soFar = p.is_current ? normalUntil(prev, Math.min(p.days_total, Math.max(0, daysBetween(p.from, dt) + 1))) : null;
  const categories = [...f.cats.entries()]
    .map(([category_id, e]) => ({ category_id, spent_cents: e.cents, avg_cents: categoryAvg(category_id, pid), normal_so_far_cents: soFar ? soFar.get(category_id) || 0 : null, count: e.count, repaid_cents: f.repaidCats.get(category_id) || 0,
      parts_cents: periodParts(pid).filter((x) => x.category_id === category_id).reduce((s, x) => s + x.cents, 0) }))
    .filter((c) => c.spent_cents !== 0)
    .sort((a, b) => b.spent_cents - a.spent_cents);
  const income = [...f.incomeCats.entries()].map(([category_id, e]) => ({ category_id, cents: e.cents })).sort((a, b) => b.cents - a.cents);
  const upcoming = dueNow
    ? [...dueNow.overdue.map((x) => ({ ...x, overdue: true })), ...dueNow.fixed.map((x) => ({ ...x, overdue: false }))]
      .map((x) => ({ key: x.key, name: x.name, date: x.date, amount_cents: -x.cents, category_id: x.category_id, overdue: x.overdue }))
    : [...fixedUp, ...savingUp].sort((a, b) => (a.next_date < b.next_date ? -1 : 1))
      .map((it) => ({ key: it.key, name: it.name, date: it.next_date, amount_cents: it.amount_cents, category_id: it.category_id, overdue: false }));

  const q = sortQueue();
  const unsorted = {
    merchants: q.length,
    transactions: q.reduce((s, x) => s + x.count, 0),
    cents: q.reduce((s, x) => s + x.total_cents, 0),
  };
  const checking = db.accounts.filter((a) => a.type === 'checking').reduce((s, a) => s + (accountBalance(a).balance_cents || 0), 0);
  let expectedEnd = null;
  if (p.is_current && pace) {
    const typicalRest = pace.typical.at(-1) - (pace.typical[pace.actual.length - 1] || 0);
    expectedEnd = checking - fixed_upcoming_cents - saving_upcoming_cents + Math.max(0, (expected_income_cents || 0) - f.income) - typicalRest;
  }

  const result = {
    period: p,
    income_cents: f.income, unsorted_income_cents: f.unsortedIncome, expected_income_cents, fixed_cents: f.fixed, fixed_upcoming_cents, fixed_overdue_cents,
    salary_expected: salaryUp[0] || null,
    daily_cents: f.daily, irregular_cents: irregularIn(f), saved_cents: f.saved, invested_cents: f.invested, repaid_cents: f.repaid, built_cents: builtOf(f), saving_upcoming_cents,
    unlinked_cents: f.unlinked, saving_source: savingAccounts() ? 'accounts' : 'bakjes', once: onceJson(f), bought_cents: f.bought,
    left_cents: left, per_day_left_cents: perDay, net_cents: net, result_cents: f.income - f.fixed - f.daily,
    pace, categories, income, upcoming, insights: [], unsorted,
    balance: { checking_cents: checking, expected_end_cents: expectedEnd },
    free: null, tempo: null, buffer: null, checking_warning: null, health: null,
  };
  if (p.is_current) Object.assign(result, outlook());
  result.insights = insights(result, prev);
  return result;
}

/** GET /overview?period=YYYY: the started periods of a year added up (SPEC §9 "Jaar"). */
function yearOverview(year) {
  const cur = currentPeriod();
  const first = firstPeriod();
  const ids = [];
  for (let m = 1; m <= 12; m++) {
    const id = `${year}-${String(m).padStart(2, '0')}`;
    if (id <= cur) ids.push(id);
  }
  if (!ids.length) return null;
  const sum = (list, typical = false) => {
    const out = { income: 0, unsortedIncome: 0, fixed: 0, daily: 0, saved: 0, invested: 0, unlinked: 0, repaid: 0, aside: 0, bought: 0, once: 0, onceFixed: 0, onceBuilt: 0, onceIncome: 0, cats: new Map(), incomeCats: new Map() };
    for (const id of list) {
      const f = flows(id, typical);
      out.income += f.income; out.fixed += f.fixed; out.daily += f.daily; out.saved += f.saved; out.repaid += f.repaid;
      out.invested += f.invested; out.unlinked += f.unlinked; out.unsortedIncome += f.unsortedIncome; out.aside += f.aside; out.bought += f.bought;
      out.once += f.once; out.onceFixed += f.onceFixed; out.onceBuilt += f.onceBuilt; out.onceIncome += f.onceIncome;
      for (const [k, map] of [['cats', f.cats], ['incomeCats', f.incomeCats]]) {
        for (const [cid, e] of map) {
          const o = out[k].get(cid) || { cents: 0, count: 0 };
          o.cents += e.cents; o.count += e.count; out[k].set(cid, o);
        }
      }
    }
    out.net = netOf(out);
    out.built = builtOf(out);
    out.result = out.income - out.fixed - out.daily;
    return out;
  };
  const t = sum(ids);
  const prevIds = ids.map((id) => shiftPeriod(id, -12));
  const prev = prevIds[0] > first ? sum(prevIds) : null;
  const ytd = ids.includes(cur);
  const from = periodBounds(ids[0]).from;
  const lastTo = periodBounds(ids.at(-1)).to;
  const to = ytd ? db.today : lastTo;
  const days_total = daysBetween(from, lastTo) + 1;
  // per month over the complete months only (services/summary.py year_overview)
  const hasData = (id) => { const f = flows(id); return f.income || f.fixed || f.daily || f.saved; };
  let doneIds = ids.filter((id) => hasData(id) && id !== cur);
  if (!doneIds.length) doneIds = ids.filter(hasData).length ? ids.filter(hasData) : ids;
  const n = doneIds.length;
  const avgT = sum(doneIds, true);            // averages leave one-offs out (1.27)
  const pmOf = (k) => Math.round(avgT[k] / n);
  const pmCat = (id) => Math.round((avgT.cats.get(id)?.cents || 0) / n);
  const q = sortQueue();
  const checking = db.accounts.filter((a) => a.type === 'checking').reduce((s, a) => s + (accountBalance(a).balance_cents || 0), 0);
  return {
    period: {
      id: String(year), kind: 'year', label: ytd ? `${year} tot nu` : String(year), year, from, to,
      is_current: ytd, ytd, months: ids.length, first_period: ids[0], last_period: ids.at(-1),
      day_index: Math.min(days_total, daysBetween(from, to) + 1), days_total,
      prev: `${year - 1}-12` >= first ? String(year - 1) : null,
      next: `${year + 1}-01` <= cur ? String(year + 1) : null,
    },
    income_cents: t.income, unsorted_income_cents: t.unsortedIncome, expected_income_cents: t.income, fixed_cents: t.fixed, fixed_upcoming_cents: 0,
    daily_cents: t.daily, irregular_cents: ids.reduce((a, id) => a + irregularIn(flows(id)), 0), saved_cents: t.saved, invested_cents: t.invested, repaid_cents: t.repaid, built_cents: t.built, saving_upcoming_cents: 0,
    unlinked_cents: t.unlinked, saving_source: savingAccounts() ? 'accounts' : 'bakjes', once: onceJson(t), bought_cents: t.bought,
    fixed_overdue_cents: 0, salary_expected: null,
    left_cents: null, per_day_left_cents: null, net_cents: t.net, result_cents: t.result,
    per_month: { income_cents: pmOf('income'), fixed_cents: pmOf('fixed'), daily_cents: pmOf('daily'), saved_cents: pmOf('saved'), invested_cents: pmOf('invested'), repaid_cents: pmOf('repaid'), built_cents: pmOf('built'), net_cents: pmOf('net'), result_cents: pmOf('result'), months: n },
    previous_year: prev && { income_cents: prev.income, fixed_cents: prev.fixed, daily_cents: prev.daily, saved_cents: prev.saved,
      invested_cents: prev.invested, repaid_cents: prev.repaid, built_cents: prev.built, net_cents: prev.net,
      from: periodBounds(prevIds[0]).from, to: periodBounds(prevIds.at(-1)).to },
    months: ids.map((id) => {
      const f = flows(id);
      return { period: id, label: monthLabel(id), income_cents: f.income, fixed_cents: f.fixed, daily_cents: f.daily,
        saved_cents: f.saved, invested_cents: f.invested, repaid_cents: f.repaid, built_cents: builtOf(f), net_cents: netOf(f), result_cents: f.income - f.fixed - f.daily, partial: id === cur, once_cents: f.once, once_fixed_cents: f.onceFixed, once_built_cents: f.onceBuilt, bought_cents: f.bought };
    }),
    pace: null,
    categories: [...t.cats.entries()]
      .map(([category_id, e]) => ({ category_id, spent_cents: e.cents, avg_cents: prev?.cats.get(category_id)?.cents || 0, count: e.count, per_month_cents: pmCat(category_id) }))
      .filter((c) => c.spent_cents !== 0)
      .sort((a, b) => b.spent_cents - a.spent_cents),
    income: [...t.incomeCats.entries()].map(([category_id, e]) => ({ category_id, cents: e.cents })).sort((a, b) => b.cents - a.cents),
    upcoming: [], insights: [],
    unsorted: { merchants: q.length, transactions: q.reduce((s, x) => s + x.count, 0), cents: q.reduce((s, x) => s + x.total_cents, 0) },
    balance: { checking_cents: checking, expected_end_cents: null },
    free: null, tempo: null, buffer: null, checking_warning: null, health: null,
  };
}

/* ---------- Nog te besteden, tempo, buffer, betaalrekening (SPEC §9, services/outlook.py) ---------- */

const OCC_STEP_DAYS = { weekly: 7, '2-weekly': 14, '4-weekly': 28 };
const OCC_STEP_MONTHS = { monthly: 1, quarterly: 3, 'half-year': 6, yearly: 12 };   // recurring.STEP_MONTHS = calendar (L11, 1.29)

/** `d` n calendar months on, same day of the month (the 31st becomes the last day). */
function addMonthsKeep(d, n, usual) {
  const k = +d.slice(0, 4) * 12 + (+d.slice(5, 7) - 1) + n;
  return dayInMonth(`${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}`, usual || Number(d.slice(8)));
}

/** Expected dates of a live recurring item in [from, to) (ISO strings). */
function occurrences(it, from, to) {
  if (it.status === 'ended') return [];
  const out = [];
  let d = it.next_date;
  while (d < to && out.length < 10) {
    if (d >= from) out.push(d);
    if (OCC_STEP_MONTHS[it.frequency]) d = addMonthsKeep(d, OCC_STEP_MONTHS[it.frequency], it.day_of_month || Number(it.next_date.slice(8)));
    else d = addDays(d, OCC_STEP_DAYS[it.frequency] || 30);
  }
  return out;
}

function dayInMonth(ym, day) {
  const dim = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5), 0)).getUTCDate();
  return `${ym}-${String(Math.min(day, dim)).padStart(2, '0')}`;
}

// only income at most a month apart can be the payday; pay from work (Salaris bakje) at a slower
// rhythm (vakantiegeld, bonus) is extra inkomen: not counted before it lands (recurring.is_extra_income)
const REGULAR_FREQS = ['weekly', '2-weekly', '4-weekly', 'monthly'];
const isExtraIncome = (i) => i.direction === 'in' && !i.own_account && !i.manual && !REGULAR_FREQS.includes(i.frequency) && catById(i.category_id)?.key === 'salaris';

/** Next salary after `base` (the main checking account's balance date, not today: a salary that
 *  is due but not imported yet is still the upcoming payday). */
function payday(rec, base = db.today) {
  const set = assumptionsOut().payday_day.day;
  if (Number.isInteger(set)) {
    let d = dayInMonth(base.slice(0, 7), set);
    if (d <= base) d = dayInMonth(shiftPeriod(base.slice(0, 7), 1), set);
    return [d, 'setting'];
  }
  const income = rec.filter((i) => i.direction === 'in' && !i.own_account && REGULAR_FREQS.includes(i.frequency) && i.status !== 'ended' && catById(i.category_id)?.grp === 'income');
  if (income.length) {
    const main = income.reduce((a, b) => (b.amount_cents > a.amount_cents ? b : a));
    const next = occurrences(main, addDays(base, 1), addDays(base, 45))[0];
    if (next) return [next, 'salary'];
  }
  return [addDays(periodObj(currentPeriod()).to, 1), 'period'];
}

const nextMonthDay = (iso, day) => dayInMonth(shiftPeriod(iso.slice(0, 7), 1), day ?? Number(iso.slice(8)));

function outlook() {
  const rec = recurringItems();
  const a = assumptionsOut();
  const grp = (it) => catById(it.category_id)?.grp;
  const due = (from, to, groups, dir = 'out') => rec.filter((it) => it.direction === dir && !it.own_account && groups.includes(grp(it)))
    .flatMap((it) => occurrences(it, from, to).map((d) => [it, d]));
  // sparen min opnemen (services/outlook.py _own_moves): own-account transfers, both ways
  // bakjes linked to a potje are paid from it: their spending and the money coming back from
  // savings are both left out (services/outlook.py pot_categories)
  const potCats = new Set(goalsData().goals.filter((g) => g.category_id && catById(g.category_id)?.grp === 'daily').map((g) => g.category_id));
  const ownMoves = (from, to) => rec.filter((it) => it.own_account && !(potCats.size && it.amount_cents > 0)).flatMap((it) => occurrences(it, from, to).map((d) => [it, d]));
  const accs = db.accounts.filter((x) => !x.hidden && (x.type === 'checking' || (x.type === 'savings' && roleOf(x) === 'pots')))
    .map((x) => ({ ...x, ...accountBalance(x) })).filter((x) => x.balance_cents != null);
  const hist = previousComplete(currentPeriod(), 12);
  // outlook._net: without the one-offs (natelling H1 1.30); `res` with them
  const net = (pid) => { const f = typ(pid); return f.income - f.fixed - f.daily; };
  const resOf = (pid) => { const f = flows(pid); return f.income - f.fixed - f.daily; };
  const stale = (d) => !!d && daysBetween(d, db.today) > 5;
  const chk = accs.filter((x) => x.type === 'checking')
    .sort((x, y) => db.transactions.filter((t) => t.account_id === y.id).length - db.transactions.filter((t) => t.account_id === x.id).length)[0];
  // typical daily spending per day: median per-day rate of the last six complete periods,
  // without credit-card settlement lumps (estimated separately)
  const fromPots = (f) => [...potCats].reduce((s, c) => s + Math.max(0, f.cats.get(c)?.cents || 0), 0);
  const rates = hist.slice(0, 6).map((x) => Math.max(0, typ(x).daily - typ(x).spreadDaily - typ(x).card - fromPots(typ(x))) / periodObj(x).days_total);
  const rate = rates.length ? median(rates) : 0;
  const gd = goalsData();
  const goals = gd.goals;
  const fs = gd.free_savings;      // the one vrij spaargeld (goals.free_savings, audit A3)
  const monthlyFixed = monthlyFixedCosts();
  const costs = monthlyCosts();
  // one buffer (SPEC 9): the target of the buffer potje when it has one, else the assumption
  const pots = goals.filter((g) => g.kind === 'buffer');
  const potTarget = pots.reduce((s, g) => s + (g.target_cents || 0), 0);
  const target = potTarget > 0 ? potTarget : assumedBuffer()[0];

  // buffer: a potje named "buffer", else savings outside potjes (at most the target)
  let buffer = null;
  const savingAccs = accs.filter((x) => x.type === 'savings');
  const savingsTotal = savingAccs.reduce((s, x) => s + x.balance_cents, 0);
  {
    const freeSav = Math.max(0, savingsTotal - goals.reduce((s, g) => s + Math.max(0, g.saldo_cents), 0));
    const saved = pots.length ? pots.reduce((s, g) => s + Math.max(0, g.balance_cents ?? g.saldo_cents), 0) : fs ? fs.buffer_cents : target ? Math.min(freeSav, target) : freeSav;
    if (target || saved) {
      buffer = { saved_cents: saved, target_cents: target, source: pots.length ? 'potje' : 'savings',
        target_source: potTarget > 0 ? 'potje' : 'assumption', goal_id: pots[0]?.id ?? null, monthly_fixed_cents: Math.round(monthlyFixed),
        monthly_costs_cents: Math.round(costs),
        months: costs > 0 ? Math.round((saved / costs) * 10) / 10 : null,
        target_months: costs > 0 ? Math.round((target / costs) * 10) / 10 : null };
    }
  }

  // Nog te besteden: the checking account(s) only; savings next to it (services/outlook.py free)
  let free = null;
  const base = chk?.as_of || accs.map((x) => x.as_of).filter(Boolean).sort().at(-1) || db.today;
  const [pay, source] = payday(rec, base < db.today ? base : db.today);
  const checking = accs.filter((x) => x.type === 'checking');
  if (checking.length) {
    const balances = checking.reduce((s, x) => s + x.balance_cents, 0);
    const as_of = checking.map((x) => x.as_of).filter(Boolean).sort()[0] || null;
    const credit = db.accounts.filter((x) => x.type === 'credit' && !x.hidden).reduce((s, x) => s + (accountBalance(x).outstanding_cents || 0), 0);
    const d = dueUntilPayday();
    const start = d.start;
    const fixed = d.fixed_cents;
    const overdue = d.overdue.map(({ name, date, cents }) => ({ name, date, cents }));
    const overdueCents = d.overdue_cents;
    const toSavings = d.saving_cents;
    const salary = rec.filter((it) => it.direction === 'in' && !it.own_account && REGULAR_FREQS.includes(it.frequency) && it.status !== 'ended' && grp(it) === 'income').sort((x, y) => y.amount_cents - x.amount_cents)[0];
    const incoming = due(start, pay, ['income'], 'in').filter(([it]) => (!salary || it.key !== salary.key) && !isExtraIncome(it)).map(([it, d]) => ({ name: it.name, date: d, cents: it.amount_cents }));
    const incomeCents = incoming.reduce((s, x) => s + x.cents, 0);
    // next credit-card settlement: median unexplained part of the last three, one month on
    const unexpl = settlementUnexplained().map;
    // fully explained settlements count as 0 (services/outlook.py expected_settlement)
    const allSettles = db.transactions.filter((t) => t.kind === 'settlement' && t.amount_cents < 0).sort((x, y) => (x.date < y.date ? -1 : 1));
    const settles = allSettles.filter((t) => (unexpl.get(t.id) || 0) > 0);
    let card = null;
    if (settles.length) {
      const cents = Math.round(median(allSettles.slice(-3).map((t) => unexpl.get(t.id) || 0)));
      const lastDay = allSettles.at(-1).date;
      let d = nextMonthDay(lastDay);
      while (d < start) d = nextMonthDay(d, Number(lastDay.slice(8)));
      if (cents > 0 && d < pay) card = { date: d, cents };
    }
    // one day count (services/outlook.py daily_start): from today when the balance is of today
    const days = Math.max(0, daysBetween(start < db.today ? start : db.today, pay));
    const daily = Math.round(rate * days);
    const total = balances + incomeCents - fixed - overdueCents - toSavings - credit - (card ? card.cents : 0) - daily;
    const daysLeft = daysBetween(db.today, pay);
    const inGoals = goals.reduce((s, g) => s + Math.max(0, g.saldo_cents), 0);
    const goalsCents = fs ? fs.pots_cents : savingsTotal > 0 ? Math.min(inGoals, savingsTotal) : 0;
    const reserved = fs ? fs.buffer_cents : buffer && buffer.source === 'savings' ? Math.min(buffer.saved_cents, buffer.target_cents || 0, Math.max(0, savingsTotal - goalsCents)) : 0;
    const accJson = (x) => ({ name: x.name, type: x.type, balance_cents: x.balance_cents, as_of: x.as_of, stale: stale(x.as_of) });
    free = {
      total_cents: total, balances_cents: balances, fixed_until_payday_cents: fixed, fixed_overdue_cents: overdueCents, fixed_overdue: overdue,
      saving_until_payday_cents: toSavings, income_until_payday_cents: incomeCents, income_until_payday: incoming, credit_cents: credit, start,
      card_settlement: card, daily_until_payday_cents: daily, daily_rate_cents: Math.round(rate), daily_days: days, daily_without_pots: potCats.size > 0, floor_cents: a.checking_floor_cents.cents,
      days_left: Math.max(0, daysLeft), per_day_cents: daysLeft > 0 ? Math.trunc(total / daysLeft) : null,
      day_budget_cents: daysLeft > 0 ? Math.max(0, Math.round(rate + total / daysLeft)) : null,
      payday: pay, payday_source: source, salary_pending: pay <= db.today, as_of, stale: stale(as_of),
      accounts: checking.map(accJson),
      savings: savingAccs.length ? { balance_cents: savingsTotal, goals_cents: goalsCents, buffer_cents: reserved, free_cents: fs ? fs.free_cents : Math.max(0, savingsTotal - goalsCents - reserved), accounts: savingAccs.map(accJson) } : null,
    };
  }

  let tempo = null;
  if (hist.length >= 2) {
    const recent = hist.slice(0, 3);
    const avg = Math.round(recent.reduce((s, x) => s + net(x), 0) / recent.length);
    // "sinds" only for an unbroken run of short months that holds all three (H6 audit 2026-12)
    const run = [];
    for (const x of hist) { if (net(x) >= 0) break; run.push(x); }
    const full = run.length >= recent.length;
    tempo = { avg_net_cents: avg, periods: recent.length, since: full ? run.at(-1) : null,
      run_avg_cents: full ? Math.round(run.reduce((s, x) => s + net(x), 0) / run.length) : null, run_periods: full ? run.length : 0,
      from: recent.at(-1), to: recent[0], once_cents: recent.reduce((s, x) => s + net(x) - resOf(x), 0),
      months: [...hist].reverse().map((x) => ({ period: x, net_cents: net(x), once_cents: net(x) - resOf(x) })) };
  }

  let checking_warning = null;
  let projSeries = null;
  if (free) { free.end_cents = free.total_cents; free.low_date = null; }
  if (chk && hist.length) {
    const floor = a.checking_floor_cents.cents;
    const start = chk.as_of ? addDays(chk.as_of, 1) : db.today;
    const dueBy = new Map();
    for (const [it, d] of [...due(start, pay, ['fixed', 'saving']), ...due(start, pay, ['income'], 'in').filter(([it]) => !isExtraIncome(it)), ...ownMoves(start, pay)]) dueBy.set(d, (dueBy.get(d) || 0) + it.amount_cents);
    if (free) {
      // the same items as Nog te besteden (services/outlook.py checking_warning)
      dueBy.set(start, (dueBy.get(start) || 0) - free.fixed_overdue_cents);
      const last = addDays(pay, -1);
      let cd = free.card_settlement ? free.card_settlement.date : last;
      if (cd < start) cd = start;
      if (cd > last) cd = last;
      dueBy.set(cd, (dueBy.get(cd) || 0) - free.credit_cents - (free.card_settlement ? free.card_settlement.cents : 0));
    }
    let bal = chk.balance_cents;
    let low = null;
    let lowDay = null;
    const series = [];
    for (let d = start < db.today ? start : db.today; d < pay; d = addDays(d, 1)) {
      bal += (dueBy.get(d) || 0) - rate;
      if (d >= db.today) { series.push([d, bal]); if (low == null || bal < low) { low = bal; lowDay = d; } }
    }
    const firstBelow = series.find(([, b]) => b < floor)?.[0] || null;
    projSeries = { series, floor, other: free ? free.balances_cents - chk.balance_cents : 0 };
    if (free) {
      // Nog te besteden is the low point above the floor when that is lower than the end total
      // (services/outlook.py _limit_to_low_point): the hero and this warning agree
      free.end_cents = free.total_cents;
      free.low_date = null;
      if (low != null) {
        // a shortfall is always the one at the low point: the warning's amount and date
        const margin = Math.floor(low) - floor + free.balances_cents - chk.balance_cents;
        if (margin < 0 || margin < free.total_cents - 2500) {
          const days = daysBetween(db.today, lowDay) + 1;
          free.total_cents = margin;
          free.low_date = lowDay;
          free.per_day_cents = days > 0 ? Math.trunc(margin / days) : null;
          free.day_budget_cents = days > 0 ? Math.max(0, Math.round(rate + margin / days)) : null;
        }
      }
    }
    if (low != null && low < floor) {
      const lowC = Math.floor(low);
      const suggest = Math.ceil((floor - lowC) / 5000) * 5000;
      const sav = accs.filter((x) => x.type === 'savings').reduce((s, x) => s + x.balance_cents, 0);
      checking_warning = { date: lowDay, first_date: firstBelow || lowDay, low_cents: lowC, floor_cents: floor, short_cents: floor - lowC, suggest_cents: sav >= suggest ? suggest : null, account_id: chk.id, payday: pay };
    }
  }
  if (free) free.prevent = preventAdvice(free, hist.slice(0, 6), potCats, projSeries);
  const h = health(buffer);
  if (h) { const cov = checksData().coverage; h.accounted = cov && { share: cov.share, unknown_cents: cov.unknown_cents, months: cov.months }; }
  return { free, tempo, buffer, checking_warning, health: h };
}

/** Voorkom een tekort (services/outlook.py prevent): spend less on the easy bakjes until the low
 *  point (to 60 %); necessities are never cut. The buffer or free savings fill the rest; only
 *  without enough savings the easy bakjes go all the way. Cuts build up day by day. */
const PREVENT_EASY = ['uit-eten', 'winkelen', 'kleding', 'vrije-tijd', 'overig', 'cadeaus', 'huis-tuin', 'contant', 'betaalverzoeken'];
const CUT_FIRST = 0.6, CUT_MAX = 1;
function uncovered(deficits, cut, days) {
  let worst = 0, first = null;
  for (const [d, deficit, k] of deficits) {
    const gap = deficit - cut * k / days;
    if (gap > 0.5) { worst = Math.max(worst, gap); first = first || d; }
  }
  return [worst, first];
}
function preventAdvice(f, periods, skip, proj) {
  if (!f || f.total_cents >= 0 || !f.low_date) return null;
  const days = daysBetween(db.today, f.low_date) + 1;
  if (days <= 0) return null;
  const short = -f.total_cents;
  const deficits = proj?.series?.length
    ? proj.series.filter(([d]) => d <= f.low_date).map(([d, b]) => [d, proj.floor - b - proj.other, daysBetween(db.today, d) + 1])
    : [[f.low_date, short, days]];
  const expected = new Map();
  for (const c of db.categories) {
    if (c.grp !== 'daily' || skip.has(c.id) || !PREVENT_EASY.includes(c.key)) continue;
    const r = periods.length ? median(periods.map((x) => Math.max(0, typ(x).cats.get(c.id)?.cents || 0) / periodObj(x).days_total)) : 0;
    if (r > 0) expected.set(c.id, r * days);
  }
  const room = [...expected.values()].reduce((t, e) => t + e, 0);
  const spare = f.savings ? Math.max(0, (f.savings.free_cents || 0) + (f.savings.buffer_cents || 0)) : 0;
  const plan = (limit) => {
    const part = room > 0 ? Math.min(1, short / (room * limit)) : 0;
    return [room * limit * part, new Map([...expected].map(([id, e]) => [id, e * limit * part]))];
  };
  let [total, cuts] = plan(CUT_FIRST);
  let stepUsed = 1;
  if (uncovered(deficits, total, days)[0] > spare && room > 0) { [total, cuts] = plan(CUT_MAX); stepUsed = 2; }
  const step = (c) => { const st = c >= 2000 ? 500 : 100; return Math.ceil(c / st) * st; };
  const out = [...cuts].sort((x, y) => y[1] - x[1]).map(([id, c]) => {
    const cat = catById(id);
    const normal = Math.round(expected.get(id));
    const cut = Math.min(step(c), Math.trunc(expected.get(id)));
    const budget = Math.max(0, normal - cut);
    return { category_id: id, name: cat.name, emoji: cat.emoji, color: cat.color, basic: false, normal_cents: normal, cut_cents: cut, budget_cents: budget,
      share: normal ? Math.round((cut / normal) * 1000) / 1000 : null, week_budget_cents: days >= 7 ? Math.round((budget / days) * 7) : null };
  }).filter((x) => x.cut_cents >= 100);
  const cutTotal = out.reduce((t, x) => t + x.cut_cents, 0);
  const [rest, topupDay] = uncovered(deficits, cutTotal, days);
  const restCents = Math.ceil(rest);
  const topup = restCents > 0 ? Math.ceil(restCents / 5000) * 5000 : 0;
  return { date: f.low_date, days, short_cents: short, cuts: out, cut_cents: cutTotal, covered: restCents === 0, rest_cents: restCents,
    topup_cents: topup, topup_date: topupDay, spare_cents: spare, from_savings: topup > 0 && spare >= topup,
    step: stepUsed, normal_cents: [...expected.values()].reduce((t, e) => t + Math.round(e), 0), floor_cents: f.floor_cents || 0,
    day_budget_cents: f.day_budget_cents ?? null, normal_day_cents: f.daily_rate_cents };
}

/** The one "still to come" (services/outlook.py due_until_payday): from the day after the oldest
 *  checking balance date up to payday; overdue = expected earlier this period, not paid. */
function dueUntilPayday(end = null) {
  const rec = recurringItems();
  const grp = (it) => catById(it.category_id)?.grp;
  const accs = db.accounts.filter((x) => !x.hidden && (x.type === 'checking' || (x.type === 'savings' && roleOf(x) === 'pots')))
    .map((x) => ({ ...x, ...accountBalance(x) })).filter((x) => x.balance_cents != null);
  const chk = accs.filter((x) => x.type === 'checking')
    .sort((x, y) => db.transactions.filter((t) => t.account_id === y.id).length - db.transactions.filter((t) => t.account_id === x.id).length)[0];
  const base = chk?.as_of || accs.map((x) => x.as_of).filter(Boolean).sort().at(-1) || db.today;
  let [pay, source] = payday(rec, base < db.today ? base : db.today);
  if (end) pay = end;     // the Overzicht month tiles: the rest of the month (audit M1)
  const as_of = accs.filter((x) => x.type === 'checking').map((x) => x.as_of).filter(Boolean).sort()[0] || null;
  const start = as_of ? addDays(as_of, 1) : db.today;
  const due = (groups) => rec.filter((it) => it.direction === 'out' && !it.own_account && (!it.via_card || it.manual) && groups.includes(grp(it)))
    .flatMap((it) => occurrences(it, start, pay).map((d) => [it, d]));
  const row = ([it, d]) => ({ key: it.key, name: it.name, date: d, cents: -it.amount_cents, category_id: it.category_id });
  const fixed = due(['fixed']).sort((x, y) => (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : x[0].name.localeCompare(y[0].name))).map(row);
  const periodStart = periodBounds(currentPeriod()).from;
  // paid when any payment to that merchant came from 10 days before the expected day on
  const paidSince = (it) => db.transactions.some((t) => t.merchant_key === it.merchant_key && t.amount_cents < 0 && t.date >= addDays(it.next_date, -10));
  const overdue = rec.filter((it) => it.direction === 'out' && it.status !== 'ended' && grp(it) === 'fixed' && !it.via_card && it.next_date >= periodStart && it.next_date < start && !paidSince(it))
    .map((it) => row([it, it.next_date])).sort((x, y) => (x.date < y.date ? -1 : 1));
  const own = rec.filter((it) => it.own_account).flatMap((it) => occurrences(it, start, pay).map((d) => [it, d]));
  const saving = [...due(['saving']), ...own].reduce((s, [it]) => s - it.amount_cents, 0);
  return { start, payday: pay, payday_source: source, fixed, fixed_cents: fixed.reduce((s, x) => s + x.cents, 0),
    overdue, overdue_cents: overdue.reduce((s, x) => s + x.cents, 0), saving_cents: saving };
}

/** Average monthly fixed costs (services/outlook.py monthly_fixed): with the mortgage repayment,
 *  without spread parts; previous up to six complete periods, else recurring items. */
function monthlyFixedCosts() {
  const live = -recurringItems().filter((it) => it.direction === 'out' && it.status !== 'ended' && catById(it.category_id)?.grp === 'fixed').reduce((s, it) => s + it.per_month_cents, 0);
  if (live > 0) return live;
  const h6 = previousComplete(currentPeriod(), 6);
  return h6.length ? h6.reduce((s, x) => s + typ(x).fixed - typ(x).spreadFixed, 0) / h6.length : 0;
}

/** Average real income and repayment per month over the last up to 12 complete periods
 *  (services/health.py income); null with fewer than two. */
function incomeAvg() {
  const hist = previousComplete(currentPeriod(), 12);
  if (hist.length < 2) return null;
  return { income_cents: Math.round(hist.reduce((s, p) => s + typ(p).income - typ(p).unsortedIncome, 0) / hist.length),
    repaid_cents: Math.round(hist.reduce((s, p) => s + typ(p).repaid, 0) / hist.length), months: hist.length };
}

/** The one "vaste lasten: x % van je inkomen" (services/health.py fixed_share): the full fixed
 *  costs (aflossing included) over the 12-month real income. */
function fixedShare(monthlyFixed) {
  const inc = incomeAvg();
  return inc && inc.income_cents > 0 && monthlyFixed > 0 ? Math.round((monthlyFixed / inc.income_cents) * 1000) / 1000 : null;
}

/** Normal daily spending per month (services/outlook.py monthly_daily). */
function monthlyDailyCosts() {
  const vals = previousComplete(currentPeriod(), 6).map((x) => typ(x).daily - typ(x).spreadDaily);
  return vals.length ? Math.max(0, median(vals)) : 0;
}
/** What a month costs when the income stops: fixed plus normal daily (services/outlook.py monthly_costs). */
const monthlyCosts = () => monthlyFixedCosts() + monthlyDailyCosts();

/** [cents, reason] of the `buffer` assumption (services/outlook.py assumed_buffer_target). */
function assumedBuffer() {
  const b = assumptionsOut().buffer;
  if (b.amount_cents != null) return [Math.max(0, b.amount_cents), 'je eigen bedrag'];
  const m = Number(b.months || 0);
  return [Math.max(0, Math.round(monthlyCosts() * m)), `${String(m).replace('.', ',')} ${m === 1 ? 'maand' : 'maanden'} uitgaven`];
}

/** Zelfcontrole (services/checks.py): verantwoordingsmeter, missing months, balance breaks,
 *  transfers without their other half. */
function checksData() {
  const hist = previousComplete(currentPeriod(), 12);
  let coverage = null;
  if (hist.length) {
    const spent = new Map();
    for (const p of hist) for (const [id, e] of typ(p).cats) spent.set(id, (spent.get(id) || 0) + e.cents);
    const total = [...spent.values()].filter((v) => v > 0).reduce((s, v) => s + v, 0);
    const unknown = ['unsorted', 'contant', 'overig', 'creditcard'].map((key) => {
      const id = catByKey(key)?.id;
      const cents = Math.max(0, spent.get(id) || 0);
      return { key, category_id: id, cents, per_month_cents: Math.round(cents / hist.length), share: total ? Math.round((cents / total) * 10000) / 10000 : 0 };
    }).filter((u) => u.cents).sort((a, b) => b.cents - a.cents);
    const unknown_cents = unknown.reduce((s, u) => s + u.cents, 0);
    coverage = { months: hist.length, spent_cents: total, unknown_cents, share: total ? Math.round(((total - unknown_cents) / total) * 10000) / 10000 : null, unknown };
  }
  const breaksOf = (rows) => {
    const totals = new Map();
    const balanced = new Map();
    for (const r of rows) {
      totals.set(r.date, (totals.get(r.date) || 0) + r.amount_cents);
      if (r.balance_after_cents != null) balanced.set(r.date, [...(balanced.get(r.date) || []), r]);
    }
    const out = [];
    let prev = null;
    for (const day of [...totals.keys()].sort()) {
      const txs = (balanced.get(day) || []).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || a.id - b.id);
      if (!txs.length) { prev = prev == null ? null : prev + totals.get(day); continue; }
      if (prev == null) { prev = txs.at(-1).balance_after_cents; continue; }
      const expected = prev + totals.get(day);
      if (txs.some((r) => r.balance_after_cents === expected)) { prev = expected; continue; }
      const end = txs.at(-1).balance_after_cents;
      out.push({ date: day, expected_cents: expected, actual_cents: end, difference_cents: end - expected });
      prev = end;
    }
    return out;
  };
  const accounts = db.accounts.filter((a) => !a.hidden && ['checking', 'savings', 'credit'].includes(a.type)).map((a) => {
    const rows = db.transactions.filter((t) => t.account_id === a.id).sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : (x.seq ?? 0) - (y.seq ?? 0) || x.id - y.id));
    const imp = db.imports.filter((i) => i.account_id === a.id).map((i) => i.imported_at.slice(0, 10)).sort().at(-1) || null;
    const item = { id: a.id, name: a.name, type: a.type, iban: a.iban || null, count: rows.length, first_date: rows[0]?.date || null, last_date: rows.at(-1)?.date || null,
      last_import: imp, days_since: rows.length ? daysBetween(rows.at(-1).date, db.today) : null, missing_months: [], breaks: [], breaks_count: 0 };
    if (rows.length && a.type === 'checking') {
      const seen = new Set(rows.map((r) => r.date.slice(0, 7)));
      for (let m = rows[0].date.slice(0, 7); m <= rows.at(-1).date.slice(0, 7); m = shiftPeriod(m, 1)) if (!seen.has(m)) item.missing_months.push(m);
    }
    if (rows.length && a.type !== 'credit') { const b = breaksOf(rows); item.breaks = b.slice(-8); item.breaks_count = b.length; }
    return item;
  });
  const spans = new Map(accounts.filter((a) => a.type !== 'credit' && a.first_date).map((a) => [a.id, [a.first_date, a.last_date]]));
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const unmatched = db.transactions.filter((t) => t.kind === 'transfer' && t.transfer_account_id != null)
    .filter((t) => { const s = spans.get(t.transfer_account_id); return s && s[0] <= t.date && t.date <= s[1] && names.has(t.account_id); })
    .filter((t) => !db.transactions.some((o) => o.account_id === t.transfer_account_id && o.amount_cents === -t.amount_cents && Math.abs(daysBetween(o.date, t.date)) <= 4))
    .sort((x, y) => (x.date < y.date ? 1 : -1))
    .map((t) => ({ transaction_id: t.id, date: t.date, amount_cents: t.amount_cents, account: names.get(t.account_id), other_account: names.get(t.transfer_account_id) }));
  const transfers = { count: unmatched.length, items: unmatched.slice(0, 8) };
  const issues = accounts.reduce((s, a) => s + a.breaks_count + a.missing_months.length, 0) + transfers.count;
  return { coverage, accounts, transfers, issues };
}

/** Buy-now-pay-later providers paid in the last three months (services/besparen.py). */
const LATER = /\b(klarna|riverty|afterpay|in3|billink|achteraf ?betalen)\b/i;
function laterPayments() {
  const since = recentSince();                // the recent window (L4 1.30)
  const out = new Map();
  for (const t of db.transactions) {
    if (t.amount_cents >= 0 || t.date < since || !isCashflow(t)) continue;
    const m = [t.merchant_name, t.merchant_key, t.description].map((x) => LATER.exec(x || '')).find(Boolean);
    if (!m) continue;
    const w = m[1].toLowerCase();
    const name = w === 'in3' ? 'in3' : w === 'afterpay' ? 'Riverty (Afterpay)' : w[0].toUpperCase() + w.slice(1);
    const e = out.get(name) || { name, cents: 0, count: 0, last_date: t.date };
    e.cents -= t.amount_cents; e.count += 1; if (t.date > e.last_date) e.last_date = t.date;
    out.set(name, e);
  }
  return [...out.values()].sort((a, b) => b.cents - a.cents);
}

/** Bespaarlijst (services/besparen.py). */
function besparenData() {
  const items = recurringItems();
  const live = items.filter((i) => i.direction === 'out' && i.status !== 'ended');
  const keyOf = (i) => catById(i.category_id)?.key;
  const yearAgo = monthsSince(12);                       // 12 full months (woordenlijst, L4 1.30)
  const until = periodStart(currentPeriod());
  const subs = subscriptionItems(items)
    .map((i) => ({ ...i, per_year_cents: Math.abs(i.per_year_cents), new: i.status === 'new' })).sort((a, b) => b.per_year_cents - a.per_year_cents);
  const rises = live.filter((i) => i.change && Math.abs(i.change.to_cents) > Math.abs(i.change.from_cents) && i.change.date >= yearAgo)
    .map((i) => ({ ...i, from_cents: Math.abs(i.change.from_cents), to_cents: Math.abs(i.change.to_cents), since: i.change.date,
      extra_per_year_cents: (Math.abs(i.change.to_cents) - Math.abs(i.change.from_cents)) * PER_YEAR[i.frequency] }))
    .sort((a, b) => b.extra_per_year_cents - a.extra_per_year_cents);
  const contracts = live.filter((i) => ['energie', 'verzekeringen', 'telecom'].includes(keyOf(i)))
    .map((i) => ({ ...i, per_year_cents: Math.abs(i.per_year_cents), since: (recTx.get(i.key) || [])[0]?.date }))
    .filter((i) => i.since && i.since <= yearAgo).sort((a, b) => b.per_year_cents - a.per_year_cents);
  const bank = -db.transactions.filter((t) => t.method === 'fee' && t.amount_cents < 0 && t.date >= yearAgo && t.date < until && accById(t.account_id)?.type === 'checking').reduce((s, t) => s + t.amount_cents, 0);
  const recent = previousComplete(currentPeriod(), 6);
  const complete = new Set(previousComplete(currentPeriod(), 1000));
  const before = recent.map((p) => shiftPeriod(p, -12));
  const higher = recent.length < 6 || before.some((p) => !complete.has(p)) ? [] : db.categories
    .filter((c) => c.grp === 'daily' && !['unsorted', 'creditcard'].includes(c.key))
    .map((c) => {
      // median month, without spread parts and waardeverlies (services/besparen.py _higher)
      const habit = (p) => (typ(p).cats.get(c.id)?.cents || 0) - periodParts(p).filter((x) => x.category_id === c.id).reduce((a, x) => a + x.cents, 0);
      return { category_id: c.id, now: median(recent.map(habit)), then: median(before.map(habit)) };
    })
    .filter((x) => x.then > 0 && x.now - x.then >= 2500 && x.now >= x.then * 1.15)
    .map((x) => ({ category_id: x.category_id, now_cents: Math.round(x.now), then_cents: Math.round(x.then), extra_per_year_cents: Math.round((x.now - x.then) * 12) }))
    .sort((a, b) => b.extra_per_year_cents - a.extra_per_year_cents);
  const later = laterPayments();
  const out = {
    subscriptions: { items: subs, per_year_cents: subs.reduce((s, i) => s + i.per_year_cents, 0) },
    price_rises: { items: rises, per_year_cents: rises.reduce((s, i) => s + i.extra_per_year_cents, 0) },
    contracts: { items: contracts, per_year_cents: contracts.reduce((s, i) => s + i.per_year_cents, 0) },
    fees: { bank_cents: bank, fx_cents: 0, per_year_cents: bank, since: yearAgo },
    higher: { items: higher },
    later: { items: later },
  };
  out.count = subs.length + rises.length + contracts.length + higher.length + later.length + (bank > 0 ? 1 : 0);
  return out;
}

/** Loans paid every month (bakje Leningen) that are not on Vermogen yet (services/health.py). */
function unlistedLoans() {
  const linked = new Set(db.assets.filter((a) => a.kind === 'debt' && a.merchant_key).map((a) => a.merchant_key));
  const m = mortgageLinked().key;
  if (m) linked.add(m);
  // only when no linked mortgage payment came in the last two months (services/health.py)
  const mPaid = !!m && db.transactions.some((t) => t.merchant_key === m && t.amount_cents < 0 && t.date >= addDays(db.today, -62));
  return recurringItems().filter((i) => i.direction === 'out' && i.status !== 'ended' && catById(i.category_id)?.key === 'leningen' && !linked.has(i.merchant_key))
    .map((i) => ({ name: i.name, per_month_cents: -i.per_month_cents, maybe_mortgage: db.mortgage_parts.length > 0 && !mPaid }));
}

/** Hoe staan we ervoor (services/health.py). */
function health(buffer) {
  const hist = previousComplete(currentPeriod(), 12);
  if (hist.length < 2) return null;
  const n = hist.length;
  if (!hist.some((p) => flows(p).fixed || flows(p).daily)) return null;   // no spending seen yet
  const avg = (fn) => hist.reduce((s, p) => s + fn(typ(p)), 0) / n;      // without one-offs (1.27)
  const income = avg((f) => f.income - f.unsortedIncome);   // unsorted ≥ € 500 stays out until sorted (M12)
  // what was really paid, gem. over the window (health.py, H4 audit 2026-12)
  const fixed = avg((f) => f.fixed);
  const saved = avg((f) => f.saved), invested = avg((f) => f.invested), repaid = avg((f) => f.repaid);
  const built = saved + invested + repaid;
  const housingIds = ['wonen', 'energie', 'belastingen'].map((k) => catByKey(k)?.id).filter(Boolean);
  // the linked mortgage payment counts wherever it was sorted (services/health.py)
  const mKey = db.mortgage_parts.length ? mortgageLinked().key : null;
  const mElsewhere = mKey ? hist.reduce((s, p) => {
    const { from, to } = periodBounds(p);
    return s + db.transactions.filter((t) => t.merchant_key === mKey && t.date >= from && t.date <= to && t.amount_cents < 0 && isCashflow(t) && !housingIds.includes(t.category_id) && catById(t.category_id)?.grp === 'fixed')
      .reduce((a, t) => a - t.amount_cents, 0);
  }, 0) / n : 0;
  const housing = avg((f) => housingIds.reduce((s, id) => s + (f.cats.get(id)?.cents || 0), 0)) + mElsewhere;
  const share = (x) => (income > 0 ? Math.round((x / income) * 1000) / 1000 : null);
  const nw = networth();
  const debts = [];
  if (nw.home?.debt_cents) debts.push({ kind: 'mortgage', name: 'Hypotheek', cents: nw.home.debt_cents });
  else if (db.mortgage_parts.length) debts.push({ kind: 'mortgage', name: 'Hypotheek', cents: 0, unknown: true });
  for (const x of nw.assets || []) if (x.kind === 'debt' && (x.value_cents || 0) > 0) debts.push({ kind: 'debt', name: x.name, cents: x.value_cents, id: x.id });
  const r = Math.round;
  return {
    months: n, income_cents: r(income),
    buffer: buffer ? { months: buffer.months, target_months: buffer.target_months, saved_cents: buffer.saved_cents, target_cents: buffer.target_cents, source: buffer.source } : null,
    housing: { cents: r(housing), share: share(housing) },
    fixed: { cents: r(fixed), share: share(fixed) },
    saving: { cents: r(built), share: share(built), saved_cents: r(saved), invested_cents: r(invested), repaid_cents: r(repaid), norm_share: share(saved + invested) },
    debts: { known: debts.length > 0, total_cents: debts.reduce((s, d) => s + d.cents, 0), items: debts, unlisted: unlistedLoans(), later: laterPayments() },
  };
}

// Informational kinds the Overzicht does not show (services/insights.py OVERZICHT_HIDDEN).
const OVERZICHT_HIDDEN = new Set(['fixed_share', 'last_year', 'savings_rate', 'pace', 'buffer', 'goal_reached', 'bank_fees', 'fx_costs']);

function insights(o, prev) {
  const out = [];
  const p = o.period;
  const cat = (id) => catById(id) || {};
  if (o.pace && p.is_current && o.pace.actual.length > 3) {
    const i = o.pace.actual.length - 1;
    const diff = o.pace.actual[i] - o.pace.typical[i];
    if (Math.abs(diff) >= 2500) {
      out.push({ id: 'pace', kind: 'pace', tone: diff < 0 ? 'good' : 'info', emoji: diff < 0 ? '🌱' : '🧭', title: diff < 0 ? `Dagelijkse uitgaven op koers: ${euros(-diff)} onder normaal tot nu toe` : `Dagelijkse uitgaven ${euros(diff)} boven normaal tot nu toe`, value_cents: Math.abs(diff), link: `/transacties?period=${p.id}`, rank: Math.abs(diff) / 100 + 40 });
    }
  }
  let spikes = 0;
  for (const c of o.categories) {
    if (spikes >= 2) break;
    // the running month: the same "normaal tot nu toe" as the chip (H5)
    if (p.is_current && (!o.pace || o.pace.actual.length < 7)) break;
    const normal = p.is_current ? c.normal_so_far_cents || 0 : c.avg_cents;
    const diff = (typ(p.id).cats.get(c.category_id)?.cents || 0) - normal;     // a one-off is no spike (1.27)
    if (cat(c.category_id).key === 'unsorted') continue;
    if (normal > 0 && diff >= 2500 && diff > normal * 0.2 && prev.length >= 3) {   // insights.more_than_normal
      spikes++;
      out.push({ id: 'spike-' + c.category_id, kind: 'category_spike', tone: 'info', emoji: cat(c.category_id).emoji, title: `${cat(c.category_id).name}: ${euros(diff)} meer dan normaal ${p.is_current ? 'tot nu toe deze maand' : 'in ' + MONTHS[Number(p.id.slice(5)) - 1]}`, value_cents: Math.round(diff), link: `/overzicht/bakje/${c.category_id}?period=${p.id}`, rank: diff / 100 });
    }
  }
  const rec = recurringItems();
  for (const it of rec) {
    if (it.change && it.direction === 'out' && it.change.date >= recentSince() && it.status !== 'ended') {
      const d = Math.abs(it.change.to_cents) - Math.abs(it.change.from_cents);
      out.push({ id: 'price-' + it.key, kind: 'price_change', tone: 'info', emoji: '🏷️', title: d > 0 ? `${it.name} is ${euros(d)} duurder geworden` : `${it.name} is ${euros(-d)} goedkoper geworden`, value_cents: d, link: '/transacties/vaste-lasten', rank: 60 + Math.abs(d) / 100 });
    }
    if (it.status === 'new' && it.direction === 'out') {
      out.push({ id: 'new-' + it.key, kind: 'new_recurring', tone: 'info', emoji: '✨', title: `Nieuw: ${it.name}, ${euros(-it.per_month_cents)} per maand`, value_cents: -it.per_month_cents, link: '/transacties/vaste-lasten', rank: 55 });
    }
    if (it.status === 'ended' && it.direction === 'out') {
      out.push({ id: 'ended-' + it.key, kind: 'ended_recurring', tone: 'info', emoji: '⏸️', title: `${it.name}: laatst betaald op ${Number(it.last_date.slice(8))} ${MONTHS[Number(it.last_date.slice(5, 7)) - 1]}`, link: '/transacties/vaste-lasten', rank: 30 });
    }
    if (it.frequency === 'yearly' && it.direction === 'out' && p.is_current) {
      const d = daysBetween(db.today, it.next_date);
      if (d > 0 && d <= 60) out.push({ id: 'yearly-' + it.key, kind: 'yearly_bill', tone: 'info', emoji: '📅', title: `${it.name} ${euros(-it.amount_cents)} komt eraan in ${MONTHS[Number(it.next_date.slice(5, 7)) - 1]}`, value_cents: -it.amount_cents, link: '/transacties/vaste-lasten', rank: 50 });
    }
  }
  if (p.is_current && o.tempo && o.tempo.avg_net_cents <= -2500) {
    // insights.tempo: "sinds" only for an unbroken run (H6), else the three months it averages
    const t = o.tempo, mon = (id) => MONTHS[Number(id.slice(5)) - 1];
    const title = t.since ? `${euros(-t.run_avg_cents)} per maand tekort sinds ${mon(t.since)}` : `${euros(-t.avg_net_cents)} per maand tekort, gem. ${mon(t.from)}–${mon(t.to)}`;
    out.push({ id: 'tempo:' + (t.since || t.from), kind: 'tempo', tone: 'warn', emoji: '📉', title, value_cents: t.since ? t.run_avg_cents : t.avg_net_cents, link: '/transacties/inzichten', rank: 62,
      ...(t.once_cents ? { detail: `zonder eenmalig ${euros(Math.abs(t.once_cents))}` } : {}) });
  }
  // a finished month with money over (services/insights.py left_over): the month itself, or on
  // the current Overzicht in its first ten days the month before; "naar een potje?" only for
  // money not saved yet, at most Nog te besteden and never next to a checking warning
  const lo = !p.is_current ? { id: p.id, ...flows(p.id) } : p.day_index <= 10 && prev[0] ? { id: prev[0], ...flows(prev[0]) } : null;
  const loOver = lo ? lo.income - lo.fixed - lo.daily : 0;
  if (lo && loOver >= 5000 && previousComplete(currentPeriod(), 1000).includes(lo.id)) {
    let title = `${euros(loOver)} over in ${MONTHS[Number(lo.id.slice(5)) - 1]}`;
    const aside = lo.aside;                                   // what already left checking for saving or investing
    const spare = p.is_current && aside >= 0 ? Math.min(loOver - aside, o.free ? o.free.total_cents : Infinity) : 0;
    if (spare >= 5000 && !o.checking_warning) title += `: ${euros(spare)} naar een potje?`;
    out.push({ id: 'left-' + lo.id, kind: 'left_over', tone: 'good', emoji: '🎉', title, value_cents: loOver, link: '/potjes', rank: 80 });
  }
  {
    // insights.savings_rate: the Vermogensopbouw (gespaard + belegd + afgelost) of a finished
    // month, or of this year's finished months on the current one
    const done = previousComplete(currentPeriod(), 1000);
    let income = 0, built = 0, when = null, rid = null;
    if (p.is_current) {
      const ids = done.filter((x) => x.slice(0, 4) === p.id.slice(0, 4));
      if (ids.length >= 2) { income = ids.reduce((s, x) => s + typ(x).income, 0); built = ids.reduce((s, x) => s + builtOf(typ(x)), 0); when = 'Dit jaar'; rid = `${p.id.slice(0, 4)}:${ids.length}`; }
    } else if (done.includes(p.id)) { income = o.income_cents; built = o.built_cents; when = `In ${MONTHS[Number(p.id.slice(5)) - 1]}`; rid = p.id; }
    if (when && income > 0 && built > 0 && built / income >= 0.02) out.push({ id: 'rate-' + rid, kind: 'savings_rate', tone: 'good', emoji: '🏗️', title: `${when} ${Math.round((built / income) * 100)}% van je inkomen naar vermogensopbouw`, value_cents: built, link: '/transacties/inzichten', rank: 35 });
  }
  const g = goalsData();
  // insights.goal_news (L13, 1.29): only on the running month, at most two
  const goalOut = [];
  const recentGoal = addDays(db.today, -60);
  for (const goal of p.is_current ? g.goals : []) {
    const emoji = goal.emoji || '🎯', bal = goal.balance_cents ?? goal.saldo_cents;
    if (goal.status === 'overdue') { const rest = Math.max(0, (goal.target_cents || 0) - bal); goalOut.push({ id: `goal-${goal.id}-${goal.target_date}`, kind: 'goal_behind', tone: 'info', emoji, title: `${goal.name}: datum voorbij, nog ${euros(rest)}`, value_cents: rest, link: `/potjes/${goal.id}`, rank: 58 }); }
    else if (goal.status === 'behind') goalOut.push({ id: 'goal-' + goal.id, kind: 'goal_behind', tone: 'warn', emoji, title: `${goal.name} loopt achter: ${euros(goal.catch_up_cents || 0)} per maand nodig`, value_cents: goal.catch_up_cents, link: `/potjes/${goal.id}`, rank: 58 });
    else if (goal.status === 'reached' && goal.entries?.[0]?.date >= recentGoal) goalOut.push({ id: 'goal-' + goal.id, kind: 'goal_reached', tone: 'good', emoji, title: `${goal.name} is gehaald`, value_cents: bal, link: `/potjes/${goal.id}`, rank: 56 });
  }
  out.push(...goalOut.slice(0, 2));
  // achteraf betalen, a debt (services/insights.py later, 1.16)
  const later = p.is_current ? laterPayments() : [];
  if (later.length) {
    const total = later.reduce((a, x) => a + x.cents, 0);
    out.push({ id: 'later:' + p.id, kind: 'later', tone: 'warn', emoji: '🕒', title: `${euros(total)} achteraf betaald in 3 maanden (${later.slice(0, 2).map((x) => x.name).join(' en ')})`, value_cents: total, link: '/transacties/inzichten', rank: 72 });
  }
  if (o.unsorted.merchants > 0 && p.is_current) {
    out.push({ id: 'unsorted', kind: 'unsorted', tone: 'info', emoji: '🗂️', title: `${o.unsorted.merchants} winkels wachten op een bakje`, link: '/transacties/beoordelen', rank: 20 });
  }
  if (p.is_current && Number(db.today.slice(5, 7)) === 4) {
    const year = Number(db.today.slice(0, 4)) - 1;
    if (db.mortgage_parts.length && !db.mortgage_years.some((e) => e.year === year)) {
      out.push({ id: `mortgage:${year}`, kind: 'mortgage', tone: 'info', emoji: '🏠', title: `Jaaropgave hypotheek ${year} invullen?`, link: '/vermogen', rank: 30 });
    } else if (!db.mortgage_parts.length && mortgageCandidates().some((c) => c.likely)) {
      out.push({ id: 'mortgage:setup', kind: 'mortgage', tone: 'info', emoji: '🏠', title: 'Hypotheek toevoegen aan je vermogen?', link: '/vermogen', rank: 30 });
    }
  }
  if (p.is_current && Number(db.today.slice(5, 7)) === 4 && pensionStale()) {
    out.push({ id: `pension:${db.today.slice(0, 4)}`, kind: 'pension', tone: 'info', emoji: '🧓', title: 'Pensioenoverzicht bijwerken?', link: '/vermogen', rank: 29 });
  }
  // insights.stale (L2, 1.29): days since the import itself; without one, the newest payment
  const lastImportAt = db.imports.reduce((m, i) => (i.imported_at && i.imported_at.slice(0, 10) > m ? i.imported_at.slice(0, 10) : m), '');
  const staleDays = lastImportAt ? daysBetween(lastImportAt, db.today) : daysBetween(dataToday(), db.today);
  const stale = daysBetween(dataToday(), db.today) > 10 ? staleDays : 0;
  // a checking account below zero, said plainly (services/insights.py overdrawn)
  if (p.is_current) {
    for (const a of db.accounts.filter((x) => x.type === 'checking' && !x.hidden)) {
      const b = accountBalance(a);
      if (b.balance_cents != null && b.balance_cents < 0) out.push({ id: `overdrawn:${a.id}:${b.as_of}`, kind: 'overdrawn', tone: 'warn', emoji: '🔻', title: `${a.name} staat ${euros(-b.balance_cents)} rood${b.as_of ? ` (saldo ${Number(b.as_of.slice(8))} ${MONTHS_SHORT_NL[Number(b.as_of.slice(5, 7)) - 1]})` : ''}`, value_cents: -b.balance_cents, link: '/vermogen', rank: 95 });
    }
  }
  if (stale > 10) out.push({ id: 'stale', kind: 'stale', tone: 'warn', emoji: '⏳', title: lastImportAt ? `Laatste import ${stale} dagen geleden` : `Nieuwste betaling is ${stale} dagen oud`, link: '/import', rank: 90 });
  // Dismissed ids and muted kinds are left out before ranking (DECISIONS, Insight preferences).
  const dismissed = new Set(db.settings._dismissed_insights || []);
  const muted = new Set(db.settings.muted_insight_kinds || []);
  return out.filter((x) => !dismissed.has(x.id) && !muted.has(x.kind) && !OVERZICHT_HIDDEN.has(x.kind)).sort((a, b) => b.rank - a.rank).slice(0, 5).map(({ rank, link, ...x }) => ({ ...x, link: linkObject(link), href: link }));
}

// Backend shape: link = {screen, params}, href = hash route (see services/insights.py).
function linkObject(href) {
  const [path, qs] = href.split('?');
  const params = Object.fromEntries(new URLSearchParams(qs || ''));
  let m;
  if ((m = path.match(/^\/overzicht\/bakje\/(\d+)/))) return { screen: 'category', params: { id: Number(m[1]), ...params } };
  if ((m = path.match(/^\/potjes\/(\d+)/))) return { screen: 'goal', params: { id: Number(m[1]) } };
  const screens = { '/transacties/beoordelen': 'sort', '/transacties/vaste-lasten': 'recurring', '/potjes': 'goals', '/import': 'import', '/vermogen': 'networth', '/transacties/inzichten': 'trends', '/transacties': 'transactions' };
  return { screen: screens[path] || 'goals', params };
}

function trends(n) {
  const cur = currentPeriod();
  const completeSet = new Set(previousComplete(cur, 10000));   // summary.trends: partial = not complete (L13, 1.29)
  const periods = [];
  for (let i = n - 1; i >= 0; i--) {
    const pid = shiftPeriod(cur, -i);
    if (pid < firstPeriod()) continue;
    const f = flows(pid);
    periods.push({ period: pid, label: monthLabel(pid), income_cents: f.income, fixed_cents: f.fixed, daily_cents: f.daily, saved_cents: f.saved, invested_cents: f.invested, repaid_cents: f.repaid, built_cents: builtOf(f), net_cents: netOf(f), result_cents: f.income - f.fixed - f.daily, partial: !completeSet.has(pid), once_cents: f.once, once_fixed_cents: f.onceFixed, once_built_cents: f.onceBuilt, bought_cents: f.bought });
  }
  // like services/summary.py trends: Creditcard (the unexplained part) and Nog te sorteren count too
  const catIds = db.categories.filter((c) => ['fixed', 'daily'].includes(c.grp) || ['creditcard', 'unsorted'].includes(c.key)).map((c) => c.id);
  const categories = catIds
    // the one-offs in it (Eenmalig): averages per bakje leave them out (natelling M1 1.30)
    .map((id) => ({ category_id: id, cents: periods.map((p) => flows(p.period).cats.get(id)?.cents || 0),
      once_cents: periods.map((p) => (flows(p.period).cats.get(id)?.cents || 0) - (typ(p.period).cats.get(id)?.cents || 0)) }))
    .filter((c) => c.cents.some((x) => x));
  // "top winkels" is always about one year (services/summary.py MERCHANT_MONTHS)
  const year = periods.slice(-12);
  const first = year[0] ? periodBounds(year[0].period).from : db.today;
  const m = new Map();
  for (const t of db.transactions) {
    if (t.date < first || !isCashflow(t) || t.amount_cents >= 0) continue;
    const c = catById(t.category_id);
    if (!c || !['fixed', 'daily'].includes(c.grp)) continue;
    const e = m.get(t.merchant_key) || { merchant_key: t.merchant_key, merchant_name: t.merchant_name, category_id: t.category_id, cents: 0, count: 0 };
    e.cents -= t.amount_cents; e.count++;
    m.set(t.merchant_key, e);
  }
  const top_merchants = [...m.values()].sort((a, b) => b.cents - a.cents).slice(0, 10);
  return { periods, categories, top_merchants, top_merchants_months: year.length };
}

/* ======================================================================================
   Beoordelen (services/review.py, 1.16.2)
   ====================================================================================== */

/** Checking rows to or from an own savings account in a spending or income bakje (goals.py
 *  misfiled_transfers; the mock knows only the recognised transfers). */
function misfiledTransfers(since) {
  const accType = (id) => accById(id)?.type;
  const neutral = (id) => ['saving', 'internal'].includes(catById(id)?.grp);
  // money for someone else is no own money: spending is right for it (1.18)
  return db.transactions.filter((t) => accType(t.account_id) === 'checking' && t.transfer_account_id != null && !t.manual
    && accType(t.transfer_account_id) === 'savings' && roleOf(accById(t.transfer_account_id)) !== 'other'
    && !neutral(t.category_id) && t.date >= since).map((t) => t.id);
}

const reviewCandidates = () => recurringItems().filter((i) => i.direction === 'out' && i.status !== 'ended' && !i.own_account && !i.pinned && !i.manual);

/** Once, as soon as something is recognised: everything known (except what is new) starts confirmed. */
function reviewBaseline(cands) {
  if (db.review_baseline || !cands.length) return;
  db.reviewed ||= {};
  for (const i of cands) if (i.status !== 'new') db.reviewed[i.key] = 'recurring';
  db.review_baseline = true;
}

// review.once_candidates (1.27): eenmalig? At least € 1.000 and more than 3× the bakje's normal
// month (median of the last twelve complete months), an extra aflossing, or a large deposit onto
// the savings account (more than 3× what normally goes there). Answered = `once` is set.
function onceCandidates() {
  const since = monthsSince(12);
  const hist = previousComplete(currentPeriod(), 12);
  const med = (xs) => (xs.length ? median(xs) : 0);
  const out = [];
  const day = (t) => t.book_date ?? t.date;
  const rows = [...db.transactions].sort((x, y) => (day(x) < day(y) ? -1 : day(x) > day(y) ? 1 : x.id - y.id));
  // money taken from an own savings account, not answered yet (review._withdrawals, 1.30)
  const pool = rows.filter((t) => accById(t.account_id)?.type === 'checking' && t.amount_cents >= 100000
    && accById(t.transfer_account_id)?.type === 'savings' && t.once == null && day(t) >= since);
  const taken = new Set();
  const pairOf = (t) => {                 // about the same amount within ±14 days (review._pair)
    const cents = Math.abs(t.amount_cents);
    let best = null;
    for (const w of pool) {
      const gap = Math.abs(daysBetween(day(w), day(t)));
      if (taken.has(w.id) || gap > 14 || Math.abs(w.amount_cents - cents) > cents * 0.10) continue;
      if (!best || gap < best.gap) best = { gap, w };
    }
    return best?.w || null;
  };
  const incomeOf = (t) => {
    const c = catById(t.category_id);
    return t.amount_cents > 0 && isCashflow(t) && (c?.grp === 'income' || ((!c || c.key === 'unsorted') && t.amount_cents >= 50000));
  };
  const incomeBy = new Map();
  for (const t of rows) if (day(t) >= since && incomeOf(t)) incomeBy.set(t.merchant_key || '', [...(incomeBy.get(t.merchant_key || '') || []), t]);
  for (const t of rows) {
    if (t.once != null || t.kind === 'settlement' || !isCashflow(t) || isSpread(t) || possessionLinks().has(t.id)) continue;
    const d = day(t);
    if (d < since) continue;
    const c = catById(t.category_id);
    const amt = -t.amount_cents;
    let reason = null;
    if (t.amount_cents > 0) {
      // money in (a bonus, an inheritance): more than 3× what that payer normally pays (1.30)
      if (incomeOf(t) && t.amount_cents >= 100000 && t.kind === 'normal') {
        const same = (incomeBy.get(t.merchant_key || '') || []).filter((o) => o.id !== t.id).map((o) => o.amount_cents);
        if (!same.length || t.amount_cents > 3 * med(same)) reason = 'income';
      }
    } else if (c?.grp === 'fixed' && extraOf(t) > 0) reason = 'extra';
    else if (['fixed', 'daily'].includes(c?.grp) && amt >= 100000) {
      if (hist.length && amt > 3 * med(hist.map((p) => typ(p).cats.get(c.id)?.cents || 0))) reason = 'large';
    } else if (c?.grp === 'saving' && accById(t.account_id)?.type === 'checking' && accById(t.transfer_account_id)?.type === 'savings' && amt >= 100000) {
      if (hist.length && amt > 3 * Math.max(0, med(hist.map((p) => typ(p).aside)))) reason = 'saved';
    }
    if (!reason) continue;
    const item = { kind: 'once', key: 'once:' + t.id, tx_id: t.id, reason, name: t.merchant_name || t.description || 'Betaling',
      amount_cents: t.amount_cents, date: d, category_id: t.category_id, spreadable: ['fixed', 'daily'].includes(c?.grp) && reason !== 'extra' };
    const w = t.amount_cents < 0 ? pairOf(t) : null;
    if (w) { taken.add(w.id); Object.assign(item, { pair_tx_id: w.id, pair_amount_cents: w.amount_cents, pair_date: day(w), spreadable: false }); }
    out.push(item);
  }
  // a one-off already answered (or a possession bought): the withdrawal for it is one too
  for (const t of rows) {
    if (t.amount_cents >= 0 || day(t) < since || !(t.once === 1 || possessionLinks().get(t.id)?.role === 'purchase')) continue;
    const w = pairOf(t);
    if (!w) continue;
    taken.add(w.id);
    out.push({ kind: 'once', key: 'once:' + w.id, tx_id: w.id, reason: 'withdrawal', name: t.merchant_name || t.description || 'Betaling',
      amount_cents: w.amount_cents, date: day(w), category_id: w.category_id, spreadable: false, for_amount_cents: t.amount_cents, for_date: day(t) });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

function reviewQueue() {
  const cands = reviewCandidates();
  reviewBaseline(cands);
  const done = db.reviewed || {};
  const yearAgo = monthsSince(12);
  const own = misfiledTransfers(yearAgo).filter((id) => !done['own:' + id]).map((id) => db.transactions.find((t) => t.id === id))
    .sort((a, b) => (a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1))
    .map((t) => ({ kind: 'own', key: 'own:' + t.id, tx_id: t.id, name: t.merchant_name || t.description || 'Overboeking',
      amount_cents: t.amount_cents, date: t.date, category_id: t.category_id, account_name: accById(t.transfer_account_id)?.name || null, account_iban: accById(t.transfer_account_id)?.iban || null,
      counts_as: catById(t.category_id)?.grp === 'income' ? 'income' : 'spending' }));
  const rec = cands.filter((i) => !done[i.key]).map((i) => ({ kind: 'recurring', key: i.key, name: i.name, merchant_key: i.merchant_key,
    amount_cents: i.amount_cents, frequency: i.frequency, variable: i.variable, per_month_cents: i.per_month_cents, category_id: i.category_id,
    count: i.count, first_date: (recTx.get(i.key) || [])[0]?.date || i.last_date, last_date: i.last_date, next_date: i.next_date }))
    .sort((a, b) => a.per_month_cents - b.per_month_cents);
  const price = [];
  for (const i of recurringItems()) {
    if (i.direction !== 'out' || i.status === 'ended') continue;
    const per = PER_YEAR[i.frequency];
    const base = { kind: 'price', name: i.name, merchant_key: i.merchant_key, frequency: i.frequency, category_id: i.category_id };
    const sug = i.price_suggestion;
    if (i.pinned && sug) {
      const key = `pinprice:${i.pin_id}|${sug.to_cents}`;
      if (!done[key]) price.push({ ...base, key, pin_id: i.pin_id, from_cents: Math.abs(i.amount_cents), to_cents: Math.abs(sug.to_cents), to_amount_cents: sug.to_cents,
        since: sug.date, extra_per_year_cents: (Math.abs(sug.to_cents) - Math.abs(i.amount_cents)) * per });
      continue;
    }
    const ch = i.change;
    if (ch && Math.abs(ch.to_cents) > Math.abs(ch.from_cents) && ch.date >= recentSince()) {   // older is no news (periods.recent_since)
      const key = `price:${i.key}|${ch.to_cents}`;
      if (!done[key]) price.push({ ...base, key, pin_id: null, from_cents: Math.abs(ch.from_cents), to_cents: Math.abs(ch.to_cents), to_amount_cents: ch.to_cents,
        since: ch.date, extra_per_year_cents: (Math.abs(ch.to_cents) - Math.abs(ch.from_cents)) * per });
    }
  }
  price.sort((a, b) => b.extra_per_year_cents - a.extra_per_year_cents);
  // a bakje on two or more active potjes (review._pots, 1.19.1): pick one
  const byCat = new Map();
  for (const g of db.goals.filter((x) => !x.archived && x.category_id != null).sort((a, b) => a.sort - b.sort || a.id - b.id)) {
    if (!byCat.has(g.category_id)) byCat.set(g.category_id, []);
    byCat.get(g.category_id).push(g);
  }
  const pots = [...byCat].filter(([, gs]) => gs.length > 1).map(([cid, gs]) => ({ kind: 'pots', key: `pots:${cid}`, name: catById(cid)?.name, category_id: cid,
    goals: gs.map((g) => ({ id: g.id, name: g.name, emoji: g.emoji })) }));
  // credit-card purchases still open after two settlements: one question per card (review._cards, 1.20.1)
  const card = [...settlementUnexplained().byAccount].map(([acc, st]) => {
    const total = st.stale.reduce((s2, x) => s2 + x.open_cents, 0);
    const key = `card:${acc}|${total}`;
    return total && !done[key] ? { kind: 'card', key, account_id: acc, name: accById(acc)?.name || 'Creditcard', open_cents: total, count: st.stale.length,
      since: st.stale.reduce((m, x) => (x.date < m ? x.date : m), st.stale[0].date), until: st.stale.reduce((m, x) => (x.date > m ? x.date : m), st.stale[0].date),
      tx_ids: st.stale.map((x) => x.id) } : null;
  }).filter(Boolean);
  // transfers not linked to a savings account by its account number (review._unlinked, 1.24)
  // without a savings account bakje Sparen is the source of Gespaard: nothing to link (natelling M2)
  const hasSav = db.accounts.some((a) => a.type === 'savings' && !a.hidden && ['pots', 'fixed'].includes(roleOf(a)));
  const loose = hasSav ? db.transactions.filter(isUnlinked) : [];
  const looseTotal = loose.reduce((s2, t) => s2 + t.amount_cents, 0);
  const looseKey = `unlinked:${loose.length}|${looseTotal}`;
  const unlinked = loose.length && !done[looseKey] ? [{ kind: 'unlinked', key: looseKey, name: loose.length === 1 ? '1 overboeking' : `${loose.length} overboekingen`, count: loose.length, total_cents: looseTotal,
    since: loose.reduce((m, t) => (day0(t) < m ? day0(t) : m), day0(loose[0])), until: loose.reduce((m, t) => (day0(t) > m ? day0(t) : m), day0(loose[0])), tx_ids: loose.map((t) => t.id) }] : [];
  const once = onceCandidates();
  const party = partyQuestions();
  const counts = { own: own.length, pots: pots.length, card: card.length, unlinked: unlinked.length, merchants: sortQueue().length, recurring: rec.length, once: once.length, party: party.length, price: price.length };
  return { items: [...own, ...pots, ...card, ...unlinked, ...rec, ...once, ...party, ...price], counts, total: counts.own + counts.pots + counts.card + counts.unlinked + counts.merchants + counts.recurring + counts.once + counts.party + counts.price };
}

/* ======================================================================================
   Sorting
   ====================================================================================== */

function sortQueue() {
  return cached('queue', () => {
    const unsorted = catByKey('unsorted').id;
    const m = new Map();
    for (const t of db.transactions) {
      if (t.category_id !== unsorted || t.kind !== 'normal') continue;
      const e = m.get(t.merchant_key) || { merchant_key: t.merchant_key, merchant_name: t.merchant_name, count: 0, total_cents: 0, last_date: t.date, method: t.method, city: t.city, sample_description: t.raw_description || t.description, is_person: t.merchant_key.startsWith('p:') || t.merchant_key.startsWith('via:'), suggestions: db.unsortedSuggestions?.[t.merchant_key] || [] };
      e.count++; e.total_cents += t.amount_cents;
      if (t.date > e.last_date) e.last_date = t.date;
      m.set(t.merchant_key, e);
    }
    return [...m.values()].sort((a, b) => Math.abs(b.total_cents) - Math.abs(a.total_cents));
  });
}

function applyCategoryToMerchant(merchant_key, category_id) {
  const r = db.rules.find((x) => x.merchant_key === merchant_key);
  if (r) r.category_id = category_id;
  else db.rules.push({ id: ++db.seq.rule, merchant_key, category_id, tag_id: null, below_cents: null, below_category_id: null, created_at: db.today });
  return applyRule(merchant_key);
}

/** Re-apply a merchant's rule (main bakje, and the amount threshold when set). Returns changed count. */
function applyRule(merchant_key, { onlyBelow = false } = {}) {
  const r = db.rules.find((x) => x.merchant_key === merchant_key);
  if (!r) return 0;
  let n = 0;
  for (const t of db.transactions) {
    if (t.merchant_key !== merchant_key || t.category_source === 'user' || t.own_rule_id != null || t.kind === 'transfer' || t.kind === 'settlement') continue;
    const below = r.below_cents != null && r.below_category_id != null && Math.abs(t.amount_cents) < r.below_cents;
    if (onlyBelow && !below) continue;
    const cat = below ? r.below_category_id : r.category_id;
    if (cat == null) continue;
    t.category_id = cat; t.category_source = 'rule'; n++;
  }
  return n;
}

/** Why a transaction has its bakje (category_reason + Dutch label), see docs/DECISIONS.md. */
function categoryReason(t) {
  const name = t.merchant_name;
  if (t.kind === 'transfer' || t.kind === 'settlement') return ['transfer', 'Eigen rekening'];
  if (t.category_source === 'user') return ['user', 'Jouw keuze'];
  if (t.own_rule_id != null) {
    const r = (db.ownRules || []).find((x) => x.id === t.own_rule_id);
    const below = r && r.below_cents != null && Math.abs(t.amount_cents) < r.below_cents;
    const label = r ? ownLabel(r) : '';
    return [`own:${t.own_rule_id}${below ? ':below' : ''}`, `Jouw regel${label ? ': ' + label[0].toLowerCase() + label.slice(1) : ''}${below ? ' · klein bedrag' : ''}`];
  }
  if (t.category_source === 'rule') {
    const r = db.rules.find((x) => x.merchant_key === t.merchant_key);
    if (r?.below_cents != null && r.below_category_id === t.category_id && Math.abs(t.amount_cents) < r.below_cents) {
      return ['rule:below', `${name} · onder ${euros(r.below_cents)}`];
    }
    return ['rule', `Jouw keuze voor ${name}`];
  }
  if (t.category_source === 'merchant') return [`merchant:${t.merchant_key}`, `Bekende winkel: ${name}`];
  if (t.category_source === 'mcc') return [`mcc:${t.mcc}`, 'Soort winkel'];
  if (t.category_source === 'keyword') return ['keyword', 'Woord in de omschrijving'];
  if (t.category_source === 'bank') return [`bank:${t.bank_category || ''}`, 'Categorie van de bank'];
  if (t.category_source === 'heuristic') return ['heuristic', 'Herkend patroon'];
  return [null, null];
}

/* ======================================================================================
   Own rules (services/own_rules.py, 1.19): "als winkel / omschrijving bevat / tegenrekening
   dan bakje". Order: own choice per payment > own rule (iban > omschrijving > winkel) >
   learned rule. The mock keeps the bakje a payment had before (`_pre`) to undo.
   ====================================================================================== */

const OWN_ORDER = { iban: 0, description: 1, merchant: 2 };
const ownRulesSorted = () => [...(db.ownRules ||= [])].sort((a, b) => (OWN_ORDER[a.match_kind] - OWN_ORDER[b.match_kind]) || (b.pattern.length - a.pattern.length) || (b.id - a.id));
const normIban = (x) => String(x || '').replace(/\s+/g, '').toUpperCase();
const ownText = (t) => [t.merchant_name, t.counterparty_name, t.description, t.raw_description].map((x) => x || '').join(' ').toLowerCase();

function ownLabel(r) {
  if (r.match_kind === 'iban') return `Tegenrekening ${r.pattern}`;
  if (r.match_kind === 'description') return `Omschrijving bevat “${r.pattern}”`;
  return `Winkel ${r.label || r.pattern}`;
}

function ownMatches(r, t, ignoreSince = false) {
  if (!ignoreSince && r.since_date && t.date < r.since_date) return false;
  if (r.match_kind === 'iban') return normIban(t.counterparty_iban) === r.pattern;
  if (r.match_kind === 'description') return ownText(t).includes(r.pattern);
  return t.merchant_key === r.pattern;
}

function ownNormalize(kind, text) {
  text = String(text || '').trim();
  if (kind === 'iban') {
    const p = normIban(text);
    if (p.length < 8) fail(400, 'bad_iban', 'Vul een volledig rekeningnummer in.');
    const own = db.accounts.find((a) => normIban(a.iban) === p);
    if (own) fail(400, 'own_account', `Dit is jullie eigen rekening (${own.name}); die blijft een overboeking.`);
    return { pattern: p, label: null };
  }
  if (kind === 'description') {
    const p = text.toLowerCase().split(/\s+/).join(' ');
    if (p.length < 3) fail(400, 'pattern_short', 'Gebruik minstens 3 tekens.');
    return { pattern: p, label: null };
  }
  if (kind !== 'merchant') fail(400, 'bad_kind', 'Onbekende soort regel.');
  if (!text) fail(400, 'pattern_short', 'Kies een winkel.');
  const hit = db.transactions.find((t) => t.merchant_key === text) || db.transactions.find((t) => (t.merchant_name || '').toLowerCase() === text.toLowerCase());
  return hit ? { pattern: hit.merchant_key, label: hit.merchant_name } : { pattern: merchantKeyOf(text), label: text };
}

const ownTarget = (r, t) => (r.below_cents != null && r.below_category_id != null && Math.abs(t.amount_cents) < r.below_cents ? r.below_category_id : r.category_id);
const ownEligible = (t) => t.kind === 'normal' && !t.manual_sub_id;

/** Put every payment where the own rules say (or back where it was). Returns the moved ids. */
function applyOwnRules(rules = ownRulesSorted()) {
  const moved = [];
  for (const t of db.transactions) {
    if (!ownEligible(t)) continue;
    if (t.category_source === 'user') { delete t.own_rule_id; delete t._pre; continue; }
    const r = rules.find((x) => ownMatches(x, t));
    if (r) {
      if (t.own_rule_id == null) t._pre = { category_id: t.category_id, category_source: t.category_source };
      const to = ownTarget(r, t);
      if (to !== t.category_id) moved.push(t.id);
      t.category_id = to; t.category_source = 'rule'; t.own_rule_id = r.id;
    } else if (t.own_rule_id != null) {
      Object.assign(t, t._pre || {}); delete t.own_rule_id; delete t._pre;
      moved.push(t.id);
    }
  }
  return moved;
}

function ownPreview(fields, retro, all = false) {
  const existing = (db.ownRules || []).find((x) => x.match_kind === fields.match_kind && x.pattern === fields.pattern);
  const rule = { id: existing?.id ?? 0, since_date: retro ? null : db.today, ...fields };
  const rules = [...ownRulesSorted().filter((r) => r.id !== rule.id), rule].sort((a, b) => (OWN_ORDER[a.match_kind] - OWN_ORDER[b.match_kind]) || (b.pattern.length - a.pattern.length) || (b.id - a.id));
  const fits = db.transactions.filter((t) => ownEligible(t) && ownMatches(rule, t, true)).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
  let changed = 0; const months = new Set(); const from = new Map(); const examples = [];
  for (const t of fits) {
    const mine = rule.category_id != null && t.category_source !== 'user' && rules.find((x) => ownMatches(x, t)) === rule;
    const to = mine ? ownTarget(rule, t) : t.category_id;
    if (mine && to !== t.category_id) { changed++; months.add(t.date.slice(0, 7)); from.set(t.category_id, (from.get(t.category_id) || 0) + 1); }
    examples.push({ id: t.id, date: t.date, merchant_name: t.merchant_name, description: t.description, amount_cents: t.amount_cents, category_id: t.category_id, to_category_id: to });
  }
  examples.sort((a, b) => (a.to_category_id !== a.category_id ? 0 : 1) - (b.to_category_id !== b.category_id ? 0 : 1));
  examples.length = Math.min(examples.length, all ? 500 : 3);
  // a transfer or a card settlement the rule fits: never moved by a rule (engine, H4 1.19.1)
  const skipped = db.transactions.filter((t) => !ownEligible(t) && !t.manual_sub_id && ownMatches(rule, t, true)).length;
  return { count: fits.length + skipped, months: months.size, changed, kept_by_you: fits.filter((t) => t.category_source === 'user').length, skipped,
    from: [...from.entries()].sort((a, b) => b[1] - a[1]).map(([category_id, count]) => ({ category_id, count })), examples, label: ownLabel(rule) };
}

function ownFields(body) {
  for (const c of [body.category_id, body.below_category_id]) if (c != null) need(catById(c), 'Dit bakje bestaat niet.');
  if (body.tag_id != null) need(db.tags.find((t) => t.id === body.tag_id), 'Deze tag bestaat niet.');
  const { pattern, label } = ownNormalize(body.match_kind, body.pattern);
  const withBelow = body.below_cents != null && body.below_category_id != null;
  return { match_kind: body.match_kind, pattern, label, category_id: body.category_id, below_cents: withBelow ? body.below_cents : null,
    below_category_id: withBelow ? body.below_category_id : null, tag_id: body.tag_id ?? null };
}

function ownSerialize(r) {
  return { id: r.id, match_kind: r.match_kind, pattern: r.pattern, label: ownLabel(r), name: r.label, category_id: r.category_id,
    below_cents: r.below_cents, below_category_id: r.below_category_id, tag_id: r.tag_id, since_date: r.since_date, created_at: r.created_at,
    count: db.transactions.filter((t) => t.own_rule_id === r.id).length };
}

/** Apply a rule's tag to its payments; remembers which ones got it (undo). */
function ownTag(r) {
  if (!r.tag_id) return;
  r.added_tags = r.added_tags || [];
  for (const t of db.transactions) {
    if (t.own_rule_id !== r.id) continue;
    const cur = tagIdsOf(t.id);
    if (!cur.includes(r.tag_id)) { setTags(t.id, [...cur, r.tag_id]); r.added_tags.push(t.id); }
  }
}

function ownDelete(r) {
  for (const id of r.added_tags || []) setTags(id, tagIdsOf(id).filter((x) => x !== r.tag_id));
  db.ownRules = db.ownRules.filter((x) => x.id !== r.id);
  applyOwnRules();
}

/* ======================================================================================
   Goals (SPEC §9)
   ====================================================================================== */

/** A bakje belongs to at most one active potje (api/goals.py _category, 1.19.1). */
function goalCategoryFree(categoryId, goalId) {
  if (categoryId == null) return;
  const c = need(catById(categoryId), 'Dit bakje bestaat niet (meer).');
  const other = db.goals.find((g) => g.category_id === categoryId && !g.archived && g.id !== goalId);
  if (other) fail(409, 'category_taken', `Bakje ${c.name} hoort al bij potje ${other.name}.`);
}

/* Potjes advice (services/goals.py "advice"): what each potje should hold now by its kind, the
   real savings balance divided over them, transfers between potjes from typed balances. */
const POT_KINDS = ['pass', 'season', 'goal', 'buffer'];
const MOVE_MIN = 1000;
const FUEL_MCC = ['5541', '5542'];

/** Spending in a bakje in a period, without fuel (goals.py spent_in / fuel_ids). */
function potSpent(cid, pid, typical = false) {
  const { from, to } = periodBounds(pid);
  const fuel = db.transactions.filter((t) => t.category_id === cid && t.date >= from && t.date <= to && FUEL_MCC.includes(String(t.mcc || '')))
    .reduce((s, t) => s - t.amount_cents, 0);
  return Math.max(0, (flows(pid, typical).cats.get(cid)?.cents || 0) - fuel);
}

function learnedPattern(cid) {
  const byMonth = new Map(previousComplete(currentPeriod(), 12).map((p) => [Number(p.slice(5, 7)), potSpent(cid, p, true)]));
  const vals = [...byMonth.values()];
  if (!vals.some((v) => v > 0)) return null;
  const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
  return Array.from({ length: 12 }, (_, i) => Math.round(byMonth.has(i + 1) ? byMonth.get(i + 1) : mean));
}

/** Sinking fund (goals.py season_need): [cents, periods until the tightest moment]. */
function seasonNeed(pattern, monthly, month, spentNow = 0, due = false, horizon = 12) {
  let need = 0; let cum = 0; let peak = 0;
  for (let k = 0; k < Math.max(1, horizon); k++) {
    const m = (month - 1 + k) % 12;
    const spend = k ? pattern[m] : Math.max(0, pattern[m] - spentNow);
    cum += spend - (k || due ? monthly : 0);
    if (cum > need) { need = cum; peak = k; }
  }
  return [Math.round(need), peak];
}

/** Tier by tier; a tier that does not fit shares in proportion (goals.py allocate). */
function allocatePots(balance, wants) {
  let left = Math.max(0, balance);
  const out = wants.map(() => 0);
  for (const tier of [...new Set(wants.map((w) => w[0]))].sort((a, b) => a - b)) {
    const idx = wants.map((w, i) => i).filter((i) => wants[i][0] === tier && wants[i][1] > 0);
    const need = idx.reduce((s, i) => s + wants[i][1], 0);
    if (need <= left) { idx.forEach((i) => { out[i] = wants[i][1]; }); left -= need; continue; }
    idx.forEach((i) => { out[i] = Math.floor((wants[i][1] * left) / need); });
    let rest = left - idx.reduce((s, i) => s + out[i], 0);
    for (const i of [...idx].sort((a, b) => wants[b][1] - wants[a][1])) { if (rest <= 0) break; out[i] += 1; rest -= 1; }
    left = 0;
  }
  return out;
}

const roundMove = (c) => { const step = c >= 10000 ? 1000 : 500; return Math.floor(c / step) * step; };
function potMoves(pots) {
  const round = roundMove;
  const give = pots.filter((p) => p.real_cents - p.target_cents >= MOVE_MIN).map((p) => [p, p.real_cents - p.target_cents]).sort((a, b) => b[1] - a[1]);
  // potjes first; the savings in no potje (id null) only take what is left
  const take = pots.filter((p) => p.target_cents - p.real_cents >= MOVE_MIN).map((p) => [p, p.target_cents - p.real_cents]).sort((a, b) => (a[0].id == null) - (b[0].id == null) || b[1] - a[1]);
  const out = [];
  let gi = 0; let ti = 0;
  while (gi < give.length && ti < take.length) {
    const amount = Math.min(give[gi][1], take[ti][1]);
    const cents = round(amount);
    if (cents >= MOVE_MIN) {
      const [src, dst] = [give[gi][0], take[ti][0]];
      out.push({ from_id: src.id, from_name: src.name, from_emoji: src.emoji, to_id: dst.id, to_name: dst.name, to_emoji: dst.emoji, cents });
    }
    give[gi][1] -= amount; take[ti][1] -= amount;
    if (give[gi][1] < MOVE_MIN) gi++;
    if (take[ti][1] < MOVE_MIN) ti++;
  }
  return out;
}

/** Monthly deposits still possible before `b` (goals.py months_between, audit M8): one at each
 *  start of a month after `a` and before `b`, plus this month's own when `a` is its first day. */
function monthsBetweenISO(a, b) {
  if (b <= a) return 0;
  const cur = periodOf(a);
  let n = periodBounds(cur).from === a ? 1 : 0;
  for (let q = shiftPeriod(cur, 1); periodBounds(q).from < b; q = shiftPeriod(q, 1)) n++;
  return n;
}
const roundUp5 = (c) => (c > 0 ? Math.ceil(c / 500) * 500 : 0);

function goalsData() {
  return cached('goals', () => {
    const cur = currentPeriod();
    const last3 = [1, 2, 3].map((i) => shiftPeriod(cur, -i));
    const all = db.goals.slice().sort((a, b) => a.sort - b.sort).map((g) => {
      const entries = db.goal_entries.filter((e) => e.goal_id === g.id).sort((a, b) => (a.date < b.date ? 1 : -1));
      const saldo = entries.reduce((s, e) => s + e.amount_cents, 0);
      const avg = Math.round(entries.filter((e) => last3.includes(periodOf(e.date)) && e.kind !== 'adjust').reduce((s, e) => s + e.amount_cents, 0) / 3);
      const target = g.target_cents || 0;
      return {
        id: g.id, name: g.name, emoji: g.emoji, color: g.color, kind: g.kind || 'goal', category_id: g.category_id ?? null, account_id: g.account_id ?? null,
        target_cents: g.target_cents ?? null, target_date: g.target_date, start_date: g.start_date || null,
        monthly_set_cents: g.monthly_cents ?? null, real_cents: g.real_cents ?? null, real_date: g.real_date ?? null,
        repeat: g.repeat, saldo_cents: saldo,
        progress: target > 0 ? Math.min(1, Math.max(0, saldo / target)) : 0,
        monthly_advice_cents: 0, months_left: null, catch_up_cents: null, projected_date: null,
        status: saldo >= target && target > 0 ? 'reached' : 'on_track', avg_contribution_cents: avg,
        entries: entries.slice(0, 20).map(({ goal_id, ...e }) => e), archived: !!g.archived, sort: g.sort,
        created_at: g.created_at, _entries: entries,
      };
    });
    const goals = all.filter((g) => !g.archived);
    const archived_goals = all.filter((g) => g.archived);
    all.forEach((g) => { if (g.archived) delete g._entries; });

    const bufferTarget = () => assumedBuffer()[0];
    const month = Number(cur.slice(5, 7));
    for (const p of goals) {
      const kind = POT_KINDS.includes(p.kind) ? p.kind : 'goal';
      const cid = p.category_id != null && catById(p.category_id) ? p.category_id : null;
      Object.assign(p, { kind, category_id: cid, used_cents: null, yearly_cents: null, peak: null, urgent: false, needed_per_month_cents: null });
      const target = p.target_cents || 0;
      if (kind === 'pass') {
        // filled monthly, emptied during the month: never short; it should hold what it has
        const learned = cid ? learnedPattern(cid) : null;
        const deposit = p.monthly_set_cents || (learned ? Math.round(learned.reduce((s, x) => s + x, 0) / 12) : 0);
        const used = cid ? potSpent(cid, cur) : null;
        const left = Math.max(0, deposit - (used || 0));
        Object.assign(p, { advised_cents: p.real_cents != null ? Math.max(0, p.real_cents) : left, monthly_cents: deposit, used_cents: used, tier: 1 });
      } else if (kind === 'season') {
        const learned = cid ? learnedPattern(cid) : null;
        const sum = learned ? learned.reduce((s, x) => s + x, 0) : 0;
        const yearly = target || sum;
        let pattern;
        if (learned && target) pattern = learned.map((x) => (x * target) / sum);
        else if (learned) pattern = learned;
        else if (p.target_date) { pattern = Array(12).fill(0); pattern[Number(periodOf(p.target_date).slice(5, 7)) - 1] = yearly; }   // only the month counts, as "Maand begint op" counts it (audit M9)
        else pattern = Array(12).fill(yearly / 12);
        const monthly = p.monthly_set_cents || (target ? Math.round(target / 12) : null) || Math.round(yearly / 12);
        const horizon = 12;   // a yearly cycle: the date's year never ends it
        const spentNow = cid ? potSpent(cid, cur) : 0;
        const [need, peakK] = seasonNeed(pattern, monthly, month, spentNow, false, horizon);
        const soon = need > 0 && peakK < 3;
        Object.assign(p, { advised_cents: need, monthly_cents: monthly, yearly_cents: Math.round(yearly), used_cents: cid ? spentNow : null,
          learned_months: learned && !target ? previousComplete(cur, 12).length : null,
          peak: need > 0 ? shiftPeriod(cur, peakK) : null, tier: soon ? 1 : 3, urgent: soon });
      } else if (kind === 'goal') {
        let advised = target; let tier = 4;
        if (p.target_date) {
          const start = p.start_date || (p.repeat === 'yearly' ? addMonthsISO(p.target_date, -12) : [p.created_at, ...p._entries.map((e) => e.date)].sort()[0]);
          const days = daysBetween(start, p.target_date);
          const share = days <= 0 ? 1 : Math.min(1, Math.max(0, daysBetween(start, db.today) / days));
          advised = Math.round(target * share); tier = 3;
        }
        Object.assign(p, { advised_cents: advised, monthly_cents: p.monthly_set_cents || 0, tier });
      } else {
        Object.assign(p, { advised_cents: target || bufferTarget(), monthly_cents: p.monthly_set_cents || 0, tier: 2 });
      }
    }
    // the savings accounts that hold potjes (not a deposito, not money for someone else)
    const savingsAccs = db.accounts.filter((a) => a.type === 'savings' && !a.hidden && roleOf(a) === 'pots')
      .map((a) => ({ id: a.id, name: a.name, ...accountBalance(a) }));
    const savings_balance_cents = savingsAccs.length ? savingsAccs.reduce((s, a) => s + (a.balance_cents || 0), 0) : null;
    // potjes per account only with two or more potjes accounts (goals.py _shares)
    const perAcc = savingsAccs.length >= 2 ? savingsAccs : null;
    const virtual = goals.some((p) => p.kind === 'buffer') ? null : { target_cents: bufferTarget() };
    const wants = goals.map((p) => [p.tier, p.advised_cents]);
    if (virtual) wants.push([2, virtual.target_cents]);
    let shares;
    const covers = [];
    if (savings_balance_cents == null) shares = wants.map(() => null);
    else if (!perAcc) shares = allocatePots(savings_balance_cents, wants);
    else {
      shares = wants.map(() => null);
      const left = new Map();
      for (const a of perAcc) {
        const idx = goals.map((p, i) => i).filter((i) => goals[i].account_id === a.id);
        if (a.balance_cents == null) continue;
        const got = allocatePots(a.balance_cents, idx.map((i) => wants[i]));
        idx.forEach((i, k) => { shares[i] = got[k]; });
        left.set(a.id, Math.max(0, a.balance_cents) - got.reduce((x, y) => x + y, 0));
      }
      // what a potje misses on its own account comes from what is left on the others, with a
      // real transfer (goals.py _shares, M3 1.19.1)
      const rest = wants.map((w, i) => i).filter((i) => i >= goals.length || !perAcc.some((a) => a.id === goals[i].account_id));
      const short = goals.map((p, i) => i).filter((i) => shares[i] != null && perAcc.some((a) => a.id === goals[i].account_id) && wants[i][1] - shares[i] > 0);
      const pool = [...short.map((i) => [wants[i][0], wants[i][1] - shares[i]]), ...rest.map((i) => wants[i])];
      const got = allocatePots([...left.values()].reduce((x, y) => x + y, 0), pool);
      short.forEach((i, k) => {
        shares[i] += got[k];
        let need = got[k]; const home = goals[i].account_id;
        for (const aid of [...left.keys()].sort((x, y) => left.get(y) - left.get(x))) {
          if (need <= 0) break;
          if (aid === home || left.get(aid) <= 0) continue;
          const take = Math.min(need, left.get(aid));
          left.set(aid, left.get(aid) - take); need -= take;
          covers.push({ index: i, account_id: aid, cents: take });
        }
      });
      rest.forEach((i, k) => { shares[i] = got[short.length + k]; });
    }
    if (virtual) virtual.allocated_cents = shares.pop() || 0;
    goals.forEach((p, i) => {
      const share = shares[i];
      delete p.tier;
      p.allocated_cents = share;
      p.shortfall_cents = share != null ? p.advised_cents - share : 0;
      const base = p.real_cents != null ? p.real_cents : share != null ? share : p.saldo_cents;
      p.balance_cents = base;
      const target = p.target_cents || 0;
      let status;
      if (p.kind === 'goal') {
        const reached = target > 0 && base >= target;
        const deposit = p.monthly_set_cents || Math.max(0, p.avg_contribution_cents);
        if (p.target_date && !reached) {
          const left = Math.max(1, monthsBetweenISO(db.today, p.target_date));
          p.needed_per_month_cents = roundUp5((target - base) / left);
          p.months_left = p.target_date < db.today ? 0 : left;
        }
        const needed = p.needed_per_month_cents || 0;
        p.monthly_cents = deposit || needed;
        if (reached) status = 'reached';
        else if (p.target_date && p.target_date < db.today && p.repeat !== 'yearly') status = 'overdue';
        else if (!p.target_date) status = 'no_date';
        else if (deposit && deposit < needed) status = 'behind';
        // no monthly amount known: the balance against what should be there by now (services/goals.py _status)
        else if (!deposit && p.advised_cents - base > Math.max(0.1 * p.advised_cents, needed)) status = 'behind';
        else status = 'on_track';
        p.progress = target > 0 ? Math.min(1, Math.max(0, base / target)) : 0;
        p.catch_up_cents = status === 'behind' ? needed : null;
      } else if (p.kind === 'pass') {
        status = 'on_track';
        p.progress = p.monthly_cents > 0 ? Math.min(1, Math.max(0, base / p.monthly_cents)) : 1;
      } else {
        const want = p.advised_cents;
        if (p.kind === 'buffer' && want > 0 && base >= want) status = 'reached';
        else if (p.shortfall_cents > 0 || (p.real_cents != null && want - p.real_cents >= MOVE_MIN)) status = 'short';
        else status = 'on_track';
        p.progress = want > 0 ? Math.min(1, Math.max(0, base / want)) : 1;
      }
      p.status = status;
      p.monthly_advice_cents = status === 'reached' ? 0 : p.monthly_cents;
      // what to set per month: a Doel that runs behind needs what reaches its date (goals.py _status)
      p.advice_cents = status === 'reached' ? 0 : p.kind === 'goal' ? Math.max(p.monthly_cents, p.needed_per_month_cents || 0) : p.monthly_cents;
      delete p._entries;
    });
    const typed = goals.filter((p) => p.real_cents != null);
    const dates = typed.map((p) => p.real_date).filter(Boolean).sort();
    const sum = (xs, f) => xs.reduce((s, x) => s + f(x), 0);
    const plan = {
      balance_cents: savings_balance_cents,
      advised_cents: sum(goals, (p) => p.advised_cents) + (virtual ? virtual.target_cents : 0),
      allocated_cents: sum(goals, (p) => p.allocated_cents || 0) + (virtual ? virtual.allocated_cents : 0),
      shortfall_cents: sum(goals, (p) => p.shortfall_cents) + (virtual ? virtual.target_cents - virtual.allocated_cents : 0),
      buffer: virtual,
      real_cents: typed.length ? sum(typed, (p) => p.real_cents) : null,
      real_date: dates[0] || null,
      real_difference_cents: goals.length && typed.length === goals.length && savings_balance_cents != null ? sum(typed, (p) => p.real_cents) - savings_balance_cents : null,
      moves: null,
    };
    const movers = typed.map((p) => ({ id: p.id, name: p.name, emoji: p.emoji, account_id: p.account_id, real_cents: p.real_cents, target_cents: p.allocated_cents ?? p.advised_cents }));
    if (plan.real_difference_cents != null && plan.real_difference_cents <= 0) {
      // savings in no potje at the bank: a source (or a destination) like a potje
      movers.push({ id: null, name: 'Vrij', emoji: null, real_cents: -plan.real_difference_cents, target_cents: savings_balance_cents - sum(goals, (p) => p.allocated_cents) });
    }
    plan.moves = potMoves(movers);
    if (perAcc) {
      // a move between potjes on two different accounts is a real transfer at the bank
      const accOf = new Map(movers.map((m) => [m.id, m.account_id]));
      for (const m of plan.moves) {
        const [src, dst] = [perAcc.find((a) => a.id === accOf.get(m.from_id)), perAcc.find((a) => a.id === accOf.get(m.to_id))];
        if (src && dst && src.id !== dst.id) Object.assign(m, { from_account: src.name, to_account: dst.name });
      }
      for (const c of covers) {
        const p = goals[c.index]; const cents = roundMove(c.cents);
        const [src, dst] = [perAcc.find((a) => a.id === c.account_id), perAcc.find((a) => a.id === p.account_id)];
        if (cents >= MOVE_MIN && src && dst) plan.moves.push({ from_id: null, from_name: 'Vrij', from_emoji: null, to_id: p.id, to_name: p.name, to_emoji: p.emoji, cents, from_account: src.name, to_account: dst.name });
      }
    }
    // the one vrij spaargeld (goals.py free_savings)
    let free_savings = null;
    if (savings_balance_cents != null) {
      const room = Math.max(0, savings_balance_cents);
      const potsCents = Math.min(room, sum(goals.filter((p) => p.kind !== 'buffer'), (p) => Math.max(0, p.balance_cents)));
      let buffer = virtual ? virtual.allocated_cents : sum(goals.filter((p) => p.kind === 'buffer'), (p) => Math.max(0, p.balance_cents));
      buffer = Math.min(buffer, room - potsCents);
      const bt = virtual ? virtual.target_cents : sum(goals.filter((p) => p.kind === 'buffer'), (p) => p.advised_cents);
      free_savings = { balance_cents: savings_balance_cents, pots_cents: potsCents, buffer_cents: buffer, buffer_target_cents: bt, free_cents: room - potsCents - buffer };
    }
    // per potjes account: balance, its own potjes, free on it (goals.py _by_account)
    plan.accounts = null;
    if (perAcc) {
      plan.accounts = perAcc.map((a) => {
        const mine = goals.filter((p) => p.account_id === a.id);
        const room = Math.max(0, a.balance_cents || 0);
        const own = Math.min(room, sum(mine, (p) => Math.max(0, p.balance_cents)));
        return { id: a.id, name: a.name, balance_cents: a.balance_cents, as_of: a.as_of ?? null, goal_ids: mine.map((p) => p.id), pots_cents: own, free_cents: room - own };
      });
      if (free_savings) {
        let general = Math.max(0, free_savings.pots_cents + free_savings.buffer_cents - sum(plan.accounts, (a) => a.pots_cents));
        for (const a of plan.accounts) { const take = Math.min(general, a.free_cents); a.free_cents -= take; general -= take; }
      }
    }

    // room (goals.py room_for, 1.15.1): the savings account(s) only, against all saving advice but Maandpotjes
    const hist = previousComplete(cur, 12);
    let room = null;
    if (hist.length >= 2) {
      const recent = hist.slice(0, 3);
      const n = recent.length;
      const sumKind = (pred) => goals.filter(pred).reduce((t, g) => t + g.advice_cents, 0);
      const advice = sumKind((g) => g.kind !== 'pass');
      // the potjes accounts only: a fixed (deposito) account holds no potjes
      const potAcc = savingAccounts(true);
      const source = potAcc ? 'accounts' : 'bakjes';
      // "erbij" (1.24): how much the balance of the potjes account(s) changed, interest included
      const sparen = catByKey('sparen')?.id;
      const keys = [...SAVING_KEYS, 'interest'];
      const rowOf = (x) => ({ from_checking: 0, from_elsewhere: 0, to_checking: 0, to_elsewhere: 0, interest: 0, ...(potAcc?.out.get(x) || {}) });
      const perOf = (x) => { const r = rowOf(x); return potAcc ? r.from_checking + r.from_elsewhere + r.interest - r.to_checking - r.to_elsewhere : flows(x).savedCats.get(sparen) || 0; };
      // the average leaves one-offs out (a bonus put on the savings account, 1.27)
      // goals.room_for once_of: both sides of the savings account (natelling H2 1.30)
      const onceOf = (x) => {
        if (!potAcc) return (flows(x).savedCats.get(sparen) || 0) - (typ(x).savedCats.get(sparen) || 0);
        const g = potAcc.gone.get(x) || {};
        return (g.from_checking || 0) + (g.from_elsewhere || 0) - (g.to_checking || 0) - (g.to_elsewhere || 0);
      };
      const saved = Math.round(recent.reduce((s, x) => s + perOf(x) - onceOf(x), 0) / n);
      const flow = Object.fromEntries(keys.map((k) => [k + '_cents', Math.round(recent.reduce((s, x) => s + rowOf(x)[k], 0) / n)]));
      const per_month = [...recent].reverse().map((x) => { const b = periodBounds(x); return { period: x, from: b.from, to: b.to, cents: perOf(x), once_cents: onceOf(x) }; });
      // transfers to or from savings sorted in a spending or income bakje (goals.py misfiled_transfers)
      const misfiled = misfiledTransfers(periodBounds(recent[n - 1]).from);
      const potAccounts = db.accounts.filter((a) => a.type === 'savings' && !a.hidden && roleOf(a) === 'pots');
      room = { saved_cents: saved, advice_cents: advice, pass_cents: sumKind((g) => g.kind === 'pass'),
        savings_flow: flow, source, misfiled_ids: misfiled, difference_cents: saved - advice, months: n,
        window: { from: per_month[0].from, to: per_month[n - 1].to }, per_month,
        accounts: potAccounts.map((a) => ({ id: a.id, name: a.name, iban: a.iban || null })),
        interest_known: !!potAcc && potAccounts.length > 0 && potAccounts.every((a) => db.transactions.some((t) => t.account_id === a.id && !t.manual)),
        balance_check_cents: balanceCheck(potAccounts, per_month) };
    }
    const suggestions = [];
    if (previousComplete(cur, 6).length && virtual && virtual.target_cents > 0 && virtual.allocated_cents < virtual.target_cents) {
      suggestions.push({ kind: 'buffer', pot_kind: 'buffer', name: 'Buffer', emoji: '🛟', target_cents: virtual.target_cents, target_date: null });
    }
    // reserveren voor onregelmatige uitgaven (services/goals.py irregular_suggestions)
    const hist12 = previousComplete(cur, 12);
    const linked = new Set(goals.map((g) => g.category_id).filter((x) => x != null));
    if (hist12.length >= 12) {
      const irr = [];
      for (const key of ['vakantie', 'kleding', 'cadeaus', 'huis-tuin']) {
        const c = catByKey(key);
        if (!c || linked.has(c.id) || goals.some((g) => g.name.toLowerCase().split(/\s+/).includes(c.name.toLowerCase().split(/\s+/)[0]))) continue;
        const months = hist12.map((p) => Math.max(0, typ(p).cats.get(c.id)?.cents || 0));
        const total = months.reduce((s, x) => s + x, 0);
        if (total < 30000 || Math.max(...months) < 0.35 * total) continue;
        irr.push({ kind: 'irregular', pot_kind: 'season', name: c.name, emoji: c.emoji, target_cents: Math.ceil(total / 5000) * 5000, target_date: null, category_id: c.id,
          per_month_cents: Math.round(total / 12) });
      }
      suggestions.push(...irr.sort((a, b) => b.target_cents - a.target_cents).slice(0, 2));
    }
    const yearly = recurringItems().filter((it) => it.frequency === 'yearly' && it.direction === 'out');
    if (yearly.length && !goals.some((g) => /jaarlijks/i.test(g.name))) {
      const total = yearly.reduce((s, it) => s - it.amount_cents, 0);
      suggestions.push({ kind: 'yearly_bills', pot_kind: 'season', name: 'Jaarlijkse rekeningen', emoji: '📅', target_cents: total, target_date: null, per_month_cents: Math.round(total / 12) });
    }
    return { goals, archived_goals, room, savings_balance_cents, plan, free_savings,
      pots_accounts: savingsAccs.map((a) => ({ id: a.id, name: a.name })),
      unallocated_cents: free_savings ? free_savings.free_cents : null, suggestions };
  });
}

/* ======================================================================================
   Accounts and net worth
   ====================================================================================== */

function goalOut(id) { const d = goalsData(); return [...d.goals, ...d.archived_goals].find((x) => x.id === id) || null; }

function accountBalance(a) {
  const txs = db.transactions.filter((t) => t.account_id === a.id);
  if (a.type === 'checking' || a.type === 'savings') {
    const last = txs.filter((t) => t.balance_after_cents != null).sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.seq - y.seq)).at(-1);
    if (last) return { balance_cents: last.balance_after_cents, as_of: last.date };
    if (a.manual_balance_cents == null) return { balance_cents: null, as_of: null };
    const pts = mockAnchored(a);   // services/networth.py _anchored_points
    return { balance_cents: pts.at(-1)[1], as_of: pts.at(-1)[0] };
  }
  if (a.type === 'investment' && (db.trades || []).some((t) => t.account_id === a.id)) {
    const h = holdingsOut(a.id);
    return { balance_cents: h.value_cents, as_of: h.price_date, invested_cents: h.invested_cents, result_cents: h.result_cents, result_pct: h.result_pct,
      price_result_cents: h.price_result_cents, market_value_cents: h.market_value_cents, cash_cents: h.cash_cents, dividends_cents: h.dividends_cents,
      costs_cents: h.costs_cents, price_stale: h.price_stale, has_holdings: true,
      bonds_cents: h.holdings.filter((x) => /%|\b(bond|govt|treasury|aggregate)\b/i.test(x.name || '')).reduce((t, x) => t + x.value_cents, 0),
      stocks_cents: h.holdings.filter((x) => !/%|\b(bond|govt|treasury|aggregate)\b/i.test(x.name || '')).reduce((t, x) => t + x.value_cents, 0),
      holdings_count: h.holdings.filter((x) => x.quantity > 0).length, values: [] };
  }
  if (a.type === 'investment') {
    // services/networth.py: the latest value plus the money moved in since
    const m = manualInvestLines(a);
    const last = m.vals.at(-1);
    const balance = m.valueAt('9999-12-31') ?? 0;
    const invested = m.investedAt('9999-12-31') || 0;
    return { balance_cents: balance, as_of: last?.date || null, invested_cents: invested, result_cents: last ? balance - invested : null, values: m.vals.map(({ account_id, ...v }) => v) };
  }
  if (a.type === 'credit') {
    // unexplained: the part of the latest settlement not covered by purchases (services/networth.py)
    const s = settlementUnexplained().byAccount.get(a.id) || { outstanding: 0, last: null };
    return { balance_cents: -Math.max(0, s.outstanding), as_of: db.today, outstanding_cents: Math.max(0, s.outstanding), unexplained_cents: s.last || 0 };
  }
  return { balance_cents: 0, as_of: null };
}

/** The vermogen at the end of one day (services/networth.py total_on); null before the data. */
function networthOn(day) {
  const first = db.transactions.reduce((m, t) => (t.date < m ? t.date : m), '9999');
  if (day < first) return null;
  const inNet = (a) => roleOf(a) !== 'other' || a.in_networth === true;
  let total = 0;
  for (const a of db.accounts) {
    if (a.hidden || !inNet(a)) continue;
    if (a.type === 'credit') total += day >= db.today ? accountBalance(a).balance_cents || 0 : 0;
    else if (a.type === 'checking' || a.type === 'savings') total += histLines(a).valueAt(day) || 0;
    else if (a.type === 'investment' && (db.trades || []).some((t) => t.account_id === a.id)) total += holdingsValueAt(a.id, day);
    else if (a.type === 'investment') total += manualInvestLines(a).valueAt(day) || 0;
  }
  const home = homeOut();
  if (home?.included) total += homeEquityAt(day);
  for (const a of db.assets.filter((x) => x.include)) total += assetSigned(a, day);
  return total;
}
function networth() {
  const inNet = (a) => roleOf(a) !== 'other' || a.in_networth === true;
  const accounts = db.accounts.filter((a) => !a.hidden).map((a) => ({ id: a.id, name: a.name, type: a.type, iban: a.iban, locked: roleOf(a) === 'fixed',
    role: roleOf(a), in_networth: inNet(a), ...accountBalance(a) }));
  // money held for someone else counts only when switched on (1.18); it stays in the list
  const total_cents = accounts.reduce((s, a) => s + (a.in_networth ? a.balance_cents || 0 : 0), 0);
  const home = homeOut();
  const counted = db.assets.filter((a) => a.include);
  const series = [];
  const first = firstPeriod();
  const cur = currentPeriod();
  for (let p = first; p <= cur; p = shiftPeriod(p, 1)) {
    const end = p === cur ? db.today : addDays(`${shiftPeriod(p, 1)}-01`, -1);
    const row = { month: p, checking_cents: 0, savings_cents: 0, investment_cents: 0, credit_cents: 0, total_cents: 0 };
    for (const a of db.accounts) {
      if (a.hidden || !inNet(a)) continue; // like the backend: hidden accounts are not in the series either
      let v = 0;
      if (a.type === 'credit') {
        // the current month uses the same value as the account list (backend: acc_day 9999-12-31);
        // earlier months: the mock keeps no card timeline, so 0
        v = p === cur ? accountBalance(a).balance_cents || 0 : 0;
      } else if (a.type === 'checking' || a.type === 'savings') {
        v = histLines(a).valueAt(p === cur ? '9999-12-31' : end) || 0;
      } else if (a.type === 'investment' && (db.trades || []).some((t) => t.account_id === a.id)) {
        v = holdingsValueAt(a.id, end);
      } else if (a.type === 'investment') {
        v = manualInvestLines(a).valueAt(p === cur ? '9999-12-31' : end) || 0;
      }
      row[`${a.type}_cents`] += v;
    }
    row.total_cents = row.checking_cents + row.savings_cents + row.investment_cents + row.credit_cents;
    if (home?.included) { row.home_cents = homeEquityAt(end); row.total_cents += row.home_cents; }
    if (counted.length) { row.assets_cents = counted.reduce((s, a) => s + assetSigned(a, end), 0); row.total_cents += row.assets_cents; }
    series.push(row);
  }
  const assets = assetsNetworth();
  const excluded = assets.filter((a) => a.kind === 'pension' && !a.include && a.value_cents != null);
  return { total_cents: total_cents + (home?.included ? home.equity_cents : 0) + assets.filter((a) => a.include).reduce((s, a) => s + a.signed_cents, 0),
    accounts, series, home, assets, pension_excluded_cents: excluded.length ? excluded.reduce((s, a) => s + (a.value_cents || 0), 0) : null };
}

/* ======================================================================================
   Mortgage (SPEC §7.2; services/mortgage.py)
   ====================================================================================== */

function mortgageLatestYear() { return db.mortgage_years.reduce((m, e) => Math.max(m, e.year), 0) || null; }
function mortgageShare() {
  const y = mortgageLatestYear();
  if (!y) return null;
  const es = db.mortgage_years.filter((e) => e.year === y);
  const rep = es.reduce((s, e) => s + e.repaid_cents - (e.extra_repaid_cents || 0), 0);
  const tot = rep + es.reduce((s, e) => s + e.interest_cents, 0);
  return tot > 0 ? rep / tot : 0;
}
function mortgageCandidates() {
  const m = new Map();
  for (const t of db.transactions) {
    const c = catById(t.category_id);
    // Wonen or Leningen (services/mortgage.py candidates)
    if (!['wonen', 'leningen'].includes(c?.key) || t.amount_cents >= 0 || accById(t.account_id)?.type !== 'checking' || !t.merchant_key) continue;
    const e = m.get(t.merchant_key) || { merchant_key: t.merchant_key, merchant_name: t.merchant_name, amount_cents: t.amount_cents, count: 0, last_date: t.date, description: t.description || '', in_wonen: false };
    if (c.key === 'wonen') e.in_wonen = true;
    e.count += 1;
    if (t.date >= e.last_date) { e.last_date = t.date; e.amount_cents = t.amount_cents; }
    m.set(t.merchant_key, e);
  }
  return [...m.values()].map((e) => ({ ...e, likely: `${e.merchant_key} ${e.merchant_name} ${e.description}`.toLowerCase().includes('hypothe') }))
    .sort((a, b) => (b.likely - a.likely) || (b.count - a.count) || (a.amount_cents - b.amount_cents));
}
function mortgageLinked() {
  const chosen = db.settings.mortgage_merchant_key;
  if (chosen !== undefined && chosen !== null) return { key: chosen || null, auto: false };
  const c = mortgageCandidates();
  const found = c.find((x) => x.likely) || c.find((x) => x.count >= 3 && x.in_wonen);
  return { key: found?.merchant_key || null, auto: true };
}
// the repaid share after the last jaaropgave from the loan details (services/mortgage.py schedule_share)
function mortgageScheduleShare(year) {
  let pay = 0, rep = 0;
  for (const p of db.mortgage_parts) {
    const s = db.mortgage_years.find((e) => e.year === year && e.part_id === p.id);
    if (!s || p.rate == null || !p.end_date) return null;
    const end = parseISO(p.end_date);
    const n = (end.getFullYear() - (year + 1)) * 12 + end.getMonth();
    const debt = s.debt_end_cents;
    if (n <= 0 || debt <= 0) continue;
    const interest = debt * p.rate / 1200;
    const kind = p.kind || 'annuity';
    const r = kind === 'annuity' ? annuity(debt, p.rate, n) - interest : kind === 'linear' ? debt / n : 0;
    pay += interest + Math.max(0, r); rep += Math.max(0, r);
  }
  return pay > 0 ? rep / pay : null;
}
function mortgageSplit() {
  if (!db.mortgage_parts.length) return null;
  const before = mortgageShare();
  const { key } = mortgageLinked();
  if (!key || !before) return null;
  const year = mortgageLatestYear();
  const now = mortgageScheduleShare(year);
  return { key, share: now ?? before, before, cutoff: `${year}-12-31` };
}
// a linked payment above 1,5 × the usual one holds an extra aflossing (services/ledger.py EXTRA_PAYMENT)
const EXTRA_PAYMENT = 1.5;
function splitRegular() {
  return cached('splits:regular', () => {
    const splits = allSplits();
    const m = new Map();
    for (const t of db.transactions) {
      if (!splits.has(t.merchant_key) || t.amount_cents >= 0 || accById(t.account_id)?.type !== 'checking' || catById(t.category_id)?.grp !== 'fixed') continue;
      if (!m.has(t.merchant_key)) m.set(t.merchant_key, []);
      m.get(t.merchant_key).push(-t.amount_cents);
    }
    const out = new Map();
    for (const [k, a] of m) { a.sort((x, y) => x - y); out.set(k, a[Math.floor(a.length / 2)]); }
    return out;
  });
}
// dates of the regular (not extra) linked payments per merchant
const EXTRA_NEAR_DAYS = 20;
function splitRegularDates() {
  return cached('splits:regularDates', () => {
    const reg = splitRegular();
    const out = new Map();
    for (const t of db.transactions) {
      const usual = reg.get(t.merchant_key);
      if (usual == null || t.amount_cents >= 0 || accById(t.account_id)?.type !== 'checking' || catById(t.category_id)?.grp !== 'fixed') continue;
      if (-t.amount_cents > EXTRA_PAYMENT * usual) continue;
      if (!out.has(t.merchant_key)) out.set(t.merchant_key, []);
      out.get(t.merchant_key).push(t.book_date ?? t.date);
    }
    return out;
  });
}
// the repaid part of one linked payment (services/ledger.py)
// ledger.py r["extra"]: the extra aflossing in a linked payment (a one-off suggestion, 1.27)
function extraOf(t) {
  const amt = -t.amount_cents;
  const sp = mortgageSplit();
  const share = sp && sp.key === t.merchant_key ? sp.share : allSplits().get(t.merchant_key);
  if (!share || amt <= 0 || accById(t.account_id)?.type !== 'checking') return 0;
  const usual = splitRegular().get(t.merchant_key) ?? amt;
  if (amt <= EXTRA_PAYMENT * usual) return 0;
  const alone = (splitRegularDates().get(t.merchant_key) || []).some((d) => Math.abs(daysBetween(d, t.book_date ?? t.date)) <= EXTRA_NEAR_DAYS);
  return amt - (alone ? 0 : usual);
}
function repaidOf(t) {
  const amt = -t.amount_cents;
  const sp = mortgageSplit();
  const share = sp && sp.key === t.merchant_key ? (t.date <= sp.cutoff ? sp.before : sp.share) : allSplits().get(t.merchant_key);
  if (!share || amt <= 0) return 0;
  const usual = splitRegular().get(t.merchant_key) ?? amt;
  let base = amt;
  if (amt > EXTRA_PAYMENT * usual) {
    // on its own next to the month's regular payment: repayment only
    const alone = (splitRegularDates().get(t.merchant_key) || []).some((d) => Math.abs(daysBetween(d, t.book_date ?? t.date)) <= EXTRA_NEAR_DAYS);
    base = alone ? 0 : usual;
  }
  return Math.round(base * share) + (amt - base);
}
/* Pension, debt, other possessions (SPEC §7.3; services/assets.py) */
const ASSET_INCLUDE = { pension: false, debt: true, other: true, possession: true };
function assetEntries(id) { return db.asset_entries.filter((e) => e.asset_id === id).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id)); }
function assetRatio(es) {
  for (const e of [...es].reverse()) { const r = e.repaid_cents || 0; const i = e.interest_cents || 0; if (r + i > 0) return r / (r + i); }
  return null;
}
function allSplits() {
  return cached('splits', () => {
    const m = new Map();
    for (const a of db.assets) if (a.kind === 'debt' && a.merchant_key) { const sh = assetRatio(assetEntries(a.id)); if (sh && !m.has(a.merchant_key)) m.set(a.merchant_key, sh); }
    const sp = mortgageSplit();
    if (sp) m.set(sp.key, sp.share);
    return m;
  });
}
function assetCandidates() {
  return cached('asset:cands', () => {
    const m = new Map();
    for (const t of db.transactions) {
      if (catById(t.category_id)?.grp !== 'fixed' || t.amount_cents >= 0 || accById(t.account_id)?.type !== 'checking' || !t.merchant_key) continue;
      const e = m.get(t.merchant_key) || { merchant_key: t.merchant_key, merchant_name: t.merchant_name, amount_cents: t.amount_cents, count: 0, last: t.date };
      e.count += 1;
      if (t.date >= e.last) { e.last = t.date; e.amount_cents = t.amount_cents; }
      m.set(t.merchant_key, e);
    }
    return [...m.values()].map(({ last, ...e }) => ({ ...e, likely: /\bduo\b/.test(`${e.merchant_key} ${e.merchant_name}`.toLowerCase()) }))
      .sort((a, b) => (b.likely - a.likely) || (b.count - a.count));
  });
}
function assetEvents(a, share) {
  if (!a.merchant_key || !share) return [];
  return db.transactions.filter((t) => t.merchant_key === a.merchant_key && t.amount_cents < 0 && accById(t.account_id)?.type === 'checking' && catById(t.category_id)?.grp === 'fixed')
    .map((t) => [t.date, repaidOf(t)]);
}
function assetValue(a, day) {
  if (a.kind === 'possession') return possessionValue(a, day);
  const es = assetEntries(a.id);
  if (!es.length) return null;
  const known = es.filter((e) => e.date <= day);
  if (a.kind !== 'debt') return known.length ? known.at(-1).value_cents : null;
  const ev = assetEvents(a, assetRatio(es));
  const between = (x, y) => ev.reduce((s, [d, v]) => s + (d > x && d <= y ? v : 0), 0);
  return Math.max(0, known.length ? known.at(-1).value_cents - between(known.at(-1).date, day) : es[0].value_cents + between(day, es[0].date));
}
const assetSigned = (a, day) => (a.kind === 'debt' ? -1 : 1) * (assetValue(a, day) || 0);
function assetsNetworth() {
  return db.assets.map((a) => {
    const es = assetEntries(a.id);
    const base = { id: a.id, kind: a.kind, name: a.name, debt_kind: a.debt_kind, include: a.include, value_cents: assetValue(a, db.today), signed_cents: assetSigned(a, db.today), as_of: es.at(-1)?.date || null, emoji: a.emoji || null, has_history: assetHasHistory(a) };
    if (a.kind !== 'possession') return base;
    const plan = possessionPlan(a);
    return { ...base, as_of: db.today, monthly_cents: spreadAmounts(plan.total, plan.months, plan.keep, plan.curve)[0], sold: !!plan.sale_date, sale_date: plan.sale_date };
  });
}
function assetsOut() {
  const cands = assetCandidates();
  return {
    items: db.assets.map((a) => {
      if (a.kind === 'possession') return possessionOut(a);
      const es = assetEntries(a.id);
      const share = a.kind === 'debt' ? assetRatio(es) : null;
      const last = es.at(-1);
      const since = last ? assetEvents(a, share).reduce((s, [d, v]) => s + (d > last.date && d <= db.today ? v : 0), 0) : 0;
      return { ...assetsNetworth().find((x) => x.id === a.id), estimated: since > 0, repaid_since_cents: since,
        repaid_share: share == null ? null : Math.round(share * 10000) / 10000,
        payment: a.merchant_key ? { merchant_key: a.merchant_key, merchant_name: cands.find((c) => c.merchant_key === a.merchant_key)?.merchant_name || a.merchant_key } : null,
        entries: [...es].reverse().map(({ asset_id, ...e }) => e) };
    }),
    candidates: cands.slice(0, 12),
    purchase_candidates: purchaseCandidates(),
  };
}
const txBrief = (id) => { const t = id && db.transactions.find((x) => x.id === id); return t ? { id: t.id, date: t.date, amount_cents: t.amount_cents, merchant_name: t.merchant_name, category_id: t.category_id } : null; };
function possessionOut(a) {
  const plan = possessionPlan(a);
  const first = periodOf(plan.start);
  const value = possessionValue(a, db.today);
  const sale = plan.sale_date ? spreadSchedule(plan, first).find((s) => s.role === 'sale') : null;
  const taken = new Set(db.assets.map((x) => x.sale_tx_id).filter(Boolean));
  return { id: a.id, kind: 'possession', name: a.name, emoji: a.emoji, include: a.include, value_cents: value, signed_cents: value || 0,
    as_of: db.today, estimated: false, repaid_since_cents: 0, repaid_share: null, payment: null, debt_kind: null, entries: [],
    price_cents: plan.total, start_date: plan.start, life_months: plan.months, residual_cents: plan.keep, curve: plan.curve || 'linear', category_id: a.category_id,
    monthly_cents: spreadAmounts(plan.total, plan.months, plan.keep, plan.curve)[0], lost_cents: value != null && !plan.sale_date ? plan.total - value : null,
    end_period: shiftPeriod(first, plan.months - 1), purchase: txBrief(a.tx_id), payments: purchasePayments(a).map(txBrief).filter(Boolean),
    sale: plan.sale_date ? { date: plan.sale_date, cents: plan.sale_cents, tx: txBrief(a.sale_tx_id), result_cents: sale?.cents ?? null } : null,
    sale_candidates: plan.sale_date ? undefined : db.transactions.filter((t) => t.amount_cents >= 10000 && t.kind === 'normal' && t.date >= plan.start && !taken.has(t.id)
        && db.transactions.filter((x) => x.merchant_key === t.merchant_key && x.amount_cents > 0).length < 3)
      .sort((x, y) => (x.date < y.date ? 1 : -1)).slice(0, 15).map((t) => ({ id: t.id, date: t.date, amount_cents: t.amount_cents, merchant_name: t.merchant_name })) };
}
function purchaseCandidates() {
  const since = shiftPeriod(db.today.slice(0, 7), -36) + '-01';
  const taken = new Set(db.assets.filter((x) => x.kind === 'possession').flatMap(purchasePayments));
  const big = db.transactions.filter((t) => t.amount_cents <= -50000 && t.kind === 'normal' && t.date >= since && ['fixed', 'daily'].includes(catById(t.category_id)?.grp || 'daily'))
    .sort((x, y) => x.amount_cents - y.amount_cents);
  const count = new Map();
  big.forEach((t) => count.set(t.merchant_key, (count.get(t.merchant_key) || 0) + 1));
  const seen = new Set();
  return big.filter((t) => {
    if (taken.has(t.id) || seen.has(t.merchant_key) || count.get(t.merchant_key) >= 3) return false;
    seen.add(t.merchant_key); return true;
  }).slice(0, 15).map((t) => ({ id: t.id, date: t.date, amount_cents: t.amount_cents, merchant_name: t.merchant_name, category_id: t.category_id }));
}
function checkAssetMerchant(key, id) {
  if (!db.transactions.some((t) => t.merchant_key === key)) fail(422, 'unknown_merchant', 'Deze betaling ken ik niet.');
  if (db.assets.some((a) => a.merchant_key === key && a.id !== id) || (db.mortgage_parts.length && mortgageLinked().key === key)) fail(409, 'merchant_linked', 'Deze betaling hoort al bij een andere lening.');
}
function pensionStale() {
  const d = new Date(db.today + 'T12:00:00'); d.setMonth(d.getMonth() - 11);
  const cutoff = d.toISOString().slice(0, 10);
  return db.assets.some((a) => a.kind === 'pension' && !(assetEntries(a.id).at(-1)?.date >= cutoff));
}

function repaidEvents() {
  return cached('mortgage:events', () => {
    const sp = mortgageSplit();
    if (!sp) return [];
    return db.transactions.filter((t) => t.merchant_key === sp.key && t.amount_cents < 0 && accById(t.account_id)?.type === 'checking' && catById(t.category_id)?.grp === 'fixed')
      .map((t) => [t.date, repaidOf(t)]);
  });
}
function partDebt(partId, day) {
  const years = db.mortgage_years.filter((e) => e.part_id === partId).map((e) => e.year).sort((a, b) => a - b);
  if (!years.length) return null;
  const y = mortgageLatestYear();
  const latest = db.mortgage_years.filter((e) => e.year === y);
  const totRep = latest.reduce((s, e) => s + e.repaid_cents, 0);
  const w = totRep > 0 ? (latest.find((e) => e.part_id === partId)?.repaid_cents || 0) / totRep : 0;
  const entry = (yr) => db.mortgage_years.find((e) => e.year === yr && e.part_id === partId);
  const between = (a, b) => repaidEvents().reduce((s, [d, v]) => s + (d > a && d <= b ? v : 0), 0);
  const before = years.filter((yr) => `${yr}-12-31` <= day);
  const debt = before.length
    ? entry(before.at(-1)).debt_end_cents - w * between(`${before.at(-1)}-12-31`, day)
    : entry(years[0]).debt_end_cents + w * between(day, `${years[0]}-12-31`);
  return Math.max(0, Math.round(debt));
}
function debtAt(day) {
  const ds = db.mortgage_parts.map((p) => partDebt(p.id, day)).filter((d) => d != null);
  return ds.length ? ds.reduce((s, d) => s + d, 0) : null;
}
function homeAt(day) {
  const hv = [...db.home_values].sort((a, b) => (a.date < b.date ? -1 : 1));
  if (!hv.length) return null;
  return (hv.filter((h) => h.date <= day).at(-1) || hv[0]).value_cents;
}
function homeEquityAt(day) { const h = homeAt(day); return h == null ? 0 : h - (debtAt(day) || 0); }
function homeOut() {
  if (!db.mortgage_parts.length && !db.home_values.length) return null;
  const home = homeAt(db.today);
  const debt = debtAt(db.today);
  const original = db.mortgage_parts.reduce((t, p) => t + (partOriginal(p.id) || 0), 0) || null;
  return { home_cents: home, debt_cents: debt, equity_cents: home == null ? null : home - (debt || 0),
    original_cents: original, repaid_pct: original && debt != null ? Math.max(0, original - debt) / original : null,
    included: db.settings.mortgage_include_home !== false && home != null };
}
function partOriginal(id) {
  const entered = db.mortgage_parts.find((p) => p.id === id)?.amount_cents;
  if (entered) return entered;
  const first = db.mortgage_years.filter((e) => e.part_id === id).sort((a, b) => a.year - b.year)[0];
  return first ? (first.principal_cents != null ? first.principal_cents : first.debt_end_cents + (first.repaid_cents || 0)) : null;
}
function mortgageOut() {
  const year = Number(db.today.slice(0, 4));
  const years = [...new Set(db.mortgage_years.map((e) => e.year))].sort((a, b) => b - a);
  const { key, auto } = mortgageLinked();
  const cands = mortgageCandidates();
  const linked = cands.find((c) => c.merchant_key === key);
  const home = homeAt(db.today);
  const debt = debtAt(db.today);
  const share = mortgageShare();
  return {
    exists: db.mortgage_parts.length > 0,
    parts: db.mortgage_parts.map((p) => ({ id: p.id, name: p.name, kind: p.kind || 'annuity', rate: p.rate ?? null, fixed_until: p.fixed_until || null,
      start_date: p.start_date || null, end_date: p.end_date || null, amount_cents: p.amount_cents ?? null,
      deductible: isDeductible(p), deductible_set: p.deductible != null, debt_cents: partDebt(p.id, db.today), original_cents: partOriginal(p.id),
      years: db.mortgage_years.filter((e) => e.part_id === p.id).sort((a, b) => b.year - a.year).map(({ part_id, ...e }) => e) })),
    years, latest_year: mortgageLatestYear(), form_year: year - 1,
    missing_year: db.mortgage_parts.length && !years.includes(year - 1) ? year - 1 : null,
    repaid_share: share == null ? null : Math.round(share * 10000) / 10000, debt_cents: debt,
    repaid_this_year_cents: repaidEvents().reduce((s, [d, v]) => s + (d >= `${year}-01-01` ? v : 0), 0),
    home_cents: home, home_values: [...db.home_values].sort((a, b) => (a.date < b.date ? -1 : 1)),
    equity_cents: home == null ? null : home - (debt || 0),
    original_cents: homeOut()?.original_cents ?? null, repaid_pct: homeOut()?.repaid_pct ?? null,
    include_in_networth: db.settings.mortgage_include_home !== false,
    payment: key ? { merchant_key: key, merchant_name: linked?.merchant_name || key, amount_cents: linked?.amount_cents ?? null, auto } : null,
    candidates: cands.filter((c) => !db.assets.some((a) => a.merchant_key === c.merchant_key)).slice(0, 8).map(({ description, ...c }) => c),
  };
}

/* ======================================================================================
   Payment calendar, recap (SPEC §14; DECISIONS "Calendar, yearly cost, recap")
   ====================================================================================== */

const CAL_TOL = { weekly: 3, '2-weekly': 6, '4-weekly': 10, monthly: 12, quarterly: 20, 'half-year': 25, yearly: 30 };
const STEP_DAYS = { weekly: 7, '2-weekly': 14, '4-weekly': 28 };
const STEP_MONTHS = { quarterly: 3, 'half-year': 6, yearly: 12 };

function addMonthsISO(iso, n, day = null) {
  const ym = shiftPeriod(iso.slice(0, 7), n);
  const dim = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5), 0)).getUTCDate();
  return `${ym}-${String(Math.min(day ?? Number(iso.slice(8)), dim)).padStart(2, '0')}`;
}

/** Expected dates of an item between lo and hi (inclusive). */
function itemSlots(it, txs, lo, hi) {
  const last = txs.at(-1).date;
  const out = [];
  if (it.frequency === 'monthly') {
    const day = usualDay(txs.map((t) => t.date));     // circular around the turn of the month (H7)
    for (let m = shiftPeriod(lo.slice(0, 7), -1); m <= shiftPeriod(hi.slice(0, 7), 1); m = shiftPeriod(m, 1)) {
      const d = addMonthsISO(`${m}-01`, 0, day);
      if (d >= lo && d <= hi) out.push(d);
    }
    return out;
  }
  if (STEP_DAYS[it.frequency]) {
    const step = STEP_DAYS[it.frequency];
    let d = last;
    while (d > lo) d = addDays(d, -step);
    for (; d <= hi; d = addDays(d, step)) if (d >= lo) out.push(d);
    return out;
  }
  const sm = STEP_MONTHS[it.frequency] || 12;
  for (let k = -30; k <= 30; k++) {
    const d = addMonthsISO(last, k * sm);
    if (d >= lo && d <= hi) out.push(d);
  }
  return out;
}

function calendar(pid) {
  if (!/^\d{4}-\d{2}$/.test(pid)) fail(400, 'bad_period', 'Onbekende maand.');
  const cur = currentPeriod();
  if (pid > shiftPeriod(cur, 12)) fail(400, 'bad_period', 'Zo ver vooruit kijkt de kalender niet.');
  const period = periodObj(pid);
  const { from, to } = periodBounds(pid);
  const today = dataToday();
  const days = new Map();
  const out = { paid_cents: 0, expected_cents: 0, missed_cents: 0, until: null };
  const inn = { paid_cents: 0, expected_cents: 0 };
  // the current period: the same "nog niet afgeschreven" and "komt nog" as the Overzicht
  const dueNow = pid === cur ? dueUntilPayday() : null;
  const overdueSlots = new Set((dueNow?.overdue || []).map((x) => `${x.key}|${x.date}`));
  const emit = (date, it, status, amount, txId) => {
    if (!days.has(date)) days.set(date, []);
    days.get(date).push({ key: it.key, name: it.name, merchant_key: it.merchant_key, category_id: it.category_id, direction: it.direction, amount_cents: amount, status, transaction_id: txId });
    const a = Math.abs(amount);
    if (catById(it.category_id)?.grp === 'saving' || it.own_account) return;   // savings are no cost
    if (it.direction === 'out') out[status + '_cents'] += a;
    else if (status !== 'missed') inn[status + '_cents'] += a;
  };
  for (const it of recurringItems()) {
    const grp = catById(it.category_id)?.grp;
    if (!['fixed', 'income', 'saving'].includes(grp)) continue;
    const txs = recTx.get(it.key) || [];
    if (!txs.length) continue;
    if (it.status === 'ended' && from > txs.at(-1).date) continue;
    const tol = CAL_TOL[it.frequency] || 12;
    const lo = addDays(from, -tol);
    const hi = addDays(to, tol);
    let slots = itemSlots(it, txs, lo, hi).filter((d) => d >= addDays(txs[0].date, -tol));
    if (it.status === 'ended') slots = slots.filter((d) => d <= addDays(txs.at(-1).date, tol));
    const used = new Set();
    const pays = txs.filter((t) => t.date >= lo && t.date <= hi);
    for (const t of pays) {
      let best = -1;
      let bestGap = Infinity;
      slots.forEach((d, i) => {
        if (used.has(i)) return;
        const g = Math.abs(daysBetween(d, t.date));
        if (g <= tol && g < bestGap) { best = i; bestGap = g; }
      });
      if (best >= 0) used.add(best);
      if (t.date < from || t.date > to) continue;
      if (best < 0 && pays.some((o) => o !== t && Math.abs(daysBetween(o.date, t.date)) <= 3 && o.date < t.date)) continue;
      emit(t.date, it, 'paid', t.amount_cents, t.id);
    }
    slots.forEach((d, i) => {
      if (used.has(i) || d < from || d > to) return;
      const fixedOut = it.direction === 'out' && grp === 'fixed' && !it.own_account;
      const status = dueNow && fixedOut ? (overdueSlots.has(`${it.key}|${d}`) ? 'missed' : 'expected')
        : d < addDays(today, -5) ? 'missed' : 'expected';
      emit(d, it, status, it.amount_cents, null);
    });
  }
  if (dueNow) Object.assign(out, { expected_cents: dueNow.fixed_cents, missed_cents: dueNow.overdue_cents, until: dueNow.payday });
  return {
    period,
    days: [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, items]) => ({ date, items })),
    out, in: inn,
  };
}

function recapRange({ period, year }) {
  const cur = currentPeriod();
  const first = firstPeriod();
  if (period) {
    if (!/^\d{4}-\d{2}$/.test(period) || period > cur) fail(400, 'bad_period', 'Deze maand is er nog niet.');
    if (period < first) fail(404, 'not_found', 'Geen gegevens voor deze maand.');
    const { from, to } = periodBounds(period);
    return { kind: 'period', id: period, label: monthLabel(period), short: monthLabel(period, { year: false }), from, to, periods: [period], complete: period < cur };
  }
  const y = String(year);
  if (!/^\d{4}$/.test(y) || y > cur.slice(0, 4)) fail(400, 'bad_year', 'Dit jaar is er nog niet.');
  const periods = [];
  for (let m = 1; m <= 12; m++) {
    const pid = `${y}-${String(m).padStart(2, '0')}`;
    if (pid >= first && pid <= cur) periods.push(pid);
  }
  if (!periods.length) fail(404, 'not_found', 'Geen gegevens voor dit jaar.');
  return {
    kind: 'year', id: y, label: y, short: y, from: periodBounds(`${y}-01`).from, to: periodBounds(`${y}-12`).to, periods,
    complete: `${y}-12` < cur && `${y}-01` >= first,
  };
}

function rangeTotals(periods) {
  const t = { income_cents: 0, fixed_cents: 0, daily_cents: 0, saved_cents: 0, repaid_cents: 0, result_cents: 0, net_cents: 0, invested_cents: 0, built_cents: 0, once_cents: 0, once_built_cents: 0 };
  const cats = new Map();
  let aside = 0;
  for (const p of periods) {
    const f = flows(p);
    t.income_cents += f.income; t.fixed_cents += f.fixed; t.daily_cents += f.daily; t.saved_cents += f.saved; t.repaid_cents += f.repaid;
    t.invested_cents += f.invested; aside += f.aside + f.bought; t.once_cents += f.once; t.once_built_cents += f.onceBuilt;
    for (const [id, e] of f.cats) cats.set(id, (cats.get(id) || 0) + e.cents);
  }
  // over / tekort is the one result (SPEC 9): saving is not spending
  t.result_cents = t.income_cents - t.fixed_cents - t.daily_cents;
  t.net_cents = t.result_cents - aside;           // what left the checking account (HOOG-1)
  t.built_cents = t.saved_cents + t.invested_cents + t.repaid_cents;
  return { t, cats };
}

const pctNl = (x) => `${Math.round(x * 100)}%`;

function recap(q) {
  const r = recapRange(q);
  const { t: totals, cats } = rangeTotals(r.periods);
  let prev = null;
  try {
    const pr = r.kind === 'period' ? recapRange({ period: shiftPeriod(r.id, -1) }) : recapRange({ year: Number(r.id) - 1 });
    if (pr.complete) prev = { range: pr, ...rangeTotals(pr.periods) };
  } catch { prev = null; }
  const spent = [...cats.values()].reduce((s, x) => s + Math.max(0, x), 0) || 1;
  const categories = [...cats.entries()].filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1])
    .map(([category_id, cents]) => ({ category_id, cents, previous_cents: prev ? (prev.cats.get(category_id) || 0) : null, share: Math.round((cents / spent) * 10000) / 10000 }));
  const unsorted = catByKey('unsorted')?.id;
  let movers = { up: [], down: [] };
  if (prev) {
    const ids = new Set([...cats.keys(), ...prev.cats.keys()]);
    const diffs = [...ids].filter((id) => id !== unsorted).map((id) => ({ category_id: id, cents: Math.max(0, cats.get(id) || 0), previous_cents: Math.max(0, prev.cats.get(id) || 0) }))
      .map((m) => ({ ...m, d: m.cents - m.previous_cents })).filter((m) => Math.abs(m.d) >= 1000);
    const strip = ({ d, ...m }) => m;
    movers = { up: diffs.filter((m) => m.d > 0).sort((a, b) => b.d - a.d).slice(0, 3).map(strip), down: diffs.filter((m) => m.d < 0).sort((a, b) => a.d - b.d).slice(0, 3).map(strip) };
  }
  const items = recurringItems();
  const recKeys = new Set(items.map((i) => i.merchant_key));
  const inRange = db.transactions.filter((tx) => tx.date >= r.from && tx.date <= r.to && isCashflow(tx));
  const spendTx = inRange.filter((tx) => tx.amount_cents < 0 && ['fixed', 'daily'].includes(catById(tx.category_id)?.grp));
  const mer = new Map();
  for (const tx of spendTx) {
    const e = mer.get(tx.merchant_key) || { merchant_key: tx.merchant_key, merchant_name: tx.merchant_name, category_id: tx.category_id, cents: 0, count: 0 };
    e.cents -= tx.amount_cents; e.count++;
    mer.set(tx.merchant_key, e);
  }
  const merchants = [...mer.values()].sort((a, b) => b.cents - a.cents).slice(0, 10);
  const largest = spendTx.filter((tx) => !recKeys.has(tx.merchant_key)).sort((a, b) => a.amount_cents - b.amount_cents).slice(0, 5).map(serializeTx);
  const counted = inRange.filter((tx) => catById(tx.category_id)?.grp !== 'internal');
  const firstDay = db.transactions.reduce((m, tx) => (tx.date < m ? tx.date : m), '9999');
  const start = r.from > firstDay ? r.from : firstDay;
  const end = r.to < dataToday() ? r.to : dataToday();
  const spendDays = new Set();
  for (const p of r.periods) for (const [d, c] of flows(p).dailyByDay) if (c > 0) spendDays.add(d);
  let dws = 0;
  for (let d = start; d <= end; d = addDays(d, 1)) if (!spendDays.has(d)) dws++;
  const fixedItems = items.filter((i) => i.direction === 'out' && catById(i.category_id)?.grp === 'fixed');
  const recurring = {
    // what was really paid, gem. over the full months (recap._recurring, audit M10)
    ...(() => {
      const done = new Set(previousComplete(currentPeriod(), 1000));
      const full = r.periods.filter((p) => done.has(p));
      return { per_month_cents: full.length ? Math.round(full.reduce((s, p) => s + typ(p).fixed, 0) / full.length) : r.periods.reduce((s, p) => s + flows(p).fixed, 0), months: full.length };
    })(),
    new: fixedItems.filter((i) => { const f = (recTx.get(i.key) || [])[0]?.date; return f && f >= r.from && f <= r.to && daysBetween(firstDay, f) >= 75; }),
    ended: items.filter((i) => i.status === 'ended' && i.last_date >= r.from && i.last_date <= r.to),
    changed: items.filter((i) => i.change && i.change.date >= r.from && i.change.date <= r.to),
  };
  // a running stretch shows the balance Potjes shows; a past one the typed balance when it was
  // typed before the end plus what went in after it, else the entries (services/recap.py _goals)
  const running = r.to >= db.today;
  const nowBal = running ? new Map(goalsData().goals.map((g) => [g.id, g.balance_cents])) : new Map();
  const goals = db.goals.filter((g) => !g.archived).map((g) => {
    const all = db.goal_entries.filter((e) => e.goal_id === g.id);
    const es = all.filter((e) => e.date <= r.to);
    const typedBefore = g.real_cents != null && g.real_date && g.real_date <= r.to;
    if (!es.length && !typedBefore) return null;
    const saldo = nowBal.get(g.id) ?? (typedBefore
      ? g.real_cents + all.filter((e) => e.date > g.real_date && e.date <= r.to).reduce((s, e) => s + e.amount_cents, 0)
      : es.reduce((s, e) => s + e.amount_cents, 0));
    const added = es.filter((e) => e.date >= r.from && e.kind !== 'adjust').reduce((s, e) => s + e.amount_cents, 0);
    const target = g.target_cents || 0;
    return { id: g.id, name: g.name, emoji: g.emoji, added_cents: added, saldo_cents: saldo, target_cents: target, reached: target > 0 && saldo >= target };
  }).filter(Boolean);
  const savings = { saved_cents: totals.saved_cents, invested_cents: totals.invested_cents, repaid_cents: totals.repaid_cents, built_cents: totals.built_cents, once: { built_cents: totals.once_built_cents },
    rate: totals.income_cents > 0 ? Math.round(Math.min(1, Math.max(0, totals.built_cents / totals.income_cents)) * 10000) / 10000 : 0, goals };
  // the vermogen on the day before the period and on its last day (or today): the period's own
  // days, not calendar months (recap._networth, H1 audit 2026-12)
  const nwStart = addDays(r.from, -1);
  const nwEnd = r.to < db.today ? r.to : db.today;
  const a0 = networthOn(nwStart), a1 = networthOn(nwEnd);
  const nw = a0 != null && a1 != null ? { start_cents: a0, end_cents: a1, start_date: nwStart, end_date: nwEnd } : null;
  const months = r.kind === 'year' ? r.periods.map((p) => { const f = flows(p); return { period: p, label: monthLabel(p), income_cents: f.income, fixed_cents: f.fixed, daily_cents: f.daily, saved_cents: f.saved, invested_cents: f.invested, repaid_cents: f.repaid, built_cents: builtOf(f), result_cents: f.income - f.fixed - f.daily, net_cents: netOf(f) }; }) : null;

  const vs = r.kind === 'period' ? 'vorige maand' : 'vorig jaar';
  const hl = [];
  if (counted.length) {
    hl.push(totals.result_cents >= 0 ? { emoji: '🎉', title: `${euros(totals.result_cents)} over in ${r.short}`, detail: null } : { emoji: '🧾', title: `${euros(-totals.result_cents)} meer uitgegeven dan er binnenkwam`, detail: null });
    const top = categories[0] && catById(categories[0].category_id);
    if (top) hl.push({ emoji: top.emoji, title: `${top.name} was het grootste bakje: ${euros(categories[0].cents)} (${pctNl(categories[0].share)})`, detail: null });
    const up = movers.up[0] && catById(movers.up[0].category_id);
    if (up) hl.push({ emoji: '📈', title: `${up.name}: ${euros(movers.up[0].cents - movers.up[0].previous_cents)} meer dan ${vs}`, detail: null });
    if (totals.built_cents > 0 && totals.income_cents > 0) {
      const parts = [['gespaard', 'saved_cents'], ['belegd', 'invested_cents'], ['afgelost', 'repaid_cents']].filter(([, k]) => savings[k]).map(([w, k]) => `${w} ${euros(savings[k])}`);
      hl.push({ emoji: '🏗️', title: `${euros(totals.built_cents)} vermogen opgebouwd (${pctNl(savings.rate)} van je inkomen)`, detail: parts.length > 1 ? parts.join(' · ') : null });
    }
    const reached = goals.find((g) => g.reached && g.added_cents > 0);
    if (reached) hl.push({ emoji: '🎯', title: `${reached.name} is gehaald`, detail: null });
    const down = movers.down[0] && catById(movers.down[0].category_id);
    if (down) hl.push({ emoji: '📉', title: `${down.name}: ${euros(movers.down[0].previous_cents - movers.down[0].cents)} minder dan ${vs}`, detail: null });
    const visits = [...mer.values()].filter((m) => !m.merchant_key.startsWith('p:')).sort((a, b) => b.count - a.count)[0];
    if (visits && visits.count >= 3) hl.push({ emoji: '🛒', title: `Het vaakst bij ${visits.merchant_name}: ${visits.count} keer`, detail: null });
    if (hl.length < 3) hl.push({ emoji: '🧾', title: `${counted.length} betalingen bij ${new Set(counted.map((x) => x.merchant_key)).size} winkels`, detail: null });
  }
  return {
    kind: r.kind, label: r.label, from: r.from, to: r.to, complete: r.complete, totals,
    previous: prev ? { label: prev.range.label, ...prev.t } : null,
    categories, movers, merchants, largest,
    // Eenmalig (1.27): the one-offs of this stretch
    once: db.transactions.filter((x) => x.once === 1 && isCashflow(x) && !isSpread(x) && r.periods.includes(periodOf(x.book_date ?? x.date))).sort((a, b) => (a.date < b.date ? -1 : 1)).map(serializeTx),
    counts: { payments: counted.length, merchants: new Set(counted.map((x) => x.merchant_key)).size, days_without_spending: dws },
    recurring, savings, networth: nw, months, highlights: hl.slice(0, 6),
  };
}

function recapIndex() {
  const cur = currentPeriod();
  const first = firstPeriod();
  if (!db.transactions.length) return { periods: [], years: [] };
  const periods = [];
  for (let p = shiftPeriod(cur, -1); p >= first; p = shiftPeriod(p, -1)) periods.push({ id: p, label: monthLabel(p) });
  const years = [];
  for (let y = Number(cur.slice(0, 4)); y >= Number(first.slice(0, 4)); y--) years.push(y);
  return { periods, years };
}

/* ======================================================================================
   Transactions
   ====================================================================================== */

function filterTransactions(q) {
  let list = db.transactions;
  let from = q.from;
  let to = q.to;
  if (q.period) ({ from, to } = periodBounds(q.period));
  const num = (v) => (v == null || v === '' ? null : Number(v));
  const text = (q.q || '').trim().toLowerCase();
  let amountQ = null;
  if (/^[\d.,]+$/.test(text)) amountQ = Math.round(Number(text.replace(/\./g, '').replace(',', '.')) * 100);
  const tagNames = new Map(db.tags.map((t) => [t.id, t.name.toLowerCase()]));
  list = list.filter((t) => {
    if (from && t.date < from) return false;
    if (to && t.date > to) return false;
    if (num(q.account_id) != null && t.account_id !== num(q.account_id)) return false;
    if (num(q.category_id) != null && t.category_id !== num(q.category_id)) return false;
    if (num(q.tag_id) != null && !tagIdsOf(t.id).includes(num(q.tag_id))) return false;
    if (q.merchant_key && t.merchant_key !== q.merchant_key) return false;
    if (q.method && t.method !== q.method) return false;
    if (q.kind && t.kind !== q.kind) return false;
    if (q.unsorted && q.unsorted !== '0' && catById(t.category_id)?.key !== 'unsorted') return false;
    if (num(q.transfer_account_id) != null && t.transfer_account_id !== num(q.transfer_account_id)) return false;
    if (q.unlinked && q.unlinked !== '0' && !isUnlinked(t)) return false;
    // Like the backend: min/max compare absolute amounts.
    if (q.sign === 'out' && t.amount_cents >= 0) return false;
    if (q.sign === 'in' && t.amount_cents <= 0) return false;
    if (num(q.min_cents) != null && Math.abs(t.amount_cents) < num(q.min_cents)) return false;
    if (num(q.max_cents) != null && Math.abs(t.amount_cents) > num(q.max_cents)) return false;
    if (text) {
      if (amountQ != null && Math.abs(t.amount_cents) === amountQ) return true;
      const hay = `${t.merchant_name} ${t.description} ${t.note || ''} ${tagIdsOf(t.id).map((id) => tagNames.get(id)).join(' ')}`.toLowerCase();
      if (!hay.includes(text)) return false;
    }
    return true;
  });
  const newest = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id);
  // services/txquery.py SORTS: "-" = descending, ties newest first
  const sort = q.sort || '-date';
  const key = sort.replace(/^-/, '');
  const dir = sort.startsWith('-') ? -1 : 1;
  const val = {
    date: (t) => t.date, amount: (t) => t.amount_cents,
    merchant: (t) => (t.merchant_name || t.description || '').toLowerCase(),
    category: (t) => (catById(t.category_id)?.name || '').toLowerCase(),
    account: (t) => (accById(t.account_id)?.name || '').toLowerCase(),
  }[key];
  if (!val || sort === '-date') return [...list].sort(newest);
  return [...list].sort((a, b) => {
    const x = val(a); const y = val(b);
    return (x < y ? -dir : x > y ? dir : 0) || newest(a, b);
  });
}

function txDetail(t) {
  const same = db.transactions.filter((x) => x.merchant_key === t.merchant_key);
  const rec = recurringItems().find((it) => (it.tx_ids || []).includes(t.id)) || null;   // the item this payment is part of
  const mccLabels = { 5411: 'Supermarkt', 5541: 'Tankstation', 5812: 'Restaurant', 5814: 'Fastfood', 5912: 'Drogisterij', 5200: 'Bouwmarkt', 5331: 'Warenhuis', 5311: 'Warenhuis', 5945: 'Speelgoed', 5995: 'Dierenwinkel', 4111: 'Openbaar vervoer', 7523: 'Parkeren', 7832: 'Bioscoop', 5651: 'Kleding', 5712: 'Meubels', 5462: 'Bakkerij', 5999: 'Winkel' };
  return {
    ...serializeTx(t),
    raw_description: t.raw_description, counterparty_name: t.counterparty_name, pay_type: t.pay_type,
    bank_code: t.bank_code, mcc: t.mcc, mcc_label: t.mcc ? mccLabels[t.mcc] || null : null, wallet: t.wallet,
    bank_category: t.bank_category, mandate_id: t.mandate_id,
    category_reason: categoryReason(t)[0], category_reason_label: categoryReason(t)[1],
    spread: spreadInfo(t),
    // one window (api/transactions.py merchant_summary, audit M11): 12 full months + this one
    merchant: (() => {
      const cur = currentPeriod();
      const plist = Array.from({ length: 13 }, (_, i) => shiftPeriod(cur, i - 12));
      const since = periodBounds(plist[0]).from;
      const vis = same.filter((x) => !accById(x.account_id)?.hidden);
      const inWin = vis.filter((x) => (x.book_date ?? x.date) >= since);
      const months = plist.map((p) => -inWin.filter((x) => periodOf(x.book_date ?? x.date) === p).reduce((a, x) => a + x.amount_cents, 0));
      const out = inWin.filter((x) => x.amount_cents < 0).map((x) => -x.amount_cents);
      const typical = out.length ? out : inWin.map((x) => x.amount_cents);
      return { count: inWin.length, count_all: vis.length, total_12m_cents: months.reduce((a, x) => a + x, 0),
        typical_cents: typical.length ? Math.round(median(typical)) : null, months, since, recurring: rec };
    })(),
  };
}

function setTags(txId, ids) {
  db.tx_tags = db.tx_tags.filter(([t]) => t !== txId).concat(ids.map((g) => [txId, g]));
}

const merchantKeyOf = (name) => name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/* ======================================================================================
   Router
   ====================================================================================== */

function handle({ method, path, query = {}, body = {}, form, download }) {
  const open = ['/session', '/setup', '/login', '/healthz'];
  if (!open.includes(path) && !auth.authenticated) fail(401, 'unauthorized', 'Log opnieuw in.');
  if (method !== 'GET') touch();
  if (auth.authenticated && materializeSubs()) touch();      // card subscriptions: purchases due by today
  for (const [m, re, fn] of ROUTES) {
    if (m !== method) continue;
    const match = path.match(re);
    if (match) {
      const res = fn({ params: match.slice(1).map((x) => (/^\d+$/.test(x) ? Number(x) : x)), query, body: body || {}, form, download });
      if (method !== 'GET') { touch(); if (materializeSubs()) touch(); }
      return res;
    }
  }
  fail(404, 'not_found', 'Niet gevonden.');
}

const need = (x, msg = 'Niet gevonden.') => { if (!x) fail(404, 'not_found', msg); return x; };

const ROUTES = [
  /* Auth */
  ['GET', /^\/session$/, () => ok({ setup_required: auth.setup_required, authenticated: auth.authenticated, version: VERSION })],
  ['POST', /^\/setup$/, ({ body }) => {
    if (!auth.setup_required) fail(409, 'already_setup', 'Er is al een wachtwoord.');
    if (!body.password || body.password.length < 8) fail(400, 'too_short', 'Kies minimaal 8 tekens.');
    auth = { setup_required: false, authenticated: true };
    return ok({ ok: true });
  }],
  ['POST', /^\/login$/, ({ body }) => {
    if (body.password !== PASSWORD) fail(401, 'wrong_password', 'Dat wachtwoord klopt niet.');
    auth.authenticated = true;
    return ok({ ok: true });
  }],
  ['POST', /^\/logout$/, () => { auth.authenticated = false; return ok({ ok: true }); }],
  ['POST', /^\/password$/, ({ body }) => {
    if (body.current !== PASSWORD) fail(401, 'wrong_password', 'Je huidige wachtwoord klopt niet.');
    if (!body.new || body.new.length < 8) fail(400, 'too_short', 'Kies minimaal 8 tekens.');
    return ok({ ok: true });
  }],
  ['GET', /^\/healthz$/, () => ok({ ok: true })],

  ['GET', /^\/bootstrap$/, () => {
    const has = db.transactions.some((t) => onChecking(t) && !t.manual_sub_id);   // periods.data_range (H3)
    const cur = currentPeriod();
    return ok({
      settings: { ...db.settings },
      accounts: db.accounts.map((a) => ({ ...a })),
      categories: db.categories.map((c) => ({ ...c })),
      tags: db.tags.map((t) => ({ ...t })),
      periods: { first: has ? firstPeriod() : cur, last: cur, current: cur, recent_since: recentSince() },
      has_data: has,
      unsorted_merchants: sortQueue().length,
      review_count: has ? reviewQueue().total : 0,
      suggestions: { accounts: has ? (db.suggestions || []).filter((x) => !(db.settings.dismissed_suggestions || []).includes(x.key)) : [] },
    });
  }],

  /* Extra read endpoints the backend offers (docs/DECISIONS.md, backend core) */
  ['GET', /^\/categories$/, () => ok(db.categories.map((c) => ({ ...c })))],
  ['GET', /^\/tags$/, () => ok(db.tags.map((t) => ({ ...t, count: db.tx_tags.filter(([, g]) => g === t.id).length })))],
  ['GET', /^\/accounts$/, () => ok(db.accounts.map((a) => { const own = db.transactions.filter((t) => t.account_id === a.id); return { ...a, role: roleOf(a), locked: roleOf(a) === 'fixed', in_networth: roleOf(a) !== 'other' || a.in_networth === true, n_transactions: own.length, n_imported: own.filter((t) => !t.manual).length }; }))],
  ['GET', /^\/accounts\/(\d+)\/values$/, ({ params: [id] }) => ok(db.account_values.filter((v) => v.account_id === id).map(({ account_id, ...v }) => v))],

  /* Import */
  ['POST', /^\/import$/, ({ form }) => {
    const files = form ? form.getAll('files') : [];
    const wasEmpty = db.transactions.length === 0;
    const results = [];
    let loaded = false;
    for (const f of files) {
      const name = f.name || 'bestand';
      const format = /\.xml$/i.test(name) ? 'camt053' : /\.(csv|txt)$/i.test(name) ? 'asn_csv' : null;
      if (!format) { results.push({ filename: name, format: null, ok: false, error: 'Dit bestand herken ik niet.', account_id: null, account_name: null, is_new_account: false, new: 0, duplicates: 0, enriched: 0, date_from: null, date_to: null }); continue; }
      if (wasEmpty && !loaded) {
        const fresh = generate({ today: db.today });
        Object.assign(db, fresh);
        loaded = true;
        results.push({ filename: name, format, ok: true, error: null, import_id: db.imports.at(-1)?.id ?? null, new_accounts: db.accounts.map((a) => ({ id: a.id, name: a.name, type: a.type })), account_id: 1, account_name: 'Betaalrekening', is_new_account: true, new: db.transactions.length, duplicates: 0, enriched: 0, date_from: db.transactions[0].date, date_to: db.transactions.at(-1).date });
      } else {
        results.push({ filename: name, format, ok: true, error: null, import_id: null, new_accounts: [], account_id: 1, account_name: 'Betaalrekening', is_new_account: false, new: 0, duplicates: 42, enriched: 3, date_from: addDays(db.today, -32), date_to: addDays(db.today, -2) });
      }
    }
    if (db.ownRules?.length) applyOwnRules();
    const totals = results.reduce((t, r) => ({ new: t.new + r.new, duplicates: t.duplicates + r.duplicates, enriched: t.enriched + r.enriched }), { new: 0, duplicates: 0, enriched: 0 });
    touch();
    return ok({ files: results, totals, unsorted_merchants: sortQueue().length });
  }],
  ['GET', /^\/imports$/, () => ok([...db.imports].sort((a, b) => b.id - a.id))],
  ['DELETE', /^\/imports\/(\d+)$/, ({ params: [id] }) => {
    need(db.imports.find((i) => i.id === id));
    const gone = new Set(db.transactions.filter((t) => t.import_id === id).map((t) => t.id));
    db.transactions = db.transactions.filter((t) => !gone.has(t.id));
    db.tx_tags = db.tx_tags.filter(([t]) => !gone.has(t));
    db.goal_entries = db.goal_entries.filter((e) => !gone.has(e.transaction_id));
    db.imports = db.imports.filter((i) => i.id !== id);
    return ok({ ok: true, removed: gone.size });
  }],

  /* Transactions */
  ['GET', /^\/transactions$/, ({ query }) => {
    const all = filterTransactions(query);
    const limit = Math.min(1000, Number(query.limit) || 100); // backend: 1..1000
    const start = Number(query.cursor) || 0;
    const items = all.slice(start, start + limit).map(serializeTx);
    return ok({
      items, next_cursor: start + limit < all.length ? String(start + limit) : null, count: all.length,
      sum_in_cents: all.reduce((s, t) => s + Math.max(0, t.amount_cents), 0),
      sum_out_cents: all.reduce((s, t) => s + Math.min(0, t.amount_cents), 0),
    });
  }],
  ['GET', /^\/transactions\/(\d+)$/, ({ params: [id] }) => ok(txDetail(need(db.transactions.find((t) => t.id === id))))],
  ['PATCH', /^\/transactions\/(\d+)$/, ({ params: [id], body }) => {
    const t = need(db.transactions.find((x) => x.id === id));
    if (body.book_date !== undefined) t.book_date = body.book_date && body.book_date !== t.date ? body.book_date : null;
    if (body.spread_months !== undefined) {
      const m = body.spread_months > 1 ? body.spread_months : null;
      if (m && (t.amount_cents >= 0 || !['fixed', 'daily'].includes(catById(t.category_id)?.grp))) fail(400, 'spread_not_spending', 'Alleen een uitgave kun je over maanden verdelen.');
      if (m && possessionLinks().has(t.id)) fail(400, 'spread_possession', 'Deze betaling hoort bij een bezitting.');
      t.spread_months = m;
      if (m) t.once = 0;                     // uitsmeren is a choice next to eenmalig (1.27)
      touch();
    }
    if (body.once !== undefined) {
      t.once = body.once == null ? null : body.once ? 1 : 0;
      if (body.once) t.spread_months = null;
      touch();
    }
    if (body.category_id !== undefined && savingsLinked(t) && catById(body.category_id)?.grp !== 'saving') {
      fail(400, 'savings_linked', 'Geld naar je spaarrekening blijft sparen: het rekeningnummer bepaalt het.');
    }
    let updated = 1;
    const scope = body.apply_scope || (body.apply_to_merchant === false ? 'one' : 'merchant');
    if (body.category_id !== undefined && scope === 'merchant_below' && !t.manual) {
      need(catById(body.category_id), 'Dit bakje bestaat niet.');
      if (!(body.below_cents > 0)) fail(400, 'bad_below', 'Kies een bedrag.');
      let r = db.rules.find((x) => x.merchant_key === t.merchant_key);
      if (!r) { r = { id: ++db.seq.rule, merchant_key: t.merchant_key, category_id: null, tag_id: null, created_at: db.today }; db.rules.push(r); }
      r.below_cents = body.below_cents;
      r.below_category_id = body.category_id;
      if (t.category_source === 'user') t.category_source = 'rule';
      updated = applyRule(t.merchant_key, { onlyBelow: true });
    } else if (body.category_id !== undefined && body.category_id !== t.category_id) {
      need(catById(body.category_id), 'Dit bakje bestaat niet.');
      if (scope === 'merchant' && !t.manual) {
        updated = applyCategoryToMerchant(t.merchant_key, body.category_id);
        if (t.category_source === 'user') { t.category_id = body.category_id; }
      } else { t.category_id = body.category_id; t.category_source = 'user'; delete t.own_rule_id; delete t._pre; }
    }
    if (body.tag_ids) {
      setTags(t.id, body.tag_ids);
      if (body.tag_always) {
        const added = body.tag_ids[0] ?? null;
        for (const x of db.transactions) if (x.merchant_key === t.merchant_key && added) { const cur = tagIdsOf(x.id); if (!cur.includes(added)) setTags(x.id, [...cur, added]); }
        const r = db.rules.find((x) => x.merchant_key === t.merchant_key);
        if (r) r.tag_id = added; else db.rules.push({ id: ++db.seq.rule, merchant_key: t.merchant_key, category_id: null, tag_id: added, created_at: db.today });
      }
    }
    if (body.note !== undefined) t.note = body.note || null;
    if (t.manual) {
      for (const k of ['date', 'amount_cents', 'merchant_name', 'account_id']) if (body[k] !== undefined) t[k] = body[k];
      if (body.merchant_name) t.merchant_key = merchantKeyOf(body.merchant_name);
    }
    t.updated_at = db.today;
    return ok({ transaction: serializeTx(t), updated_count: updated });
  }],
  ['POST', /^\/transactions$/, ({ body }) => {
    if (!body.amount_cents || !body.merchant_name || !body.date) fail(400, 'invalid', 'Vul bedrag, wat en datum in.');
    need(accById(body.account_id), 'Deze rekening bestaat niet.');
    const id = ++db.seq.tx;
    const t = {
      id, account_id: body.account_id, date: body.date, value_date: body.date, amount_cents: body.amount_cents,
      balance_after_cents: null, merchant_name: body.merchant_name, merchant_key: merchantKeyOf(body.merchant_name),
      counterparty_name: null, counterparty_iban: null, description: body.merchant_name, raw_description: null,
      method: 'other', city: null, category_id: body.category_id ?? catByKey('unsorted').id,
      category_source: body.category_id ? 'user' : 'none', kind: 'normal', transfer_account_id: null, goal_id: null,
      note: body.note || null, manual: 1, mcc: null, pay_type: null, bank_code: null, wallet: null, bank_category: null,
      mandate_id: null, import_id: null, seq: id,
    };
    db.transactions.push(t);
    if (body.tag_ids) setTags(id, body.tag_ids);
    return ok({ transaction: serializeTx(t), updated_count: 1 }); // backend shape
  }],
  ['DELETE', /^\/transactions\/(\d+)$/, ({ params: [id] }) => {
    const t = need(db.transactions.find((x) => x.id === id));
    if (!t.manual) fail(400, 'not_manual', 'Alleen zelf toegevoegde uitgaven kun je verwijderen.');
    if (t.manual_sub_id) fail(400, 'from_subscription', 'Deze aankoop hoort bij een abonnement. Pas het abonnement aan.');
    db.transactions = db.transactions.filter((x) => x.id !== id);
    db.tx_tags = db.tx_tags.filter(([x]) => x !== id);
    return ok({ ok: true });
  }],
  ['POST', /^\/transactions\/bulk$/, ({ body }) => {
    const ids = new Set(body.ids || []);
    let n = 0;
    const previous = [];
    for (const t of db.transactions) {
      if (!ids.has(t.id)) continue;
      n++;
      if (body.category_id && !(savingsLinked(t) && catById(body.category_id)?.grp !== 'saving')) {
        previous.push({ id: t.id, category_id: t.category_id, category_source: t.category_source ?? null, category_reason: t.category_reason ?? null });
        t.category_id = body.category_id; t.category_source = 'user';
      }
      if (body.add_tag_ids?.length || body.remove_tag_ids?.length) {
        const cur = new Set(tagIdsOf(t.id));
        (body.add_tag_ids || []).forEach((x) => cur.add(x));
        (body.remove_tag_ids || []).forEach((x) => cur.delete(x));
        setTags(t.id, [...cur]);
      }
    }
    touch();
    return ok(body.category_id ? { updated_count: n, previous } : { updated_count: n });
  }],
  ['POST', /^\/transactions\/bulk\/restore$/, ({ body }) => {
    const by = new Map((body.items || []).map((i) => [i.id, i]));
    for (const t of db.transactions) {
      const i = by.get(t.id);
      if (i) { t.category_id = i.category_id; t.category_source = i.category_source; t.category_reason = i.category_reason; }
    }
    touch(); return ok({ updated_count: by.size });
  }],

  /* Sorting */
  ['GET', /^\/review$/, () => ok(reviewQueue())],
  ['POST', /^\/review\/done$/, ({ body }) => {
    const key = String(body.key || '').trim();
    if (!key) return fail(400, 'no_key', 'Geen sleutel.');
    (db.reviewed ||= {})[key] = key.startsWith('own:') ? 'own' : /^(pin)?price:/.test(key) ? 'price' : 'recurring';
    return ok({ ok: true });
  }],
  ['DELETE', /^\/review\/done$/, ({ body }) => { delete (db.reviewed || {})[String(body.key || '').trim()]; return ok({ ok: true }); }],
  ['GET', /^\/sort\/queue$/, () => { const items = sortQueue(); return ok({ items, remaining: items.length }); }],
  ['POST', /^\/sort$/, ({ body }) => {
    need(catById(body.category_id), 'Dit bakje bestaat niet.');
    const n = applyCategoryToMerchant(body.merchant_key, body.category_id);
    touch();
    return ok({ updated_count: n, remaining: sortQueue().length });
  }],

  /* Categories */
  ['POST', /^\/categories$/, ({ body }) => {
    if (!body.name) fail(400, 'invalid', 'Geef het bakje een naam.');
    const id = ++db.seq.category;
    const c = { id, key: `custom-${id}`, name: body.name, emoji: body.emoji || '📦', color: body.color || 'gray', grp: ['fixed', 'daily', 'income', 'saving'].includes(body.grp) ? body.grp : 'daily', sort: id, hidden: 0, builtin: 0, saving_kind: null };
    db.categories.push(c);
    return ok(c, 201);
  }],
  ['PATCH', /^\/categories\/(\d+)$/, ({ params: [id], body }) => {
    const c = need(catById(id));
    for (const k of ['name', 'emoji', 'color', 'hidden', 'sort']) if (body[k] !== undefined) c[k] = body[k];
    if (body.grp && !c.builtin) c.grp = body.grp;
    if (body.saving_kind != null) {
      if (c.grp !== 'saving' || ['sparen', 'beleggen'].includes(c.key)) fail(400, 'not_own_saving', 'Alleen een eigen spaarbakje kan Gespaard of Belegd zijn.');
      c.saving_kind = body.saving_kind;
    }
    touch();
    return ok({ ...c });
  }],
  ['DELETE', /^\/categories\/(\d+)$/, ({ params: [id] }) => {
    const c = need(catById(id));
    if (c.builtin) fail(400, 'builtin', 'Dit bakje kun je alleen verbergen.');
    const u = catByKey('unsorted').id;
    db.transactions.forEach((t) => { if (t.category_id === id) { t.category_id = u; t.category_source = 'none'; } });
    db.categories = db.categories.filter((x) => x.id !== id);
    return ok({ ok: true });
  }],
  ['GET', /^\/categories\/(\d+)\/summary$/, ({ params: [id], query }) => {
    const c = need(catById(id));
    const pid = query.period || currentPeriod();
    const f = flows(pid);
    const series = [];
    for (let i = 11; i >= 0; i--) { const p = shiftPeriod(pid, -i); series.push({ period: p, cents: catValue(flows(p), id) }); }
    const { from, to } = periodBounds(pid);
    const txs = db.transactions.filter((t) => t.category_id === id && t.date >= from && t.date <= to && isCashflow(t)
        && !isSpread(t) && !possessionLinks().has(t.id))
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
    const parts = periodParts(pid).filter((p) => p.category_id === id);
    const m = new Map();
    for (const t of txs) {
      const e = m.get(t.merchant_key) || { merchant_key: t.merchant_key, merchant_name: t.merchant_name, cents: 0, count: 0 };
      e.cents -= t.amount_cents; e.count++;
      m.set(t.merchant_key, e);
    }
    const income = c.grp === 'income';
    return ok({
      spent_cents: catValue(f, id),
      avg_cents: categoryAvg(id, pid), count: txs.length + parts.length, parts, repaid_cents: f.repaidCats.get(id) || 0,
      series,
      merchants: [...m.values()].map((x) => (income ? { ...x, cents: -x.cents } : x)).sort((a, b) => b.cents - a.cents).slice(0, 8),
      transactions: txs.map(serializeTx),
    });
  }],

  /* Tags */
  ['POST', /^\/tags$/, ({ body }) => {
    if (!body.name) fail(400, 'invalid', 'Geef de tag een naam.');
    if (db.tags.some((t) => t.name.toLowerCase() === body.name.toLowerCase())) fail(409, 'exists', 'Deze tag bestaat al.');
    const t = { id: ++db.seq.tag, name: body.name, emoji: body.emoji || null, color: body.color || 'blue', archived: 0, created_at: db.today };
    db.tags.push(t);
    return ok(t, 201);
  }],
  ['PATCH', /^\/tags\/(\d+)$/, ({ params: [id], body }) => {
    const t = need(db.tags.find((x) => x.id === id));
    for (const k of ['name', 'emoji', 'color', 'archived']) if (body[k] !== undefined) t[k] = body[k];
    return ok({ ...t });
  }],
  ['DELETE', /^\/tags\/(\d+)$/, ({ params: [id] }) => {
    need(db.tags.find((x) => x.id === id));
    db.tags = db.tags.filter((x) => x.id !== id);
    db.tx_tags = db.tx_tags.filter(([, g]) => g !== id);
    return ok({ ok: true });
  }],
  ['GET', /^\/tags\/(\d+)\/summary$/, ({ params: [id] }) => {
    need(db.tags.find((x) => x.id === id));
    const ids = new Set(db.tx_tags.filter(([, g]) => g === id).map(([t]) => t));
    const txs = db.transactions.filter((t) => ids.has(t.id) && !accById(t.account_id)?.hidden).sort((a, b) => (a.date < b.date ? 1 : -1));
    const byCat = new Map();
    const byMonth = new Map();
    for (const t of txs) {
      if (t.amount_cents < 0) {
        byCat.set(t.category_id, (byCat.get(t.category_id) || 0) - t.amount_cents);
        const pm = periodOf(t.book_date ?? t.date);     // the period the ledger counts it in
        byMonth.set(pm, (byMonth.get(pm) || 0) - t.amount_cents);
      }
    }
    return ok({
      total_out_cents: txs.reduce((s, t) => s + Math.min(0, t.amount_cents), 0),
      total_in_cents: txs.reduce((s, t) => s + Math.max(0, t.amount_cents), 0),
      count: txs.length, first_date: txs.at(-1)?.date || null, last_date: txs[0]?.date || null,
      by_category: [...byCat.entries()].map(([category_id, cents]) => ({ category_id, cents })).sort((a, b) => b.cents - a.cents),
      by_month: [...byMonth.entries()].map(([month, cents]) => ({ month, cents })).sort((a, b) => (a.month < b.month ? -1 : 1)),
      transactions: txs.map(serializeTx),
    });
  }],

  /* Rules */
  ['GET', /^\/rules$/, () => ok(db.rules.map((r) => {
    const txs = db.transactions.filter((t) => t.merchant_key === r.merchant_key);
    return { id: r.id, merchant_key: r.merchant_key, merchant_name: txs[0]?.merchant_name || r.merchant_key, category_id: r.category_id, tag_id: r.tag_id, below_cents: r.below_cents ?? null, below_category_id: r.below_category_id ?? null, count: txs.length };
  }))],
  ['PATCH', /^\/rules\/(\d+)$/, ({ params: [id], body }) => {
    const r = need(db.rules.find((x) => x.id === id));
    for (const k of ['category_id', 'below_cents', 'below_category_id']) if (body[k] !== undefined) r[k] = body[k];
    if (r.below_cents == null || r.below_category_id == null) {
      // Threshold removed: the small payments follow the main bakje again.
      r.below_cents = null; r.below_category_id = null;
    }
    applyRule(r.merchant_key);
    return ok({ id: r.id, merchant_key: r.merchant_key, category_id: r.category_id, tag_id: r.tag_id, below_cents: r.below_cents, below_category_id: r.below_category_id });
  }],
  ['GET', /^\/own-rules$/, () => ok(ownRulesSorted().map(ownSerialize))],
  ['POST', /^\/own-rules\/preview$/, ({ body, query }) => ok(ownPreview(ownFields(body), body.retro !== false, !!query.all))],
  ['POST', /^\/own-rules$/, ({ body }) => {
    if (body.category_id == null) fail(400, 'category_required', 'Kies een bakje.');
    const f = ownFields(body);
    const old = (db.ownRules ||= []).find((x) => x.match_kind === f.match_kind && x.pattern === f.pattern);
    if (old) ownDelete(old);
    db.seq.ownRule = (db.seq.ownRule || 0) + 1;
    const r = { id: db.seq.ownRule, ...f, since_date: body.retro === false ? db.today : null, created_at: db.today };
    db.ownRules.push(r);
    applyOwnRules();
    ownTag(r);
    return ok(ownSerialize(r));
  }],
  ['PATCH', /^\/own-rules\/(\d+)$/, ({ params: [id], body }) => {
    const r = need((db.ownRules || []).find((x) => x.id === id), 'Deze regel bestaat niet (meer).');
    if ('category_id' in body && body.category_id == null) fail(400, 'category_required', 'Kies een bakje.');
    for (const k of ['category_id', 'below_cents', 'below_category_id', 'tag_id']) if (k in body) r[k] = body[k];
    if (r.below_cents == null || r.below_category_id == null) { r.below_cents = null; r.below_category_id = null; }
    applyOwnRules();
    ownTag(r);
    return ok(ownSerialize(r));
  }],
  ['DELETE', /^\/own-rules\/(\d+)$/, ({ params: [id] }) => { ownDelete(need((db.ownRules || []).find((x) => x.id === id), 'Deze regel bestaat niet (meer).')); return ok({ ok: true }); }],
  ['DELETE', /^\/rules\/(\d+)$/, ({ params: [id] }) => { need(db.rules.find((r) => r.id === id)); db.rules = db.rules.filter((r) => r.id !== id); return ok({ ok: true }); }],

  /* Overview and trends */
  ['GET', /^\/overview$/, ({ query }) => {
    if (/^\d{4}$/.test(query.period || '')) {
      const y = yearOverview(Number(query.period));
      return y ? ok(y) : fail(400, 'future_year', 'Dat jaar is nog niet begonnen.');
    }
    return ok(overview(query.period || currentPeriod()));
  }],
  ['GET', /^\/trends$/, ({ query }) => ok(trends(Number(query.periods) || 12))],
  ['GET', /^\/calendar$/, ({ query }) => ok(calendar(query.period || currentPeriod()))],
  ['GET', /^\/recap\/index$/, () => ok(recapIndex())],
  ['GET', /^\/checks$/, () => ok(checksData())],
  ['GET', /^\/besparen$/, () => ok(besparenData())],
  ['GET', /^\/creditcard\/template$/, () => fail(400, 'mock', 'Het invulbestand downloaden kan alleen in de echte app.')],
  ['GET', /^\/recap$/, ({ query }) => ok(query.year ? recap({ year: Number(query.year) }) : recap({ period: query.period || currentPeriod() }))],

  /* Recurring */
  ['GET', /^\/recurring$/, () => {
    const items = recurringItems();
    const active = items.filter((i) => i.status !== 'ended');
    const out = active.filter((i) => i.direction === 'out' && !i.own_account && catById(i.category_id)?.grp === 'fixed'); // backend: fixed bakjes only
    const monthly_out_cents = out.reduce((s, i) => s - i.per_month_cents, 0);
    const manual = privateSubItems();      // card subscriptions are recurring items like any other
    const subs = subscriptionItems(items);
    const subscriptions = { per_month_cents: subs.reduce((s, i) => s - i.per_month_cents, 0), per_year_cents: subs.reduce((s, i) => s + i.per_year_cents, 0), count: subs.length,
      private_per_month_cents: subs.filter((i) => i.manual && !i.via_card).reduce((s, i) => s - i.per_month_cents, 0) };
    const inc = incomeAvg();
    const withSplit = items.map((i) => (isExtraIncome(i) ? { ...i, extra_income: true } : i)).map((i) => (i.direction === 'out' && allSplits().has(i.merchant_key) ? { ...i, repaid_per_month_cents: Math.round(Math.abs(i.per_month_cents) * allSplits().get(i.merchant_key)) } : i));
    // "waarvan aflossing": the same split as on each item (services/recurring.py recurring_json)
    const repaid = withSplit.filter((i) => i.status !== 'ended' && catById(i.category_id)?.grp === 'fixed').reduce((s, i) => s + (i.repaid_per_month_cents || 0), 0);
    return ok({ income_cents: inc ? inc.income_cents : null, repaid_cents: repaid,
      share_of_income: fixedShare(monthly_out_cents),   // services/health.py fixed_share
      monthly_out_cents, monthly_in_cents: active.filter((i) => i.direction === 'in' && !i.own_account && !isExtraIncome(i) && catById(i.category_id)?.grp === 'income').reduce((s, i) => s + i.per_month_cents, 0), yearly_out_cents: monthly_out_cents * 12, subscriptions,
      items: withSplit.concat(manual) });
  }],
  ['POST', /^\/recurring\/pins\/preview$/, ({ body }) => {
    const t = db.transactions.find((x) => x.id === Number(body.transaction_id)); if (!t || !t.merchant_key) return fail(422, 'not_recurring', 'Deze betaling kan geen abonnement zijn.');
    const rule = { ...pinFields(t), name: t.merchant_name };
    const txs = db.transactions.filter((x) => pinMatch(rule, x)).sort((a, b) => (a.date < b.date ? 1 : -1));
    return ok({ rule, count: txs.length, transactions: txs.map((x) => ({ id: x.id, date: x.date, amount_cents: x.amount_cents, description: x.description, merchant_name: x.merchant_name })) });
  }],
  ['POST', /^\/recurring\/pins$/, ({ body }) => {
    const t = db.transactions.find((x) => x.id === Number(body.transaction_id)); if (!t || !t.merchant_key) return fail(422, 'not_recurring', 'Deze betaling kan geen abonnement zijn.');
    const f = pinFields(t);
    if ((db.recurring_pins || []).some((p) => p.merchant_key === f.merchant_key && p.iban === f.iban && p.amount_cents === f.amount_cents && p.desc_key === f.desc_key)) return fail(409, 'exists', 'Deze betaling is al als abonnement gemarkeerd.');
    const id = (db.recurring_pins || []).reduce((m, x) => Math.max(m, x.id), 0) + 1;
    (db.recurring_pins ||= []).push({ id, ...f, name: t.merchant_name, earlier: [] }); touch();
    return ok({ ok: true, id, key: `pin:${id}` });
  }],
  ['POST', /^\/recurring\/pins\/(\d+)\/amount$/, ({ params: [id], body }) => {
    const p = (db.recurring_pins || []).find((x) => x.id === Number(id)); if (!p) return fail(404, 'not_found', 'Deze markering bestaat niet (meer).');
    p.earlier = [...(p.earlier || []), p.amount_cents];
    if (body.undo) p.earlier = p.earlier.filter((x) => x !== body.amount_cents && x !== p.amount_cents);  // Herstel: asked again
    p.amount_cents = body.amount_cents; touch(); return ok({ ok: true });
  }],
  ['DELETE', /^\/recurring\/pins\/(\d+)$/, ({ params: [id] }) => {
    const n = (db.recurring_pins || []).length; db.recurring_pins = (db.recurring_pins || []).filter((x) => x.id !== Number(id)); touch();
    return db.recurring_pins.length < n ? ok({ ok: true }) : fail(404, 'not_found', 'Deze markering bestaat niet (meer).');
  }],
  ['GET', /^\/subscriptions$/, () => ok(subscriptionsData())],
  ['GET', /^\/checklist$/, () => ok(checklistData())],
  ['POST', /^\/checklist\/([\w-]+)\/links$/, ({ params: [key], body }) => {
    // the counterparty of a payment or a fixed cost belongs to this post (checklist.link, 1.28)
    let t = null;
    if (body.transaction_id != null) t = db.transactions.find((x) => x.id === Number(body.transaction_id));
    else if (body.recurring_key) {
      const it = recurringItems().concat(privateSubItems()).find((i) => i.key === body.recurring_key);
      if (it) { const last = (recTx.get(it.key) || []).at(-1); t = last || { merchant_key: it.merchant_key, merchant_name: it.name, counterparty_iban: it.iban }; }
    }
    if (!CHECKLIST.some((e) => e.key === key) || !t || !(t.merchant_key || t.counterparty_iban)) return fail(404, 'not_found', 'Deze post of betaling bestaat niet.');
    const mk = t.merchant_key || null, iban = (t.counterparty_iban || '').replace(/ /g, '').toUpperCase() || null;
    db.checklist_links = (db.checklist_links || []).filter((lk) => !(mk && lk.merchant_key === mk) && !(iban && lk.iban === iban));
    const id = Math.max(0, ...db.checklist_links.map((lk) => lk.id)) + 1;
    db.checklist_links.push({ id, key, merchant_key: mk, iban, name: t.merchant_name || mk });
    touch(); return ok({ id, key });
  }],
  ['PUT', /^\/checklist\/parties\/([\w-]+)$/, ({ params: [p], body }) => {
    // what a multi-post party is paid for (checklist.set_party, 1.30)
    if (!CL_PARTIES[p] || !(body.choice === 'both' || CL_PARTIES[p][1].includes(body.choice))) return fail(404, 'not_found', 'Deze partij of post bestaat niet.');
    db.checklist_parties = { ...(db.checklist_parties || {}), [p]: body.choice };
    touch(); return ok({ ok: true });
  }],
  ['DELETE', /^\/checklist\/parties\/([\w-]+)$/, ({ params: [p] }) => {
    if (!CL_PARTIES[p]) return fail(404, 'not_found', 'Deze partij bestaat niet.');
    const { [p]: _gone, ...rest } = db.checklist_parties || {};
    db.checklist_parties = rest;
    touch(); return ok({ ok: true });
  }],
  ['DELETE', /^\/checklist\/links\/(\d+)$/, ({ params: [id] }) => {
    const n = (db.checklist_links || []).length;
    db.checklist_links = (db.checklist_links || []).filter((lk) => lk.id !== Number(id));
    if (db.checklist_links.length === n) return fail(404, 'not_found', 'Deze koppeling bestaat niet.');
    touch(); return ok({ ok: true });
  }],
  ['PUT', /^\/checklist\/([\w-]+)\/absent$/, ({ params: [key] }) => {
    if (!CHECKLIST.some((e) => e.key === key)) return fail(404, 'not_found', 'Deze post bestaat niet.');
    db.checklist_absent = [...new Set([...(db.checklist_absent || []), key])]; return ok({ ok: true });
  }],
  ['DELETE', /^\/checklist\/([\w-]+)\/absent$/, ({ params: [key] }) => {
    if (!CHECKLIST.some((e) => e.key === key)) return fail(404, 'not_found', 'Deze post bestaat niet.');
    db.checklist_absent = (db.checklist_absent || []).filter((k) => k !== key); return ok({ ok: true });
  }],
  ['POST', /^\/subscriptions$/, ({ body }) => {
    if (!String(body.name || '').trim() || !(body.amount_cents > 0)) return fail(422, 'invalid', 'Vul een naam en bedrag in.');
    if (body.card_account_id != null && accById(body.card_account_id)?.type !== 'credit') return fail(422, 'invalid', 'Kies een creditcard.');
    const r = { id: (db.manual_subs || []).reduce((m, x) => Math.max(m, x.id), 0) + 1, name: body.name.trim(), amount_cents: body.amount_cents, frequency: body.frequency,
      start_date: body.start_date, end_date: body.end_date || null, category_id: body.category_id ?? null, paid_from: body.paid_from || null,
      card_account_id: body.card_account_id ?? null };
    r.prices = [{ from_date: r.start_date, amount_cents: r.amount_cents }];
    (db.manual_subs ||= []).push(r); materializeSubs(); return ok(manualSubItem(r));
  }],
  ['PATCH', /^\/subscriptions\/(\d+)$/, ({ params: [id], body }) => {
    const r = (db.manual_subs || []).find((x) => x.id === Number(id)); if (!r) return fail(404, 'not_found', 'Dit abonnement bestaat niet (meer).');
    if (body.card_account_id != null && accById(body.card_account_id)?.type !== 'credit') return fail(422, 'invalid', 'Kies een creditcard.');
    for (const k of ['name', 'frequency', 'start_date', 'end_date', 'category_id', 'paid_from', 'card_account_id']) if (k in body && !(k === 'start_date' && body[k] == null)) r[k] = body[k];
    if (body.start_date) {        // the price that applied on the new start begins there (api/manual_subs.py)
      const ps = subPrices(r); const first = ps.filter((p) => p.from_date <= r.start_date).at(-1) || ps[0];
      r.prices = [{ ...first, from_date: r.start_date }, ...ps.filter((p) => p.from_date > r.start_date)];
    }
    if (body.amount_cents != null && body.amount_cents !== r.amount_cents) subSetPrice(r, body.amount_cents, body.price_from || null);
    materializeSubs(); return ok(manualSubItem(r));
  }],
  ['DELETE', /^\/subscriptions\/(\d+)$/, ({ params: [id] }) => {
    const n = (db.manual_subs || []).length; db.manual_subs = (db.manual_subs || []).filter((x) => x.id !== Number(id));
    db.transactions = db.transactions.filter((t) => t.manual_sub_id !== Number(id));
    return db.manual_subs.length < n ? ok({ ok: true }) : fail(404, 'not_found', 'Dit abonnement bestaat niet (meer).');
  }],
  ['DELETE', /^\/recurring\/ignore$/, ({ body }) => { db.recurring_ignored = db.recurring_ignored.filter((k) => k !== String(body.key || '').trim()); return ok({ ok: true }); }],
  ['GET', /^\/assumptions$/, () => ok(assumptionsList())],
  ['POST', /^\/insights\/dismiss$/, ({ body }) => {
    const ids = (db.settings._dismissed_insights || []).filter((x) => x !== body.id);
    ids.push(body.id);
    db.settings._dismissed_insights = ids.slice(-500);
    return ok({ ok: true });
  }],
  ['POST', /^\/insights\/mute$/, ({ body }) => {
    if (!INSIGHT_KINDS[body.kind]) fail(400, 'unknown_kind', 'Dit soort melding bestaat niet.');
    const set = new Set(db.settings.muted_insight_kinds || []);
    if (body.muted) set.add(body.kind); else set.delete(body.kind);
    db.settings.muted_insight_kinds = [...set];
    return ok({ ok: true, muted_insight_kinds: db.settings.muted_insight_kinds });
  }],
  ['POST', /^\/recurring\/ignore$/, ({ body }) => { if (!db.recurring_ignored.includes(body.key)) db.recurring_ignored.push(body.key); return ok({ ok: true }); }],

  /* Goals */
  ['GET', /^\/goals$/, () => ok(goalsData())],
  ['POST', /^\/goals$/, ({ body }) => {
    goalCategoryFree(body.category_id ?? null, null);
    const defaultKind = body.target_date ? 'goal' : /buffer/i.test(body.name || '') ? 'buffer' : body.repeat === 'yearly' ? 'season' : 'goal';
    const kind = body.kind || defaultKind;
    if (!body.name || (kind === 'goal' && !body.target_cents)) fail(400, 'no_target', 'Vul een doelbedrag in.');
    const g = { id: ++db.seq.goal, name: body.name, emoji: body.emoji || '🎯', color: body.color || 'teal', target_cents: body.target_cents ?? null, target_date: body.target_date || null,
      repeat: kind === 'season' && body.target_date ? 'yearly' : body.repeat || 'none', archived: 0, sort: db.seq.goal, created_at: db.today,
      kind, category_id: body.category_id ?? null, account_id: body.account_id ?? null, monthly_cents: body.monthly_cents ?? null, start_date: body.start_date || db.today, real_cents: null, real_date: null };
    db.goals.push(g);
    touch();
    return ok(goalsData().goals.find((x) => x.id === g.id), 201);
  }],
  ['PUT', /^\/goals\/balances$/, ({ body }) => {
    const day = body.date || db.today;
    for (const b of body.balances || []) {
      const g = need(db.goals.find((x) => x.id === b.goal_id));
      g.real_cents = b.real_cents ?? null;
      g.real_date = b.real_cents != null ? day : null;
    }
    touch();
    return ok(goalsData());
  }],
  ['PATCH', /^\/goals\/(\d+)$/, ({ params: [id], body }) => {
    const g = need(db.goals.find((x) => x.id === id));
    if (body.category_id !== undefined && body.category_id !== g.category_id) goalCategoryFree(body.category_id, id);
    else if (body.archived === false || body.archived === 0) goalCategoryFree(g.category_id, id);
    for (const k of ['name', 'emoji', 'color', 'target_cents', 'target_date', 'repeat', 'archived', 'sort', 'kind', 'category_id', 'account_id', 'monthly_cents', 'start_date']) if (body[k] !== undefined) g[k] = body[k];
    if (g.kind === 'goal' && !g.target_cents) fail(400, 'no_target', 'Vul een doelbedrag in.');
    if (g.kind === 'season' && g.target_date) g.repeat = 'yearly';
    touch();
    const d = goalsData(); return ok([...d.goals, ...d.archived_goals].find((x) => x.id === id) || { ...g });
  }],
  ['DELETE', /^\/goals\/(\d+)$/, ({ params: [id] }) => {
    need(db.goals.find((x) => x.id === id));
    db.goals = db.goals.filter((g) => g.id !== id);
    db.goal_entries = db.goal_entries.filter((e) => e.goal_id !== id);
    db.transactions.forEach((t) => { if (t.goal_id === id) t.goal_id = null; });
    return ok({ ok: true });
  }],
  ['POST', /^\/goals\/(\d+)\/entries$/, ({ params: [id], body }) => {
    need(db.goals.find((x) => x.id === id));
    if (!body.amount_cents) fail(400, 'no_amount', 'Vul een bedrag in.');
    const e = { id: ++db.seq.entry, goal_id: id, date: body.date || db.today, amount_cents: body.amount_cents, kind: 'manual', note: body.note || null, transaction_id: null };
    db.goal_entries.push(e);
    touch();
    return ok({ entry: e, goal: goalOut(id) }, 201);
  }],
  ['POST', /^\/goals\/(\d+)\/saldo$/, ({ params: [id], body }) => {
    need(db.goals.find((x) => x.id === id));
    const saldo = db.goal_entries.filter((e) => e.goal_id === id).reduce((s, e) => s + e.amount_cents, 0);
    if (body.saldo_cents === saldo) return ok({ entry: null, goal: goalOut(id) });
    const e = { id: ++db.seq.entry, goal_id: id, date: db.today, amount_cents: body.saldo_cents - saldo, kind: 'adjust', note: null, transaction_id: null };
    db.goal_entries.push(e);
    touch();
    return ok({ entry: e, goal: goalOut(id) });
  }],
  ['DELETE', /^\/goal-entries\/(\d+)$/, ({ params: [id] }) => {
    const e = need(db.goal_entries.find((x) => x.id === id));
    if (e.transaction_id) { const t = db.transactions.find((x) => x.id === e.transaction_id); if (t) t.goal_id = null; }
    db.goal_entries = db.goal_entries.filter((x) => x.id !== id);
    return ok({ ok: true });
  }],

  /* Accounts */
  ['GET', /^\/networth$/, () => ok(networth())],
  ['GET', /^\/networth\/accounts\/(\d+)\/history$/, ({ params: [id], query }) => ok(accountHistory(id, histRange(query)))],
  ['GET', /^\/networth\/investments\/history$/, ({ query }) => ok(investmentsHistory(histRange(query)))],
  ['GET', /^\/networth\/securities\/([A-Za-z0-9]+)\/history$/, ({ params: [isin], query }) => ok(securityHistory(String(isin).toUpperCase(), histRange(query)))],
  ['GET', /^\/networth\/home\/history$/, ({ query }) => ok(homeHistory(histRange(query)))],
  ['GET', /^\/networth\/assets\/(\d+)\/history$/, ({ params: [id], query }) => ok(assetHistory(id, histRange(query)))],
  ['GET', /^\/assets$/, () => ok(assetsOut())],
  ['POST', /^\/assets$/, ({ body }) => {
    if (!['pension', 'debt', 'other', 'possession'].includes(body.kind)) fail(422, 'invalid', 'Onbekende soort.');
    const name = String(body.name || '').trim();
    if (!name) fail(422, 'invalid', 'Geef een naam.');
    if (body.kind === 'possession') {
      const tx = body.tx_id ? need(db.transactions.find((t) => t.id === body.tx_id && t.amount_cents < 0), 'Kies de betaling waarmee je het kocht.') : null;
      const price = body.price_cents || (tx ? -tx.amount_cents : null);
      const start = body.start_date || tx?.date;
      if (!price || !start) fail(422, 'invalid', 'Vul de aankoopprijs en de datum in.');
      if ((body.residual_cents || 0) > price) fail(422, 'residual_too_high', 'De verwachte verkoopprijs is hoger dan de aankoopprijs.');
      const txCat = tx && catById(tx.category_id);
      const emoji = [['motor', '🏍️'], ['camper', '🚐'], ['caravan', '🚐'], ['boot', '⛵'], ['fiets', '🚲']].find(([w]) => name.toLowerCase().includes(w))?.[1] || '🚗';
      db.seq.asset = (db.seq.asset || 0) + 1;
      db.assets.push({ id: db.seq.asset, kind: 'possession', name, include: true, merchant_key: null, debt_kind: null, tx_id: tx?.id || null,
        price_cents: price, start_date: start, life_months: body.life_months || 96, residual_cents: body.residual_cents || 0, curve: body.curve === 'front' ? 'front' : null,
        category_id: body.category_id ?? (txCat && ['fixed', 'daily'].includes(txCat.grp) && txCat.key !== 'unsorted' ? txCat.id : catByKey('vervoer')?.id),
        emoji, sale_tx_id: null, sale_date: null, sale_cents: null });
      if (tx) tx.spread_months = null;
      touch();
      return ok({ ...assetsOut(), id: db.seq.asset });
    }
    let key = null;
    if (body.kind === 'debt') {
      if ('merchant_key' in body) { key = body.merchant_key || null; if (key) checkAssetMerchant(key, 0); }
      else if (body.debt_kind === 'studieschuld') {
        const duo = assetCandidates().find((c) => c.likely);
        if (duo) { try { checkAssetMerchant(duo.merchant_key, 0); key = duo.merchant_key; } catch { key = null; } }
      }
    }
    db.seq.asset = (db.seq.asset || 0) + 1;
    db.assets.push({ id: db.seq.asset, kind: body.kind, name, debt_kind: body.kind === 'debt' ? (body.debt_kind || 'overig') : null,
      include: body.include ?? ASSET_INCLUDE[body.kind], merchant_key: key });
    touch();
    return ok({ ...assetsOut(), id: db.seq.asset });
  }],
  ['PATCH', /^\/assets\/(\d+)$/, ({ params: [id], body }) => {
    const a = need(db.assets.find((x) => x.id === id), 'Dit onderdeel bestaat niet (meer).');
    if (body.name) a.name = String(body.name).trim();
    if (body.include != null) a.include = !!body.include;
    if (a.kind === 'possession') {
      for (const f of ['price_cents', 'life_months', 'residual_cents', 'category_id', 'emoji', 'start_date']) if (body[f] != null) a[f] = body[f];
      if (body.curve) a.curve = body.curve === 'front' ? 'front' : null;
      if ((a.residual_cents || 0) > a.price_cents) fail(422, 'residual_too_high', 'De verwachte verkoopprijs is hoger dan de aankoopprijs.');
      if ('sale_tx_id' in body || 'sale_date' in body) {
        if (body.sale_tx_id) { a.sale_tx_id = body.sale_tx_id; a.sale_date = null; a.sale_cents = null; }
        else if (body.sale_date && body.sale_cents != null) { a.sale_tx_id = null; a.sale_date = body.sale_date; a.sale_cents = body.sale_cents; }
        else { a.sale_tx_id = null; a.sale_date = null; a.sale_cents = null; }
      }
    }
    if (a.kind === 'debt') {
      if (body.debt_kind) a.debt_kind = body.debt_kind;
      if ('merchant_key' in body) { if (body.merchant_key) checkAssetMerchant(body.merchant_key, id); a.merchant_key = body.merchant_key || null; }
    }
    touch();
    return ok(assetsOut());
  }],
  // a possession bought in parts (api/assets.py add_payment / remove_payment)
  ['POST', /^\/assets\/(\d+)\/payments$/, ({ params: [id], body }) => {
    const a = need(db.assets.find((x) => x.id === id && x.kind === 'possession'), 'Deze bezitting bestaat niet (meer).');
    const tx = need(db.transactions.find((t) => t.id === body.tx_id && t.amount_cents < 0), 'Kies de betaling waarmee je het kocht.');
    const owner = assetOwnerOf(tx.id);
    if (owner === id) return ok(assetsOut());
    if (owner != null) fail(409, 'tx_linked', 'Deze betaling hoort al bij een andere bezitting.');
    const paid = paidFor(a);
    if (!a.tx_id && !paid) a.tx_id = tx.id; else a.extra_tx_ids = [...(a.extra_tx_ids || []), tx.id];
    if (paid && a.price_cents === paid) a.price_cents = paid - tx.amount_cents;
    tx.spread_months = null;
    touch();
    return ok(assetsOut());
  }],
  ['DELETE', /^\/assets\/(\d+)\/payments\/(\d+)$/, ({ params: [id, txId] }) => {
    const a = need(db.assets.find((x) => x.id === id && x.kind === 'possession'), 'Deze bezitting bestaat niet (meer).');
    const ids = purchasePayments(a);
    if (!ids.includes(txId)) fail(404, 'not_found', 'Deze betaling hoort niet bij deze bezitting.');
    const paid = paidFor(a);
    const amount = -(db.transactions.find((t) => t.id === txId)?.amount_cents || 0);
    if (a.tx_id === txId) {
      const rest = ids.filter((t) => t !== txId);
      a.tx_id = rest[0] ?? null;
      a.extra_tx_ids = rest.slice(1);
    } else a.extra_tx_ids = (a.extra_tx_ids || []).filter((t) => t !== txId);
    const price = paid - amount;
    if (ids.length > 1 && a.price_cents === paid && price >= (a.residual_cents || 0) && price > 0) a.price_cents = price;
    touch();
    return ok(assetsOut());
  }],
  ['DELETE', /^\/assets\/(\d+)$/, ({ params: [id] }) => {
    need(db.assets.find((x) => x.id === id), 'Dit onderdeel bestaat niet (meer).');
    db.assets = db.assets.filter((x) => x.id !== id); db.asset_entries = db.asset_entries.filter((e) => e.asset_id !== id);
    touch();
    return ok(assetsOut());
  }],
  ['POST', /^\/assets\/(\d+)\/entries$/, ({ params: [id], body }) => {
    const a = need(db.assets.find((x) => x.id === id), 'Dit onderdeel bestaat niet (meer).');
    if (body.date > db.today) fail(422, 'future_date', 'Deze datum ligt in de toekomst.');
    db.seq.assetEntry = (db.seq.assetEntry || 0) + 1;
    const debt = a.kind === 'debt';
    db.asset_entries.push({ id: db.seq.assetEntry, asset_id: id, date: body.date || db.today, value_cents: body.value_cents || 0,
      interest_cents: debt ? body.interest_cents ?? null : null, repaid_cents: debt ? body.repaid_cents ?? null : null, note: (body.note || '').trim() || null });
    touch();
    return ok(assetsOut());
  }],
  ['DELETE', /^\/assets\/(\d+)\/entries\/(\d+)$/, ({ params: [id, eid] }) => {
    need(db.asset_entries.find((e) => e.id === eid && e.asset_id === id), 'Deze waarde bestaat niet (meer).');
    db.asset_entries = db.asset_entries.filter((e) => e.id !== eid);
    touch();
    return ok(assetsOut());
  }],
  ['GET', /^\/mortgage$/, () => ok(mortgageOut())],
  ['POST', /^\/mortgage$/, ({ body }) => {
    if (db.mortgage_parts.length) fail(409, 'exists', 'Er is al een hypotheek.');
    db.seq.part = db.seq.part || 0;
    db.mortgage_parts = (body.parts || []).map((x, i) => ({ id: ++db.seq.part, name: String(x.name || '').trim() || `Deel ${i + 1}`, sort: i }));
    return ok(mortgageOut());
  }],
  ['PATCH', /^\/mortgage$/, ({ body }) => {
    if (body.include_in_networth != null) db.settings.mortgage_include_home = !!body.include_in_networth;
    for (const k of ['scenario_rate', 'tax_rate', 'free_repay_pct']) {
      if (!(k in body)) continue;
      const key = `mortgage_${k}`;
      if (body[k] == null) delete db.settings[key]; else db.settings[key] = Number(body[k]);
    }
    if ('merchant_key' in body) {
      if (body.merchant_key === null) delete db.settings.mortgage_merchant_key;
      else {
        if (body.merchant_key && db.assets.some((a) => a.merchant_key === body.merchant_key)) fail(409, 'merchant_linked', 'Deze betaling hoort al bij een andere lening.');
        db.settings.mortgage_merchant_key = body.merchant_key;
      }
    }
    return ok(mortgageOut());
  }],
  ['DELETE', /^\/mortgage$/, () => {
    db.mortgage_parts = []; db.mortgage_years = []; db.home_values = [];
    for (const k of ['merchant_key', 'include_home', 'scenario_rate', 'tax_rate', 'free_repay_pct']) delete db.settings[`mortgage_${k}`];
    return ok({ ok: true });
  }],
  ['PATCH', /^\/mortgage\/parts\/(\d+)$/, ({ params: [id], body }) => {
    const p = need(db.mortgage_parts.find((x) => x.id === id), 'Dit leningdeel bestaat niet (meer).');
    const next = { ...p };
    if (body.name) next.name = String(body.name).trim();
    if (body.kind) next.kind = body.kind;
    for (const k of ['rate', 'amount_cents', 'fixed_until', 'start_date', 'end_date', 'deductible']) if (k in body) next[k] = body[k] ?? null;
    if (next.rate != null && !(next.rate >= 0 && next.rate <= 20)) fail(422, 'invalid', 'Deze rente klopt niet.');
    if (next.start_date && next.end_date && next.end_date <= next.start_date) fail(422, 'invalid', 'De einddatum moet na de ingangsdatum liggen.');
    Object.assign(p, next);
    return ok(mortgageOut());
  }],
  ['GET', /^\/mortgage\/plan$/, ({ query }) => ok(mortgagePlan({
    today: db.today, parts: db.mortgage_parts, statements: db.mortgage_years, homes: db.home_values,
    partDebt, homeAt, original: partOriginal, settings: db.settings,
    paidCents: (() => { const k = mortgageLinked().key; const t = k && db.transactions.filter((x) => x.merchant_key === k && x.amount_cents < 0).sort((a, b) => (a.date < b.date ? 1 : -1))[0]; return t ? -t.amount_cents : null; })(),
  }, { cents: query.extra_cents != null ? Number(query.extra_cents) : null, part: query.extra_part != null ? Number(query.extra_part) : null }))],
  ['PUT', /^\/mortgage\/years\/(\d+)$/, ({ params: [year], body }) => {
    if (year >= Number(db.today.slice(0, 4))) fail(422, 'year_not_finished', `De jaaropgave over ${year} komt pas na afloop van dat jaar.`);
    const ids = (body.parts || []).map((x) => x.part_id);
    if (new Set(ids).size !== ids.length) fail(422, 'duplicate_part', 'Elk leningdeel mag maar één keer in de jaaropgave.');
    db.mortgage_years = db.mortgage_years.filter((e) => e.year !== year);
    for (const x of body.parts || []) db.mortgage_years.push({ part_id: x.part_id, year, debt_end_cents: x.debt_end_cents || 0, interest_cents: x.interest_cents || 0, repaid_cents: x.repaid_cents || 0, extra_repaid_cents: x.extra_repaid_cents || null, principal_cents: x.principal_cents ?? null });
    return ok(mortgageOut());
  }],
  ['DELETE', /^\/mortgage\/years\/(\d+)$/, ({ params: [year] }) => { db.mortgage_years = db.mortgage_years.filter((e) => e.year !== year); return ok(mortgageOut()); }],
  ['POST', /^\/mortgage\/home-values$/, ({ body }) => { db.seq.home = (db.seq.home || 0) + 1; db.home_values.push({ id: db.seq.home, date: body.date, value_cents: body.value_cents, kind: body.kind ?? null }); return ok(mortgageOut()); }],
  ['DELETE', /^\/mortgage\/home-values\/(\d+)$/, ({ params: [id] }) => { db.home_values = db.home_values.filter((h) => h.id !== id); return ok(mortgageOut()); }],
  ['GET', /^\/accounts\/(\d+)\/holdings$/, ({ params: [id] }) => {
    const a = need(db.accounts.find((x) => x.id === id));
    if (a.type !== 'investment') fail(422, 'not_investment', 'Dit is geen beleggingsrekening.');
    return ok({ ...holdingsOut(id), chart: holdingsChart(id), prices: priceStatus() });
  }],
  ['POST', /^\/accounts\/(\d+)\/trades$/, ({ params: [id], body }) => {
    need(db.accounts.find((x) => x.id === id && x.type === 'investment'));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date || '')) fail(422, 'bad_date', 'Geef een datum.');
    const isin = String(body.isin || '').toUpperCase();
    if (!/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(isin)) fail(422, 'bad_isin', 'Deze ISIN klopt niet.');
    if (!db.securities.find((s) => s.isin === isin)) {
      if (!body.name) fail(422, 'name_required', 'Geef het fonds een naam.');
      db.securities.push({ isin, name: body.name, symbol: null, currency: 'EUR', exchange: null, price_symbol: null });
    }
    const q = body.side === 'sell' ? -body.quantity : body.quantity;
    if (q < 0) {
      const held = db.trades.filter((t) => t.account_id === id && t.isin === isin).reduce((s, t) => s + t.quantity, 0);
      if (-q > held + 1e-6) fail(422, 'too_many', 'Zoveel heb je niet van dit fonds.');
    }
    const t = { id: ++db.seq.trade, account_id: id, date: body.date, isin, quantity: q, price: body.price_cents / 100, currency: 'EUR', value_eur_cents: -Math.round(q * body.price_cents), fees_cents: body.fees_cents || 0, manual: true };
    db.trades.push(t);
    return ok({ id: t.id });
  }],
  ['DELETE', /^\/trades\/(\d+)$/, ({ params: [id] }) => {
    const t = need(db.trades.find((x) => x.id === id));
    if (!t.manual) fail(409, 'imported', 'Geïmporteerde transacties verwijder je via de import.');
    db.trades = db.trades.filter((x) => x.id !== id);
    return ok({ ok: true });
  }],
  ['GET', /^\/securities$/, ({ query }) => {
    const q = String(query?.q || '').toLowerCase();
    return ok(db.securities.filter((s) => !q || s.name.toLowerCase().includes(q) || s.isin.toLowerCase().includes(q)));
  }],
  ['GET', /^\/prices\/status$/, () => ok(priceStatus())],
  ['POST', /^\/prices\/refresh$/, () => {
    if (!assumptionsOut().prices_auto.enabled) fail(409, 'disabled', 'Koersen ophalen staat uit.');
    db.prices_status = { last_ok: new Date().toISOString(), error: null };
    return ok({ ...priceStatus(), result: { ok: true, updated: 0 } });
  }],
  ['POST', /^\/accounts$/, ({ body }) => {
    if (!body.name || !['checking', 'savings', 'credit', 'investment'].includes(body.type)) fail(400, 'invalid', 'Geef een naam en soort.');
    const a = { id: ++db.seq.account, iban: body.iban || null, name: body.name, type: body.type, match: body.type === 'savings' ? [] : body.match || [], manual_balance_cents: null, manual_balance_date: null, hidden: 0, sort: db.seq.account, created_at: db.today };
    db.accounts.push(a);
    relinkSavings();
    if (body.iban) db.suggestions = (db.suggestions || []).filter((s) => s.iban !== body.iban);
    return ok(a, 201);
  }],
  ['PATCH', /^\/accounts\/(\d+)$/, ({ params: [id], body }) => {
    const a = need(accById(id));
    for (const k of ['name', 'type', 'match', 'manual_balance_cents', 'manual_balance_date', 'hidden', 'beleggen_link', 'sort', 'iban', 'in_networth']) if (body[k] !== undefined) a[k] = body[k];
    if (a.type === 'savings') a.match = [];          // its account number only (1.24)
    if (body.iban !== undefined || body.type !== undefined) relinkSavings();
    if (body.beleggen_link) for (const o of db.accounts) if (o.id !== a.id) o.beleggen_link = false;
    const role = body.role || (body.locked !== undefined ? (body.locked ? 'fixed' : 'pots') : null);
    if (role) {
      if (!['pots', 'fixed', 'other'].includes(role)) fail(422, 'invalid', 'Onbekende rol.');
      const was = roleOf(a);
      a.role = role; a.locked = role === 'fixed';
      if (body.in_networth === undefined) a.in_networth = role !== 'other';
      // transfers to it are sorted again (engine.classify_all): someone else's money is spending
      if ((was === 'other') !== (role === 'other')) {
        for (const t of db.transactions) {
          if (t.transfer_account_id !== a.id || accById(t.account_id)?.type !== 'checking' || t.category_source === 'user') continue;
          t.category_id = catByKey(role === 'other' ? (t.amount_cents < 0 ? 'kinderen' : 'inkomen-overig') : 'sparen').id;
        }
      }
      for (const g of db.goals) if (g.account_id === a.id && role !== 'pots') g.account_id = null;
    }
    touch();
    return ok({ ...a, role: roleOf(a), in_networth: roleOf(a) !== 'other' || a.in_networth === true });
  }],
  ['DELETE', /^\/accounts\/(\d+)$/, ({ params: [id], query }) => {
    need(accById(id));
    const has = db.transactions.some((t) => t.account_id === id && t.import_id);
    if (has && !query.force) fail(409, 'has_transactions', 'Deze rekening heeft geïmporteerde betalingen.');
    db.accounts = db.accounts.filter((a) => a.id !== id);
    db.transactions = db.transactions.filter((t) => t.account_id !== id);
    return ok({ ok: true });
  }],
  ['POST', /^\/accounts\/(\d+)\/values$/, ({ params: [id], body }) => {
    need(accById(id));
    const v = { id: ++db.seq.value, account_id: id, date: body.date || db.today, value_cents: body.value_cents };
    db.account_values.push(v);
    return ok(v, 201);
  }],
  ['DELETE', /^\/account-values\/(\d+)$/, ({ params: [id] }) => { need(db.account_values.find((v) => v.id === id)); db.account_values = db.account_values.filter((v) => v.id !== id); return ok({ ok: true }); }],

  /* Settings and data */
  ['GET', /^\/settings$/, () => ok(settingsOut())],
  ['PATCH', /^\/settings$/, ({ body }) => {
    if (body.month_start_day !== undefined) {
      const d = Number(body.month_start_day);
      if (!(d >= 1 && d <= 28)) fail(400, 'invalid', 'Kies een dag van 1 tot en met 28.');
      db.settings.month_start_day = d;
    }
    if (body.household_name !== undefined) db.settings.household_name = body.household_name;
    if (body.dismissed_suggestions !== undefined) db.settings.dismissed_suggestions = body.dismissed_suggestions;
    if (body.muted_insight_kinds !== undefined) db.settings.muted_insight_kinds = body.muted_insight_kinds;
    if (body.assumptions !== undefined) {
      const cur = assumptionsOut();
      for (const [k, v] of Object.entries(body.assumptions || {})) {
        if (!cur[k] || typeof v !== 'object') fail(422, 'invalid', 'Deze instelling bestaat niet.');
        if ('enabled' in v && typeof v.enabled !== 'boolean') fail(422, 'invalid', 'Kies aan of uit.');
        if ('below_cents' in v && !(Number.isInteger(v.below_cents) && v.below_cents >= 100 && v.below_cents <= 10000)) fail(422, 'invalid', 'Kies een bedrag tussen € 1 en € 100.');
        if ('day' in v && v.day !== null && !(Number.isInteger(v.day) && v.day >= 1 && v.day <= 31)) fail(422, 'invalid', 'Kies een dag tussen 1 en 31.');
        if ('months' in v && !(typeof v.months === 'number' && v.months >= 0 && v.months <= 24)) fail(422, 'invalid', 'Kies tussen 0 en 24 maanden.');
        if ('amount_cents' in v && v.amount_cents !== null && !(Number.isInteger(v.amount_cents) && v.amount_cents >= 0)) fail(422, 'invalid', 'Kies een geldig bedrag.');
        if ('cents' in v && !Number.isInteger(v.cents)) fail(422, 'invalid', 'Kies een geldig bedrag.');
        cur[k] = { ...cur[k], ...v };
      }
      db.settings.assumptions = cur;
    }
    return ok(settingsOut());
  }],
  ['GET', /^\/export\/transactions\.csv$/, () => {
    const rows = [['datum', 'rekening', 'bedrag', 'wat', 'bakje', 'omschrijving', 'notitie']];
    for (const t of filterTransactions({})) rows.push([t.date, accById(t.account_id)?.name, (t.amount_cents / 100).toFixed(2).replace('.', ','), t.merchant_name, catById(t.category_id)?.name, t.description, t.note || '']);
    const csv = rows.map((r) => r.map((x) => `"${String(x ?? '').replace(/"/g, '""')}"`).join(';')).join('\n');
    return ok(new Blob([csv], { type: 'text/csv' }));
  }],
  ['GET', /^\/export\/backup$/, () => ok(new Blob([JSON.stringify({ mock: true, exported: db.today })], { type: 'application/octet-stream' }))],
  ['POST', /^\/restore$/, () => ok({ ok: true })],
  ['POST', /^\/reclassify$/, () => ok({ updated_count: 0 })],
  ['DELETE', /^\/data$/, ({ body }) => {
    if (body.password !== PASSWORD) fail(401, 'wrong_password', 'Dat wachtwoord klopt niet.');
    Object.assign(db, generate({ today: db.today, empty: true }));
    return ok({ ok: true });
  }],
];

/* ---------- Slimme aannames (SPEC §13) ---------- */

const INSIGHT_KINDS = {
  overdrawn: 'Rood staan', pace: 'Dagelijkse uitgaven tot nu toe', category_spike: 'Meer dan normaal in een bakje', price_change: 'Prijsstijgingen',
  new_recurring: 'Nieuwe vaste lasten', ended_recurring: 'Gestopte vaste lasten', duplicate: 'Dubbele afschrijvingen',
  large: 'Uitschieters', savings_rate: 'Hoeveel je spaart', buffer: 'Buffer', left_over: 'Geld over',
  unsorted: 'Nog te sorteren', yearly_bill: 'Jaarlijkse rekeningen', goal_behind: 'Potjes die achterlopen',
  goal_reached: 'Gehaalde potjes', stale: 'Importherinnering', fixed_share: 'Aandeel vaste lasten', last_year: 'Vergelijking met vorig jaar',
  tempo: 'Meer uit dan erin', mortgage: 'Jaaropgave hypotheek', pension: 'Pensioenoverzicht', later: 'Achteraf betalen',
};

function assumptionsOut() {
  const a = db.settings.assumptions || {};
  return {
    small_amount_at_fuel: { enabled: true, below_cents: 1500, ...(a.small_amount_at_fuel || {}) },
    payday_day: { day: null, ...(a.payday_day || {}) },
    buffer: { months: 3, amount_cents: null, ...(a.buffer || {}) },
    checking_floor_cents: { cents: 0, ...(a.checking_floor_cents || {}) },
    prices_auto: { enabled: false, ...(a.prices_auto || {}) },
  };
}

function settingsOut() {
  const { _dismissed_insights, ...pub } = db.settings;
  return {
    ...pub,
    muted_insight_kinds: db.settings.muted_insight_kinds || [],
    insight_kinds: Object.entries(INSIGHT_KINDS).map(([kind, label]) => ({ kind, label })),
    assumptions: assumptionsOut(),
  };
}


function assumptionsList() {
  const rec = recurringItems();
  const salaris = db.categories.find((c) => c.key === 'salaris');
  const nameOf = (key) => db.transactions.find((t) => t.merchant_key === key.split('|')[0])?.merchant_name || key.split('|')[0];
  return {
    salary: rec.filter((i) => i.direction === 'in' && i.category_id === salaris?.id && i.status !== 'ended')
      .map((i) => ({ merchant_key: i.merchant_key, name: i.name, amount_cents: i.amount_cents, frequency: i.frequency })),
    accounts: db.accounts.filter((a) => !a.hidden).map((a) => ({
      id: a.id, name: a.name, type: a.type,
      iban: a.iban || null, type_source: a.iban && db.transactions.some((t) => t.account_id === a.id && !t.manual) ? 'import' : 'user',
    })),
    recurring_ignored: db.recurring_ignored.map((key) => ({ key, name: nameOf(key) })),
    recurring_count: rec.filter((i) => i.status !== 'ended').length,
    rules_count: db.rules.length,
    month_start_day: startDay(),
    suggestion: { month_start_day: startDay() === 1 && rec.some((i) => i.category_id === salaris?.id) ? 24 : null },
    payday: (([date, source]) => ({ date, source }))(payday(rec)),
  };
}

// Exposed for the console: window.__centsMock.db
export const debug = { get db() { return db; }, money };

/** Dev tool (tools/mock_parity.py): the demo data and this mock's answers to GET requests, so the
 *  backend can compute the same from the same data and both can be compared. */
export function parityDump(requests) {
  const outputs = {};
  for (const [key, path, query] of requests) {
    try { outputs[key] = handle({ method: 'GET', path, query: query || {} }).data; } catch (e) { outputs[key] = { error: String(e.message || e) }; }
  }
  return { db, outputs };
}

/* ======================================================================================
   Holdings of investment accounts (SPEC §7.1), same rules as services/investments.py
   ====================================================================================== */

function priceStatus() {
  const last = (db.prices || []).filter((p) => p.source === 'yahoo').reduce((m, p) => (p.date > m ? p.date : m), '');
  return { enabled: assumptionsOut().prices_auto.enabled, source: 'Yahoo Finance', source_key: 'yahoo', last_run: db.prices_status?.last_ok || null,
    last_ok: db.prices_status?.last_ok || null, error: db.prices_status?.error || null, last_price_date: last || null, running: false,
    held: new Set((db.trades || []).map((t) => t.isin)).size };
}

function mockPriceAt(isin, day) {
  let best = null;
  for (const p of db.prices) if (p.isin === isin && p.date <= day && (!best || p.date >= best.date)) best = p;
  const trade = db.trades.filter((t) => t.isin === isin && t.date <= day).at(-1);
  if (trade && (!best || trade.date > best.date)) return { close_eur: Math.abs(trade.value_eur_cents) / 100 / Math.abs(trade.quantity), date: trade.date, source: 'trade' };
  return best;
}

function holdingsValueAt(accountId, day) {
  const qty = {};
  for (const t of db.trades) if (t.account_id === accountId && t.date <= day) qty[t.isin] = (qty[t.isin] || 0) + t.quantity;
  let v = 0;
  for (const [isin, q] of Object.entries(qty)) if (q > 1e-9) v += Math.round(q * (mockPriceAt(isin, day)?.close_eur || 0) * 100);
  return v;
}

// a bond or bond fund, recognised by its name (services/investments.py is_bond)
const BOND_WORDS = /%|\b(bond|bonds|obligatie|obligaties|treasury|govt|government|staatslening|aggregate|corporate|duration|t-bill|inflation linked)\b/i;
const isBond = (name) => BOND_WORDS.test(name || '');
function holdingsOut(accountId) {
  const trades = db.trades.filter((t) => t.account_id === accountId).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
  const events = db.cash_events.filter((e) => e.account_id === accountId);
  const st = {};
  for (const t of trades) {
    const s = st[t.isin] ||= { quantity: 0, cost: 0, cost_ex: 0, realised: 0, realised_ex: 0, fees: 0, bought: 0, sold: 0, unknown_quantity: 0, unknown_cents: 0 };
    let amount = Math.abs(t.value_eur_cents);
    s.fees += t.fees_cents;
    if (t.quantity > 0) { s.cost += amount + t.fees_cents; s.cost_ex += amount; s.quantity += t.quantity; s.bought += amount + t.fees_cents; }
    else {
      // more sold than known: only the known part counts (services/investments.py _replay)
      const held = Math.max(0, s.quantity);
      const known = held > 0 ? Math.min(1, held / -t.quantity) : 0;
      let q = t.quantity, fees = t.fees_cents;
      if (known < 1) { s.unknown_quantity += -q - held; s.unknown_cents += Math.round(amount * (1 - known)); amount = Math.round(amount * known); fees = Math.round(fees * known); q = -held; }
      const share = held > 0 ? Math.min(1, -q / held) : 0;
      const part = Math.round(s.cost * share); const partEx = Math.round(s.cost_ex * share);
      s.realised += amount - fees - part; s.realised_ex += amount - partEx;
      s.cost -= part; s.cost_ex -= partEx; s.quantity += q; s.sold += amount - fees;
    }
  }
  const divBy = {};
  for (const e of events) if (e.isin && e.kind !== 'fee') divBy[e.isin] = (divBy[e.isin] || 0) + e.amount_cents;
  let market = 0; let oldest = null;
  const holdings = Object.entries(st).map(([isin, s]) => {
    const sec = db.securities.find((x) => x.isin === isin) || { name: isin };
    const p = mockPriceAt(isin, db.today);
    const value = p && s.quantity > 0 ? Math.round(s.quantity * p.close_eur * 100) : 0;
    if (s.quantity > 0) { market += value; if (p && (!oldest || p.date < oldest)) oldest = p.date; }
    return { isin, name: sec.name, symbol: null, price_symbol: null, currency: 'EUR', asset_class: isBond(sec.name) ? 'bond' : 'stock', quantity: Math.round(s.quantity * 1e6) / 1e6,
      avg_price_cents: s.quantity > 0 ? Math.round(s.cost / s.quantity) : null, price_cents: p ? Math.round(p.close_eur * 100) : null,
      price_date: p?.date || null, price_source: p?.source || null, value_cents: value, cost_cents: s.cost, realised_cents: s.realised,
      result_cents: value - s.cost + s.realised + (divBy[isin] || 0), price_result_cents: value - s.cost_ex + s.realised_ex,
      dividends_cents: divBy[isin] || 0, fees_cents: s.fees, unknown_quantity: Math.round(s.unknown_quantity * 1e6) / 1e6 || null, unknown_cents: s.unknown_cents || null,
      trades: trades.filter((t) => t.isin === isin).reverse().map(({ id, date, quantity, price, currency, value_eur_cents, fees_cents, manual }) => ({ id, date, quantity, price, currency, value_eur_cents, fees_cents, manual: !!manual })) };
  }).sort((a, b) => (b.quantity > 0) - (a.quantity > 0) || b.value_cents - a.value_cents);
  const dividends = events.filter((e) => e.kind === 'dividend').reduce((s, e) => s + e.amount_cents, 0);
  const tax = -events.filter((e) => e.kind === 'dividend_tax').reduce((s, e) => s + e.amount_cents, 0);
  const feeEv = -events.filter((e) => e.kind === 'fee').reduce((s, e) => s + e.amount_cents, 0);
  const tradeFees = Object.values(st).reduce((s, x) => s + x.fees, 0);
  const netBought = Object.values(st).reduce((s, x) => s + x.bought - x.sold, 0);
  const priceResult = holdings.reduce((s, h) => s + h.price_result_cents, 0);
  // ingelegd: the deposits seen from own bank accounts, at least what the trades and costs
  // needed minus net dividends; without deposits exactly that (services/investments.py)
  const needed = netBought + feeEv - (dividends - tax);
  // with "Betalingen in Beleggen horen hierbij" also bakje Beleggen without a known target (investments.py _deposits)
  const claims = !!accById(accountId)?.beleggen_link;
  const dep = db.transactions.filter((t) => ['checking', 'savings'].includes(accById(t.account_id)?.type)
    && (t.transfer_account_id === accountId || (claims && t.transfer_account_id == null && catById(t.category_id)?.key === 'beleggen')));
  const bankInvested = dep.length ? dep.reduce((s, t) => s - t.amount_cents, 0) : null;
  const cash = bankInvested != null ? Math.max(0, bankInvested - needed) : 0;
  const invested = bankInvested != null ? Math.max(bankInvested, needed) : needed;
  const result = priceResult + dividends - tax - tradeFees - feeEv;
  // the % is of what was put in at most (services/investments.py holdings)
  const base = Math.max(invested, Object.values(st).reduce((s, x) => s + x.bought, 0) + feeEv);
  const sold = Object.values(st).reduce((s, x) => s + x.sold, 0);
  return { account_id: accountId, holdings, market_value_cents: market, cash_cents: cash, value_cents: market + cash, invested_cents: invested,
    invested_source: bankInvested != null ? 'bank' : 'trades', net_bought_cents: netBought, proceeds_unknown_cents: bankInvested == null && sold > 0 ? sold : null,
    unknown_sales: holdings.filter((h) => h.unknown_quantity).map((h) => ({ isin: h.isin, name: h.name, quantity: h.unknown_quantity, cents: h.unknown_cents })),
    result_cents: result, result_pct: base > 0 ? Math.round(result / base * 1e4) / 1e4 : null,
    price_result_cents: priceResult, price_result_pct: base > 0 ? Math.round(priceResult / base * 1e4) / 1e4 : null,
    dividends_cents: dividends - tax, dividend_tax_cents: tax, costs_cents: tradeFees + feeEv, price_date: oldest,
    price_stale: !!oldest && daysBetween(oldest, db.today) > 4,
    events: events.map(({ id, date, isin, kind, amount_cents, description }) => ({ id, date, isin, kind, amount_cents, description })).reverse() };
}

function holdingsChart(accountId) {
  const trades = db.trades.filter((t) => t.account_id === accountId);
  if (!trades.length) return [];
  const first = trades.reduce((m, t) => (t.date < m ? t.date : m), trades[0].date);
  const out = [];
  for (let d = first; ; d = addDays(d, 7)) {
    const day = d > db.today ? db.today : d;
    const inv = trades.filter((t) => t.date <= day).reduce((s, t) => s - t.value_eur_cents + t.fees_cents, 0);
    out.push({ date: day, value_cents: holdingsValueAt(accountId, day), invested_cents: inv });
    if (day === db.today) break;
  }
  return out;
}

/* ======================================================================================
   History of one Vermogen item (services/history.py): same value rules as networth(), points
   daily up to ~4 months, weekly up to 3 years, month ends beyond; the last point is today.
   ====================================================================================== */

const HIST_RANGES = { '1m': 31, '3m': 92, '1j': 366, '5j': 5 * 365 + 2, all: null };
const monthEndOf = (iso) => addDays(`${shiftPeriod(iso.slice(0, 7), 1)}-01`, -1);

function histGrid(first, end, rng) {
  let start = first;
  const span0 = HIST_RANGES[rng];
  if (span0 != null && addDays(end, -span0) > start) start = addDays(end, -span0);
  if (start > end) start = end;
  const span = daysBetween(start, end);
  const days = new Set();
  let step;
  if (span <= 120) {
    step = 'day';
    for (let d = start; d <= end; d = addDays(d, 1)) days.add(d);
  } else if (span <= 3 * 366) {
    step = 'week';
    for (let d = end; d > start; d = addDays(d, -7)) days.add(d);
    days.add(start);
  } else {
    step = 'month';
    days.add(start);
    for (let d = monthEndOf(start); d < end; d = monthEndOf(addDays(d, 1))) if (d > start) days.add(d);
    days.add(end);
  }
  return { step, days: [...days].sort() };
}

function histSeries(first, end, rng, valueAt, investedAt = null, extra = null) {
  if (!first) return { step: null, points: [] };
  const { step, days } = histGrid(first, end, rng);
  const points = [];
  for (const d of days) {
    const v = valueAt(d);
    if (v == null) continue;
    const p = { date: d, value_cents: Math.round(v) };
    if (investedAt) p.invested_cents = Math.round(investedAt(d) || 0);
    if (extra) Object.assign(p, extra(d));
    points.push(p);
  }
  return { step, points };
}

/** A savings account without own data: the manual balance moved by transfers from other accounts. */
function mockAnchored(a) {
  const anchorDay = a.manual_balance_date || db.today;
  const flows = db.transactions.filter((t) => t.transfer_account_id === a.id && t.account_id !== a.id).sort((x, y) => (x.date < y.date ? -1 : 1));
  let v = a.manual_balance_cents - flows.filter((f) => f.date <= anchorDay).reduce((s, f) => s - f.amount_cents, 0);
  const pts = flows.map((f) => { v += -f.amount_cents; return [f.date, v]; });
  pts.push([anchorDay, a.manual_balance_cents]);
  return pts.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
}
const lastAt = (pts, day) => { let v = null; for (const [d, x] of pts) { if (d <= day) v = x; else break; } return v; };

/** Manual-value investment account (services/networth.py _investment). */
function manualInvestLines(a) {
  const flows = db.transactions.filter((t) => t.transfer_account_id === a.id && ['checking', 'savings'].includes(accById(t.account_id)?.type)).sort((x, y) => (x.date < y.date ? -1 : 1));
  let tot = 0;
  const inv = flows.map((f) => { tot += -f.amount_cents; return [f.date, tot]; });
  const vals = db.account_values.filter((v) => v.account_id === a.id).sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.id - y.id));
  const investedAt = (day) => lastAt(inv, day);
  const valueAt = (day) => {
    const known = vals.filter((v) => v.date <= day);
    if (!known.length) return investedAt(day);
    const last = known.at(-1);
    return last.value_cents + ((investedAt(day) || 0) - (investedAt(last.date) || 0));
  };
  const firsts = [inv[0]?.[0], vals[0]?.date].filter(Boolean).sort();
  return { valueAt, investedAt, first: firsts[0] || null, vals };
}

function histLines(a) {
  if (a.type === 'checking' || a.type === 'savings') {
    let pts = [];
    for (const t of db.transactions.filter((x) => x.account_id === a.id && x.balance_after_cents != null)
      .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : (x.seq || 0) - (y.seq || 0)))) {
      if (pts.length && pts.at(-1)[0] === t.date) pts.at(-1)[1] = t.balance_after_cents; else pts.push([t.date, t.balance_after_cents]);
    }
    let estimated = false; let known = pts;
    if (!pts.length && a.manual_balance_cents != null) {
      pts = mockAnchored(a); estimated = true;
      known = [[a.manual_balance_date || db.today, a.manual_balance_cents]];
    }
    return { valueAt: (d) => lastAt(pts, d), investedAt: null, first: pts[0]?.[0] || null, estimated, known };
  }
  if (a.type === 'credit') {
    const v = accountBalance(a).balance_cents;   // the mock keeps no card timeline: today only
    return { valueAt: (d) => (d >= db.today ? v : null), investedAt: null, first: db.today, estimated: false, known: [] };
  }
  if (a.type === 'investment' && db.trades.some((t) => t.account_id === a.id)) {
    const trades = db.trades.filter((t) => t.account_id === a.id);
    // costs and net dividends count as in services/investments.py invested_timeline
    const evs = db.cash_events.filter((e) => e.account_id === a.id && ['fee', 'dividend', 'dividend_tax'].includes(e.kind));
    const dep = db.transactions.filter((t) => t.transfer_account_id === a.id && ['checking', 'savings'].includes(accById(t.account_id)?.type));
    const investedAt = (d) => {
      const needed = trades.filter((t) => t.date <= d).reduce((s, t) => s - t.value_eur_cents + t.fees_cents, 0)
        - evs.filter((e) => e.date <= d).reduce((s, e) => s + e.amount_cents, 0);
      return dep.length ? Math.max(dep.filter((t) => t.date <= d).reduce((s, t) => s - t.amount_cents, 0), needed) : needed;
    };
    const first = trades.reduce((m, t) => (t.date < m ? t.date : m), trades[0].date);
    return { valueAt: (d) => (d < first ? null : holdingsValueAt(a.id, d)), investedAt, first, estimated: false, known: [] };
  }
  if (a.type === 'investment') {
    const m = manualInvestLines(a);
    return { valueAt: m.valueAt, investedAt: m.investedAt, first: m.first, estimated: true, known: m.vals.map((v) => [v.date, v.value_cents]) };
  }
  return { valueAt: () => null, investedAt: null, first: null, estimated: false, known: [] };
}

function accountHistory(id, rng) {
  const a = need(db.accounts.find((x) => x.id === id), 'Deze rekening bestaat niet (meer).');
  const ln = histLines(a);
  return { ...histSeries(ln.first, db.today, rng, ln.valueAt, ln.investedAt), kind: 'account', id: a.id, name: a.name, type: a.type, range: rng,
    first_date: ln.first, estimated: ln.estimated, known: ln.known.map(([date, value_cents]) => ({ date, value_cents })).slice(-400) };
}

function mockFunds(accountIds) {
  const merged = new Map();
  for (const id of accountIds) {
    if (!db.trades.some((t) => t.account_id === id)) continue;
    for (const h of holdingsOut(id).holdings) {
      const m = merged.get(h.isin) || { isin: h.isin, name: h.name, quantity: 0, value_cents: 0, cost_cents: 0, result_cents: 0, symbol: h.symbol ?? null,
        asset_class: h.asset_class ?? null, price_cents: h.price_cents ?? null, price_date: h.price_date ?? null, dividends_cents: 0, fees_cents: 0, accounts: [] };
      m.quantity = Math.round((m.quantity + h.quantity) * 1e6) / 1e6; m.value_cents += h.value_cents; m.cost_cents += h.cost_cents;
      m.result_cents += h.result_cents; m.dividends_cents += h.dividends_cents || 0; m.fees_cents += h.fees_cents || 0; m.accounts.push(id);
      merged.set(h.isin, m);
    }
  }
  return [...merged.values()].sort((a, b) => (b.quantity > 0) - (a.quantity > 0) || b.value_cents - a.value_cents);
}

function investmentsHistory(rng) {
  const accs = db.accounts.filter((a) => a.type === 'investment' && !a.hidden).sort((a, b) => a.sort - b.sort || a.id - b.id);
  const lines = accs.map(histLines);
  const firsts = lines.map((l) => l.first).filter(Boolean).sort();
  const valueAt = (d) => { const vs = lines.map((l) => l.valueAt(d)); return vs.every((v) => v == null) ? null : vs.reduce((s, v) => s + (v || 0), 0); };
  const investedAt = (d) => lines.reduce((s, l) => s + (l.investedAt ? l.investedAt(d) || 0 : 0), 0);
  const nw = new Map(networth().accounts.map((a) => [a.id, a]));
  return { ...histSeries(firsts[0] || null, db.today, rng, valueAt, investedAt), kind: 'investments', range: rng, first_date: firsts[0] || null, estimated: false, known: [],
    accounts: accs.map((a) => ({ id: a.id, name: a.name, value_cents: nw.get(a.id)?.balance_cents ?? null, invested_cents: nw.get(a.id)?.invested_cents ?? null, result_cents: nw.get(a.id)?.result_cents ?? null })),
    funds: mockFunds(accs.map((a) => a.id)) };
}

function securityHistory(isin, rng) {
  const sec = need(db.securities.find((s) => s.isin === isin), 'Dit fonds staat niet (meer) in Cents.');
  const visible = new Set(db.accounts.filter((a) => !a.hidden).map((a) => a.id));
  const trades = db.trades.filter((t) => t.isin === isin && visible.has(t.account_id)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
  need(trades.length, 'Dit fonds staat niet (meer) in Cents.');
  const state = (day) => {
    const s = { quantity: 0, cost: 0, realised: 0 };
    for (const t of trades) {
      if (t.date > day) break;
      if (t.quantity > 0) { s.cost += Math.abs(t.value_eur_cents) + t.fees_cents; s.quantity += t.quantity; } else {
        const held = Math.max(0, s.quantity);
        const known = held > 0 ? Math.min(1, held / -t.quantity) : 0;
        const share = held > 0 ? Math.min(1, (-t.quantity * known) / held) : 0;
        const part = Math.round(s.cost * share);
        s.realised += Math.round((Math.abs(t.value_eur_cents) - t.fees_cents) * known) - part;
        s.cost -= part; s.quantity = Math.max(0, s.quantity + t.quantity);
        if (Math.abs(s.quantity) < 1e-9) { s.quantity = 0; s.cost = 0; }
      }
    }
    return s;
  };
  const valueAt = (d) => { const s = state(d); return s.quantity <= 1e-9 ? 0 : Math.round(s.quantity * (mockPriceAt(isin, d)?.close_eur || 0) * 100); };
  const held = state('9999-12-31').quantity > 1e-9;
  const end = held ? db.today : (trades.at(-1).date < db.today ? trades.at(-1).date : db.today);
  const names = new Map(db.accounts.map((a) => [a.id, a.name]));
  const priceAt = (d) => { const p = mockPriceAt(isin, d)?.close_eur; return { price_cents: p != null ? Math.round(p * 100) : null, realised_cents: state(d).realised }; };
  return { ...histSeries(trades[0].date, end, rng, valueAt, (d) => state(d).cost, priceAt), kind: 'security', isin, name: sec.name, range: rng, first_date: trades[0].date,
    estimated: false, known: [], sold: !held, quantity: Math.round(state('9999-12-31').quantity * 1e6) / 1e6,
    fund: mockFunds([...new Set(trades.map((t) => t.account_id))]).find((f) => f.isin === isin) || null,
    trades: [...trades].reverse().map((t) => ({ id: t.id, date: t.date, account_id: t.account_id, account_name: names.get(t.account_id), quantity: t.quantity,
      price: t.price, currency: t.currency, value_eur_cents: t.value_eur_cents, fees_cents: t.fees_cents, manual: !!t.manual })) };
}

function homeHistory(rng) {
  need(db.mortgage_parts.length || db.home_values.length, 'Er is geen woning of hypotheek.');
  const hv = [...db.home_values].sort((a, b) => (a.date < b.date ? -1 : 1));
  const years = db.mortgage_years.map((e) => e.year);
  const firsts = [hv[0]?.date, years.length ? `${Math.min(...years)}-01-01` : null].filter(Boolean).sort();
  const valueAt = (d) => { const h = homeAt(d); const dbt = debtAt(d); if (h == null && dbt == null) return null; return h != null ? h - (dbt || 0) : -(dbt || 0); };
  return { ...histSeries(firsts[0] || null, db.today, rng, valueAt, null, (d) => ({ home_cents: homeAt(d), debt_cents: debtAt(d) })),
    kind: 'home', range: rng, first_date: firsts[0] || null, estimated: years.length > 0, known: hv.map(({ date, value_cents }) => ({ date, value_cents })) };
}

function assetHasHistory(a) {
  if (a.kind === 'possession') return !!possessionPlan(a).start;
  const es = assetEntries(a.id);
  return new Set(es.map((e) => e.date)).size >= 2 || (es.length > 0 && a.kind === 'debt' && assetEvents(a, assetRatio(es)).length > 0);
}

function assetHistory(id, rng) {
  const a = need(db.assets.find((x) => x.id === id), 'Dit onderdeel bestaat niet (meer).');
  const es = assetEntries(a.id);
  let first = es[0]?.date || null; let end = db.today;
  if (a.kind === 'possession') { const plan = possessionPlan(a); first = plan.start; if (plan.sale_date && plan.sale_date < end) end = plan.sale_date; }
  return { ...histSeries(first, end, rng, (d) => assetValue(a, d)), kind: 'asset', id: a.id, name: a.name, asset_kind: a.kind, range: rng, first_date: first,
    estimated: a.kind === 'possession' || (a.kind === 'debt' && assetEvents(a, assetRatio(es)).length > 0), known: es.map((e) => ({ date: e.date, value_cents: e.value_cents })) };
}

function histRange(query) {
  const r = query.range || '1j';
  if (!(r in HIST_RANGES)) fail(422, 'invalid', 'Onbekende periode.');
  return r;
}
