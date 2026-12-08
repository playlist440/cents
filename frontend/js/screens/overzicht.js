// Overzicht (DESIGN §3): hero "Nog te besteden tot <salarisdatum>" (breakdown popover) with
// the 3-month average, the buffer bar and the pace chart ("Dagelijkse uitgaven – nog over"),
// a betaalrekening warning when relevant, four tiles, sort banner, "Waar het heen ging",
// insights, Binnenkort, Potjes peek. Empty state: one drop zone.
// A year ("?period=2026") shows the year's sums instead: hero Over / Tekort, a bar chart per
// month in place of the pace chart, tiles with per-month figures (SPEC §9 "Jaar").

import { html, useRef, useState } from '../vendor/preact-htm.js';
import { api } from '../api.js';
import { useStore, useQuery, categoryById } from '../store.js';
import { navigate, replaceQuery } from '../router.js';
import { euros, money, plural, monthLabel, monthSmart, relativeDays, parseISO, MONTHS_SHORT, MONTHS, todayISO, addDays, dayLabel, percent, shortDate } from '../format.js';
import { useLayout, useDelayedFlag } from '../hooks.js';
import { EmojiTile } from '../components/EmojiTile.js';
import { Icon } from '../icons.js';
import { Screen, NavButton } from '../components/Screen.js';
import { MonthSwitcher, isYear, yearLabel } from '../components/MonthSwitcher.js';
import { Amount } from '../components/Amount.js';
import { Tile, Card } from '../components/Card.js';
import { OpbouwLines, builtOf, asideOf, opbouwText } from '../components/Opbouw.js';
import { Section, List, ListRow } from '../components/List.js';
import { Button } from '../components/Controls.js';
import { Skeleton, DropZone, ProgressRing } from '../components/Feedback.js';
import { PaceChart } from '../charts/PaceChart.js';
import { BarChart } from '../charts/BarChart.js';
import { StackedCapsule } from '../charts/StackedCapsule.js';
import { RankedBars } from '../charts/RankedBars.js';
import { colorVar } from '../colors.js';
import { openAddMenu, openImport, openLink } from '../shell/actions.js';
import { openMenu, openContextMenu, openPopover, closeMenu } from '../components/Menu.js';
import { toast } from '../components/Toast.js';
import { invalidate } from '../store.js';
import { commitLater, usePending } from './_kit.js';
import { useTable, SortHead, TableTools } from '../components/SortableTable.js';

export function Overzicht({ query }) {
  const boot = useStore((s) => s.boot);
  const periods = boot.periods;
  const period = validPeriod(query.period, periods);
  const hasData = boot.has_data;
  const ov = useQuery(hasData ? 'overview:' + period : null, () => api.overview(period));
  const goals = useQuery(hasData ? 'goals' : null, () => api.goals());
  const last = useRef(null);
  if (ov.data) last.current = ov.data;
  const data = ov.data || last.current;
  const stale = !ov.data && !!last.current;
  const desk = useLayout() === 'wide';
  // no skeleton for data that is there within 150 ms; once shown, at least 300 ms (1.22)
  const skeleton = useDelayedFlag(hasData && !data);

  const setPeriod = (p) => replaceQuery({ period: p === periods.current ? undefined : p });

  const titleView = hasData && html`<${MonthSwitcher} value=${period} first=${periods.first} last=${periods.last} years onChange=${setPeriod} dates=${ov.data?.period?.id === period ? ov.data.period.label_dates : null} />`;
  const trailing = html`<${NavButton} icon="plus" label="Toevoegen" onClick=${(e) => openAddMenu(e.currentTarget)} />`;

  if (!hasData) {
    return html`<${Screen} title="Overzicht" trailing=${trailing} add=${[]}>
      <div class="ov-empty"><${DropZone} onFiles=${(f) => openImport(f)} /></div>
    </${Screen}>`;
  }

  return html`<${Screen} title="Overzicht" titleView=${titleView} trailing=${trailing} add=${[]} class="ov">
    ${!data || skeleton ? (skeleton ? html`<${OverzichtSkeleton} desk=${desk} />` : null) : desk ? html`<${Dashboard} o=${data} goals=${goals.data?.goals} stale=${stale}
        canPrev=${canPrev(data.period, periods)} canNext=${canNext(data.period, periods)} setPeriod=${setPeriod} />`
    : html`<div class=${'ov-body' + (stale ? ' is-stale' : '')}>
      <${Hero} o=${data} canPrev=${canPrev(data.period, periods)} canNext=${canNext(data.period, periods)} setPeriod=${setPeriod} />
      <${CheckingWarning} o=${data} />
      <${Tiles} o=${data} />
      <${Tempo} o=${data} />
      ${data.unsorted.merchants > 0 && html`<${SortBanner} n=${data.unsorted.merchants} />`}
      <${Health} h=${data.health} />
      <${WhereItWent} o=${data} />
      <${Insights} o=${data} />
      <${Upcoming} o=${data} />
      <${PotjesPeek} goals=${goals.data?.goals} />
    </div>`}
  </${Screen}>`;
}

/** The `period` query: a month id up to the last one, or a year id from the first year up to
 *  the current one; anything else means the current month. */
function validPeriod(q, periods) {
  if (isYear(q)) return q >= periods.first.slice(0, 4) && q <= periods.current.slice(0, 4) ? q : periods.current;
  return q && q <= periods.last ? q : periods.current;
}

const canPrev = (p, periods) => (p.kind === 'year' ? !!p.prev : !!p.prev && p.prev >= periods.first);
const canNext = (p, periods) => (p.kind === 'year' ? !!p.next : p.id < periods.last);

/* ---------- Hero ---------- */

/** Turn cumulative spending into "what is left of a normal month": both lines start at the
 *  normal month's total and run down; actual may go below zero (more than a normal month).
 *  Without a "normaal" there is nothing to be left of: cumulative spending as it is. */
function leftPace(pace) {
  if (!pace) return null;
  // a past month: the chart under "Over"/"Tekort" is that same number, day by day
  if (pace.result) return { ...pace, actual: pace.result, typical: [], left: false, result: true };
  if (!pace.typical?.length) return { ...pace, left: false };
  const budget = pace.typical.at(-1) || 0;
  const left = (v) => budget - v;
  return { ...pace, left: true, actual: pace.actual.map(left), typical: pace.typical.map(left) };
}

/** "op koers" / "€ X boven normaal" for the daily spending so far (current month). */
function paceStatus(pace) {
  if (!pace?.typical?.length || !pace.actual.length) return null;
  const i = pace.actual.length - 1;
  const diff = pace.actual[i] - (pace.typical[i] || 0);
  const margin = Math.max(2500, 0.1 * (pace.typical[i] || 0));
  if (diff <= margin) return { text: 'op koers', warn: false };
  return { text: `${euros(diff)} boven normaal`, warn: true };
}

/** One definition of a month's result: income − fixed − daily (saving is not spending). */
const resultOf = (o) => o.result_cents ?? o.income_cents - o.fixed_cents - o.daily_cents;
// Dagelijks in whole euros so that the tiles Vaste lasten + Dagelijks add up to the total of
// "Waar het heen ging" (each figure rounded on its own could be a euro apart)
const r100 = (c) => Math.round(c / 100) * 100;
const dailyShown = (o) => r100(o.fixed_cents + o.daily_cents) - r100(o.fixed_cents);

// a large amount in that is not sorted yet counts as income until it is (audit M12): say so
const unsortedIn = (o) => (o.unsorted_income_cents > 0 ? `waarvan ${euros(o.unsorted_income_cents)} niet gesorteerd` : '');
const heroSub = (o) => [`${euros(o.income_cents)} inkomen`, unsortedIn(o), `${euros(o.fixed_cents + o.daily_cents)} uitgegeven`].filter(Boolean).join(' · ');

function heroModel(o) {
  const p = o.period;
  if (p.kind === 'year') {
    const r = resultOf(o);
    return {
      label: `${r >= 0 ? 'Over' : 'Tekort'} in ${yearLabel(p.id)}`,
      cents: Math.abs(r),
      warn: r < 0,
      sub: heroSub(o),
    };
  }
  const daysLeft = p.days_total - p.day_index + 1;
  if (p.is_current && o.free) {
    const f = o.free;
    const short = f.total_cents < 0;
    const spare = f.savings?.free_cents || 0;
    // an old balance or a salary not imported yet: the date in orange and an import button
    const late = f.salary_pending || f.stale;
    const aria = [
      f.as_of && `betaalrekening ${shortDate(f.as_of)}${f.salary_pending ? ', salaris nog niet geïmporteerd' : f.stale ? ', saldo verouderd' : ''}`,
      spare > 0 && !short && `vrij spaargeld ${euros(spare)}`,
    ].filter(Boolean).join(', ');
    const sub = html`${f.as_of && html`<span class=${late ? 'c-warn' : ''}>betaalrekening ${shortDate(f.as_of)}</span>`}${late && html`<button class="hero-import" onClick=${() => openImport()}>Importeer</button>`}${spare > 0 && !short && html`${f.as_of && ' · '}<span class="hero-spare">Vrij spaargeld ${euros(spare)}</span>`}`;
    return {
      // a negative "te besteden" reads as nonsense: call it what it is
      // a shortfall is dated at its low point (the same day as the checking warning)
      // a shortfall is told as what to do about it: spend this much less until the low point
      // (what is spent is spent; services/outlook.py prevent)
      // when cutting back is not enough, the action is topping up from savings
      // topping up is dated at the first day the cuts do not reach (an early dip) and is the one
      // rounded amount of the card and the popup (audit 2026-12 H1, M2)
      label: !short ? `Nog te besteden tot ${shortDate(f.payday)}`
        : f.prevent?.covered ? `Minder uitgeven tot ${shortDate(f.prevent.date)}`
        : bijvullen(f.prevent?.topup_date || o.checking_warning?.first_date || f.low_date || f.payday),
      cents: !short ? f.total_cents : f.prevent && !f.prevent.covered ? f.prevent.topup_cents : -f.total_cents,
      warn: short,
      // what is left per day on top of the normal pace: the same thing as the big number
      perDay: f.per_day_cents ?? null,
      dayBudget: short && f.prevent?.covered ? f.prevent.day_budget_cents ?? null : null,
      normalDay: f.daily_rate_cents,
      sub,
      aria,
      free: f,
    };
  }
  if (p.is_current) {
    return { label: 'Uitgegeven', cents: o.fixed_cents + o.daily_cents, sub: daysLeft === 1 ? 'laatste dag' : `nog ${daysLeft} dagen` };
  }
  const r = resultOf(o);
  return {
    label: r >= 0 ? 'Over' : 'Tekort',
    cents: Math.abs(r),
    warn: r < 0,
    sub: heroSub(o),
  };
}

/** "Bijvullen vóór 7 dec", or "Bijvullen vandaag" on the day itself. */
const bijvullen = (iso) => (iso === todayISO() ? 'Bijvullen vandaag' : `Bijvullen vóór ${shortDate(iso)}`);

/** "nog niet afgeschreven" (outlook.overdue_fixed), the one sign everywhere: orange clock + date. */
export const OverdueMark = ({ date }) => html`<span class="overdue-mark c-warn" aria-label=${`nog niet afgeschreven, verwacht ${shortDate(date)}`}><${Icon} name="clock" size=${12} stroke=${2.4} /> ${shortDate(date)}</span>`;

/** Breakdown of Nog te besteden: the checking balance(s) with their date, every deduction, the
 *  (signed) total; then the savings in a grey block of their own (they are not in the total). */
function FreeBreakdown({ f }) {
  const card = f.card_settlement;
  const balanceNote = (a) => (a.as_of ? shortDate(a.as_of) : 'handmatig');
  const floor = f.low_date && f.floor_cents > 0 ? f.floor_cents : 0;
  const rows = [
    ...f.accounts.map((a) => [a.name, a.balance_cents, balanceNote(a), a.stale]),
    ...(f.income_until_payday || []).map((x) => [x.name, x.cents, shortDate(x.date)]),
    ['Vaste lasten', -f.fixed_until_payday_cents, `tot ${shortDate(f.payday)}`],
    ...(f.fixed_overdue || []).map((x) => [x.name, -x.cents, html`<${OverdueMark} date=${x.date} />`]),
    f.saving_until_payday_cents > 0 && ['Sparen min opnemen', -f.saving_until_payday_cents],
    f.saving_until_payday_cents < 0 && ['Opnemen min sparen', -f.saving_until_payday_cents],
    f.credit_cents > 0 && ['Creditcard', -f.credit_cents],
    card && ['Creditcard-afrekening', -card.cents, shortDate(card.date)],
    [f.daily_without_pots ? 'Dagelijks, buiten potjes' : 'Dagelijkse uitgaven', -f.daily_until_payday_cents, `${f.daily_days} × ${money(f.daily_rate_cents)}`],
    // lower on an earlier day (other income comes in later): that low point is what counts
    f.low_date && Math.abs(f.total_cents + floor - f.end_cents) >= 100 && [`Krapste dag ${shortDate(f.low_date)}`, f.total_cents + floor - f.end_cents],
    floor > 0 && ['Ondergrens', -floor],
  ].filter(Boolean);
  const s = f.savings;
  const savingRows = s && [
    ...s.accounts.map((a) => [a.name, a.balance_cents, balanceNote(a), a.stale]),
    s.goals_cents > 0 && ['Potjes', -s.goals_cents],
    s.buffer_cents > 0 && ['Buffer', -s.buffer_cents],
  ].filter(Boolean);
  const neg = f.total_cents < 0;
  // when the hero says "Bijvullen", the popup goes on to that same number: the shortfall, minus
  // what spending less saves, rounded up to fifties (outlook.prevent)
  const p = f.prevent;
  const topup = neg && p && !p.covered && p.topup_cents > 0;
  const Row = ([label, cents, note, warn]) => html`<div class="free-row" key=${label}>
    <dt>${label}${note && html`<span class=${'free-note' + (warn ? ' c-warn' : '')}>${note}</span>`}</dt>
    <dd class="num">${money(cents, { whole: true, negative: true })}</dd>
  </div>`;
  return html`<div class="free-pop">
    <dl class="free-rows">
      ${rows.map(Row)}
      <div class="free-row is-total"><dt>${neg ? 'Tekort' : 'Nog te besteden'}</dt><dd class=${'num' + (neg ? ' is-warn' : '')}>${money(f.total_cents, { whole: true, negative: true })}</dd></div>
    </dl>
    ${topup && html`<dl class="free-rows" aria-label="Zo kom je bij het bedrag bovenaan">
      ${p.cut_cents > 0 && html`<div class="free-row"><dt>Minder uitgeven<span class="free-note">zie de kaart</span></dt><dd class="num">${money(p.cut_cents, { whole: true, signed: true })}</dd></div>`}
      <div class="free-row is-total"><dt>${bijvullen(p.topup_date || p.date)}<span class="free-note">afgerond op € 50</span></dt><dd class="num is-warn">${money(p.topup_cents, { whole: true })}</dd></div>
    </dl>`}
    ${savingRows && html`<dl class="free-rows free-savings" aria-label="Spaargeld, niet in Nog te besteden">
      ${savingRows.map(Row)}
      <div class="free-row is-total"><dt>Vrij spaargeld</dt><dd class="num">${money(s.free_cents, { whole: true })}</dd></div>
    </dl>`}
    <button class="dk-link free-link" onClick=${() => navigate('/instellingen/aannames')}>Aannames aanpassen</button>
  </div>`;
}

const openFree = (e, f) => openPopover(e.currentTarget, () => html`<${FreeBreakdown} f=${f} />`, { width: 310, label: 'Opbouw nog te besteden' });

/** Mean monthly result (income − fixed − daily) of the last three months + 12-month mini bars:
 *  its own card under the tiles (the hero is this month only); opens the last 12 months. */
function Tempo({ o, desk = false }) {
  const t = o.tempo;
  if (!o.period.is_current || o.period.kind === 'year' || !t) return null;
  const over = t.avg_net_cents >= 0;
  const text = `${over ? '+' : '−'} ${euros(Math.abs(t.avg_net_cents))}`;
  return html`<button class=${'tempo card is-pressable' + (desk ? ' dk-card' : '')} onClick=${() => navigate('/transacties/inzichten')}
      aria-label=${`Gemiddeld ${over ? 'over' : 'tekort'} per maand, laatste ${t.periods} maanden: ${euros(Math.abs(t.avg_net_cents))}. Open laatste 12 maanden`}>
    <span class="tempo-main" aria-hidden="true">
      <span class="tempo-label">Gem. ${over ? 'over' : 'tekort'} per maand · ${t.from && t.to ? `${monthLabel(t.from, { year: false, short: true })}–${monthLabel(t.to, { year: false, short: true })}` : `${t.periods} mnd`}</span>
      <span class=${'tempo-value num' + (over ? '' : ' is-warn')}>${text}</span>
      ${t.once_cents ? html`<span class="tempo-label num">zonder eenmalig ${euros(Math.abs(t.once_cents))}</span>` : null}
    </span>
    <${NetBars} months=${t.months} />
  </button>`;
}

function NetBars({ months }) {
  const w = 132;
  const h = 36;
  const n = months.length;
  const max = Math.max(1, ...months.map((m) => Math.abs(m.net_cents)));
  const hasNeg = months.some((m) => m.net_cents < 0);
  const hasPos = months.some((m) => m.net_cents > 0);
  const zero = hasNeg && hasPos ? h / 2 : hasNeg ? 1 : h - 1;
  const span = hasNeg && hasPos ? h / 2 - 1 : h - 2;
  const slot = w / Math.max(n, 1);
  const bw = Math.max(3, Math.min(8, slot - 3));
  const label = 'Over of tekort per maand: ' + months.map((m) => `${MONTHS[Number(m.period.slice(5)) - 1]} ${money(m.net_cents, { whole: true, negative: true })}`).join(', ');
  return html`<svg class="netbars" width=${w} height=${h} viewBox=${`0 0 ${w} ${h}`} role="img" aria-label=${label}>
    <line x1="0" x2=${w} y1=${zero} y2=${zero} class="netbars-zero" />
    ${months.map((m, i) => {
      const len = Math.max(1.5, (Math.abs(m.net_cents) / max) * span);
      const x = i * slot + (slot - bw) / 2;
      const y = m.net_cents >= 0 ? zero - len : zero;
      return html`<rect key=${m.period} x=${x} y=${y} width=${bw} height=${len} rx="1.5" class=${m.net_cents >= 0 ? 'is-pos' : 'is-neg'} />`;
    })}
  </svg>`;
}

/** Only when the checking account is expected to drop below the floor before payday: what to
 *  spend less on until then, bakje by bakje (services/outlook.py prevent), with moving money
 *  from savings as the fallback when cutting back is not enough. */
function CheckingWarning({ o, desk = false }) {
  const w = o.checking_warning;
  if (!o.period.is_current || !w) return null;
  // the same shortfall and date as the hero (services/outlook.py checking_warning)
  const short = w.short_cents ?? w.floor_cents - w.low_cents;
  const first = w.first_date || w.date;
  const pv = o.free?.prevent;
  const all = pv?.cuts || [];
  // the four biggest, the rest together
  const cuts = all.length > 4 ? [...all.slice(0, 3), { category_id: 'rest', name: `${all.length - 3} andere bakjes`,
    cut_cents: all.slice(3).reduce((t, c) => t + c.cut_cents, 0), budget_cents: all.slice(3).reduce((t, c) => t + c.budget_cents, 0) }] : all;
  // one amount to top up everywhere: rounded to fifties (services/outlook.py prevent topup_cents)
  const topup = pv ? (pv.covered ? 0 : pv.topup_cents) : Math.ceil(short / 5000) * 5000;
  const canMove = pv ? pv.from_savings : w.suggest_cents > 0;
  const topupDate = pv?.topup_date || first;
  const label = [
    `Voorkom een tekort van ${euros(short)} rond ${shortDate(w.date)}.`,
    cuts.length ? `Geef tot dan nog hooguit uit aan ${cuts.map((c) => `${c.name}: ${euros(c.budget_cents)}`).join('; ')}.` : '',
    topup > 0 ? (canMove ? `Zet vóór ${shortDate(topupDate)} ${euros(topup)} over uit je buffer of vrij spaargeld.` : `Vul vóór ${shortDate(topupDate)} ${euros(topup)} aan; er staat te weinig vrij spaargeld.`) : '',
  ].filter(Boolean).join(' ');
  const Tag = cuts.length ? 'button' : 'div';
  return html`<${Tag} class=${'chk-warn card' + (desk ? ' dk-card' : '') + (cuts.length ? ' has-cuts is-button' : '')}
      role=${cuts.length ? null : 'status'} aria-label=${cuts.length ? `${label} Toon details` : label} aria-haspopup=${cuts.length ? 'dialog' : null}
      onClick=${cuts.length ? (e) => openPopover(e.currentTarget, () => html`<${PreventDetail} p=${pv} />`, { width: 340, label: 'Minder uitgeven' }) : null}>
    <span class="chk-warn-icon" aria-hidden="true"><${Icon} name="warning" size=${18} stroke=${2.1} /></span>
    <span class="chk-warn-text" aria-hidden="true">
      <span class="chk-warn-title">${!cuts.length ? 'Betaalrekening' : pv.covered ? `Zo kom je zonder tekort tot ${shortDate(w.date)}` : `Minder uitgeven tot ${shortDate(w.date)} scheelt ${euros(pv.cut_cents)}`}</span>
      ${cuts.length
        ? html`<ul class="chk-cuts">${cuts.map((c) => html`<li key=${c.category_id}>
            <span class="chk-cut-name">${c.emoji && html`<span class="chk-cut-emoji">${c.emoji}</span>`}${c.name}</span>
            <span class="num chk-cut-amt">${c.budget_cents > 0 ? `nog ${euros(c.budget_cents)}` : 'niets meer'}</span>
          </li>`)}</ul>`
        : html`<span class="chk-warn-sub num">Onder je ondergrens vanaf ${shortDate(first)} · tekort <b class="c-warn">${euros(short)}</b></span>`}
    </span>
    ${topup > 0 && canMove && !cuts.length && html`<span class="mini-chip tone-warn chk-warn-chip num" aria-hidden="true">${euros(topup)} overzetten</span>`}
    ${cuts.length > 0 && html`<span class="chk-warn-chev" aria-hidden="true"><${Icon} name="chevron-right" size=${14} stroke=${2.6} /></span>`}
  </${Tag}>`;
}

/** The popup behind the card: per bakje normal → at most, per week, and how it adds up. */
function PreventDetail({ p }) {
  const dayBudget = p.covered && p.day_budget_cents != null ? p.day_budget_cents : null;
  const go = (id) => { closeMenu(); navigate(`/overzicht/bakje/${id}`); };
  return html`<div class="free-pop prevent-pop">
    <div class="prevent-head">
      <div class="prevent-title">Minder uitgeven tot ${shortDate(p.date)}</div>
      <div class="prevent-sub num">nog ${p.days} ${p.days === 1 ? 'dag' : 'dagen'} · normaal ${euros(p.normal_cents)} aan deze bakjes</div>
    </div>
    <ul class="prevent-list">
      ${p.cuts.map((c) => html`<li key=${c.category_id}><button class="prevent-row" onClick=${() => go(c.category_id)}>
        <span class="prevent-name">${c.emoji && html`<span class="chk-cut-emoji">${c.emoji}</span>`}${c.name}</span>
        <span class="prevent-cut num c-warn">−${euros(c.cut_cents)}</span>
        <span class="prevent-detail num">${c.budget_cents >= 100
          ? `normaal ${euros(c.normal_cents)} → max ${euros(c.budget_cents)}${c.week_budget_cents != null ? ` · ${euros(c.week_budget_cents)} per week` : ''}`
          : `normaal ${euros(c.normal_cents)} → tot dan niets`}</span>
        <span class="prevent-bar" aria-hidden="true"><i style=${{ width: `${Math.min(100, (c.share || 0) * 100)}%` }}></i></span>
      </button></li>`)}
    </ul>
    <dl class="free-rows">
      <div class="free-row"><dt>Minder uitgeven</dt><dd class="num">${euros(p.cut_cents)}</dd></div>
      ${p.topup_cents > 0 && html`<div class="free-row"><dt>${bijvullen(p.topup_date || p.date)}</dt><dd class="num">${euros(p.topup_cents)}</dd></div>`}
      <div class="free-row is-total"><dt>Tekort voorkomen</dt><dd class="num">${euros(p.short_cents)}</dd></div>
    </dl>
    ${dayBudget != null && html`<p class="prevent-note num">Samen hooguit ${euros(dayBudget)} per dag aan dagelijkse uitgaven (normaal ${euros(p.normal_day_cents)}).</p>`}
    <p class="prevent-note">${p.floor_cents > 0 ? `Met je ondergrens van ${euros(p.floor_cents)}. ` : ''}Cents bespaart alleen op wat kan wachten; boodschappen, vervoer en verzorging blijven zoals ze zijn. ${p.topup_cents > 0
      ? (p.from_savings ? 'De rest vang je op met je buffer: daar is hij voor.' : 'Er staat te weinig in je buffer en vrij spaargeld om de rest op te vangen.')
      : 'Wat al is uitgegeven telt niet mee.'}</p>
    <button class="dk-link free-link" onClick=${() => { closeMenu(); navigate('/instellingen/aannames'); }}>Ondergrens aanpassen</button>
  </div>`;
}

function Hero({ o, canPrev, canNext, setPeriod, desk = false }) {
  const m = heroModel(o);
  const ref = useRef(null);
  const g = useRef(null);
  const p = o.period;
  const pace = leftPace(o.pace);
  const status = p.is_current ? paceStatus(o.pace) : null;
  const paceTitle = pace?.result ? 'Over of tekort' : pace?.left ? 'Dagelijkse uitgaven – nog over' : 'Dagelijkse uitgaven';
  const actualLabel = pace?.result ? 'Over' : pace?.left ? 'Nog over' : 'Uitgegeven';
  const paceLabel = !pace ? '' : pace.result
    ? `Over of tekort in ${monthLabel(p.id)}, dag voor dag: ${money(pace.actual.at(-1) || 0, { whole: true, negative: true })} aan het eind, laagste punt ${money(Math.min(0, ...pace.actual), { whole: true, negative: true })}`
    : pace.left
    ? `Dagelijkse uitgaven, nog over van een normale maand ${monthLabel(p.id)}: ${money(pace.actual.at(-1) || 0, { whole: true, negative: true })} ${p.is_current ? 'nu' : 'aan het eind'}, normaal ${euros(pace.typical[pace.actual.length - 1] || 0)}`
    : `Dagelijkse uitgaven ${monthLabel(p.id)}: ${euros(pace.actual.at(-1) || 0)} uitgegeven`;

  // Horizontal swipe on the hero changes the month.
  const down = (e) => { if (e.pointerType !== 'mouse') g.current = { x: e.clientX, y: e.clientY, dx: 0, lock: null }; };
  const move = (e) => {
    const s = g.current;
    if (!s) return;
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    if (!s.lock && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) s.lock = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    if (s.lock !== 'x') return;
    const blocked = (dx > 0 && !canPrev) || (dx < 0 && !canNext);
    s.dx = dx;
    ref.current.style.transition = 'none';
    ref.current.style.transform = `translateX(${blocked ? dx * 0.15 : dx * 0.45}px)`;
    ref.current.style.opacity = String(1 - Math.min(0.5, Math.abs(dx) / 400));
  };
  const up = () => {
    const s = g.current;
    g.current = null;
    if (!s || s.lock !== 'x') return;
    ref.current.style.transition = 'transform var(--d-snappy) var(--spring-snappy), opacity 200ms linear';
    ref.current.style.transform = '';
    ref.current.style.opacity = '';
    if (s.dx < -60 && canNext) setPeriod(p.next);
    if (s.dx > 60 && canPrev) setPeriod(p.prev);
  };

  return html`<section class="hero" aria-label=${m.label} onPointerDown=${down} onPointerMove=${move} onPointerUp=${up} onPointerCancel=${up}>
    <div class="hero-inner" ref=${ref}>
      <div class="hero-label">${m.label}</div>
      ${m.free
        ? html`<div class="hero-row">
          <button class=${'hero-amount rounded is-button' + (m.warn ? ' is-warn' : '')} aria-haspopup="dialog"
            aria-label=${`${m.label}: ${money(m.cents, { whole: true, negative: true })}. ${m.aria}. Toon opbouw`} onClick=${(e) => openFree(e, m.free)}>
            <${Amount} key=${p.id} cents=${m.cents} whole animate negative />
            <span class="hero-info" aria-hidden="true"><${Icon} name="info" size=${18} stroke=${2} /></span>
          </button>
          ${m.perDay > 0 && html`<span class="hero-perday num"
            aria-label=${`Ongeveer ${euros(m.perDay)} per dag extra, bovenop normaal ${euros(m.normalDay)} per dag`}>+ ${euros(m.perDay)} per dag</span>`}
          ${m.dayBudget != null && html`<span class="hero-perday is-warn num"
            aria-label=${`Geef hooguit ${euros(m.dayBudget)} per dag uit, normaal ${euros(m.normalDay)} per dag`}>max ${euros(m.dayBudget)} per dag</span>`}
        </div>`
        : html`<div class=${'hero-amount rounded' + (m.warn ? ' is-warn' : '')}>
            <${Amount} key=${p.id} cents=${m.cents} whole animate negative />
          </div>`}
      <div class="hero-sub num">${m.sub}</div>
      ${o.once?.spent_cents > 0 && html`<div class="hero-sub hero-once num">waarvan eenmalig ${euros(o.once.spent_cents)}</div>`}
      ${o.bought_cents ? html`<div class="hero-sub hero-once num">${o.bought_cents > 0 ? `Bezitting gekocht ${euros(o.bought_cents)} (geen uitgave)` : `Bezitting verkocht ${euros(-o.bought_cents)} (geen inkomen)`}</div>` : null}
      ${p.kind === 'year' && o.months?.length > 0 && html`<${YearBars} o=${o} desk=${desk} />`}
      ${pace && html`<div class="hero-pace">
        <div class="pace-head">
          <span class="pace-title">${paceTitle}</span>
          ${status && html`<span class=${'pace-status' + (status.warn ? ' is-warn' : '')}>${status.text}</span>`}
        </div>
        ${desk
          ? html`<${PaceChart} actual=${pace.actual} typical=${pace.left ? pace.typical : []} label=${paceLabel} showToday=${p.is_current} actualLabel=${actualLabel}
              height=${220} axis interactive dayLabel=${(i, long) => paceDay(p, i, long)} />`
          : html`<${PaceChart} actual=${pace.actual} typical=${pace.left ? pace.typical : []} label=${paceLabel} showToday=${p.is_current} actualLabel=${actualLabel} />`}
        <div class="pace-legend" aria-hidden="true">
          <span><i class="lg-solid"></i>${monthSmart(p.id)}</span>
          ${pace.left && html`<span><i class="lg-dot"></i>normaal</span>`}
        </div>
      </div>`}
    </div>
  </section>`;
}

const YEAR_SERIES = [
  { key: 'fixed_cents', name: 'Vaste lasten', color: 'var(--chart-fixed, var(--indigo))' },
  { key: 'daily_cents', name: 'Dagelijks', color: 'var(--chart-daily, var(--blue))' },
  { key: 'aside', name: 'Gespaard en belegd', color: 'var(--chart-saved, var(--teal))' },
];
const yearValue = (m, s) => (s.key === 'aside' ? asideOf(m) : m[s.key] || 0);

/** A year: vast, dagelijks and gespaard + belegd per month as stacked bars, inkomen as a line; the
 *  read-out adds the month's result (over / tekort). */
function YearBars({ o, desk }) {
  // Months before the first import are left out (a year whose data starts in June).
  const empty = (m) => !m.income_cents && !m.fixed_cents && !m.daily_cents && !asideOf(m);
  const start = o.months.findIndex((m) => !empty(m));
  const months = start < 0 ? o.months : o.months.slice(start);
  const data = months.map((m) => ({
    label: monthLabel(m.period), short: monthLabel(m.period, { short: true, year: false }),
    values: YEAR_SERIES.map((s) => Math.max(0, yearValue(m, s))), partial: m.partial,
  }));
  const extra = (i) => {
    const n = months[i] ? resultOf(months[i]) : 0;
    return html`<div class="ro-row"><span>${n >= 0 ? 'Over' : 'Tekort'}</span><b class=${'num' + (n < 0 ? ' is-warn' : '')}>${euros(Math.abs(n))}</b></div>`;
  };
  return html`<div class="hero-pace hero-year">
    <${BarChart} data=${data} series=${YEAR_SERIES} height=${desk ? 220 : 150}
      line=${{ name: 'Inkomen', color: 'var(--green)', values: months.map((m) => m.income_cents) }}
      readoutExtra=${extra} label=${`Per maand in ${yearLabel(o.period.id)}: vast, dagelijks, gespaard en belegd, met inkomen als lijn`} />
    <div class="pace-legend" aria-hidden="true">
      ${YEAR_SERIES.map((s) => html`<span key=${s.key}><i style=${{ background: s.color }}></i>${s.name}</span>`)}
      <span><i style=${{ background: 'var(--green)' }}></i>Inkomen</span>
    </div>
  </div>`;
}

/** Day i of the period: "3 nov" on the axis, "ma 3 november" in the read-out. */
function paceDay(p, i, long = false) {
  if (!p.from) return String(i + 1);
  const iso = addDays(p.from, i);
  if (long) return dayLabel(iso, { long: true });
  const d = parseISO(iso);
  return `${d.getUTCDate()} ${MONTHS_SHORT[d.getUTCMonth()]}`;
}

/* ---------- Desktop dashboard (DESIGN §5): 12 columns ---------- */

function Dashboard({ o, goals, stale, canPrev, canNext, setPeriod }) {
  return html`<div class=${'ov-body ov-dash dk-grid' + (stale ? ' is-stale' : '')}>
    <div class="dk-col-7 ov-hero-card dk-card"><${Hero} o=${o} canPrev=${canPrev} canNext=${canNext} setPeriod=${setPeriod} desk /></div>
    <div class="dk-col-5 ov-tiles-col dk-stack"><${CheckingWarning} o=${o} desk /><${Tiles} o=${o} /><${Tempo} o=${o} desk /></div>
    ${o.unsorted.merchants > 0 && html`<div class="dk-col-12"><${SortBanner} n=${o.unsorted.merchants} /></div>`}
    <div class="dk-col-7 dk-stack"><${WhereTable} o=${o} /><${Upcoming} o=${o} desk /></div>
    <div class="dk-col-5 dk-stack ov-side">
      <${Health} h=${o.health} desk />
      <${Insights} o=${o} desk />
      <${PotjesPeek} goals=${goals} desk />
    </div>
  </div>`;
}

/** Normal for this row: this month the median up to the same day ("normaal tot nu toe", H5),
 *  a past month its median month, a year the same months last year. */
const normalOf = (c, p) => (p.is_current && p.kind !== 'year' ? c.normal_so_far_cents ?? c.avg_cents * (p.day_index / p.days_total) : c.avg_cents);
/** Spent minus normal. */
const diffOf = (c, p) => (c.avg_cents ? c.spent_cents - normalOf(c, p) : null);

const WHERE_COLS = [
  { key: 'name', label: 'Bakje', value: (r) => r.cat.name },
  { key: 'cents', label: 'Bedrag', value: (r) => r.c.spent_cents, num: true, text: (r) => euros(r.c.spent_cents) },
  { key: 'diff', label: 'Verschil', value: (r) => r.diff, num: true, text: () => '' },
];

function WhereTable({ o }) {
  const t = useTable('ov-where', WHERE_COLS, { key: 'cents', dir: -1 });
  const p = o.period;
  const all = o.categories
    .filter((c) => c.spent_cents > 0)
    .map((c) => {
      const cat = categoryById(c.category_id) || { name: 'Onbekend', emoji: '❔', color: 'gray', key: 'unsorted' };
      return { c, cat, diff: diffOf(c, p), chip: chipFor(c, cat, p) };
    });
  const rows = t.rows(all);
  if (!all.length) return html`<section class="dk-card ov-where"><div class="dk-card-h"><h2>Waar het heen ging</h2></div><p class="quiet">Nog niets uitgegeven</p></section>`;
  const total = all.reduce((s, r) => s + r.c.spent_cents, 0);
  const max = Math.max(...all.map((r) => r.c.spent_cents));
  const open = (r) => navigate(`/overzicht/bakje/${r.c.category_id}`, { query: bakjeQuery(p) });
  return html`<section class="dk-card ov-where" aria-labelledby="ov-where-h">
    <div class="dk-card-h"><h2 id="ov-where-h">Waar het heen ging ${whereWhen(p)}</h2><span class="section-value num">${euros(total)}</span></div>
    <div class="capsule-wrap"><${StackedCapsule} segments=${all.map((r) => ({ key: r.c.category_id, value: r.c.spent_cents, color: r.cat.color, label: r.cat.name }))} label="Uitgaven per bakje" /></div>
    <${TableTools} t=${t} placeholder="Filter bakjes" />
    <div class="dt ov-wt" role="table" aria-label="Uitgaven per bakje">
      <div class="dt-head" role="row">
        <${SortHead} t=${t} col=${WHERE_COLS[0]} />
        <${SortHead} t=${t} col=${WHERE_COLS[1]} />
        <${SortHead} t=${t} col=${{ ...WHERE_COLS[1], label: 'Aandeel' }} />
        <${SortHead} t=${t} col=${{ ...WHERE_COLS[2], label: p.kind === 'year' ? 't.o.v. vorig jaar' : 't.o.v. normaal' }} />
      </div>
      ${!rows.length && html`<p class="quiet st-none">Geen bakje gevonden</p>`}
      ${rows.map((r) => html`<button class="dt-row" role="row" key=${r.c.category_id} onClick=${() => open(r)}
          aria-label=${`${r.cat.name}, ${euros(r.c.spent_cents)}${r.chip ? ', ' + r.chip.text : ''}`}>
        <span class="dt-cell ov-wt-name" role="cell">
          <${EmojiTile} emoji=${r.cat.emoji} color=${r.cat.color} dashed=${r.cat.key === 'unsorted'} size=${24} />
          <span class="ov-wt-label">${r.cat.name}</span>
          <span class="ov-wt-track" aria-hidden="true"><span style=${{ width: `${Math.max(2, (r.c.spent_cents / max) * 100)}%`, background: colorVar(r.cat.color) }}></span></span>
        </span>
        <span class="dt-cell is-num num" role="cell">${euros(r.c.spent_cents)}</span>
        <span class="dt-cell is-num num c-2" role="cell">${percent(r.c.spent_cents / total)}</span>
        <span class="dt-cell is-num" role="cell">${r.chip
          ? html`<span class=${'mini-chip tone-' + r.chip.tone}>${r.chip.text}</span>`
          : null}</span>
      </button>`)}
    </div>
  </section>`;
}

/* ---------- Tiles ---------- */

/** A bakje opened from a year shows the year's last month (bakje is per month). */
const bakjeQuery = (p) => (p.kind === 'year' ? (p.is_current ? {} : { period: p.last_period }) : p.is_current ? {} : { period: p.id });

function YearTiles({ o }) {
  const p = o.period;
  const pm = o.per_month || {};
  const py = o.previous_year;
  // Same months a year earlier; for the running year scaled to the days seen so far.
  const scale = p.ytd && p.days_total ? p.day_index / p.days_total : 1;
  // "per maand" is always an average over full months (woordenlijst, audit M5)
  // (two lines: one line does not fit a tile on iPhone)
  const perMonth = (c) => html`<span class="tile-sub-line">${euros(c)} per maand</span>${pm.months ? html`<span class="tile-sub-line">gem. ${pm.months} mnd</span>` : null}`;
  return html`<div class="tiles">
    <${Tile} label="Inkomen" icon="euro" color="green" cents=${o.income_cents} sub=${perMonth(pm.income_cents || 0)} />
    <${Tile} label="Vaste lasten" icon="vaste-lasten" color="indigo" cents=${o.fixed_cents} sub=${html`${perMonth(pm.fixed_cents || 0)}${onceLine(o.once?.fixed_cents)}`}
      onClick=${() => navigate('/transacties/vaste-lasten')} />
    <${Tile} label="Dagelijks" icon="creditcard" color="blue" cents=${dailyShown(o)}
      sub=${html`${py ? `vorig jaar ${euros(Math.round(py.daily_cents * scale))}` : perMonth(pm.daily_cents || 0)}${onceLine(o.once?.daily_cents)}`} />
    <${Tile} label="Vermogens­opbouw" icon="piggy" color="teal" cents=${builtOf(o)}
      sub=${html`<${OpbouwLines} x=${o} />`}
      aria=${`Vermogensopbouw ${euros(builtOf(o))}: ${opbouwText(o) || 'niets'}`}
      onClick=${() => navigate('/transacties/inzichten', { query: { mode: '12' } })} />
  </div>`;
}

function Tiles({ o }) {
  const p = o.period;
  if (p.kind === 'year') return html`<${YearTiles} o=${o} />`;
  const exp = o.expected_income_cents;
  const fixedTotal = o.fixed_cents + (o.fixed_upcoming_cents || 0);
  const built = builtOf(o);
  const builtTotal = built + (o.saving_upcoming_cents || 0);
  // "normaal": the typical month (bar end) and, this month, the typical spending until today (tick)
  const normalEnd = o.pace?.typical?.length ? o.pace.typical.at(-1) || 0 : 0;
  const normalNow = o.pace?.typical?.length ? o.pace.typical[o.pace.actual.length - 1] || 0 : 0;
  // this month: the same status as the chart ("op koers" / "€ X boven normaal")
  const status = p.is_current ? paceStatus(o.pace) : null;
  return html`<div class="tiles">
    <${Tile} label="Inkomen" icon="euro" color="green" cents=${o.income_cents}
      progress=${p.is_current && exp ? o.income_cents / exp : null}
      sub=${p.is_current && !o.income_cents && o.salary_expected ? `salaris verwacht ${shortDate(o.salary_expected)}`
        : p.is_current && exp ? `van ${euros(Math.max(exp, o.income_cents))}` : unsortedIn(o)}
      onClick=${() => navigate('/transacties', { query: { period: p.id, flow: 'in' } })} />
    <${Tile} label="Vaste lasten" icon="vaste-lasten" color="indigo" cents=${o.fixed_cents}
      progress=${p.is_current && fixedTotal ? o.fixed_cents / fixedTotal : null}
      sub=${html`${p.is_current ? fixedSub(o) : ''}${onceLine(o.once?.fixed_cents)}`}
      onClick=${() => navigate('/transacties/vaste-lasten')} />
    <${Tile} label="Dagelijks" icon="creditcard" color="blue" cents=${dailyShown(o)}
      progress=${normalEnd ? o.daily_cents / normalEnd : null} mark=${p.is_current && normalEnd ? normalNow / normalEnd : null}
      sub=${html`${status ? html`<span class=${status.warn ? 'c-warn' : ''}>${status.text}</span>` : normalEnd ? `normaal ${euros(normalEnd)}` : ''}${onceLine(o.once?.daily_cents)}`}
      aria=${normalEnd ? `Dagelijks ${euros(dailyShown(o))}, normaal ${p.is_current ? `${euros(normalNow)} tot vandaag, ` : ''}${euros(normalEnd)} in een hele maand` : null}
      onClick=${() => navigate('/transacties', { query: { period: p.id, flow: 'out' } })} />
    <${Tile} label="Vermogens­opbouw" icon="piggy" color="teal" cents=${built}
      progress=${p.is_current && o.saving_upcoming_cents > 0 && builtTotal > 0 ? built / builtTotal : null}
      sub=${html`<${OpbouwLines} x=${o} />`}
      aria=${`Vermogensopbouw ${euros(built)}: ${opbouwText(o) || 'niets'}${p.is_current && o.saving_upcoming_cents > 0 ? `, nog ${euros(o.saving_upcoming_cents)} te sparen` : ''}`}
      onClick=${() => navigate('/transacties/inzichten', { query: { period: p.id } })} />
  </div>`;
}

/** Eenmalig (1.27): the one-offs in this tile; they count here, not in "normaal". */
const onceLine = (c) => (c > 0 ? html`<span class="tile-sub-line tile-once num">waarvan eenmalig ${euros(c)}</span>` : null);

/** "nog € X" = fixed costs until payday (outlook.due_until_payday, as the hero's popup); the
 *  overdue ones (outlook.overdue_fixed) get the orange clock. */
function fixedSub(o) {
  const up = o.fixed_upcoming_cents > 0 && `nog ${euros(o.fixed_upcoming_cents)}`;
  const late = o.fixed_overdue_cents > 0 && html`<span class="overdue-mark c-warn" aria-label=${`${euros(o.fixed_overdue_cents)} nog niet afgeschreven`}><${Icon} name="clock" size=${12} stroke=${2.4} /> ${euros(o.fixed_overdue_cents)}</span>`;
  if (!up && !late) return 'alles betaald';
  return html`${up}${up && late && ' · '}${late}`;
}

function SortBanner({ n }) {
  return html`<div class="sort-banner">
    <span class="sort-banner-icon" aria-hidden="true">🗂️</span>
    <span class="sort-banner-text">${plural(n, 'winkel', 'winkels')} zonder bakje</span>
    <${Button} size="small" onClick=${() => navigate('/transacties/beoordelen')}>Beoordelen</${Button}>
  </div>`;
}

/* ---------- Waar het heen ging ---------- */

function chipFor(c, cat, p) {
  if (!c.avg_cents || !cat || cat.key === 'unsorted') return null;
  const daily = cat.grp === 'daily';
  if (p.is_current && !daily) return null;
  const normal = normalOf(c, p);
  const diff = c.spent_cents - normal;
  const clear = Math.abs(diff) >= Math.max(2500, normal * 0.2);
  if (!clear) return null;
  if (diff > 0) return { text: `${euros(diff)} meer`, tone: 'more' };
  if (p.is_current) return null; // "minder" mid-month just means the month is not over
  return { text: `${euros(-diff)} minder`, tone: 'less' };
}

/** "in november" / "in 2026" / "t/m 5 dec" (this month: up to the newest imported day; "meer" is
 *  against a normal month up to the same day). */
const whereWhen = (p) => (p.kind === 'year' ? `in ${p.id}` : p.is_current ? `t/m ${shortDate(p.data_until || todayISO())}` : `in ${monthLabel(p.id, { year: false })}`);

function WhereItWent({ o }) {
  const [all, setAll] = useState(false);
  const t = useTable('ov-where', WHERE_COLS, { key: 'cents', dir: -1 });
  const p = o.period;
  const base = o.categories
    .filter((c) => c.spent_cents > 0)
    .map((c) => {
      const cat = categoryById(c.category_id) || { name: 'Onbekend', emoji: '❔', color: 'gray', key: 'unsorted' };
      return {
        key: c.category_id,
        emoji: cat.emoji,
        color: cat.color,
        dashed: cat.key === 'unsorted',
        label: cat.name,
        value: c.spent_cents,
        chip: chipFor(c, cat, p),
        onClick: () => navigate(`/overzicht/bakje/${c.category_id}`, { query: bakjeQuery(p) }),
        c, cat, diff: diffOf(c, p),
      };
    });
  if (!base.length) return null;
  const total = base.reduce((s, r) => s + r.value, 0);
  const rows = t.rows(base);
  const shown = all || t.filter || rows.length <= 7 ? rows : rows.slice(0, 6);
  return html`<${Section} title=${`Waar het heen ging ${whereWhen(p)}`} trailing=${html`<span class="section-value num">${euros(total)}</span>`}>
    <div class="capsule-wrap"><${StackedCapsule} segments=${base} label="Uitgaven per bakje" /></div>
    <${TableTools} t=${t} menu placeholder="Filter bakjes" />
    <${RankedBars} rows=${shown} />
    ${shown.length < rows.length && html`<button class="show-all" onClick=${() => setAll(true)}>
      Toon alle ${rows.length}</button>`}
  </${Section}>`;
}

/* ---------- Insights ---------- */

/** "…" / right-click menu of an insight: hide this one (undo), or switch the kind off. */
function insightMenu(i, e, context = false) {
  const items = [
    { label: 'Niet meer tonen', icon: 'xmark', onSelect: () => {
      const undo = commitLater('insight:' + i.id, () => api.dismissInsight(i.id));
      toast({ text: 'Melding verborgen', icon: 'check', action: { label: 'Herstel', onClick: undo } });
    } },
    i.kind && { label: 'Dit soort meldingen uitzetten', icon: 'minus', onSelect: async () => {
      try {
        await api.muteInsight(i.kind, true);
        invalidate();
        toast({ text: 'Dit soort meldingen staat uit', icon: 'check', action: { label: 'Herstel', onClick: async () => {
          try { await api.muteInsight(i.kind, false); invalidate(); } catch (err) { toast({ text: err.message, icon: 'warning' }); }
        } } });
      } catch (err) { toast({ text: err.message, icon: 'warning' }); }
    } },
  ].filter(Boolean);
  if (context) openContextMenu(e, items); else openMenu(e.currentTarget, items);
}

function Insights({ o, desk = false }) {
  const pending = usePending();
  // what the hero (a shortfall) or the tempo card already says is not repeated here
  const shown = (i) => !(i.kind === 'unsorted' && o.unsorted.merchants > 0)
    && !(i.kind === 'overdrawn' && o.period.is_current && (o.checking_warning || o.free?.total_cents < 0))
    && !(i.kind === 'tempo' && o.period.is_current && o.tempo);
  const items = o.insights.filter((i) => shown(i) && !pending.has('insight:' + i.id)).slice(0, 3);
  if (!items.length) return null;
  const more = (i) => html`<button class="insight-more" aria-label="Opties voor deze melding" data-tip="Opties" aria-haspopup="menu"
    onClick=${(e) => { e.stopPropagation(); insightMenu(i, e); }}><${Icon} name="ellipsis" size=${16} stroke=${2.2} /></button>`;
  if (desk) {
    return html`<section class="dk-card ov-ins" aria-labelledby="ov-ins-h">
      <div class="dk-card-h"><h2 id="ov-ins-h">Opvallend</h2></div>
      <ul class="ov-ins-list">${items.map((i) => html`<li key=${i.id} class="ov-ins-li" onContextMenu=${(e) => insightMenu(i, e, true)}>
        <button class=${'ov-ins-row tone-' + i.tone} onClick=${() => openLink(i.href || i.link)}>
          <span class="ov-ins-emoji" aria-hidden="true">${i.emoji}</span>
          <span class="ov-ins-title">${i.title}</span>
        </button>
        ${more(i)}
      </li>`)}</ul>
    </section>`;
  }
  return html`<${Section} title="Opvallend" class="insights-section">
    <div class="insights" role="list">
      ${items.map((i) => html`<div role="listitem" class="insight-wrap" key=${i.id} onContextMenu=${(e) => insightMenu(i, e, true)}>
        <button class=${'insight card is-pressable tone-' + i.tone} onClick=${() => openLink(i.href || i.link)}>
          <span class="insight-emoji" aria-hidden="true">${i.emoji}</span>
          <span class="insight-title">${i.title}</span>
        </button>
        ${more(i)}
      </div>`)}
    </div>
  </${Section}>`;
}

/* ---------- Binnenkort ---------- */

function DateBadge({ iso }) {
  const d = parseISO(iso);
  return html`<span class="datebadge" aria-hidden="true">
    <span class="db-month">${MONTHS_SHORT[d.getUTCMonth()]}</span>
    <span class="db-day">${d.getUTCDate()}</span>
  </span>`;
}

function Upcoming({ o, desk = false }) {
  // Fixed costs until payday and the overdue ones (outlook.due_until_payday): the hero's horizon.
  // Savings transfers are not vaste lasten.
  const list = (o.upcoming || []).filter((u) => categoryById(u.category_id)?.grp !== 'saving');
  if (!o.period.is_current || !list.length) return null;
  const items = list.slice(0, 5);
  const today = todayISO();
  if (desk) {
    return html`<section class="dk-card ov-up" aria-labelledby="ov-up-h">
      <div class="dk-card-h"><h2 id="ov-up-h">Binnenkort</h2><button class="dk-link section-link" onClick=${() => navigate('/transacties/vaste-lasten')} aria-label="Alle vaste lasten">Alle</button></div>
      <ul class="ov-up-list">${items.map((u) => {
        const cat = categoryById(u.category_id);
        return html`<li class="ov-up-row" key=${u.key}>
          <${DateBadge} iso=${u.date} />
          <span class="ov-up-main"><span class="ov-up-name">${u.name}</span><span class="ov-up-sub">${u.overdue ? html`<${OverdueMark} date=${u.date} />` : cat ? cat.name : relativeDays(u.date, today)}</span></span>
          <span class="num ov-up-amt">${money(u.amount_cents)}</span>
        </li>`;
      })}</ul>
    </section>`;
  }
  return html`<${Section} title="Binnenkort" link=${{ label: 'Alle', onClick: () => navigate('/transacties/vaste-lasten') }}>
    <${List}>
      ${items.map((u) => {
        const cat = categoryById(u.category_id);
        return html`<${ListRow} key=${u.key} leading=${html`<${DateBadge} iso=${u.date} />`} title=${u.name}
          subtitle=${u.overdue ? html`<${OverdueMark} date=${u.date} />` : cat ? cat.name : relativeDays(u.date, today)}
          value=${html`<span class="num">${money(u.amount_cents)}</span>`} />`;
      })}
    </${List}>
  </${Section}>`;
}

/* ---------- Hoe staan we ervoor ---------- */

const pctText = (x) => (x == null ? '–' : `${Math.round(x * 100)}%`);
const monthsText = (m) => `${String(m).replace('.', ',')} ${m === 1 ? 'maand' : 'maanden'}`;

/** A share as a bar with a tick for the rule of thumb (no traffic lights, no sentence). */
function NormBar({ value, norm = null, scale = 1, more = false }) {
  if (value == null) return null;
  const pct = (x) => `${Math.max(0, Math.min(1, x / scale)) * 100}%`;
  // orange only where past the tick is the attention side (more = higher is better)
  const attention = norm != null && (more ? value < norm : value > norm);
  return html`<span class=${'hl-bar' + (attention ? ' is-over' : '')} aria-hidden="true">
    <span class="hl-fill" style=${{ width: pct(value) }}></span>
    ${norm != null && html`<i class="hl-norm" style=${{ left: pct(norm) }}></i>`}
  </span>`;
}

const hlSub = (bar, text) => html`<span class="hl-sub">${bar}<span class="hl-sub-text num">${text}</span></span>`;

/** Five calm read-outs about the household: a figure, a bar with the rule of thumb as a tick and
 *  the amount. The sentences live in `label` (screen readers) and in the (i) glossary.
 *  Averages over the last up to twelve complete months (health in services/health.py). */
function healthRows(h) {
  const rows = [];
  // every row says its window (audit M4): averages "gem. N mnd", buffer and schulden "nu"
  const gem = `gem. ${h.months} mnd`;
  const b = h.buffer;
  const goal = b?.target_months || 3;
  rows.push({
    key: 'buffer', emoji: '🛟', color: 'teal', title: 'Buffer',
    value: b?.months != null ? monthsText(b.months) : 'Nog geen',
    // one norm, the same as the buffer-potje (its target, else the months of Slimme aannames):
    // the tick, the amount and "gehaald" all follow it
    sub: b?.months != null && hlSub(html`<${NormBar} value=${b.months} norm=${goal} scale=${Math.max(goal, b.months) * 1.25} more />`,
      !b.target_cents ? `${euros(b.saved_cents)} nu` : b.saved_cents >= b.target_cents ? `${euros(b.saved_cents)} nu · doel gehaald`
        : `${euros(b.saved_cents)} nu van ${euros(b.target_cents)}`),
    label: `Buffer: ${b?.months != null ? monthsText(b.months) : 'nog geen'} uitgaven. Doel ${monthsText(goal)}.`,
    to: b?.source === 'potje' ? '/potjes' : '/instellingen/aannames',
  });
  if (h.income_cents > 0) {
    rows.push({
      key: 'housing', emoji: '🏠', color: 'orange', title: 'Woonlasten', value: pctText(h.housing.share),
      sub: hlSub(html`<${NormBar} value=${h.housing.share} norm=${1 / 3} />`, `${euros(h.housing.cents)} per maand · ${gem}`),
      label: `Woonlasten: ${pctText(h.housing.share)} van je inkomen, ${euros(h.housing.cents)} per maand. Vuistregel: hooguit een derde van je netto inkomen.`,
      to: '/transacties/vaste-lasten',
    });
    rows.push({
      key: 'fixed', emoji: '📌', color: 'indigo', title: 'Vaste lasten', value: pctText(h.fixed.share),
      sub: hlSub(html`<${NormBar} value=${h.fixed.share} norm=${0.6} />`, `${euros(h.fixed.cents)} per maand · ${gem}`),
      label: `Vaste lasten: ${pctText(h.fixed.share)} van je netto inkomen, ${euros(h.fixed.cents)} per maand. Boven de 60 procent wordt het meestal krap.`,
      to: '/transacties/vaste-lasten',
    });
    // Vermogensopbouw (1.25): gespaard + belegd + afgelost, gem. per maand; the 10 % norm is about
    // gespaard + belegd only, aflossen has no norm (natelling M3)
    const sv = h.saving;
    const normed = sv.norm_share ?? sv.share;
    const parts = opbouwText(sv);
    rows.push({
      key: 'saving', emoji: '🏗️', color: 'pink', title: 'Vermogensopbouw',
      value: sv.cents > 0 ? pctText(sv.share) : 'Niets opzij',
      sub: html`${hlSub(sv.cents > 0 && html`<${NormBar} value=${Math.max(0, normed || 0)} norm=${0.1} scale=${0.4} more />`,
        `${sv.cents >= 0 ? '' : '− '}${euros(Math.abs(sv.cents))} per maand · ${gem}`)}${parts && html`<span class="hl-sub"><span class="hl-sub-text num">${parts}</span></span>`}`,
      label: `Vermogensopbouw: ${sv.cents > 0 ? pctText(sv.share) + ' van je netto inkomen' : 'niets opzij'}, ${euros(sv.cents)} per maand${parts ? `: ${parts}` : ''}. Vuistregel: 10 procent gespaard en belegd, nu ${pctText(normed)}; aflossen heeft geen norm.`,
      to: '/transacties/inzichten?mode=12',
    });
  }
  const acc = h.accounted;
  if (acc?.share != null) {
    const unknown = acc.unknown_cents > 0 ? Math.round(acc.unknown_cents / acc.months) : 0;
    rows.push({
      key: 'accounted', emoji: '🔎', color: 'green', title: 'Verantwoord', value: pctText(acc.share),
      sub: unknown > 0 && hlSub(null, `${euros(unknown)} per maand onbekend · gem. ${acc.months} mnd`),
      label: `Verantwoord: ${pctText(acc.share)} van je uitgaven zit in een bakje.${unknown > 0 ? ` ${euros(unknown)} per maand is onbekend.` : ''}`,
      to: '/instellingen/controle',
    });
  }
  const d = h.debts;
  const item = (x) => (x.unknown ? `${x.name} ?` : `${x.name} ${euros(x.cents)}`);
  // payments under Leningen not on Vermogen: a "Koppel" (most likely the mortgage) or "Toevoegen"
  const maybe = (d.unlisted || []).filter((x) => x.maybe_mortgage);
  const loans = (d.unlisted || []).filter((x) => !x.maybe_mortgage);
  const later = d.later || [];
  const parts = [
    ...d.items.map(item),
    ...[...maybe, ...loans].map((x) => `${x.name} ${euros(x.per_month_cents)}/mnd`),
    ...later.map((x) => `${x.name} ${euros(x.cents)} achteraf`),
  ];
  const action = maybe.length ? 'Koppel' : (loans.length || later.length || !d.known) ? 'Toevoegen' : null;
  rows.push({
    key: 'debts', emoji: '🧾', color: 'gray', title: 'Schulden',
    value: !d.known ? 'Geen bekend' : d.total_cents > 0 ? `${euros(d.total_cents)} nu` : 'Alleen hypotheek',
    sub: (parts.length || action) && html`<span class="hl-sub">${parts.length > 0 && html`<span class="hl-sub-text num">${parts.join(' · ')}</span>`}${action && html`<span class="mini-chip tone-info hl-action">${action}</span>`}</span>`,
    label: `Schulden: ${!d.known ? 'geen bekend' : parts.join(', ')}.${maybe.length ? ` Is ${maybe.map((x) => x.name).join(' of ')} de hypotheek? Koppel die betaling bij Vermogen.` : ''}${loans.length ? ` ${loans.map((x) => x.name).join(' en ')} staat nog niet bij Vermogen.` : ''}${later.length ? ' Achteraf betaald: staat er nog iets open?' : ''}`,
    to: '/vermogen',
  });
  return rows;
}

function Health({ h, desk = false }) {
  if (!h) return null;
  const rows = healthRows(h);
  const span = html`<span class="section-value ov-hl-span num" aria-label=${`Gemiddelden over de laatste ${plural(h.months, 'volle maand', 'volle maanden')}; buffer en schulden zoals ze nu zijn`}>gem. ${h.months} mnd</span>`;
  const list = html`<ul class="inset ov-hl">${rows.map((r) => html`<${ListRow} key=${r.key} class="ov-hl-row" emoji=${r.emoji} color=${r.color}
      title=${html`<span class="ov-hl-title">${r.title}</span><span class="ov-hl-value num">${r.value}</span>`}
      subtitle=${r.sub || null} chevron onClick=${() => navigate(r.to)} label=${r.label} />`)}
    <${ListRow} key="abo" title="Abonnementen" tint chevron onClick=${() => navigate('/transacties/vaste-lasten', { query: { view: 'abo' } })} /></ul>`;
  if (desk) {
    return html`<section class="dk-card ov-health" aria-labelledby="ov-hl-h">
      <div class="dk-card-h"><h2 id="ov-hl-h">Hoe staan we ervoor</h2>${span}</div>
      ${list}
    </section>`;
  }
  return html`<${Section} title="Hoe staan we ervoor" id="ov-hl-h" class="ov-health" trailing=${span}>
    ${list}
  </${Section}>`;
}

/* ---------- Potjes ---------- */

function PotjesPeek({ goals, desk = false }) {
  if (!goals?.length) return null;
  const items = goals.slice(0, 6);
  if (desk) {
    return html`<section class="dk-card ov-pots" aria-labelledby="ov-pots-h">
      <div class="dk-card-h"><h2 id="ov-pots-h">Potjes</h2><button class="dk-link" onClick=${() => navigate('/potjes')}>Alle potjes</button></div>
      <div class="ov-pots-grid">${items.map((g) => html`<button class="peek-item" key=${g.id} onClick=${() => navigate(`/potjes/${g.id}`)}
          aria-label=${`${g.name}, ${euros(g.balance_cents ?? g.saldo_cents)}, ${Math.round(g.progress * 100)} procent`}>
        <${ProgressRing} value=${g.progress} color=${g.color} size=${60} stroke=${7} emoji=${g.emoji} label=${`${g.name}, ${Math.round(g.progress * 100)} procent`} />
        <span class="peek-name">${g.name}</span>
        <span class="peek-sub num">${euros(g.balance_cents ?? g.saldo_cents)}</span>
      </button>`)}</div>
    </section>`;
  }
  return html`<${Section} title="Potjes" link=${{ label: 'Alle', onClick: () => navigate('/potjes') }}>
    <${Card} class="potjes-peek" onClick=${() => navigate('/potjes')} label="Open potjes">
      ${items.map((g) => html`<span class="peek-item" key=${g.id}>
        <${ProgressRing} value=${g.progress} color=${g.color} size=${68} stroke=${8} emoji=${g.emoji}
          label=${`${g.name}, ${Math.round(g.progress * 100)} procent`} />
        <span class="peek-name">${g.name}</span>
        <span class="peek-sub num">${euros(g.balance_cents ?? g.saldo_cents)}</span>
      </span>`)}
    </${Card}>
  </${Section}>`;
}

/* ---------- Skeleton ---------- */

function OverzichtSkeleton({ desk = false }) {
  if (desk) {
    return html`<div class="ov-body ov-dash dk-grid ov-skeleton" aria-busy="true" aria-label="Laden">
      <div class="dk-col-7 dk-card ov-hero-card">
        <${Skeleton} w=${120} h=${14} /><${Skeleton} w=${220} h=${48} r=${10} style=${{ margin: '10px 0' }} />
        <${Skeleton} w=${180} h=${14} /><${Skeleton} h=${220} r=${10} style=${{ marginTop: '18px' }} />
      </div>
      <div class="dk-col-5 ov-tiles-col"><div class="tiles">${[0, 1, 2, 3].map(() => html`<div class="tile card"><${Skeleton} w="55%" h=${13} /><${Skeleton} w="70%" h=${24} style=${{ marginTop: '10px' }} /></div>`)}</div></div>
      <div class="dk-col-7 dk-card"><${Skeleton} w=${180} h=${20} /><${Skeleton} h=${12} style=${{ margin: '16px 0' }} />${[0, 1, 2, 3, 4, 5].map(() => html`<${Skeleton} h=${18} style=${{ margin: '14px 0' }} />`)}</div>
      <div class="dk-col-5 dk-card"><${Skeleton} w=${120} h=${20} />${[0, 1, 2].map(() => html`<${Skeleton} h=${40} r=${10} style=${{ marginTop: '12px' }} />`)}</div>
    </div>`;
  }
  return html`<div class="ov-body ov-skeleton" aria-busy="true" aria-label="Laden">
    <div class="hero"><div class="hero-inner">
      <${Skeleton} w=${120} h=${15} />
      <${Skeleton} w=${200} h=${52} r=${12} style=${{ margin: '10px 0 10px' }} />
      <${Skeleton} w=${170} h=${15} />
      <${Skeleton} h=${64} r=${10} style=${{ marginTop: '18px' }} />
    </div></div>
    <div class="tiles">${[0, 1, 2, 3].map(() => html`<div class="tile card"><${Skeleton} w="55%" h=${14} /><${Skeleton} w="70%" h=${24} style=${{ marginTop: '10px' }} /></div>`)}</div>
    <div class="section"><${Skeleton} w=${180} h=${22} /><${Skeleton} h=${12} r=${6} style=${{ margin: '16px 0' }} />
      <div class="inset">${[0, 1, 2, 3, 4].map(() => html`<div class="row has-lead"><span class="row-lead"><${Skeleton} w=${36} h=${36} r=${9} /></span><span class="row-main"><${Skeleton} w="50%" h=${15} /></span></div>`)}</div>
    </div>
  </div>`;
}
