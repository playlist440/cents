// Woning (#/vermogen/woning, SPEC §7.2): overwaarde over time and the mortgage from today to its
// end date (GET /mortgage/plan, services/mortgage_plan.py): leningwaarde and risk class, the
// monthly payment split in rente and aflossing and net after renteaftrek, debt and payments per
// year, renteherziening, extra aflossen and the WOZ per year. Details per leningdeel and the
// assumptions are edited in sheets; definitions live in Uitleg (the global (i)).

import { html, useEffect, useState } from '../vendor/preact-htm.js';
import { api } from '../api.js';
import { useQuery, invalidate } from '../store.js';
import { openSheet } from '../router.js';
import { money, euros, longDate, monthLabel } from '../format.js';
import { Screen, NavButton } from '../components/Screen.js';
import { List, ListRow, Section } from '../components/List.js';
import { Segmented, Switch } from '../components/Controls.js';
import { Skeleton, EmptyState } from '../components/Feedback.js';
import { Sheet, SheetButton } from '../components/Sheet.js';
import { TextField, AmountField, DateField } from '../components/Fields.js';
import { toast } from '../components/Toast.js';
import { BarChart } from '../charts/BarChart.js';
import { StackedCapsule } from '../charts/StackedCapsule.js';
import { colorVar } from '../colors.js';
import { MortgageSheet } from './vermogen.js';
import { HistoryCard } from './vermogen-detail.js';

export const KIND_LABEL = { annuity: 'Annuïtair', linear: 'Lineair', interest_only: 'Aflossingsvrij' };
export const HOME_KIND = { woz: 'WOZ', taxatie: 'Taxatie', koop: 'Koopsom' };
export const WOZ_LOKET = 'https://www.wozwaardeloket.nl/';

/** 3.5 → "3,5%" */
export const ratePct = (r, digits = 3) => (r == null ? '—' : `${Number(r).toLocaleString('nl-NL', { maximumFractionDigits: digits })}%`);
const fracPct = (f, digits = 1) => `${(f * 100).toLocaleString('nl-NL', { maximumFractionDigits: digits })}%`;
const ym = (iso) => monthLabel(iso.slice(0, 7));
const year = (iso) => iso.slice(0, 4);
const signed = (c) => `${c > 0 ? '+' : c < 0 ? '−' : ''}${money(Math.abs(c))}`;

function Stats({ items }) {
  return html`<div class="vm-stats">
    ${items.filter(Boolean).map(([k, v, t]) => html`<div class="vm-stat" key=${k}><div class="vm-stat-k">${k}</div><div class=${'vm-stat-v num' + (t || '')}>${v}</div></div>`)}
  </div>`;
}

export function VermogenWoning() {
  const nw = useQuery('networth', () => api.networth());
  const [extra, setExtra] = useState(null);           // { cents, part } chosen in the Extra aflossen card
  const plan = useQuery(`mortgage-plan:${extra?.cents ?? ''}:${extra?.part ?? ''}`, () => api.mortgagePlan(extra || {}));
  const home = nw.data?.home;
  if (nw.data && !home) return html`<${NotFound} />`;
  const p = plan.data;
  const edit = html`<${NavButton} text="Wijzig" onClick=${() => openSheet(MortgageSheet, {})} />`;
  return html`<${Screen} title="Woning" trailing=${edit} class="vm-detail vm-woning">
    <${HistoryCard} qkey="hist:home" load=${(r) => api.homeHistory(r)} color=${colorVar('green')} label="Overwaarde" />
    ${!p || !home ? html`<${Skeleton} h=${160} r=${12} />` : html`
      <${Now} p=${p} home=${home} />
      ${p.ltv && html`<${Ltv} l=${p.ltv} />`}
      ${p.total && html`<${Monthly} p=${p} />`}
      <${Parts} p=${p} />
      ${p.years?.length > 1 && html`<${Years} p=${p} />`}
      ${p.resets?.length > 0 && html`<${Resets} p=${p} />`}
      ${p.extra && html`<${Extra} x=${p.extra} onPick=${setExtra} />`}
      <${Woz} p=${p} />
      ${p.ready && html`<${Assumptions} a=${p.assumptions} />`}`}
  </${Screen}>`;
}

function NotFound() {
  return html`<${Screen} title="Woning"><${EmptyState} emoji="🏠" title="Geen woning" subtitle="Voeg je hypotheek toe bij Vermogen." /></${Screen}>`;
}

/* ---------- Nu ---------- */

function Now({ p, home }) {
  const t = p.total;
  const repaid = home.original_cents != null && home.debt_cents != null ? Math.max(0, home.original_cents - home.debt_cents) : null;
  return html`<${Section} title="Nu"><${Stats} items=${[
    home.home_cents != null && ['Woningwaarde', money(home.home_cents)],
    home.debt_cents != null && ['Openstaande schuld', money(home.debt_cents)],
    home.equity_cents != null && ['Overwaarde (geschat)', money(home.equity_cents, { whole: true, negative: true }), home.equity_cents >= 0 ? ' is-income' : ' is-expense'],
    repaid != null && ['Afgelost', `${money(repaid)} · ${fracPct(home.repaid_pct || 0)}`],
    t?.avg_rate != null && ['Gemiddelde rente', ratePct(t.avg_rate, 2)],
    t && ['Schuldvrij (verwachting)', t.debt_free ? ym(t.debt_free) : `restschuld ${euros(t.end_debt_cents)}`],
  ]} /></${Section}>`;
}

/* ---------- Leningwaarde (LTV) ---------- */

function Ltv({ l }) {
  if (l.pct == null) return null;
  const max = 1.1;
  const at = (f) => `${Math.min(100, (f / max) * 100)}%`;
  return html`<${Section} title="Schuld tegenover woningwaarde">
    <div class="wo-card">
      <div class="wo-ltv-head">
        <span class="wo-big num">${fracPct(l.pct)}</span>
        <span class="wo-sub">${l.band ? `risicoklasse tot ${Math.round(l.band * 100)}%` : 'boven de woningwaarde'}</span>
      </div>
      <div class="wo-ltv" role="img" aria-label=${`Schuld is ${fracPct(l.pct)} van de woningwaarde`}>
        <span class="wo-ltv-fill" style=${{ width: at(l.pct) }}></span>
        ${l.bands.map((b) => html`<span key=${b} class=${'wo-ltv-tick' + (b === l.band ? ' is-band' : '')} style=${{ left: at(b) }}><i>${Math.round(b * 100)}</i></span>`)}
      </div>
      ${l.next_band != null && html`<div class="wo-note">
        Onder ${Math.round(l.next_band * 100)}%: nog <b class="num">${money(l.to_next_cents)}</b> extra aflossen${l.next_date ? html`, of vanzelf rond <b>${ym(l.next_date)}</b>` : ''}.
      </div>`}
      <div class="wo-foot">${l.home_kind ? HOME_KIND[l.home_kind] : 'Waarde'} ${money(l.home_cents)} · ${longDate(l.home_date)}${l.home_kind !== 'taxatie'
        ? '. Je geldverstrekker rekent met een taxatie: de risicoklasse verandert pas na een herwaardering bij de bank.' : ''}</div>
    </div>
  </${Section}>`;
}

/* ---------- Per maand ---------- */

function Monthly({ p }) {
  const t = p.total;
  const tax = p.tax;
  const check = p.payment_check;
  return html`<${Section} title="Per maand">
    <div class="wo-card">
      <div class="wo-ltv-head"><span class="wo-big num">${money(t.monthly_cents)}</span><span class="wo-sub">bruto</span></div>
      <div class="capsule-wrap"><${StackedCapsule} label="Maandlast" segments=${[
        { key: 'r', value: t.interest_month_cents, color: 'orange', label: 'Rente' },
        { key: 'a', value: t.repaid_month_cents, color: 'green', label: 'Aflossing' }]} /></div>
      <ul class="vm-alloc-legend">
        <li><i style=${{ background: colorVar('orange') }}></i><span>Rente</span><b class="num">${money(t.interest_month_cents)}</b></li>
        <li><i style=${{ background: colorVar('green') }}></i><span>Aflossing</span><b class="num">${money(t.repaid_month_cents)}</b></li>
      </ul>
    </div>
    <${List}>
      ${tax && html`<${ListRow} title="Renteaftrek (geschat)" subtitle=${`${tax.year}${tax.provisional ? ' (voorlopig)' : ''}: ${ratePct(tax.tax_rate, 2)} over de rente${tax.interest_year_cents < tax.interest_all_year_cents ? ' van aftrekbare delen' : ''} min eigenwoningforfait ${euros(tax.forfait_cents)}${tax.woz_assumed ? ' (laatste WOZ)' : ''}`}
        value=${html`<span class="num">${signed(-tax.refund_month_cents)}</span>`} />`}
      ${tax && html`<${ListRow} title=${html`<strong>Netto (geschat)</strong>`} value=${html`<strong class="num">${money(tax.net_monthly_cents)}</strong>`} />`}
      ${check && html`<${ListRow} title="Afschrijving bank" subtitle=${Math.abs(check.paid_cents - check.computed_cents) > Math.max(500, check.computed_cents * 0.02) ? 'wijkt af van de berekening: kloppen rente en einddatum?' : 'klopt met de berekening'}
        value=${html`<span class="num">${money(check.paid_cents)}</span>`} />`}
    </${List}>
  </${Section}>`;
}

/* ---------- Leningdelen ---------- */

function Parts({ p }) {
  return html`<${Section} title="Leningdelen"><${List}>
    ${p.parts.map((x) => {
      const sub = x.missing.length
        ? 'Vul rente en einddatum in'
        : [KIND_LABEL[x.kind], ratePct(x.rate), x.fixed_until && x.fixed_until < x.end_date ? `vast tot ${year(x.fixed_until)}` : 'rentevast', `tot ${year(x.end_date)}`,
          x.deductible === false || (x.deductible == null && x.kind === 'interest_only') ? 'niet aftrekbaar' : null].filter(Boolean).join(' · ');
      return html`<${ListRow} key=${x.id} title=${x.name} subtitle=${sub} tint=${x.missing.length > 0}
        value=${html`<span class="vm-value"><span class="num vm-balance">${x.debt_cents != null ? money(x.debt_cents) : '—'}</span>
          ${x.monthly_cents != null && html`<span class="num vm-result">${money(x.monthly_cents)} /mnd</span>`}</span>`}
        chevron onClick=${() => openSheet(MortgagePartSheet, { part: x })} />`;
    })}
    ${p.total && html`<${ListRow} title="Nog te betalen rente (verwachting)" subtitle=${p.total.debt_free ? `tot ${ym(p.total.debt_free)}` : null}
      value=${html`<span class="num">${money(p.total.remaining_interest_cents)}</span>`} />`}
    ${p.total?.end_debt_cents > 100 && html`<${ListRow} title="Restschuld op einddatum" value=${html`<span class="num">${money(p.total.end_debt_cents)}</span>`} />`}
  </${List}></${Section}>`;
}

/* ---------- Per jaar ---------- */

function Years({ p }) {
  const [view, setView] = useState('debt');
  const ys = p.years;
  const short = (y) => `'${String(y).slice(2)}`;
  const debt = ys.map((e) => ({ label: `${e.year}${e.actual ? ' · jaaropgave' : ''}`, short: short(e.year), value: e.debt_end_cents, partial: !e.actual }));
  const pay = ys.map((e) => ({ label: `${e.year}${e.actual ? ' · jaaropgave' : ''}`, short: short(e.year), values: [e.repaid_cents, e.interest_cents], partial: !e.actual }));
  return html`<${Section} title="Per jaar" trailing=${html`<${Segmented} value=${view} onChange=${setView} size="small" label="Grafiek"
      options=${[['debt', 'Schuld'], ['pay', 'Betalingen']]} />`}>
    <div class="wo-card">
      ${view === 'debt'
        ? html`<${BarChart} data=${debt} color=${colorVar('blue')} label="Schuld aan het eind van elk jaar" partialNote="verwachting" />`
        : html`<${BarChart} data=${pay} series=${[{ name: 'Aflossing', color: colorVar('green') }, { name: 'Rente', color: colorVar('orange') }]} label="Aflossing en rente per jaar" partialNote="verwachting" />`}
      <div class="wo-foot">Licht: verwachting met de huidige rente${p.resets?.length ? ` en ${ratePct(p.assumptions.scenario_rate, 2)} na een renteherziening` : ''}.</div>
    </div>
  </${Section}>`;
}

/* ---------- Renteherziening ---------- */

function Resets({ p }) {
  return html`<${Section} title="Renteherziening"><${List}>
    ${p.resets.map((r) => html`<${ListRow} key=${r.date} class="wo-reset" title=${longDate(r.date)}
      subtitle=${html`<span class="wo-reset-line">${r.parts.map((x) => x.name).join(', ')}</span>
        <span class="wo-reset-line num">${r.parts.map((x) => ratePct(x.rate)).join(', ')} → ${ratePct(r.rate_after, 2)} · schuld dan ${euros(r.debt_cents)}</span>`}
      value=${html`<span class="vm-value"><span class=${'num vm-balance ' + (r.delta_cents > 0 ? 'is-expense' : 'is-income')}>${signed(r.delta_cents)}</span>
        <span class="num vm-result">/mnd · ${euros(r.monthly_after_cents)}</span></span>`}
      onClick=${() => openSheet(AssumptionSheet, { a: p.assumptions })} chevron />`)}
  </${List}></${Section}>`;
}

/* ---------- Extra aflossen ---------- */

function Extra({ x, onPick }) {
  const [cents, setCents] = useState(x.amount_cents);
  const [part, setPart] = useState(x.part_id);
  useEffect(() => {
    if (cents === x.amount_cents && part === x.part_id) return undefined;
    const t = setTimeout(() => onPick({ cents: cents ?? 0, part }), 350);
    return () => clearTimeout(t);
  }, [cents, part]);
  // short labels in the control (they fit on a phone); the net rate of the chosen part below it
  const chosen = x.parts.find((q) => q.id === part) || x.parts[0];
  return html`<${Section} title="Extra aflossen">
    <${List} footer=${x.parts.length > 1 && chosen ? `${chosen.name}: ${ratePct(chosen.net_rate ?? chosen.rate, 2)} rente na belasting` : null}>
      ${x.parts.length > 1 && html`<li class="field-row"><span class="field-label">Op</span>
        <${Segmented} value=${part} onChange=${setPart} label="Leningdeel"
          options=${x.parts.map((q) => [q.id, q.name.split(/\s+[–-]\s+/)[0].slice(0, 12)])} /></li>`}
      <${AmountField} label="Bedrag" cents=${cents} onChange=${setCents} />
    </${List}>
    <${Stats} items=${[
      ['Maandlast wordt', `${money(x.monthly_after_cents)} (${money(x.monthly_lower_cents)} minder)`, ' is-income'],
      x.months_shorter > 0 && ['Of eerder klaar', `${x.months_shorter} ${x.months_shorter === 1 ? 'maand' : 'maanden'}`, ' is-income'],
      ['Minder rente, totaal', money(x.interest_saved_cents), ' is-income'],
      ['Na belasting', money(x.net_saved_cents)],
      ['Rendement na belasting', ratePct(x.net_rate, 2)],
      x.free_repay_cents && ['Boetevrij per jaar', money(x.free_repay_cents)],
    ]} />
    <p class="list-footer">Je geldverstrekker bepaalt of je maandlast omlaag gaat of je eerder klaar bent. Afgelost geld kun je niet meer gebruiken: houd eerst je buffer op peil.</p>
  </${Section}>`;
}

/* ---------- WOZ ---------- */

function Woz({ p }) {
  const vals = [...p.woz].reverse();
  const bought = p.woz.find((v) => v.kind === 'koop');
  const last = vals.find((v) => v.kind === 'woz' || v.kind === 'taxatie');
  const since = bought && last && last.date > bought.date ? last.value_cents - bought.value_cents : null;
  return html`<${Section} title="WOZ en woningwaarde" trailing=${html`<a class="section-link" href=${WOZ_LOKET} target="_blank" rel="noopener noreferrer">WOZ-waardeloket</a>`}>
    <${List}>
      ${vals.map((v) => html`<${ListRow} key=${v.id} title=${v.kind === 'woz' ? `WOZ ${year(v.date)}` : `${HOME_KIND[v.kind] || 'Waarde'} · ${longDate(v.date)}`}
        subtitle=${v.kind === 'woz' ? `peildatum ${longDate(v.date)}` : null}
        value=${html`<span class="vm-value"><span class="num vm-balance">${euros(v.value_cents)}</span>
          ${v.change_pct != null && html`<span class=${'num vm-result ' + (v.change_pct > 0 ? 'is-income' : v.change_pct < 0 ? 'is-expense' : '')}>${v.change_pct > 0 ? '+' : ''}${fracPct(v.change_pct)}</span>`}</span>`} />`)}
      ${since != null && html`<${ListRow} title=${html`<strong>Sinds aankoop</strong>`} subtitle=${`${year(bought.date)} tot ${year(last.date)}`}
        value=${html`<span class=${'num ' + (since >= 0 ? 'is-income' : 'is-expense')}>${signed(since)} · ${since >= 0 ? '+' : ''}${fracPct(since / bought.value_cents)}</span>`} />`}
      <${ListRow} title="Waarde toevoegen" tint onClick=${() => openSheet(MortgageSheet, {})} />
    </${List}>
  </${Section}>`;
}

/* ---------- Aannames ---------- */

function Assumptions({ a }) {
  return html`<${Section} title="Aannames"><${List}>
    <${ListRow} title="Rente na renteherziening" value=${ratePct(a.scenario_rate, 2)} chevron onClick=${() => openSheet(AssumptionSheet, { a })} />
    <${ListRow} title="Aftrektarief" value=${ratePct(a.tax_rate, 2)} chevron onClick=${() => openSheet(AssumptionSheet, { a })} />
    <${ListRow} title="Boetevrij aflossen per jaar" value=${ratePct(a.free_repay_pct, 1)} chevron onClick=${() => openSheet(AssumptionSheet, { a })} />
  </${List}></${Section}>`;
}

const parseRate = (s) => {
  if (s == null || String(s).trim() === '') return null;
  const n = Number(String(s).replace('%', '').replace(',', '.').trim());
  return Number.isFinite(n) ? n : NaN;
};
const rateText = (r) => (r == null ? '' : String(r).replace('.', ','));

function AssumptionSheet({ a, close }) {
  const [v, setV] = useState({ scenario_rate: rateText(a.scenario_rate), tax_rate: rateText(a.tax_rate), free_repay_pct: rateText(a.free_repay_pct) });
  const [busy, setBusy] = useState(false);
  const set = (k) => (x) => setV((o) => ({ ...o, [k]: x }));
  const save = async () => {
    const body = Object.fromEntries(Object.entries(v).map(([k, s]) => [k, parseRate(s)]));
    if (Object.values(body).some((n) => Number.isNaN(n))) return toast({ text: 'Vul een getal in, zoals 4,3', icon: 'warning' });
    setBusy(true);
    try { await api.updateMortgage(body); invalidate(); close(); } catch (err) { toast({ text: err.message, icon: 'warning' }); setBusy(false); }
  };
  const reset = async () => { await api.updateMortgage({ scenario_rate: null, tax_rate: null, free_repay_pct: null }); invalidate(); close(); };
  return html`<${Sheet} title="Aannames" leading=${html`<${SheetButton} onClick=${close}>Annuleer</${SheetButton}>`}
      trailing=${html`<${SheetButton} bold onClick=${save} disabled=${busy}>Bewaar</${SheetButton}>`}>
    <div class="sheet-pad">
      <${List} footer=${`Standaard: ${ratePct(4.3, 1)} (gemiddelde rente 10 jaar vast met NHG, peil december 2026; vul liever een actuele offerte in), het hoogste aftrektarief van dit jaar (${ratePct(a.tax_max, 2)}; met een lager inkomen kan het lager zijn) en 10%.`}>
        <${TextField} label="Rente na renteherziening %" value=${v.scenario_rate} onInput=${set('scenario_rate')} inputmode="decimal" />
        <${TextField} label="Aftrektarief %" value=${v.tax_rate} onInput=${set('tax_rate')} inputmode="decimal" />
        <${TextField} label="Boetevrij per jaar %" value=${v.free_repay_pct} onInput=${set('free_repay_pct')} inputmode="decimal" />
      </${List}>
      <${List}><${ListRow} title="Terug naar standaard" tint onClick=${reset} /></${List}>
    </div>
  </${Sheet}>`;
}

/* ---------- One leningdeel ---------- */

export function MortgagePartSheet({ part, close }) {
  const [v, setV] = useState({ name: part.name, kind: part.kind || 'annuity', rate: rateText(part.rate), fixed_until: part.fixed_until,
    start_date: part.start_date, end_date: part.end_date, amount_cents: part.amount_cents ?? null,
    deductible: part.deductible ?? (part.kind || 'annuity') !== 'interest_only' });
  const [busy, setBusy] = useState(false);
  const set = (k) => (x) => setV((o) => ({ ...o, [k]: x }));
  const save = async () => {
    const rate = parseRate(v.rate);
    if (Number.isNaN(rate)) return toast({ text: 'Vul de rente in als getal, zoals 3,5', icon: 'warning' });
    setBusy(true);
    try {
      await api.updateMortgagePart(part.id, { name: v.name.trim() || part.name, kind: v.kind, rate, fixed_until: v.fixed_until || null,
        start_date: v.start_date || null, end_date: v.end_date || null, amount_cents: v.amount_cents || null, deductible: v.deductible });
      invalidate();
      close();
    } catch (err) {
      toast({ text: err.message, icon: 'warning' });
      setBusy(false);
    }
  };
  return html`<${Sheet} title=${part.name} detents=${['large']} leading=${html`<${SheetButton} onClick=${close}>Annuleer</${SheetButton}>`}
      trailing=${html`<${SheetButton} bold onClick=${save} disabled=${busy}>Bewaar</${SheetButton}>`}>
    <div class="sheet-pad">
      <${List}>
        <${TextField} label="Naam" value=${v.name} onInput=${set('name')} maxLength=${60} />
        <li class="field-row"><span class="field-label">Vorm</span>
          <${Segmented} value=${v.kind} onChange=${(k) => setV((o) => ({ ...o, kind: k, deductible: k !== 'interest_only' }))} size="small" label="Aflosvorm"
            options=${[['annuity', 'Annuïtair'], ['linear', 'Lineair'], ['interest_only', 'Aflossingsvrij']]} /></li>
      </${List}>
      <${List} footer="Aflossingsvrij en afgesloten vanaf 2013: meestal geen renteaftrek. Met overgangsrecht (van vóór 2013) wel.">
        <${ListRow} title="Rente aftrekbaar" accessory=${html`<${Switch} checked=${v.deductible} onChange=${set('deductible')} label="Rente aftrekbaar" />`} />
      </${List}>
      <${List} header="Rente">
        <${TextField} label="Rente %" value=${v.rate} onInput=${set('rate')} inputmode="decimal" placeholder="3,5" />
        <${DateField} label="Rentevast tot" value=${v.fixed_until} onChange=${set('fixed_until')} optional />
      </${List}>
      <${List} header="Looptijd">
        <${AmountField} label="Hoofdsom" cents=${v.amount_cents} onChange=${set('amount_cents')} />
        <${DateField} label="Ingangsdatum" value=${v.start_date} onChange=${set('start_date')} optional />
        <${DateField} label="Einddatum" value=${v.end_date} onChange=${set('end_date')} optional />
      </${List}>
    </div>
  </${Sheet}>`;
}

