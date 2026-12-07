// Demo mirror of services/mortgage_plan.py (GET /mortgage/plan). Same rules, same output shape;
// the backend tests (tests/test_mortgage_plan.py) are the reference for the numbers.

export const MARKET_RATE = 4.3;
const FREE_REPAY_PCT = 10;
const BANDS = [0.6, 0.7, 0.8, 0.9, 1.0];
const EXTRA_DEFAULT = 1_000_000;
const TAX = { 2025: [37.48, 0.35, 133_000_000, 76.667], 2026: [37.56, 0.35, 135_000_000, 71.867], 2027: [38.16, 0.35, 136_000_000, 67.067] };
const PROVISIONAL = new Set([2027]);    // Belastingplan 2027: Eerste Kamer votes 15 Dec 2026
const LOW = [[1_250_000, 0], [2_500_000, 0.10], [5_000_000, 0.20], [7_500_000, 0.25]];

export function taxYear(y) {
  const ks = Object.keys(TAX).map(Number).sort((a, b) => a - b);
  return TAX[y] || TAX[y > ks.at(-1) ? ks.at(-1) : ks[0]];
}
export function forfait(woz, y) {
  const [, pct, thr] = taxYear(y);
  for (const [upto, low] of LOW) if (woz <= upto) return Math.round(woz * low / 100);
  if (woz <= thr) return Math.round(woz * pct / 100);
  return Math.round(thr * pct / 100 + (woz - thr) * 2.35 / 100);
}
const ym = (iso) => [Number(iso.slice(0, 4)), Number(iso.slice(5, 7))];
const monthsBetween = (a, b) => { const [ay, am] = ym(a); const [by, bm] = ym(b); return (by - ay) * 12 + (bm - am); };
const monthAfter = (iso, k) => { const [y, m] = ym(iso); const t = m - 1 + k; return `${y + Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}-01`; };
export function annuity(d, r, n) {
  if (n <= 0) return d;
  const i = r / 1200;
  return i === 0 ? d / n : d * i / (1 - (1 + i) ** -n);
}
export function schedule(debt, kind, rate, n, resetAfter = null, rateAfter = null) {
  const out = [];
  let d = debt; let r = rate;
  let pay = kind === 'annuity' ? annuity(d, r, n) : 0;
  const lin = kind === 'linear' && n > 0 ? d / n : 0;
  for (let m = 1; m <= n; m++) {
    if (resetAfter != null && rateAfter != null && m === resetAfter + 1 && rateAfter !== r) {
      r = rateAfter;
      if (kind === 'annuity') pay = annuity(d, r, n - m + 1);
    }
    const interest = d * r / 1200;
    let rep = kind === 'annuity' ? pay - interest : kind === 'linear' ? lin : 0;
    rep = Math.max(0, Math.min(rep, d));
    d -= rep;
    out.push([interest, rep, d]);
  }
  return out;
}

// not deductible by default for aflossingsvrij (services/mortgage.py is_deductible)
export const isDeductible = (p) => (p.deductible != null ? !!p.deductible : (p.kind || 'annuity') !== 'interest_only');

function partPlan(p, debt, today, scenario) {
  const n = Math.max(0, monthsBetween(today, p.end_date));
  let reset = null;
  if (p.fixed_until) {
    // the new rate holds from fixed_until: on the 1st it already counts for that month's payment
    const k = monthsBetween(today, p.fixed_until) - (p.fixed_until.slice(8) === '01' ? 1 : 0);
    if (p.fixed_until < p.end_date && k < n) reset = Math.max(0, k);
  }
  const rows = schedule(debt, p.kind, p.rate, n, reset, reset != null ? scenario : null);
  const first = rows[0] || [0, 0, debt];
  const out = {
    debt_cents: Math.round(debt), months_left: n, monthly_cents: Math.round(first[0] + first[1]),
    interest_month_cents: Math.round(first[0]), repaid_month_cents: Math.round(first[1]),
    remaining_interest_cents: Math.round(rows.reduce((s, r) => s + r[0], 0)),
    end_debt_cents: Math.round(rows.length ? rows.at(-1)[2] : debt),
    debt_free: !rows.length || rows.at(-1)[2] < 50 ? p.end_date : null, deductible: isDeductible(p), reset: null, _rows: rows,
  };
  if (reset != null && reset < rows.length) {
    const before = reset > 0 ? rows[reset - 1] : first;
    const after = rows[reset];
    out.reset = { date: p.fixed_until, first_payment: monthAfter(today, reset + 1), rate_after: scenario, debt_cents: Math.round(reset > 0 ? rows[reset - 1][2] : debt),
      monthly_before_cents: Math.round(before[0] + before[1]), monthly_after_cents: Math.round(after[0] + after[1]) };
    out.reset.delta_cents = out.reset.monthly_after_cents - out.reset.monthly_before_cents;
  }
  return out;
}

/** ctx: { today, parts, statements: [{part_id, year, ...}], homes, partDebt(id, day), homeAt(day), original(id), settings, paidCents } */
export function mortgagePlan(ctx, { cents = null, part = null } = {}) {
  const { today, settings } = ctx;
  const year = Number(today.slice(0, 4));
  const pick = (k, d) => (settings[k] != null ? [settings[k], false] : [d, true]);
  const [scenario, sd] = pick('mortgage_scenario_rate', MARKET_RATE);
  const taxMax = taxYear(year)[0];
  const [taxRate, td] = pick('mortgage_tax_rate', taxMax);
  const [freePct, fd] = pick('mortgage_free_repay_pct', FREE_REPAY_PCT);
  const homes = [...ctx.homes].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
  const assumptions = { scenario_rate: scenario, scenario_default: sd, tax_rate: taxRate, tax_default: td, tax_max: taxMax, free_repay_pct: freePct, free_default: fd };
  const ready = [];
  const parts = ctx.parts.map((p) => {
    const base = { id: p.id, name: p.name, kind: p.kind || 'annuity', rate: p.rate ?? null, fixed_until: p.fixed_until || null,
      start_date: p.start_date || null, end_date: p.end_date || null, amount_cents: p.amount_cents ?? null, deductible: p.deductible ?? null, original_cents: ctx.original(p.id) };
    base.missing = ['rate', 'end_date'].filter((k) => base[k] == null || base[k] === '');
    let debt = ctx.partDebt(p.id, today);
    base.debt_source = debt != null ? 'jaaropgave' : null;
    if (debt == null && base.amount_cents && base.start_date && base.end_date && base.rate != null) {
      const total = monthsBetween(base.start_date, base.end_date);
      const done = Math.max(0, Math.min(total, monthsBetween(base.start_date, today)));
      const rows = schedule(base.amount_cents, base.kind, base.rate, total);
      debt = done ? rows[done - 1][2] : base.amount_cents;
      base.debt_source = 'schema';
    }
    if (!base.missing.length && debt != null) {
      Object.assign(base, partPlan(base, debt, today, scenario));
      base.free_repay_cents = Math.round((base.original_cents || 0) * freePct / 100) || null;
      ready.push(base);
    } else base.debt_cents = debt != null ? Math.round(debt) : null;
    return base;
  });
  const woz = wozList(homes);
  const out = { exists: parts.length > 0, ready: ready.length > 0 && ready.length === parts.length, today, assumptions, parts, woz };
  const strip = () => parts.forEach((p) => delete p._rows);
  if (!ready.length) { strip(); return out; }

  const debtNow = ready.reduce((s, p) => s + p.debt_cents, 0);
  const horizon = Math.max(...ready.map((p) => p._rows.length));
  const monthly = [];
  for (let k = 0; k < horizon; k++) {
    const d = monthAfter(today, k + 1);
    let it = 0; let rp = 0; let dt = 0; let ded = 0;
    for (const p of ready) {
      if (k < p._rows.length) { it += p._rows[k][0]; rp += p._rows[k][1]; dt += p._rows[k][2]; if (p.deductible) ded += p._rows[k][0]; } else dt += p._rows.at(-1)[2];
    }
    monthly.push([d, it, rp, dt, ded]);
  }
  out.total = {
    debt_cents: debtNow, monthly_cents: ready.reduce((s, p) => s + p.monthly_cents, 0),
    interest_month_cents: ready.reduce((s, p) => s + p.interest_month_cents, 0), repaid_month_cents: ready.reduce((s, p) => s + p.repaid_month_cents, 0),
    avg_rate: debtNow ? Math.round(ready.reduce((s, p) => s + p.rate * p.debt_cents, 0) / debtNow * 1000) / 1000 : null,
    remaining_interest_cents: ready.reduce((s, p) => s + p.remaining_interest_cents, 0),
    debt_free: ready.every((p) => p.debt_free) ? ready.map((p) => p.end_date).sort().at(-1) : null,
    end_debt_cents: ready.reduce((s, p) => s + p.end_debt_cents, 0),
  };
  const yearSum = (idx) => { const inside = monthly.filter((m) => Number(m[0].slice(0, 4)) === year); return inside.reduce((t, m) => t + m[idx], 0) + (12 - inside.length) * (monthly[0]?.[idx] || 0); };
  // years: jaaropgaven, then the projection
  const years = [];
  const st = new Map();
  for (const e of ctx.statements) if (e.year < year) { const a = st.get(e.year) || { year: e.year, actual: true, debt_end_cents: 0, interest_cents: 0, repaid_cents: 0 }; a.debt_end_cents += e.debt_end_cents; a.interest_cents += e.interest_cents; a.repaid_cents += e.repaid_cents; st.set(e.year, a); }
  years.push(...[...st.values()].sort((a, b) => a.year - b.year));
  const by = new Map();
  for (const [d, it, rp, dt] of monthly) {
    const y = Number(d.slice(0, 4));
    const e = by.get(y) || { year: y, actual: false, interest_cents: 0, repaid_cents: 0, debt_end_cents: 0 };
    e.interest_cents += it; e.repaid_cents += rp; e.debt_end_cents = dt; by.set(y, e);
  }
  // the running year is always a whole calendar year (services/mortgage_plan.py _years)
  if (monthly.length && !st.has(year)) {
    const [, , rp0, dt0] = monthly[0];
    const e = by.get(year) || { year, actual: false, debt_end_cents: dt0 + rp0 };
    e.interest_cents = yearSum(1); e.repaid_cents = yearSum(2);
    by.set(year, e);
  }
  for (const e of [...by.values()].sort((a, b) => a.year - b.year)) years.push({ ...e, partial: e.year === year, interest_cents: Math.round(e.interest_cents), repaid_cents: Math.round(e.repaid_cents), debt_end_cents: Math.round(e.debt_end_cents) });
  out.years = years;
  // resets
  const rs = new Map();
  for (const p of ready) {
    if (!p.reset) continue;
    const r = p.reset;
    const e = rs.get(r.date) || { date: r.date, rate_after: r.rate_after, parts: [], debt_cents: 0, monthly_before_cents: 0, monthly_after_cents: 0 };
    e.parts.push({ id: p.id, name: p.name, rate: p.rate });
    e.debt_cents += r.debt_cents; e.monthly_before_cents += r.monthly_before_cents; e.monthly_after_cents += r.monthly_after_cents;
    rs.set(r.date, e);
  }
  out.resets = [...rs.values()].sort((a, b) => (a.date < b.date ? -1 : 1)).map((e) => ({ ...e, delta_cents: e.monthly_after_cents - e.monthly_before_cents }));
  // ltv
  // a taxatie is what a lender goes by; else the latest value (services/mortgage_plan.py _ltv_home)
  const known = homes.filter((h) => h.date <= today);
  const pool = known.length ? known : homes;
  const latest = pool.filter((h) => h.kind === 'taxatie').at(-1) || pool.at(-1);
  const home = latest?.value_cents;
  if (home) {
    const pct = debtNow / home;
    const band = BANDS.find((b) => pct <= b + 1e-9) ?? null;
    const lower = BANDS.filter((b) => b < (band ?? 9) && b < pct);
    const nxt = lower.length ? lower.at(-1) : null;
    out.ltv = { home_cents: home, home_kind: latest?.kind ?? null, home_date: latest?.date ?? null, pct: Math.round(pct * 10000) / 10000, band, bands: BANDS,
      next_band: nxt, to_next_cents: nxt != null ? debtNow - Math.floor(nxt * home) + 1 : null,
      next_date: nxt != null ? (monthly.find(([, , , d]) => d <= nxt * home)?.[0] ?? null) : null };
  } else out.ltv = null;
  // tax, per calendar year: deductible parts only (services/mortgage_plan.py _tax)
  const effect = (interest, fy, hillen) => { let saldo = interest - fy; if (saldo < 0) saldo *= (1 - hillen / 100); return saldo * taxRate / 100; };
  const yearInterest = yearSum;
  const exact = homes.find((h) => h.kind === 'woz' && h.date === `${year - 1}-01-01`);
  const wozs = homes.filter((h) => h.kind === 'woz');
  const w = exact || wozs.at(-1) || homes.at(-1);
  const hillen = taxYear(year)[3];
  const fy = w ? forfait(w.value_cents, year) : 0;
  if (w) {
    const iy = yearInterest(4);
    const eff = effect(iy, fy, hillen);
    out.tax = { year, provisional: PROVISIONAL.has(year), woz_cents: w.value_cents, woz_date: w.date, woz_assumed: !exact, forfait_cents: fy, interest_year_cents: Math.round(iy),
      interest_all_year_cents: Math.round(yearInterest(1)), hillen: iy < fy, tax_rate: taxRate,
      refund_year_cents: Math.round(eff), refund_month_cents: Math.round(eff / 12), net_monthly_cents: out.total.monthly_cents - Math.round(eff / 12) };
  } else out.tax = null;
  // extra: the net return is the first year's interest saved minus the deduction it loses
  const live = ready.filter((p) => p.debt_cents > 0 && p.months_left > 0);
  if (live.length) {
    const sum12 = (rows) => rows.slice(0, 12).reduce((t, r) => t + r[0], 0);
    const ded12 = new Map(live.map((p) => [p.id, p.deductible ? sum12(p._rows) : 0]));
    const outcome = (p, x) => {
      const after = partPlan(p, p.debt_cents - x, today, scenario);
      const saved12 = sum12(p._rows) - sum12(after._rows);
      const others = [...ded12].reduce((t, [k, v]) => t + (k !== p.id ? v : 0), 0);
      const lost = effect(others + ded12.get(p.id), fy, hillen) - effect(others + (p.deductible ? sum12(after._rows) : 0), fy, hillen);
      const net12 = saved12 - lost;
      return { after, net_rate: x ? Math.round(net12 / x * 10000) / 100 : null, net_share: saved12 ? net12 / saved12 : 1 };
    };
    const probe = (p) => Math.max(1, Math.min(EXTRA_DEFAULT, p.debt_cents));
    const t = live.find((p) => p.id === part) || live.reduce((a, b) => {
      const na = outcome(a, probe(a)).net_rate || 0; const nb = outcome(b, probe(b)).net_rate || 0;
      return nb > na || (nb === na && b.rate > a.rate) ? b : a;
    });
    const room = t.free_repay_cents;
    let x = cents != null ? cents : Math.min(EXTRA_DEFAULT, room || EXTRA_DEFAULT, t.debt_cents);
    x = Math.max(0, Math.min(x, t.debt_cents));
    const res = x ? outcome(t, x) : { after: partPlan(t, t.debt_cents, today, scenario), net_rate: null, net_share: 1 };
    const saved = t.remaining_interest_cents - res.after.remaining_interest_cents;
    out.extra = { part_id: t.id, part_name: t.name, rate: t.rate, deductible: t.deductible,
      net_rate: res.net_rate ?? Math.round(t.rate * (1 - (t.deductible ? taxRate / 100 : 0)) * 100) / 100, free_repay_cents: room, amount_cents: x,
      interest_saved_cents: saved, net_saved_cents: Math.round(saved * res.net_share), monthly_after_cents: res.after.monthly_cents,
      monthly_lower_cents: t.monthly_cents - res.after.monthly_cents, months_shorter: x ? monthsShorter(t, x) : 0,
      parts: live.map((q) => ({ id: q.id, name: q.name, rate: q.rate, net_rate: outcome(q, probe(q)).net_rate, deductible: q.deductible })) };
  } else out.extra = null;
  out.payment_check = ctx.paidCents ? { paid_cents: ctx.paidCents, computed_cents: out.total.monthly_cents } : null;
  strip();
  return out;
}

// with the same monthly payment: how many months sooner a part is paid off
function monthsShorter(p, x) {
  const d = p.debt_cents - x; const n = p.months_left;
  if (p.kind === 'linear') return p.repaid_month_cents > 0 ? Math.floor(x / p.repaid_month_cents) : null;
  if (p.kind !== 'annuity' || d <= 0) return d <= 0 ? n : null;
  const pay = p.monthly_cents; const i = p.rate / 1200;
  if (i === 0) return n - Math.ceil(d / pay);
  const inner = 1 - d * i / pay;
  if (inner <= 0) return 0;
  return Math.max(0, n - Math.ceil(-Math.log(inner) / Math.log(1 + i)));
}

function wozList(homes) {
  const prev = {};
  return homes.map((h) => {
    const k = h.kind || 'waarde';
    const p = prev[k];
    prev[k] = h;
    const ch = p && p.value_cents ? (h.value_cents - p.value_cents) / p.value_cents : null;
    return { id: h.id, date: h.date, value_cents: h.value_cents, kind: h.kind ?? null, change_pct: ch != null ? Math.round(ch * 10000) / 10000 : null };
  });
}
