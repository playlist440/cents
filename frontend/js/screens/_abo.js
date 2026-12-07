// Vaste lasten, views Abonnementen and Controle (1.17).
// - Abonnementen (GET /subscriptions): every running subscription, recognised in the bank file or
//   entered by hand (credit card or private), with total per month and per year, rhythm, next
//   payment, since when and how the price went; "Gestopt?" apart; contracts > 1 year below.
// - Controle (GET /checklist): common fixed costs (Nibud and other public sources, see
//   classify/checklist.py) found or not, "hebben we niet" remembered; plus what may be sorted
//   wrongly: a one-off payment in a fixed bakje, a steady payment in a daily bakje.

import { html } from '../vendor/preact-htm.js';
import { api } from '../api.js';
import { useQuery, categoryById, invalidate } from '../store.js';
import { navigate } from '../router.js';
import { euros, money, shortDate, freqLabel, monthLabel, plural } from '../format.js';
import { List, ListRow } from '../components/List.js';
import { EmptyState, Skeleton } from '../components/Feedback.js';
import { openMenu } from '../components/Menu.js';
import { toast } from '../components/Toast.js';
import { openTransaction } from '../shell/actions.js';
import { openSubscription } from './_subs.js';
import { ContractsList } from './_bespaar.js';

const cat = (id) => categoryById(id) || { emoji: '📦', color: 'gray', name: 'Overig' };
const loading = html`<div class="inset" aria-busy="true" aria-label="Laden">${[0, 1, 2, 3].map(() => html`<div class="row"><span class="row-main"><${Skeleton} w="60%" h=${15} /></span></div>`)}</div>`;
const failed = (error, reload) => html`<${EmptyState} emoji="🔁" title="Laadt niet" subtitle=${error.message} action=${{ label: 'Probeer opnieuw', variant: 'tinted', onClick: () => reload() }} />`;
const PAID = { card: 'creditcard', private: 'privé' };

/* ---------- Abonnementen ---------- */

function priceLine(prices) {
  if (prices.length < 2) return null;
  return prices.map((p) => money(Math.abs(p.amount_cents))).join(' → ');
}

function AboRow({ it, onPick }) {
  const c = cat(it.category_id);
  const ended = it.status === 'ended';
  const bits = [
    it.frequency !== 'monthly' ? freqLabel(it.frequency) || '' : '',
    ended ? (it.last_date ? `laatst ${shortDate(it.last_date)}` : '') : it.next_date ? `volgende ${shortDate(it.next_date)}` : '',
    it.since ? `sinds ${monthLabel(it.since.slice(0, 7), { short: true })}` : '',
    PAID[it.paid] || '',
  ].filter(Boolean);
  const prices = priceLine(it.prices || []);
  return html`<${ListRow} emoji=${c.emoji} color=${c.color} chevron onClick=${() => onPick(it)}
    title=${html`${it.name}${ended ? html` <span class="mini-chip tone-info">Gestopt?</span>` : ''}${it.status === 'new' ? html` <span class="mini-chip tone-good">Nieuw</span>` : ''}`}
    subtitle=${html`${bits.join(' · ')}${prices ? html`<span class="abo-prices num"> · ${prices}</span>` : ''}`}
    value=${html`<span class="num">${money(Math.abs(it.per_month_cents))}</span><span class="abo-unit">/mnd</span>`} />`;
}

export function AboView({ onPick }) {
  const { data, error, reload } = useQuery('subscriptions', () => api.subscriptions());
  if (!data) return error ? failed(error, reload) : loading;
  return html`<div class="abo">
    <section class="abo-hero" aria-label="Abonnementen">
      <div class="abo-total num"><b>${euros(data.per_month_cents)}</b> per maand · ${euros(data.per_year_cents)} per jaar</div>
      <div class="abo-count">${plural(data.count, 'abonnement', 'abonnementen')}</div>
    </section>
    ${data.items.length
      ? html`<${List}>${data.items.map((it) => html`<${AboRow} key=${it.key} it=${it} onPick=${onPick} />`)}</${List}>`
      : html`<${EmptyState} emoji="🔁" title="Nog geen abonnementen" />`}
    ${data.stopped.length > 0 && html`<${List} header="Gestopt?">
      ${data.stopped.map((it) => html`<${AboRow} key=${it.key} it=${it} onPick=${onPick} />`)}
    </${List}>`}
    <${List}><${ListRow} icon="plus" title="Abonnement toevoegen" tint onClick=${() => openSubscription()} /></${List}>
    <${ContractsList} />
  </div>`;
}

/* ---------- Controle ---------- */

const STATUS = {
  found: { text: 'Gevonden', tone: 'good' },
  missing: { text: 'Niet gevonden', tone: 'warn' },
  absent: { text: 'Hebben we niet', tone: 'info' },
};

function CheckRow({ e, onPick, reload }) {
  const st = e.status === 'missing' && !e.basic ? { text: 'Niet gevonden', tone: 'info' } : STATUS[e.status];
  const setAbsent = async (absent) => {
    try { await api.checklistAbsent(e.key, absent); invalidate(); reload(); toast({ text: absent ? `${e.name}: hebben we niet` : `${e.name}: weer op de lijst`, icon: 'check' }); } catch (err) { toast({ text: err.message, icon: 'warning' }); }
  };
  const open = (ev) => {
    if (e.item) return onPick(e.item);
    if (e.payment) return openTransaction(e.payment.id);
    if (e.status === 'absent') return openMenu(ev.currentTarget, [{ label: 'Hebben we toch', icon: 'undo', onSelect: () => setAbsent(false) }]);
    return openMenu(ev.currentTarget, [
      { label: 'Zoek betalingen', icon: 'search', onSelect: () => navigate('/transacties', { query: { q: e.name.split(/[ (]/)[0] } }) },
      { label: 'Abonnement toevoegen…', icon: 'plus', onSelect: () => openSubscription(null, { name: e.name.replace(/ \(.*\)$/, '') }) },
      { label: 'Hebben we niet', icon: 'xmark', onSelect: () => setAbsent(true) },
    ]);
  };
  const value = e.item ? html`<span class="num">${money(Math.abs(e.item.per_month_cents))}</span><span class="abo-unit">/mnd</span>`
    : e.payment ? html`<span class="num">${shortDate(e.payment.date)}</span>` : null;
  const sub = e.item ? e.item.name : e.payment ? `${e.payment.name} · ${money(Math.abs(e.payment.amount_cents))}` : null;
  return html`<${ListRow} class=${'chk-row is-' + e.status} chevron=${!!(e.item || e.payment)} onClick=${open}
    title=${e.status === 'found' ? e.name : html`${e.name} <span class=${'mini-chip tone-' + st.tone}>${st.text}</span>`} subtitle=${sub} value=${value} />`;
}

export function ControleView({ onPick }) {
  const { data, error, reload } = useQuery('checklist', () => api.checklist());
  if (!data) return error ? failed(error, reload) : loading;
  const { counts, signals } = data;
  const total = counts.found + counts.missing + counts.absent;
  return html`<div class="abo chk">
    <section class="abo-hero" aria-label="Controle">
      <div class="abo-total num"><b>${counts.found}</b> van ${total} gevonden</div>
      <div class="abo-count">${counts.missing ? `${counts.missing} niet gevonden` : 'Alles nagelopen'}${counts.absent ? ` · ${counts.absent} hebben we niet` : ''}</div>
    </section>
    ${signals.once_in_fixed.length > 0 && html`<${List} header="Eenmalig in een vast bakje" footer="Komt maar één keer voor. Eenmalig, of hoort het in een ander bakje?">
      ${signals.once_in_fixed.map((x) => {
        const c = cat(x.category_id);
        return html`<${ListRow} key=${x.id} emoji=${c.emoji} color=${c.color} title=${x.name} subtitle=${`${c.name} · ${shortDate(x.date)}`}
          value=${html`<span class="num">${money(Math.abs(x.amount_cents))}</span>`} chevron onClick=${() => openTransaction(x.id)} />`;
      })}
    </${List}>`}
    ${signals.looks_fixed.length > 0 && html`<${List} header="Lijkt een vaste last" footer="Komt steeds terug, maar staat in een dagelijks bakje.">
      ${signals.looks_fixed.map((x) => {
        const c = cat(x.category_id);
        return html`<${ListRow} key=${x.key} emoji=${c.emoji} color=${c.color} title=${x.name} subtitle=${`${c.name} · ${freqLabel(x.frequency) || ''}`}
          value=${html`<span class="num">${money(Math.abs(x.per_month_cents))}</span><span class="abo-unit">/mnd</span>`} chevron onClick=${() => onPick(x)} />`;
      })}
    </${List}>`}
    ${data.sections.map((s) => html`<${List} key=${s.name} header=${s.name}>
      ${s.items.map((e) => html`<${CheckRow} key=${e.key} e=${e} onPick=${onPick} reload=${reload} />`)}
    </${List}>`)}
  </div>`;
}

