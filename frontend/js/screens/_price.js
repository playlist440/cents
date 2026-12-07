// What a subscription did over time (1.20, API `price_history` of GET /subscriptions, 1.19.1):
// one subscription stays one, whatever its price or plan did. A step line from the first price to
// now, every change with its date and %, the change since the start and all that was paid.
//
//   html`<${PriceHistory} ph=${it.price_history} />`        recentChange(ph) -> step | null

import { html } from '../vendor/preact-htm.js';
import { money, euros, shortDate, monthLabel, todayISO, addDays } from '../format.js';
import { List, ListRow } from '../components/List.js';
import { getState } from '../store.js';

const pct = (p) => `${p > 0 ? '+' : p < 0 ? '−' : ''}${Math.abs(p).toLocaleString('nl-NL', { maximumFractionDigits: 1 })}%`;

/** Start of "recent" (bootstrap periods.recent_since, 1.29): the running month and the 3 full
 *  months before it, one window for every price change (Beoordelen, meldingen, the badges). */
export function recentSince() {
  return getState().boot?.periods?.recent_since || addDays(todayISO(), -92);
}

/** The last price change when it was recent (the list shows "↑ +x%"). */
export function recentChange(ph) {
  const s = ph?.steps;
  if (!s || s.length < 2) return null;
  const last = s[s.length - 1];
  return last.change_pct != null && last.from_date >= recentSince() ? last : null;
}

/** Small chip for a list row: ↑ +18% / ↓ −10%. */
export function ChangeChip({ step }) {
  if (!step) return null;
  const up = step.change_pct > 0;
  return html`<span class=${'mini-chip ' + (up ? 'tone-warn' : 'tone-good')} aria-label=${`Prijs ${up ? 'omhoog' : 'omlaag'} ${pct(step.change_pct)}`}>${up ? '↑' : '↓'} ${pct(step.change_pct)}</span>`;
}

/** A step line over real time: from the first price to today, a step on every change. */
function Steps({ steps }) {
  const W = 300, H = 64, PAD = 6;
  const day = (iso) => Date.parse(iso + 'T00:00:00Z');
  const t0 = day(steps[0].from_date), t1 = Math.max(day(todayISO()), t0 + 864e5);
  const vals = steps.map((s) => s.amount_cents);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const x = (iso) => PAD + (day(iso) - t0) / (t1 - t0) * (W - 2 * PAD);
  const y = (v) => (hi === lo ? H / 2 : PAD + (1 - (v - lo) / (hi - lo)) * (H - 2 * PAD));
  let d = `M${x(steps[0].from_date)},${y(vals[0])}`;
  steps.slice(1).forEach((s) => { d += ` H${x(s.from_date)} V${y(s.amount_cents)}`; });
  d += ` H${W - PAD}`;
  return html`<svg class="ph-steps" viewBox=${`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img"
      aria-label=${`Prijs van ${money(vals[0])} naar ${money(vals[vals.length - 1])}`}>
    <path d=${d} fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" />
  </svg>`;
}

export function PriceHistory({ ph }) {
  if (!ph || !ph.steps?.length) return null;
  const steps = ph.steps;
  const since = ph.since ? monthLabel(ph.since.slice(0, 7)) : null;
  const changed = steps.length > 1;
  return html`<div class="ph">
    ${changed && html`<div class="card ph-card">
      <div class="ph-head num">
        <span><b>${money(ph.current_cents)}</b> nu</span>
        <span class=${'ph-change' + (ph.change_pct > 0 ? ' is-up' : '')}>${pct(ph.change_pct)} sinds eerste</span>
      </div>
      <${Steps} steps=${steps} />
    </div>`}
    <${List} header="Prijsverloop">
      ${[...steps].reverse().map((s, i) => html`<${ListRow} key=${s.from_date}
        title=${i === steps.length - 1 ? `Eerste in Cents · ${shortDate(s.from_date)}` : shortDate(s.from_date)}
        value=${html`<span class="num">${money(s.amount_cents)}</span>${s.change_pct != null ? html` <span class=${'ph-step' + (s.change_pct > 0 ? ' is-up' : '')}>${pct(s.change_pct)}</span>` : ''}`} />`)}
      ${since && ph.paid_cents > 0 && html`<${ListRow} title=${`Betaald sinds ${since}`} value=${html`<span class="num">${euros(ph.paid_cents)}</span>`} />`}
    </${List}>
  </div>`;
}
