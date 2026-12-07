// What used to be the Besparen screen (until 1.15), split up in 1.16 (GET /besparen, unchanged):
// - Vaste lasten › "Om naar te kijken": duurder geworden, abonnementen, contracten > 1 jaar.
//   Prijsstijgingen move to Beoordelen in a later step.
// - Inzichten › Opvallend: achteraf betalen (a debt, first and orange), bakjes boven vorig jaar,
//   bank- en koerskosten.
// Cents does not know prices elsewhere: it shows what costs money every year, never a promise.

import { html } from '../vendor/preact-htm.js';
import { api } from '../api.js';
import { useQuery, categoryById } from '../store.js';
import { navigate } from '../router.js';
import { openSubscription } from './_subs.js';
import { euros, money, shortDate, monthLabel, plural } from '../format.js';
import { List, ListRow } from '../components/List.js';
import { EmptyState, Skeleton } from '../components/Feedback.js';

const perYear = (c) => html`<span class="num">${euros(c)}/jaar</span>`;
const emojiOf = (id) => categoryById(id)?.emoji || '📦';
const colorOf = (id) => categoryById(id)?.color || 'gray';
const recurring = (it) => (it.manual ? openSubscription(it) : navigate('/transacties', { query: { merchant_key: it.merchant_key } }));

const useBesparen = () => useQuery('besparen', () => api.besparen());
const loading = html`<div class="inset" aria-busy="true" aria-label="Laden">${[0, 1, 2].map(() => html`<div class="row"><span class="row-main"><${Skeleton} w="60%" h=${15} /></span></div>`)}</div>`;

/** Vaste lasten, view "Om naar te kijken". */
export function KijkView() {
  const { data: b, error, reload } = useBesparen();
  if (!b) {
    return error
      ? html`<${EmptyState} emoji="💡" title="Laadt niet" subtitle=${error.message} action=${{ label: 'Probeer opnieuw', variant: 'tinted', onClick: () => reload() }} />`
      : loading;
  }
  const { price_rises: rises, subscriptions: subs, contracts } = b;
  if (!rises.items.length && !subs.items.length && !contracts.items.length) {
    return html`<${EmptyState} emoji="🌱" title="Niets om naar te kijken" />`;
  }
  return html`<div class="bsp">
    ${rises.items.length > 0 && html`<${List} header="Duurder geworden · 12 mnd">
      ${rises.items.map((it) => html`<${ListRow} key=${it.key} emoji=${emojiOf(it.category_id)} color=${colorOf(it.category_id)} title=${it.name}
        subtitle=${`${money(it.from_cents)} → ${money(it.to_cents)} sinds ${shortDate(it.since)}`} value=${html`<span class="num">${money(it.extra_per_year_cents, { whole: true, signed: true })}/jaar</span>`}
        chevron onClick=${() => recurring(it)} />`)}
    </${List}>`}

    ${subs.items.length > 0 && html`<${List} header=${`Abonnementen · ${euros(subs.per_year_cents)} per jaar`}>
      ${subs.items.map((it) => html`<${ListRow} key=${it.key} emoji=${emojiOf(it.category_id)} color=${colorOf(it.category_id)} title=${it.name}
        subtitle=${`${money(Math.abs(it.per_month_cents))} per maand${it.new ? ' · nieuw' : ''}`} value=${perYear(it.per_year_cents)}
        chevron onClick=${() => recurring(it)} />`)}
    </${List}>`}

    ${contracts.items.length > 0 && html`<${List} header="Contracten · langer dan een jaar">
      ${contracts.items.map((it) => html`<${ListRow} key=${it.key} emoji=${emojiOf(it.category_id)} color=${colorOf(it.category_id)} title=${it.name}
        subtitle=${`sinds ${monthLabel(it.since.slice(0, 7))}`} value=${perYear(it.per_year_cents)} chevron onClick=${() => recurring(it)} />`)}
    </${List}>`}
  </div>`;
}

/** Inzichten, section Opvallend: renders nothing while loading or when nothing stands out. */
export function Opvallend() {
  const { data: b } = useBesparen();
  if (!b) return null;
  const { later, higher, fees } = b;
  if (!later.items.length && !higher.items.length && !(fees.per_year_cents > 0)) return null;
  return html`<div class="bsp">
    ${later.items.length > 0 && html`<${List} header="Achteraf betalen · 3 mnd" class="bsp-later">
      ${later.items.map((x) => html`<${ListRow} key=${x.name} icon="clock" iconColor="orange" title=${x.name}
        subtitle=${`${plural(x.count, 'betaling', 'betalingen')} · laatst ${shortDate(x.last_date)}`} value=${html`<span class="num">${euros(x.cents)}</span>`}
        chevron onClick=${() => navigate('/transacties', { query: { q: x.name.split(' ')[0] } })} />`)}
      <${ListRow} title="Als schuld toevoegen" tint chevron onClick=${() => navigate('/vermogen')} />
    </${List}>`}

    ${higher.items.length > 0 && html`<${List} header="Meer dan vorig jaar · 6 mnd">
      ${higher.items.map((x) => {
        const cat = categoryById(x.category_id) || { name: 'Bakje' };
        return html`<${ListRow} key=${x.category_id} emoji=${emojiOf(x.category_id)} color=${colorOf(x.category_id)} title=${cat.name}
          subtitle=${`${euros(x.now_cents)} per maand, was ${euros(x.then_cents)}`} value=${html`<span class="num">${money(x.extra_per_year_cents, { whole: true, signed: true })}/jaar</span>`}
          chevron onClick=${() => navigate(`/overzicht/bakje/${x.category_id}`)} />`;
      })}
    </${List}>`}

    ${fees.per_year_cents > 0 && html`<${List} header="Kosten · 12 mnd">
      ${fees.bank_cents > 0 && html`<${ListRow} icon="creditcard" iconColor="gray" title="Bankkosten" value=${html`<span class="num">${euros(fees.bank_cents)}</span>`}
        chevron onClick=${() => navigate('/transacties', { query: { method: 'fee', from: fees.since } })} />`}
      ${fees.fx_cents > 0 && html`<${ListRow} icon="euro" iconColor="gray" title="Wisselkoerskosten" value=${html`<span class="num">${euros(fees.fx_cents)}</span>`}
        chevron onClick=${() => navigate('/transacties', { query: { q: 'koers', from: fees.since } })} />`}
    </${List}>`}
  </div>`;
}
