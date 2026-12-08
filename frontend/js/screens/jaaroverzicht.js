// Inzichten (#/transacties/inzichten, 1.16.1; until 1.16 'Laatste 12 maanden' at #/jaaroverzicht;
// DESIGN §3): Transacties per periode en per soort. Two modes, `?mode=12`:
// - Maand (default, `?period=`): the kern of the month (Inkomen, Vaste lasten, Dagelijks,
//   Vermogensopbouw (gespaard · belegd · afgelost), Over — /overview, the same figures as the Overzicht), the bakjes with share,
//   normaal (median) and a 12-month sparkline, parts of spread costs marked "deel van …",
//   the largest single payments and top winkels (/recap, as the Terugblik).
// - 12 mnd: twelve periods as stacked bars with income as a line, bakjes with sparklines,
//   top winkels, "zelfde maand vorig jaar".
// A bakje opens its detail (#/transacties/inzichten/bakje/:id). Opvallend (1.16, from Besparen).

import { html, useState, useRef } from '../vendor/preact-htm.js';
import { api } from '../api.js';
import { useQuery, useStore, categoryById } from '../store.js';
import { navigate, replaceQuery } from '../router.js';
import { euros, monthLabel, monthSmart, shiftPeriod, plural, capitalize, percent } from '../format.js';
import { Screen } from '../components/Screen.js';
import { Card } from '../components/Card.js';
import { OpbouwLines, builtOf, asideOf } from '../components/Opbouw.js';
import { Section, List, ListRow } from '../components/List.js';
import { Skeleton, EmptyState } from '../components/Feedback.js';
import { Segmented } from '../components/Controls.js';
import { MonthSwitcher } from '../components/MonthSwitcher.js';
import { TxRow } from '../components/TxRow.js';
import { Icon } from '../icons.js';
import { useMedia, useLayout } from '../hooks.js';
import { EmojiTile } from '../components/EmojiTile.js';
import { BarChart } from '../charts/BarChart.js';
import { Sparkline } from '../charts/Sparkline.js';
import { MerchantRows } from './_merchants.js';
import { colorVar } from '../colors.js';
import { drawIn, useFirstRender } from '../anim.js';
import { useTable, SortHead, TableTools } from '../components/SortableTable.js';
import { openTransaction } from '../shell/actions.js';
import { TxViews, txTitle } from './_txnav.js';
import { Opvallend } from './_bespaar.js';

const SERIES = [
  { key: 'fixed_cents', name: 'Vaste lasten', color: 'var(--chart-fixed)' },
  { key: 'daily_cents', name: 'Dagelijks', color: 'var(--chart-daily)' },
  { key: 'aside', name: 'Gespaard en belegd', color: 'var(--chart-saved)' },
];
const seriesValue = (x, s) => (s.key === 'aside' ? asideOf(x) : x[s.key] || 0);
const INCOME = { name: 'Inkomen', color: 'var(--green)' };
const MODES = [['maand', 'Maand'], ['12', '12 mnd']];

/** The bakje detail under Inzichten (back goes to Inzichten). */
export const bakjeHref = (id, period) => `/transacties/inzichten/bakje/${id}${period ? `?period=${period}` : ''}`;

export function Jaaroverzicht({ query = {} }) {
  const boot = useStore((s) => s.boot);
  const periods = boot?.periods || {};
  const mode = query.mode === '12' ? '12' : 'maand';
  const period = query.period || periods.current;
  // 24 months: the sparklines of the month view and "zelfde maand vorig jaar" of the 12-month view
  const trends = useQuery('trends:24', () => api.trends(24));
  const [sel, setSel] = useState(null);         // the scrubbed month of the 12-month chart
  const desk = useLayout() === 'wide';
  const title = txTitle('Inzichten', desk);
  const views = html`<${TxViews} current="inzichten" />`;
  const setMode = (m) => replaceQuery({ mode: m === '12' ? '12' : undefined });
  const setPeriod = (p) => replaceQuery({ period: p === periods.current ? undefined : p });
  const bar = html`<div class="iz-bar">
    <${Segmented} value=${mode} onChange=${setMode} label="Periode" memory="iz" options=${MODES} size="small" />
    ${mode === 'maand' && periods.first && html`<${MonthSwitcher} value=${period} first=${periods.first} last=${periods.last} onChange=${setPeriod} />`}
    ${mode === '12' && html`<span class="iz-range">Laatste 12 maanden</span>`}
  </div>`;

  if (!trends.data) {
    return html`<${Screen} title=${title}>
      ${views}${bar}
      ${trends.error ? html`<${EmptyState} emoji="📊" title="Inzichten laden niet" subtitle=${trends.error.message} action=${{ label: 'Probeer opnieuw', variant: 'tinted', onClick: () => trends.reload() }} />` : html`<${JOSkeleton} />`}
    </${Screen}>`;
  }
  const all = trends.data.periods || [];
  if (!all.length) return html`<${Screen} title=${title}>${views}<${EmptyState} emoji="📊" title="Nog geen gegevens" /></${Screen}>`;
  if (mode === 'maand') {
    return html`<${Screen} title=${title} class="jo iz">
      ${views}${bar}
      <${MonthView} period=${period} trends=${trends.data} desk=${desk} />
    </${Screen}>`;
  }
  const data = trends.data;
  // 12 mnd = the last twelve full months, the running one not included (natelling M4)
  let end = all.length - 1;
  while (end > 0 && all[end].partial) end--;
  const twelve = all.slice(Math.max(0, end - 11), end + 1);
  const offset = Math.max(0, end - 11);
  const byId = new Map(all.map((p) => [p.period, p]));

  if (desk) {
    // Mac: the chart full width, then bakjes (with sparklines) and the comparisons side by side.
    return html`<${Screen} title=${title} class="jo iz">
      ${bar}
      <${ChartCard} periods=${twelve} sel=${sel} setSel=${setSel} desk />
      <div class="dk-grid jo-grid">
        <div class="dk-col-7"><${BakjesTable} cats=${data.categories || []} offset=${offset} n=${twelve.length} periods=${twelve} /></div>
        <div class="dk-col-5 dk-stack">
          <${Opvallend} />
          <${LastYear} periods=${twelve} byId=${byId} sel=${sel} desk />
          <${TopMerchants} items=${data.top_merchants || []} months=${data.top_merchants_months} desk />
        </div>
      </div>
    </${Screen}>`;
  }

  return html`<${Screen} title=${title} class="jo iz">
    ${views}${bar}
    <${ChartCard} periods=${twelve} sel=${sel} setSel=${setSel} />
    <${Opvallend} />
    <${LastYear} periods=${twelve} byId=${byId} sel=${sel} />
    <${Bakjes} cats=${data.categories || []} offset=${offset} n=${twelve.length} periods=${twelve} />
    <${TopMerchants} items=${data.top_merchants || []} months=${data.top_merchants_months} />
  </${Screen}>`;
}

/* ---------- Maand ---------- */

function MonthView({ period, trends, desk }) {
  const ov = useQuery('overview:' + period, () => api.overview(period));
  const rc = useQuery('recap:' + period, () => api.getRecap({ period }));
  // another month: the one before stays (dimmed) until the new one is in, no skeleton flash
  const prev = useRef(null);
  if (ov.data) prev.current = { o: ov.data, r: rc.data, period };
  const o = ov.data || prev.current?.o;
  if (!o) return ov.error ? html`<${EmptyState} emoji="📊" title="Deze maand laadt niet" subtitle=${ov.error.message} />` : html`<${JOSkeleton} />`;
  const all = trends.periods || [];
  const at = all.findIndex((p) => p.period === period);
  const spark = (cid) => {
    const c = (trends.categories || []).find((x) => x.category_id === cid);
    if (!c || at < 0) return null;
    return (c.cents || []).slice(Math.max(0, at - 11), at + 1);
  };
  const cats = (o.categories || []).filter((c) => c.spent_cents > 0 || c.avg_cents > 0);
  const spent = cats.reduce((s, c) => s + Math.max(0, c.spent_cents), 0);
  const rows = cats.map((c) => ({ c, cat: categoryById(c.category_id), share: spent > 0 ? Math.max(0, c.spent_cents) / spent : 0, values: spark(c.category_id) }));
  const r = ov.data ? rc.data : prev.current?.r;
  const core = html`<${MonthCore} o=${o} period=${ov.data ? period : prev.current.period} />`;
  const bakjes = html`<${MonthBakjes} rows=${rows} period=${period} spent=${spent} desk=${desk} />`;
  const largest = r?.largest?.length > 0 && html`<${desk ? DeskCard : Section} title="Grootste uitgaven">
    <ul class="inset">${r.largest.map((tx) => html`<${TxRow} key=${tx.id} tx=${tx} date onClick=${() => openTransaction(tx)} />`)}</ul>
  </${desk ? DeskCard : Section}>`;
  const top = r?.merchants?.length > 0 && html`<${desk ? DeskCard : Section} title="Top winkels">
    <${MerchantRows} items=${r.merchants} limit=${6} period=${period} />
  </${desk ? DeskCard : Section}>`;
  if (desk) {
    return html`${core}
      <div class="dk-grid jo-grid">
        <div class="dk-col-7">${bakjes}</div>
        <div class="dk-col-5 dk-stack"><${Opvallend} />${largest}${top}</div>
      </div>`;
  }
  return html`${core}${bakjes}<${Opvallend} />${largest}${top}`;
}

/** The kern of a month: the same figures (and words) as the Overzicht and the Terugblik. */
function MonthCore({ o, period }) {
  const result = o.result_cents;
  // the running month: "tot nu toe", neutral; orange only once a month is over (1.20)
  const running = period === useStore((s) => s.boot?.periods?.current);
  return html`<${Card} class="jo-chart iz-core">
    <div class="jo-chart-head">
      <div class="jo-title-wrap">
        <div class="jo-title">${capitalize(monthSmart(period))}</div>
        <div class=${'jo-result num' + (result < 0 && !running ? ' is-short' : '')}>${running
          ? `${result < 0 ? '−' : '+'}${euros(Math.abs(result))} tot nu toe`
          : `${euros(Math.abs(result))} ${result < 0 ? 'tekort' : 'over'}`}</div>
      </div>
      <button class="jo-open" onClick=${() => navigate('/overzicht', { query: { period } })}>
        Overzicht<${Icon} name="chevron-right" size=${13} stroke=${2.6} /></button>
    </div>
    <div class="jo-stats iz-stats">
      <${Stat} color="var(--green)" label="Inkomen" cents=${o.income_cents} />
      <${Stat} color="var(--chart-fixed)" label="Vaste lasten" cents=${o.fixed_cents}
        sub=${[o.repaid_cents > 0 && `waarvan aflossing ${euros(o.repaid_cents)}`, o.once?.fixed_cents > 0 && `waarvan eenmalig ${euros(o.once.fixed_cents)}`].filter(Boolean).join(' · ') || null} />
      <${Stat} color="var(--chart-daily)" label="Dagelijks" cents=${o.daily_cents}
        sub=${o.once?.daily_cents > 0 ? `waarvan eenmalig ${euros(o.once.daily_cents)}` : null} />
      <${Stat} color="var(--chart-saved)" label="Vermogensopbouw" cents=${builtOf(o)} sub=${html`<${OpbouwLines} x=${o} />`} />
    </div>
  </${Card}>`;
}

const IZ_COLS = [
  { key: 'name', label: 'Bakje', value: (r) => (r.cat || { name: 'Onbekend' }).name },
  { key: 'trend', label: '12 mnd', value: (r) => (r.values ? trendOf(r.values) : 0), num: true, text: () => '' },
  { key: 'spent', label: 'Uitgegeven', value: (r) => r.c.spent_cents, num: true, text: (r) => euros(r.c.spent_cents) },
  { key: 'share', label: 'Aandeel', value: (r) => r.share, num: true, text: (r) => percent(r.share) },
  { key: 'avg', label: 'Normaal', value: (r) => r.c.avg_cents, num: true, text: (r) => euros(r.c.avg_cents) },
];

/** "deel van …": this month holds parts of spread costs or waardeverlies. */
const partsNote = (c) => (c.parts_cents > 0 ? `waarvan ${euros(c.parts_cents)} verdeeld` : null);

function MonthBakjes({ rows, period, spent, desk }) {
  const [all, setAll] = useState(false);
  const t = useTable('iz-bakjes', IZ_COLS, { key: 'spent', dir: -1 });
  if (!rows.length) return null;
  // "Nog te sorteren" is no bakje to compare: last, and it leads to Beoordelen (1.20)
  const isOpen = (r) => !r.cat || r.cat.key === 'unsorted';
  const sorted = [...t.rows(rows).filter((r) => !isOpen(r)), ...t.rows(rows).filter(isOpen)];
  const open = (cid) => navigate(bakjeHref(cid, period));
  const review = () => navigate('/transacties/beoordelen');
  const total = html`<span class="section-value num">${euros(spent)}</span>`;
  if (desk) {
    return html`<section class="dk-card jo-card" aria-labelledby="iz-bk-h">
      <div class="dk-card-h"><h2 id="iz-bk-h">Bakjes</h2>${total}</div>
      <${TableTools} t=${t} placeholder="Filter bakjes" />
      <div class="dt jo-dt iz-dt" role="table" aria-label="Bakjes deze maand">
        <div class="dt-head" role="row">${IZ_COLS.map((col) => html`<${SortHead} t=${t} col=${col} />`)}</div>
        ${sorted.map(({ c, cat, share, values }) => {
          const k = cat || { name: 'Onbekend', emoji: '❔', color: 'gray', key: 'unsorted' };
          const over = c.avg_cents > 0 && c.spent_cents - c.avg_cents >= 2500 && c.spent_cents > c.avg_cents * 1.2;
          const todo = k.key === 'unsorted';
          return html`<button class="dt-row" role="row" key=${c.category_id}
              onClick=${() => (todo ? review() : open(c.category_id))} aria-label=${`${k.name}, ${euros(c.spent_cents)}, normaal ${euros(c.avg_cents)}`}>
            <span class="dt-cell jo-dt-name" role="cell"><${EmojiTile} emoji=${k.emoji} color=${k.color} dashed=${k.key === 'unsorted'} size=${24} />
              <span class="iz-name"><span>${k.name}</span>${partsNote(c) && html`<small class="iz-parts num" title="Deel van verdeelde kosten of waardeverlies">${partsNote(c)}</small>`}</span></span>
            <span class="dt-cell jo-dt-spark" role="cell">${values && html`<${Sparkline} values=${values} width=${120} height=${22} color=${colorVar(k.color)} />`}</span>
            <span class=${'dt-cell is-num num' + (over ? ' c-warn' : '')} role="cell">${euros(c.spent_cents)}</span>
            <span class="dt-cell is-num num c-2" role="cell">${percent(share)}</span>
            <span class="dt-cell is-num num c-2" role="cell">${todo ? '' : euros(c.avg_cents)}</span>
          </button>`;
        })}
      </div>
    </section>`;
  }
  const shown = all || t.filter || sorted.length <= 9 ? sorted : sorted.slice(0, 8);
  return html`<${Section} title="Bakjes" trailing=${total}>
    <${List}>
      ${shown.map(({ c, cat, share, values }) => {
        const k = cat || { name: 'Onbekend', emoji: '❔', color: 'gray', key: 'unsorted' };
        const over = c.avg_cents > 0 && c.spent_cents - c.avg_cents >= 2500 && c.spent_cents > c.avg_cents * 1.2;
        const todo = k.key === 'unsorted';
        const sub = todo ? 'Beoordelen' : [`normaal ${euros(c.avg_cents)}`, partsNote(c)].filter(Boolean).join(' · ');
        return html`<${ListRow} key=${c.category_id} emoji=${k.key === 'unsorted' ? null : k.emoji} color=${k.color}
          leading=${k.key === 'unsorted' ? html`<span class="etile is-dashed" style=${{ '--size': '32px' }} aria-hidden="true"></span>` : null}
          title=${k.name}
          subtitle=${html`<span class="iz-sub">${values && !todo && html`<${Sparkline} values=${values} width=${56} height=${16} color=${colorVar(k.color)} />`}<span class="num">${sub}</span></span>`}
          value=${html`<span class="iz-val"><span class=${'num jo-total' + (over ? ' c-warn' : '')}>${euros(c.spent_cents)}</span><small class="num c-2">${percent(share)}</small></span>`}
          chevron onClick=${todo ? review : () => open(c.category_id)}
          label=${`${k.name}, ${euros(c.spent_cents)}, ${percent(share)}, normaal ${euros(c.avg_cents)}`} />`;
      })}
    </${List}>
    ${shown.length < sorted.length && html`<button class="show-all" onClick=${() => setAll(true)}>Toon alle ${sorted.length}</button>`}
  </${Section}>`;
}

/* ---------- Chart ---------- */

function ChartCard({ periods, sel, setSel, desk = false }) {
  const narrow = useMedia('(max-width: 420px)');
  const p = sel != null ? periods[sel] : null;
  // the totals are over the full months only, never the running one (audit M6, woordenlijst
  // "laatste N maanden"); the chart still shows every month
  const full = periods.filter((x) => !x.partial);
  const sum = (k) => full.reduce((s, x) => s + (x[k] || 0), 0);
  const v = p
    ? { income: p.income_cents, spent: p.fixed_cents + p.daily_cents, fixed: p.fixed_cents, daily: p.daily_cents, repaid: p.repaid_cents || 0, onceFixed: p.once_fixed_cents || 0, onceDaily: (p.once_cents || 0) - (p.once_fixed_cents || 0),
      opbouw: { saved_cents: p.saved_cents, invested_cents: p.invested_cents || 0, repaid_cents: p.repaid_cents || 0 } }
    : { income: sum('income_cents'), spent: sum('fixed_cents') + sum('daily_cents'), fixed: sum('fixed_cents'), daily: sum('daily_cents'), repaid: sum('repaid_cents'), onceFixed: sum('once_fixed_cents'), onceDaily: sum('once_cents') - sum('once_fixed_cents'),
      opbouw: { saved_cents: sum('saved_cents'), invested_cents: sum('invested_cents'), repaid_cents: sum('repaid_cents') } };
  const title = p ? capitalize(monthSmart(p.period))
    : full.length ? `${capitalize(monthLabel(full[0].period))} – ${monthLabel(full[full.length - 1].period)} · ${plural(full.length, 'volle maand', 'volle maanden')}`
      : capitalize(monthLabel(periods[periods.length - 1].period));
  // over / tekort: the same result as the Overzicht and the Terugblik (saving is not spending)
  const result = v.income - v.spent;
  const data = periods.map((x) => ({
    label: monthLabel(x.period),
    short: narrow ? monthLabel(x.period, { year: false }).slice(0, 1) : monthLabel(x.period, { short: true, year: false }),
    values: SERIES.map((s) => Math.max(0, seriesValue(x, s))),
    partial: !!x.partial,
  }));
  return html`<${Card} class="jo-chart">
    <div class="jo-chart-head">
      <div class="jo-title-wrap">
        <div class="jo-title">${title}</div>
        <div class=${'jo-result num' + (result < 0 ? ' is-short' : '')}>${euros(Math.abs(result))} ${result < 0 ? 'tekort' : 'over'}</div>
      </div>
      ${p && html`<button class="jo-open" onClick=${() => navigate('/overzicht', { query: { period: p.period } })}>
        Open<${Icon} name="chevron-right" size=${13} stroke=${2.6} /></button>`}
    </div>
    <div class="jo-stats iz-stats">
      <${Stat} color="var(--green)" label="Inkomen" cents=${v.income} />
      <${Stat} color="var(--chart-fixed)" label="Vaste lasten" cents=${v.fixed}
        sub=${[v.repaid > 0 && `waarvan aflossing ${euros(v.repaid)}`, v.onceFixed > 0 && `${v.repaid > 0 ? '' : 'waarvan '}eenmalig ${euros(v.onceFixed)}`].filter(Boolean).join(' · ') || null} />
      <${Stat} color="var(--chart-daily)" label="Dagelijks" cents=${v.daily} sub=${v.onceDaily > 0 ? `waarvan eenmalig ${euros(v.onceDaily)}` : null} />
      <${Stat} color="var(--chart-saved)" label="Vermogensopbouw" cents=${builtOf(v.opbouw)} sub=${html`<${OpbouwLines} x=${v.opbouw} />`} />
    </div>
    <${BarChart} data=${data} series=${SERIES} height=${desk ? 360 : 200} selected=${sel} onSelect=${setSel}
      line=${{ ...INCOME, values: periods.map((x) => x.income_cents) }} highlight=${periods.length - 1}
      label="Uitgaven, gespaard en belegd, en inkomen per maand" />
  </${Card}>`;
}

function Stat({ color, label, cents, sub = null }) {
  return html`<div class="jo-stat">
    <span class="jo-stat-label"><i style=${{ background: color }}></i>${label}</span>
    <span class="jo-stat-value num">${euros(cents)}</span>
    ${sub && html`<span class="jo-stat-sub num">${sub}</span>`}
  </div>`;
}

/* ---------- Same month last year ---------- */

function LastYear({ periods, byId, sel, desk = false }) {
  const first = useFirstRender();
  // Default: the last complete month; when scrubbing: the scrubbed month. Periods marked
  // `partial` (current month, first month, import gaps) are never compared.
  const complete = periods.filter((x) => !x.partial);
  const cur = periods[periods.length - 1];
  const fallback = complete.length ? complete[complete.length - 1] : null;
  const p = sel != null ? periods[sel] : (cur && !cur.partial && !('partial' in cur) && periods.length > 1 ? periods[periods.length - 2] : fallback);
  const prev = p && byId.get(shiftPeriod(p.period, -12));
  if (!p || !prev || p.partial || prev.partial) return null;
  const spentNow = p.fixed_cents + p.daily_cents;
  const spentThen = prev.fixed_cents + prev.daily_cents;
  const rows = [
    { label: 'Uitgegeven', now: spentNow, then: spentThen, color: 'var(--chart-daily)' },
    { label: 'Inkomen', now: p.income_cents, then: prev.income_cents, color: 'var(--green)' },
    { label: 'Vermogensopbouw', now: Math.max(0, builtOf(p)), then: Math.max(0, builtOf(prev)), color: 'var(--chart-saved)' },
  ];
  const max = Math.max(1, ...rows.flatMap((r) => [r.now, r.then]));
  const grow = (el) => first.current && drawIn(el, [{ transform: 'scaleX(0)' }, {}], { duration: 800 });
  const d = spentNow - spentThen;
  const Wrap = desk ? DeskCard : Section;
  return html`<${Wrap} title="Zelfde maand vorig jaar">
    <${Card} class="jo-ly">
      <div class="jo-ly-head">
        <span>${capitalize(monthLabel(p.period))}</span>
        ${Math.abs(d) >= 1000 && html`<span class=${'mini-chip tone-' + (d > 0 ? 'more' : 'less')}>${euros(Math.abs(d))} ${d > 0 ? 'meer' : 'minder'} uitgegeven</span>`}
      </div>
      ${rows.map((r) => html`<div class="jo-ly-row">
        <div class="jo-ly-label">${r.label}</div>
        <div class="jo-ly-bars">
          <div class="jo-ly-bar"><span ref=${grow} style=${{ width: `${(r.now / max) * 100}%`, background: r.color }}></span><b class="num">${euros(r.now)}</b></div>
          <div class="jo-ly-bar is-then"><span ref=${grow} style=${{ width: `${(r.then / max) * 100}%` }}></span><b class="num">${euros(r.then)}</b></div>
        </div>
      </div>`)}
      <div class="jo-ly-legend"><span><i class="is-now"></i>${monthLabel(p.period)}</span><span><i></i>${monthLabel(prev.period)}</span></div>
    </${Card}>
  </${Wrap}>`;
}

/* ---------- Bakjes ---------- */

/** Rising: the last three months against the first three (a quick "wordt het meer?"). */
const trendOf = (values) => {
  const a = values.slice(0, 3); const b = values.slice(-3);
  return a.length && b.length ? b.reduce((s, x) => s + x, 0) / b.length - a.reduce((s, x) => s + x, 0) / a.length : 0;
};

const JO_COLS = [
  { key: 'name', label: 'Bakje', value: (r) => (r.cat || { name: 'Onbekend' }).name },
  { key: 'trend', label: 'Verloop', value: (r) => r.trend, num: true, text: () => '' },
  { key: 'avg', label: 'Gem. per maand', value: (r) => r.avg, num: true, text: (r) => euros(r.avg) },
  { key: 'total', label: 'Totaal', value: (r) => r.total, num: true, text: (r) => euros(r.total) },
];

function joRows(cats, offset, n, periods) {
  return cats.map((c) => {
    const values = (c.cents || []).slice(offset, offset + n);
    // Totals and averages are over the full months only (audit M6): the running month is shown
    // in the sparkline, never counted
    const full = (_, i) => !periods?.[i]?.partial;
    const complete = values.filter(full);
    const total = complete.reduce((s, x) => s + x, 0);
    // the average leaves the one-offs out (Eenmalig, natelling M1 1.30); the total keeps them
    const once = (c.once_cents || []).slice(offset, offset + n).filter(full).reduce((s, x) => s + x, 0);
    return { c, cat: categoryById(c.category_id), values, total, once, months: complete.length,
      avg: complete.length ? (total - once) / complete.length : 0, trend: trendOf(values) };
  }).filter((r) => r.total > 0);
}

function Bakjes({ cats, offset, n, periods }) {
  const [all, setAll] = useState(false);
  const t = useTable('jo-bakjes', JO_COLS, { key: 'total', dir: -1 });
  const base = joRows(cats, offset, n, periods);
  if (!base.length) return null;
  const rows = t.rows(base);
  const shown = all || t.filter || rows.length <= 9 ? rows : rows.slice(0, 8);
  return html`<${Section} title="Bakjes" trailing=${html`<span class="section-value num">${euros(base.reduce((s, r) => s + r.total, 0))}</span>`}>
    <${TableTools} t=${t} menu placeholder="Filter bakjes" />
    <${List}>
      ${shown.map(({ c, cat, values, total, once, months }) => {
        const k = cat || { name: 'Onbekend', emoji: '❔', color: 'gray', key: 'unsorted' };
        return html`<${ListRow} key=${c.category_id} emoji=${k.key === 'unsorted' ? null : k.emoji} color=${k.color}
          leading=${k.key === 'unsorted' ? html`<span class="etile is-dashed" style=${{ '--size': '32px' }} aria-hidden="true"></span>` : null}
          title=${k.name}
          subtitle=${html`<span class="jo-spark"><${Sparkline} values=${values} width=${96} height=${20} color=${colorVar(k.color)} /></span>`}
          value=${html`<span class="num jo-total">${euros(total)}${once > 0 ? html`<small class="jo-once c-2">waarvan eenmalig ${euros(once)}</small>` : null}</span>`}
          chevron onClick=${cat ? () => navigate(bakjeHref(c.category_id)) : undefined}
          label=${`${k.name}, ${euros(total)} in ${plural(months, 'volle maand', 'volle maanden')}`} />`;
      })}
    </${List}>
    ${shown.length < rows.length && html`<button class="show-all" onClick=${() => setAll(true)}>Toon alle ${rows.length}</button>`}
  </${Section}>`;
}

/* ---------- Top winkels ---------- */

function TopMerchants({ items, months, desk = false }) {
  if (!items.length) return null;
  const Wrap = desk ? DeskCard : Section;
  const n = months || 12;
  return html`<${Wrap} title=${`Top winkels · ${n} mnd`}>
    <${MerchantRows} items=${items} limit=${8} />
  </${Wrap}>`;
}

/* ---------- Desktop pieces ---------- */

function DeskCard({ title, children }) {
  return html`<section class="dk-card jo-card"><div class="dk-card-h"><h2>${title}</h2></div>${children}</section>`;
}

function BakjesTable({ cats, offset, n, periods }) {
  const t = useTable('jo-bakjes', JO_COLS, { key: 'total', dir: -1 });
  const base = joRows(cats, offset, n, periods);
  if (!base.length) return null;
  const rows = t.rows(base);
  return html`<section class="dk-card jo-card" aria-labelledby="jo-bk-h">
    <div class="dk-card-h"><h2 id="jo-bk-h">Bakjes</h2><span class="section-value num">${euros(base.reduce((s, r) => s + r.total, 0))}</span></div>
    <${TableTools} t=${t} placeholder="Filter bakjes" />
    <div class="dt jo-dt" role="table" aria-label="Bakjes per maand">
      <div class="dt-head" role="row">${JO_COLS.map((col) => html`<${SortHead} t=${t} col=${col} />`)}</div>
      ${rows.map(({ c, cat, values, total, once, avg, months }) => {
        const k = cat || { name: 'Onbekend', emoji: '❔', color: 'gray', key: 'unsorted' };
        return html`<button class="dt-row" role="row" key=${c.category_id} disabled=${!cat}
            onClick=${() => cat && navigate(bakjeHref(c.category_id))} aria-label=${`${k.name}, ${euros(total)} in ${plural(months, 'volle maand', 'volle maanden')}, gemiddeld ${euros(avg)} per maand`}>
          <span class="dt-cell jo-dt-name" role="cell"><${EmojiTile} emoji=${k.emoji} color=${k.color} dashed=${k.key === 'unsorted'} size=${24} /><span>${k.name}</span></span>
          <span class="dt-cell jo-dt-spark" role="cell"><${Sparkline} values=${values} width=${140} height=${22} color=${colorVar(k.color)} /></span>
          <span class="dt-cell is-num num c-2" role="cell">${euros(avg)}</span>
          <span class="dt-cell is-num num" role="cell">${euros(total)}${once > 0 ? html`<small class="jo-once c-2">waarvan eenmalig ${euros(once)}</small>` : null}</span>
        </button>`;
      })}
    </div>
  </section>`;
}

/* ---------- Skeleton ---------- */

function JOSkeleton() {
  return html`<div aria-busy="true" aria-label="Laden">
    <div class="card jo-chart">
      <${Skeleton} w=${180} h=${20} />
      <div class="jo-stats iz-stats">${[0, 1, 2, 3].map(() => html`<div class="jo-stat"><${Skeleton} w="70%" h=${12} /><${Skeleton} w="85%" h=${18} style=${{ marginTop: '6px' }} /></div>`)}</div>
      <${Skeleton} h=${200} r=${10} />
    </div>
    <div class="section"><${Skeleton} w=${100} h=${22} />
      <div class="inset" style=${{ marginTop: '10px' }}>${[0, 1, 2, 3].map(() => html`<div class="row has-lead"><span class="row-lead"><${Skeleton} w=${32} h=${32} r=${9} /></span><span class="row-main"><${Skeleton} w="45%" h=${15} /></span></div>`)}</div>
    </div>
  </div>`;
}
