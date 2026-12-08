// Vermogen drill-down (push from Vermogen): the history of one item over time on a draggable
// time axis (1.31, charts/pan.js) with period chips (1M · 3M · 1J · 5J · Alles) as quick jumps.
//   #/vermogen/rekening/:id   bank account, savings, credit card (balance per day)
//   #/vermogen/belegging/:id  investment account: value and ingelegd, results, funds
//   #/vermogen/beleggingen    all investments: value and ingelegd, accounts, funds
//   #/vermogen/fonds/:isin    one fund over all accounts: value and aankoopwaarde, trades
//   #/vermogen/woning         overwaarde (home value − estimated mortgage debt)
//   #/vermogen/bezit/:id      pension, debt, other possession
// "Wijzig" opens the existing sheet of the item. Series: GET /networth/.../history.

import { html, useEffect, useRef, useState } from '../vendor/preact-htm.js';
import { api } from '../api.js';
import { useQuery, useStore } from '../store.js';
import { navigate, openSheet } from '../router.js';
import { money, euros, longDate, shortDate, monthLabel, daysBetween, todayISO, number } from '../format.js';
import { Screen, NavButton } from '../components/Screen.js';
import { Card } from '../components/Card.js';
import { List, ListRow, Section } from '../components/List.js';
import { Segmented } from '../components/Controls.js';
import { Skeleton, EmptyState } from '../components/Feedback.js';
import { LineChart } from '../charts/LineChart.js';
import { usePanZoom, tOf, periodLabel, DAY } from '../charts/pan.js';
import { TxRow } from '../components/TxRow.js';
import { openTransaction } from '../shell/actions.js';
import { useLayout } from '../hooks.js';
import { colorVar } from '../colors.js';
import { AccountSheet, AssetSheet, TYPES } from './vermogen.js';
import { HoldingsPart, TradeRows, resultText, Allocation, PositionRow, FundTile, fundName } from './_holdings.js';

const typeColor = (t) => (TYPES.find((x) => x.type === t) || TYPES[0]).color;

const SPANS = { '1m': 31, '3m': 92, '1j': 366, '5j': 1827 };
/** One series for the draggable axis: the whole history (weeks or months) with the last year in
 *  weeks and the last 3 months in days laid over it — the finer point wins on the same day. */
export async function loadPannable(load) {
  const [all, ...fine] = await Promise.all(['all', '1j', '3m'].map((r) => load(r)));
  const by = new Map();
  for (const h of [all, ...fine]) for (const p of h.points || []) by.set(p.date, p);
  return { ...all, points: [...by.values()].sort((a, b) => (a.date < b.date ? -1 : 1)) };
}

/** Ranges that show something new for a series starting on `first` (the widest one is Alles). */
function rangesFor(first) {
  const span = first ? daysBetween(first, todayISO()) : 0;
  return [['1m', '1M'], span > 31 && ['3m', '3M'], span > 92 && ['1j', '1J'], span > 5 * 365 + 2 && ['5j', '5J'], span > 366 && ['all', 'Alles']].filter(Boolean);
}

/** Buys and sells as chart markers: each trade on the first point on or after its day. */
function tradeMarkers(pts, trades = []) {
  if (!pts.length || !trades.length) return [];
  const by = new Map();
  for (const t of trades) {
    if (t.date < pts[0].date || t.date > pts.at(-1).date) continue;
    const i = pts.findIndex((p) => p.date >= t.date);
    if (i < 0) continue;
    const kind = t.quantity > 0 ? 'buy' : 'sell';
    const m = by.get(i + kind) || { i, kind, n: 0, cents: 0, qty: 0 };
    m.n += 1; m.cents += Math.abs(t.value_eur_cents || 0); m.qty += Math.abs(t.quantity || 0);
    by.set(i + kind, m);
  }
  return [...by.values()].map((m) => ({ ...m, text: `${m.kind === 'buy' ? 'Koop' : 'Verkoop'} ${number(Math.round(m.qty * 10000) / 10000)} stuks · ${euros(m.cents)}` }));
}

/**
 * The chart card: label, value (scrubbed point or the last one), a second figure (ingelegd /
 * woning, or the change over the period), the line chart and the period control.
 *   load(range) -> Promise<history>, compare: { key, label } for the dashed second line.
 *   trades: buys and sells to mark on the line; priceView: a Waarde | Koers switch (points carry
 *   price_cents), the koers line without the dashed one, its change over the period in € and %.
 */
export function HistoryCard({ qkey, load, label, color = 'var(--tint)', compare = null, onData, trades = null, priceView = false, step = false }) {
  const desk = useLayout() === 'wide';
  const [scrub, setScrub] = useState(null);
  const [view, setView] = useState('value');
  const q = useQuery(`${qkey}:pan`, () => loadPannable(load));
  const keep = useRef(null);
  if (q.data) keep.current = q.data;
  const data = q.data || keep.current;
  useEffect(() => { if (data && onData) onData(data); }, [data]);
  const all0 = data?.points || [];
  const pan = usePanZoom({ min: all0.length ? tOf(all0[0].date) : null, max: all0.length ? tOf(all0.at(-1).date) : null, minSpan: 14 * DAY, span: SPANS['1j'] * DAY });
  const Wrap = desk ? 'div' : Card;
  const cls = desk ? 'dk-card vm-hist' : 'vm-hist';

  if (!data) {
    return html`<${Wrap} class=${cls}>${q.error
      ? html`<${EmptyState} icon="warning" title="Laadt niet" subtitle=${q.error.message} action=${{ label: 'Probeer opnieuw', variant: 'tinted', onClick: () => q.reload() }} />`
      : html`<${Skeleton} w=${90} h=${15} /><${Skeleton} w=${180} h=${34} r=${10} style=${{ margin: '8px 0' }} /><${Skeleton} h=${desk ? 240 : 170} r=${12} />`}</${Wrap}>`;
  }
  const opts = rangesFor(data.first_date);
  const all = data.points || [];
  const canPrice = priceView && all.some((p) => p.price_cents != null);
  const price = canPrice && view === 'price';
  const pts = price ? all.filter((p) => p.price_cents != null).map((p) => ({ ...p, value_cents: p.price_cents })) : all;
  const title = price ? 'Koers' : label;
  const cmpDef = price ? null : compare;
  if (!pts.length) {
    return html`<${Wrap} class=${cls}><div class="vm-hist-label">${title}</div><div class="vm-hist-value rounded num">—</div></${Wrap}>`;
  }
  // what the window shows: its first and last point carry the change over the period
  const inWin = pts.filter((p) => { const t = tOf(p.date); return t >= pan.t0 - DAY / 2 && t <= pan.t1 + DAY / 2; });
  const first = inWin[0] || pts[0];
  const last = inWin.at(-1) || pts.at(-1);
  const sel = scrub != null && pts[scrub] ? pts[scrub] : last;
  const monthly = pan.t1 - pan.t0 > 400 * DAY;
  const short = (d) => (monthly ? monthLabel(d.slice(0, 7), { short: true }) : shortDate(d));
  const points = pts.map((p) => ({ label: longDate(p.date), short: short(p.date), value: p.value_cents, t: tOf(p.date) }));
  const period = periodLabel(pan.t0, pan.t1);
  const cmp = cmpDef ? pts.map((p) => p[cmpDef.key] ?? null) : null;
  const hasCmp = cmp && cmp.every((v) => v != null);
  const diff = sel.value_cents - first.value_cents;
  // an investment line: the rendement over the shown period, as investment apps put it under the
  // value: the change in value minus what was put in meanwhile (for the koers: just its change),
  // green or red, and the line in that colour; ingelegd stays the dashed line
  const invest = (cmpDef?.key === 'invested_cents' && hasCmp) || price;
  const put = invest && !price ? (sel[cmpDef.key] || 0) - (first[cmpDef.key] || 0) : 0;
  // one fund: what a sale realised stays part of the result (services/history.py security)
  const realised = invest && !price ? (sel.realised_cents || 0) - (first.realised_cents || 0) : 0;
  const gain = invest ? diff - put + realised : null;
  const base = invest ? first.value_cents + Math.max(0, put) : 0;
  const rangeName = { '1m': 'afgelopen maand', '3m': 'afgelopen 3 maanden', '1j': 'afgelopen jaar', '5j': 'afgelopen 5 jaar', all: 'sinds begin' };
  // a chip is lit while the window is exactly its period, ending now
  const range = opts.map(([v]) => v).find((v) => (v === 'all' ? pan.is(pan.max - pan.min) : pan.is(SPANS[v] * DAY)));
  const lineColor = invest && pts.length > 1 ? (gain >= 0 ? 'var(--green)' : 'var(--red)') : color;
  const markers = trades ? tradeMarkers(pts, trades) : [];
  const here = scrub != null ? markers.filter((m) => m.i === scrub) : [];
  const pick = (r) => { pan.jump(r === 'all' ? pan.max - pan.min : SPANS[r] * DAY); setScrub(null); };
  const seg = opts.length > 1 && html`<${Segmented} value=${range ?? null} onChange=${pick} options=${opts} label="Periode" size="small" />`;
  const atEnd = pan.atEnd();
  const when = range ? rangeName[range] : `sinds ${shortDate(first.date)}`;
  const viewSeg = canPrice && html`<${Segmented} value=${view} onChange=${(v) => { setView(v); setScrub(null); }} options=${[['value', 'Waarde'], ['price', 'Koers']]} label="Lijn" size="small" />`;
  return html`<${Wrap} class=${cls} style=${{ '--c': lineColor }}>
    <div class="vm-hist-top">
      <div>
        <div class="vm-hist-label">${scrub != null ? longDate(sel.date) : title}${data.estimated ? html` <span class="vm-hist-est">geschat</span>` : ''}</div>
        <div class="vm-hist-value rounded num">${money(sel.value_cents, { negative: true, whole: !!data.estimated })}</div>
        ${invest && pts.length > 1 && html`<div class=${'vm-hist-gain num ' + (gain >= 0 ? 'is-income' : 'is-expense')}>
          ${money(gain, { signed: true, negative: true })}${base > 0 ? ` (${resultText(0, gain / base).replace(/^[^·]*· /, '')})` : ''}
          <span class="vm-hist-when">${scrub != null ? `tot ${shortDate(sel.date)}` : when}</span></div>`}
        <div class="vm-hist-sub num">${here.length
          ? here.map((m) => html`<span class=${'vm-hist-trade is-' + m.kind}>${m.text}</span>`)
          : hasCmp
          ? html`${cmpDef.label} ${money(sel[cmpDef.key], { negative: true })}`
          : !invest && pts.length > 1 && (sel.date !== first.date) && html`<span class=${diff > 0 ? 'is-income' : ''}>${money(diff, { signed: true, negative: true })}</span> sinds ${shortDate(first.date)}`}</div>
      </div>
      ${desk && (seg || viewSeg) && html`<div class="vm-hist-range">${viewSeg}${seg}</div>`}
    </div>
    ${pts.length > 1 ? html`<div class="vm-hist-chart">
      <${LineChart} points=${points} compare=${hasCmp ? cmp : null} compareLabel=${cmpDef?.label || ''} color=${lineColor}
        scrub=${scrub} onScrub=${setScrub} height=${desk ? 260 : 180} axis=${desk} markers=${markers}
        step=${step} baseline=${step ? 'zero' : 'min'} pan=${pan}
        label=${`${title}, ${period}, nu ${euros(pts.at(-1).value_cents)}. Pijltjes schuiven, plus en min zoomen.`} />
      <${PanBar} period=${period} atEnd=${atEnd} onNow=${() => { pan.toNow(); setScrub(null); }} />
    </div>` : null}
    ${(hasCmp || markers.length > 0) && html`<div class="vm-legend" aria-hidden="true"><span><i class="is-line"></i>${title}</span>${hasCmp && html`<span><i class="is-dash"></i>${cmpDef.label}</span>`}${markers.some((m) => m.kind === 'buy') && html`<span><i class="is-buy">K</i>Koop</span>`}${markers.some((m) => m.kind === 'sell') && html`<span><i class="is-sell">V</i>Verkoop</span>`}</div>`}
    ${!desk && (seg || viewSeg) && html`<div class="vm-range">${viewSeg}${seg}</div>`}
  </${Wrap}>`;
}

/** Under a draggable chart: the visible period, and "Nu" back to today when it is elsewhere. */
export function PanBar({ period, atEnd, onNow }) {
  return html`<div class="vm-pan">
    <span class="vm-pan-label" aria-live="polite">${period}</span>
    <button type="button" class=${'vm-now' + (atEnd ? ' is-hidden' : '')} onClick=${onNow} tabindex=${atEnd ? -1 : 0} aria-hidden=${atEnd ? 'true' : null}>Nu</button>
  </div>`;
}

const Row = ({ title, value, tone }) => html`<${ListRow} title=${title} value=${html`<span class=${'num' + (tone ? ' ' + tone : '')}>${value}</span>`} />`;
const toneOf = (c) => (c > 0 ? 'is-income' : c < 0 ? 'is-expense' : '');

function NotFound({ title, what }) {
  return html`<${Screen} title=${title} large=${false}>
    <${EmptyState} emoji="📈" title=${`${what} niet gevonden`} action=${{ label: 'Vermogen', variant: 'tinted', onClick: () => navigate('/vermogen') }} />
  </${Screen}>`;
}

/* ---------- One account ---------- */

// the use of a savings account (1.18), under the title when it is not plain saving (1.20)
const ROLE_LABEL = { fixed: 'Vast of deposito', other: 'Voor een ander · telt niet mee als eigen geld' };

export function VermogenRekening({ params }) {
  const id = Number(params.id);
  const boot = useStore((s) => s.boot);
  const nw = useQuery('networth', () => api.networth());
  const a = nw.data?.accounts.find((x) => x.id === id);
  // the same query as HoldingsPart: its trades mark the buys and sells on the line
  const holdings = useQuery(a?.type === 'investment' && a?.has_holdings ? `holdings:${id}` : null, () => api.holdings(id));
  if (nw.data && !a) return html`<${NotFound} title="Rekening" what="Rekening" />`;
  if (!a) return html`<${Screen} title="" large=${false}><${Skeleton} h=${240} r=${12} /></${Screen}>`;
  const invest = a.type === 'investment';
  const edit = html`<${NavButton} text="Wijzig" onClick=${() => openSheet(AccountSheet, { account: a })} />`;
  const role = a.type === 'savings' ? ROLE_LABEL[(boot?.accounts || []).find((x) => x.id === id)?.role] : null;
  return html`<${Screen} title=${a.name} trailing=${edit} class="vm-detail">
    ${role && html`<p class="vm-role">${role}</p>`}
    <${HistoryCard} qkey=${`hist:acc:${id}`} load=${(r) => api.accountHistory(id, r)} color=${colorVar(typeColor(a.type))}
      label=${invest ? 'Waarde' : a.type === 'credit' ? 'Open' : 'Saldo'} compare=${invest ? { key: 'invested_cents', label: 'Ingelegd' } : null}
      trades=${invest && a.has_holdings ? (holdings.data?.holdings || []).flatMap((h) => h.trades || []) : null}
      step=${!invest} />
    ${!invest && html`<${LastPayments} account=${a} />`}
    ${invest && (a.has_holdings
      ? html`<div class="vm-detail-part"><${HoldingsPart} account=${a} /></div>`
      : html`<${Section} title="Nu"><${List}>
          <${Row} title="Waarde" value=${money(a.balance_cents)} />
          <${Row} title="Ingelegd" value=${money(a.invested_cents || 0)} />
          ${a.result_cents != null && html`<${Row} title="Resultaat" value=${money(a.result_cents, { signed: true, negative: true })} tone=${toneOf(a.result_cents)} />`}
        </${List}></${Section}>`)}
  </${Screen}>`;
}

/** The next question after the line: which payments? The latest five, then all of them. */
function LastPayments({ account }) {
  const q = useQuery(`tx:acc:${account.id}`, () => api.transactions({ account_id: account.id, limit: 5 }));
  const items = q.data?.items || [];
  if (!q.data || !items.length) return null;
  return html`<${Section} title="Laatste betalingen"
      link=${{ label: 'Alle', onClick: () => navigate(`/transacties?account_id=${account.id}`) }}>
    <ul class="inset">${items.map((tx) => html`<${TxRow} key=${tx.id} tx=${tx} date onClick=${() => openTransaction(tx)} />`)}</ul>
  </${Section}>`;
}

/* ---------- All investments ---------- */

export function VermogenBeleggingen() {
  const [data, setData] = useState(null);
  const seen = (d) => { if (d !== data) setData(d); };
  const nw = useQuery('networth', () => api.networth());
  const accs = (nw.data?.accounts || []).filter((x) => x.type === 'investment');
  const invested = accs.reduce((t, x) => t + (x.invested_cents || 0), 0);
  const known = accs.filter((x) => x.result_cents != null);
  const result = known.reduce((t, x) => t + x.result_cents, 0);
  return html`<${Screen} title="Beleggingen" class="vm-detail">
    <${HistoryCard} qkey="hist:inv" load=${(r) => api.investmentsHistory(r)} color=${colorVar('indigo')} onData=${seen}
      label="Waarde" compare=${{ key: 'invested_cents', label: 'Ingelegd' }} />
    ${data?.funds?.length > 0 && html`<${Allocation} funds=${data.funds} />`}
    ${data?.funds?.length > 0 && html`<${Section} title="Posities"><${List}>
      ${data.funds.slice().sort((a, b) => (b.quantity > 0) - (a.quantity > 0) || b.value_cents - a.value_cents).map((f) => html`<${FundLink} key=${f.isin} f=${f} />`)}
    </${List}></${Section}>`}
    ${accs.length > 0 && html`<${Section} title="Rekeningen"><${List}>
      ${accs.map((x) => html`<${ListRow} key=${x.id} icon="arrow-up-right" iconColor="indigo" title=${x.name}
        subtitle=${x.invested_cents != null ? html`<span class="num">ingelegd ${euros(x.invested_cents)}</span>` : null}
        value=${html`<span class="vm-value"><span class="num vm-balance">${money(x.balance_cents, { negative: true })}</span>
          ${x.result_cents != null && html`<span class=${'num vm-result ' + toneOf(x.result_cents)}>${resultText(x.result_cents, x.result_pct)}</span>`}</span>`}
        chevron onClick=${() => navigate(`/vermogen/belegging/${x.id}`)} label=${`${x.name}, ${money(x.balance_cents)}`} />`)}
    </${List}></${Section}>`}
    ${accs.length > 0 && html`<${Section} title="Resultaat"><${List}>
      ${known.length > 0 && html`<${Row} title="Resultaat" value=${resultText(result, invested > 0 ? result / invested : null)} tone=${toneOf(result)} />`}
      <${Row} title="Ingelegd" value=${money(invested)} />
    </${List}></${Section}>`}
  </${Screen}>`;
}

function FundLink({ f }) {
  const held = f.quantity > 0;
  return html`<${PositionRow} f=${f} sub=${held ? `${number(Math.round(f.quantity * 10000) / 10000)} stuks` : ''} />`;
}

/* ---------- One fund ---------- */

export function VermogenFonds({ params }) {
  const isin = String(params.isin || '').toUpperCase();
  const [data, setData] = useState(null);
  const [missing, setMissing] = useState(false);
  const seen = (d) => { if (d !== data) setData(d); };
  const nw = useQuery('networth', () => api.networth());
  const load = (r) => api.securityHistory(isin, r).catch((err) => { if (err.status === 404) setMissing(true); throw err; });
  if (missing) return html`<${NotFound} title="Fonds" what="Fonds" />`;
  const f = data?.fund;
  const name = data?.name ? fundName(data.name) : 'Fonds';
  return html`<${Screen} title=${name} class="vm-detail">
    ${data && html`<div class="vm-fund-head">
      <${FundTile} f=${{ isin, name: data.name, symbol: f?.symbol }} size=${44} />
      <div><div class="vm-fund-head-name">${name}</div>
        <div class="vm-fund-head-sub num">${[f?.symbol, isin].filter(Boolean).join(' · ')}</div></div>
    </div>`}
    <${HistoryCard} qkey=${`hist:sec:${isin}`} load=${load} color=${colorVar('indigo')} onData=${seen}
      label="Waarde" compare=${{ key: 'invested_cents', label: 'Aankoopwaarde' }} trades=${data?.trades || []} priceView />
    ${data && html`<${Section} title="Positie"><${FundStats} data=${data} nw=${nw.data} /></${Section}>`}
    ${data?.trades?.length > 0 && html`<${Section} title="Transacties">
      <${TradeRows} trades=${data.trades} showAccount=${new Set(data.trades.map((t) => t.account_id)).size > 1} />
    </${Section}>`}
  </${Screen}>`;
}

/** The figures of one position in a grid, as investment apps show them. */
function FundStats({ data, nw }) {
  const f = data.fund;
  const held = !data.sold;
  const q = data.quantity;
  const avg = held && f && q > 0 && f.asset_class !== 'bond' ? Math.round(f.cost_cents / q) : null;
  const frac = f && f.cost_cents > 0 && held ? f.result_cents / f.cost_cents : null;
  const total = (nw?.accounts || []).filter((a) => a.type === 'investment').reduce((t, a) => t + Math.max(0, a.balance_cents || 0), 0);
  const share = held && f && total > 0 ? f.value_cents / total : null;
  const tone = (c) => (c > 0 ? ' is-income' : c < 0 ? ' is-expense' : '');
  const stats = [
    ['Aantal', held ? number(Math.round(q * 10000) / 10000) : 'verkocht'],
    held && f?.price_cents != null && [`Koers${f.price_date ? ' · ' + shortDate(f.price_date) : ''}`, money(f.price_cents)],
    avg != null && ['Gem. aankoopkoers', money(avg)],
    held && f && ['Waarde', money(f.value_cents)],
    held && f && ['Aankoopwaarde', money(f.cost_cents)],
    f && ['Resultaat', resultText(f.result_cents, frac), tone(f.result_cents)],
    f?.dividends_cents ? ['Dividend', money(f.dividends_cents)] : null,
    f?.fees_cents ? ['Kosten', money(f.fees_cents)] : null,
    share != null && ['Deel van beleggingen', `${Math.round(share * 100)}%`],
  ].filter(Boolean);
  return html`<div class="vm-stats">
    ${stats.map(([k, v, t]) => html`<div class="vm-stat" key=${k}><div class="vm-stat-k">${k}</div><div class=${'vm-stat-v num' + (t || '')}>${v}</div></div>`)}
  </div>`;
}

/* ---------- Pension, debt, other, possession ---------- */

const ASSET_LABEL = { pension: 'Opgebouwd', debt: 'Restschuld', other: 'Waarde', possession: 'Waarde' };
const ASSET_COLOR = { pension: 'purple', debt: 'orange', other: 'teal', possession: 'green' };

export function VermogenBezit({ params }) {
  const id = Number(params.id);
  const nw = useQuery('networth', () => api.networth());
  const a = nw.data?.assets.find((x) => x.id === id);
  if (nw.data && !a) return html`<${NotFound} title="Vermogen" what="Onderdeel" />`;
  if (!a) return html`<${Screen} title="" large=${false}><${Skeleton} h=${240} r=${12} /></${Screen}>`;
  const edit = html`<${NavButton} text="Wijzig" onClick=${() => openSheet(AssetSheet, { kind: a.kind, id: a.id })} />`;
  return html`<${Screen} title=${a.name} trailing=${edit} class="vm-detail">
    <${HistoryCard} qkey=${`hist:asset:${id}`} load=${(r) => api.assetHistory(id, r)} color=${colorVar(ASSET_COLOR[a.kind] || 'teal')}
      label=${ASSET_LABEL[a.kind] || 'Waarde'} />
  </${Screen}>`;
}
