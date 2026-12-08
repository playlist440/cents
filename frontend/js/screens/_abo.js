// Vaste lasten, views Abonnementen and Checklist (1.17; Checklist was "Controle" until 1.20).
// - Abonnementen (GET /subscriptions): every running subscription, recognised in the bank file or
//   entered by hand (credit card or private), with total per month and per year, rhythm, next
//   payment, since when and how the price went; "Gestopt?" apart; contracts > 1 year below.
// - Checklist (GET /checklist): common fixed costs (Nibud and other public sources, see
//   classify/checklist.py) found or not, "hebben we niet" remembered; plus what may be sorted
//   wrongly: a one-off payment in a fixed bakje, a steady payment in a daily bakje. A post holds
//   every fixed cost that fits (opens to show them); "Koppel betaling…" links a counterparty by
//   hand (1.28).

import { html, useEffect, useState } from '../vendor/preact-htm.js';
import { listAction } from '../anim.js';
import { api } from '../api.js';
import { useQuery, categoryById, invalidate } from '../store.js';
import { navigate, openSheet } from '../router.js';
import { euros, money, shortDate, freqLabel, plural } from '../format.js';
import { List, ListRow } from '../components/List.js';
import { EmptyState, Skeleton } from '../components/Feedback.js';
import { openMenu } from '../components/Menu.js';
import { Sheet } from '../components/Sheet.js';
import { SearchField } from '../components/Controls.js';
import { toast } from '../components/Toast.js';
import { openTransaction } from '../shell/actions.js';
import { openSubscription } from './_subs.js';
import { recentChange, ChangeChip } from './_price.js';
import { ContractsList } from './_bespaar.js';

const cat = (id) => categoryById(id) || { emoji: '📦', color: 'gray', name: 'Overig' };
const loading = html`<div class="inset" aria-busy="true" aria-label="Laden">${[0, 1, 2, 3].map(() => html`<div class="row"><span class="row-main"><${Skeleton} w="60%" h=${15} /></span></div>`)}</div>`;
const failed = (error, reload) => html`<${EmptyState} emoji="🔁" title="Laadt niet" subtitle=${error.message} action=${{ label: 'Probeer opnieuw', variant: 'tinted', onClick: () => reload() }} />`;
const PAID = { card: 'creditcard', private: 'privé' };

/* ---------- Abonnementen ---------- */

// A yearly (or half-yearly) price reads as one: € 1.249/jaar with ≈ € 104/mnd under it (C4).
const LONG = new Set(['yearly', 'half-year']);
const perValue = (it) => (LONG.has(it.frequency)
  ? html`<span class="num">${euros(Math.abs(it.per_year_cents ?? it.per_month_cents * 12))}</span><span class="abo-unit">/jaar</span>`
  : html`<span class="num">${money(Math.abs(it.per_month_cents))}</span><span class="abo-unit">/mnd</span>`);

function AboRow({ it, onPick }) {
  const c = cat(it.category_id);
  const ended = it.status === 'ended';
  const long = LONG.has(it.frequency);
  // compact (C2): rhythm only when not monthly, the next (or last) payment; "sinds" and the
  // price history are in the detail
  const bits = [
    it.frequency !== 'monthly' ? freqLabel(it.frequency) || '' : '',
    ended ? (it.last_date ? `laatst ${shortDate(it.last_date)}` : '') : it.next_date ? `volgende ${shortDate(it.next_date)}` : '',
    long ? `≈ ${euros(Math.abs(it.per_month_cents))}/mnd` : '',
  ].filter(Boolean);
  const value = perValue(it);
  return html`<${ListRow} flip=${'a' + it.key} emoji=${c.emoji} color=${c.color} chevron onClick=${() => onPick(it)}
    title=${html`<span class="abo-name">${it.name}</span>${PAID[it.paid] ? html` <span class="mini-chip tone-info">${PAID[it.paid]}</span>` : ''}${ended ? html` <span class="mini-chip tone-info">Gestopt?</span>` : ''}${it.status === 'new' ? html` <span class="mini-chip tone-good">Nieuw</span>` : ''} <${ChangeChip} step=${recentChange(it.price_history)} />`}
    subtitle=${bits.join(' · ')} value=${value} />`;
}

export function AboView({ onPick }) {
  const { data, error, reload } = useQuery('subscriptions', () => api.subscriptions());
  if (!data) return error ? failed(error, reload) : loading;
  // privately paid ones are listed and in the total, but never budget money: apart (C1)
  const priv = data.items.filter((i) => i.paid === 'private').reduce((n, i) => n + Math.abs(i.per_month_cents), 0);
  const keys = new Set([...data.items, ...data.stopped].map((i) => i.key));
  return html`<div class="abo">
    <section class="vl-hero" aria-label="Abonnementen">
      <div class="vl-hero-amount rounded"><span class="num">${euros(data.per_month_cents - priv)}</span> <span class="vl-hero-unit">per maand</span></div>
      <div class="vl-hero-sub num">${[plural(data.count, 'abonnement', 'abonnementen'), `${euros(data.per_year_cents - priv * 12)} per jaar`, priv > 0 ? `+ ${euros(priv)} privé` : ''].filter(Boolean).join(' · ')}</div>
    </section>
    ${data.items.length
      ? html`<${List} motion>${data.items.map((it) => html`<${AboRow} key=${it.key} it=${it} onPick=${onPick} />`)}</${List}>`
      : html`<${EmptyState} emoji="🔁" title="Nog geen abonnementen" />`}
    ${data.stopped.length > 0 && html`<${List} header="Gestopt?" motion>
      ${data.stopped.map((it) => html`<${AboRow} key=${it.key} it=${it} onPick=${onPick} />`)}
    </${List}>`}
    <${List}><${ListRow} icon="plus" title="Vaste last toevoegen" tint onClick=${() => openSubscription()} /></${List}>
    <${ContractsList} skip=${keys} />
  </div>`;
}

/* ---------- Checklist ---------- */

// The label is the row's value (C3): "Niet gevonden" orange only for what almost every household
// has (`basic`), grey otherwise; "Hebben we niet" grey. A found post opens to show its fixed
// costs, "Koppel betaling…" and the links made by hand (1.28).
function CheckRow({ e, onPick, reload }) {
  const [opened, setOpened] = useState(false);
  const items = e.items || (e.item ? [e.item] : []);
  const setAbsent = async (absent, again = true) => {
    try {
      await api.checklistAbsent(e.key, absent); listAction(); invalidate(); reload();
      if (again) toast({ text: absent ? `${e.name}: hebben we niet` : `${e.name}: weer op de lijst`, icon: 'check', action: { label: 'Herstel', onClick: () => setAbsent(!absent, false) } });
    } catch (err) { toast({ text: err.message, icon: 'warning' }); }
  };
  const koppel = () => openLinkPicker(e, reload);
  const unlink = async (lk) => {
    try { await api.checklistUnlink(lk.id); invalidate(); reload(); toast({ text: `${lk.name} ontkoppeld`, icon: 'check' }); }
    catch (err) { toast({ text: err.message, icon: 'warning' }); }
  };
  const linkRows = (e.links || []).map((lk) => ({ label: `Ontkoppel ${lk.name}`, icon: 'xmark', onSelect: () => unlink(lk) }));
  const open = (ev) => {
    if (items.length) return setOpened(!opened);
    const koppelRow = { label: 'Koppel betaling…', icon: 'link', onSelect: koppel };
    if (e.included) {
      // paid together at another post (natelling M4 1.30): go there
      const go = () => document.querySelector(`[data-flip="k${e.included.key}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return openMenu(ev.currentTarget, [{ label: `Bekijk ${e.included.name}`, icon: 'search', onSelect: go }, koppelRow, ...linkRows]);
    }
    if (e.payment) return openMenu(ev.currentTarget, [{ label: 'Bekijk betaling', icon: 'search', onSelect: () => openTransaction(e.payment.id) }, koppelRow, ...linkRows]);
    if (e.status === 'absent') return openMenu(ev.currentTarget, [{ label: 'Hebben we toch', icon: 'undo', onSelect: () => setAbsent(false) }, koppelRow]);
    return openMenu(ev.currentTarget, [
      koppelRow,
      { label: 'Zoek betalingen', icon: 'search', onSelect: () => navigate('/transacties', { query: { q: e.name.split(/[ (]/)[0] } }) },
      { label: 'Vaste last toevoegen…', icon: 'plus', onSelect: () => openSubscription(null, { name: e.name.replace(/ \(.*\)$/, '') }) },
      { label: 'Hebben we niet', icon: 'xmark', onSelect: () => setAbsent(true) },
      ...linkRows,
    ]);
  };
  const many = items.length > 1;
  const value = items.length === 1 ? perValue(items[0])
    : many ? null
    : e.payment ? html`<span class="num">${shortDate(e.payment.date)}</span>`
    : e.included ? html`<span class="chk-label">Inbegrepen</span>`
    : e.status === 'absent' ? html`<span class="chk-label">Hebben we niet</span>`
    : html`<span class=${'chk-label' + (e.basic ? ' is-warn' : '')}>Niet gevonden</span>`;
  const sub = many ? `${items.length} posten · ${euros(Math.abs(e.per_month_cents))} per maand`
    : items.length ? items[0].name : e.payment ? `${e.payment.name} · ${money(Math.abs(e.payment.amount_cents))}`
    : e.included ? `inbegrepen bij ${e.included.name} (${e.included.party})` : null;
  return html`
    <${ListRow} flip=${'k' + e.key} class=${'chk-row is-' + e.status + (items.length ? ' is-fold' + (opened ? ' is-open' : '') : '')} chevron onClick=${open}
      title=${e.name} subtitle=${sub} value=${value} label=${items.length ? `${e.name}, ${opened ? 'klap in' : 'klap uit'}` : null} />
    ${opened && items.map((it) => {
      const c = cat(it.category_id);
      return html`<${ListRow} key=${it.key} class="chk-sub" emoji=${c.emoji} color=${c.color} title=${it.name} value=${perValue(it)} chevron onClick=${() => onPick(it)} />`;
    })}
    ${opened && (e.links || []).map((lk) => html`<${ListRow} key=${'l' + lk.id} class="chk-sub" icon="link" title=${lk.name} value=${html`<span class="chk-label">Ontkoppel</span>`} onClick=${() => unlink(lk)} />`)}
    ${opened && html`<${ListRow} class="chk-sub" icon="plus" title="Koppel betaling…" tint onClick=${koppel} />`}`;
}

/** "Koppel betaling…": pick a fixed cost or a payment; its counterparty belongs to post `e`. */
function openLinkPicker(e, reload) {
  openSheet(LinkPickerSheet, { e, reload });
}

function LinkPickerSheet({ e, reload, close }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState(null);
  const { data: rec } = useQuery('recurring', () => api.recurring());
  const needle = q.trim().toLowerCase();
  useEffect(() => {
    if (needle.length < 2) { setFound(null); return undefined; }
    let live = true;
    const t = setTimeout(() => api.transactions({ q: needle, limit: 40 })
      .then((r) => {
        // one row per counterparty (the latest payment): a link is per counterparty
        const seen = new Set();
        if (live) setFound(r.items.filter((x) => { const k = x.merchant_key || x.counterparty_iban; if (x.amount_cents >= 0 || seen.has(k)) return false; seen.add(k); return true; }));
      }).catch(() => live && setFound([])), 200);
    return () => { live = false; clearTimeout(t); };
  }, [needle]);
  const fixed = ((rec && rec.items) || []).filter((i) => i.direction === 'out' && i.status !== 'ended' && !i.own_account
    && (!needle || i.name.toLowerCase().includes(needle))).slice(0, 30);
  const pick = async (body, name) => {
    try {
      await api.checklistLink(e.key, body); close(); invalidate(); reload();
      toast({ text: `${name} hoort bij ${e.name}`, icon: 'check' });
    } catch (err) { toast({ text: err.message, icon: 'warning' }); }
  };
  return html`<${Sheet} title=${e.name} detents=${['medium', 'large']}>
    <div class="sheet-pad">
      <div class="tx-pick-search"><${SearchField} value=${q} onInput=${setQ} placeholder="Zoek betaling" autoFocus /></div>
      ${fixed.length > 0 && html`<${List} header="Vaste lasten">${fixed.map((i) => {
        const c = cat(i.category_id);
        return html`<${ListRow} key=${i.key} emoji=${c.emoji} color=${c.color} title=${i.name} value=${perValue(i)} onClick=${() => pick({ recurring_key: i.key }, i.name)} />`;
      })}</${List}>`}
      ${found && html`<${List} header="Betalingen">${found.length ? found.map((t) => {
        const c = cat(t.category_id);
        return html`<${ListRow} key=${t.id} emoji=${c.emoji} color=${c.color} title=${t.merchant_name || t.description} subtitle=${shortDate(t.date)}
          value=${html`<span class="num">${money(Math.abs(t.amount_cents))}</span>`} onClick=${() => pick({ transaction_id: t.id }, t.merchant_name || t.description)} />`;
      }) : html`<${ListRow} title="Niets gevonden" />`}</${List}>`}
    </div>
  </${Sheet}>`;
}

export function ChecklistView({ onPick }) {
  const { data, error, reload } = useQuery('checklist', () => api.checklist());
  if (!data) return error ? failed(error, reload) : loading;
  const { counts, signals } = data;
  const total = counts.found + counts.missing + counts.absent;
  return html`<div class="abo chk">
    <section class="vl-hero" aria-label="Checklist">
      <div class="vl-hero-amount rounded"><span class="num">${counts.found} van ${total}</span> <span class="vl-hero-unit">gevonden</span></div>
      ${counts.absent > 0 && html`<div class="vl-hero-sub num">${counts.absent} hebben we niet</div>`}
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
          value=${perValue(x)} chevron onClick=${() => onPick(x)} />`;
      })}
    </${List}>`}
    ${data.sections.map((s) => html`<${List} key=${s.name} header=${s.name} motion>
      ${s.items.map((e) => html`<${CheckRow} key=${e.key} e=${e} onPick=${onPick} reload=${reload} />`)}
    </${List}>`)}
  </div>`;
}

