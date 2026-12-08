// Potjes (DESIGN §3): the savings balance and how it is divided over the potjes (what each
// should hold now, "vrij", a shortfall), the monthly saving against "over per maand", the
// transfers between potjes when balances from the bank app are typed in, a grid of ring cards,
// suggestions as ghost cards, archived potjes. Savings transfers are never linked to a potje. Also exports the "Nieuw potje" / edit sheet and the sheet to type in all balances.

import { html, useState, useRef } from '../vendor/preact-htm.js';
import { useListMotion, listAction } from '../anim.js';
import { api } from '../api.js';
import { useQuery, invalidate, categoryById, categoryByKey } from '../store.js';
import { navigate, openSheet } from '../router.js';
import { euros, money, monthLabel, todayISO, addDays, shortDate } from '../format.js';
import { Screen, NavButton } from '../components/Screen.js';
import { Amount } from '../components/Amount.js';
import { Card } from '../components/Card.js';
import { Section, List, ListRow } from '../components/List.js';
import { Chip, Switch, Segmented, Button } from '../components/Controls.js';
import { TxRow } from '../components/TxRow.js';
import { openTransaction } from '../shell/actions.js';
import { Skeleton, EmptyState, ProgressRing } from '../components/Feedback.js';
import { Sheet, SheetButton } from '../components/Sheet.js';
import { TextField, AmountField, DateField } from '../components/Fields.js';
import { EmojiPicker, ColorPicker } from '../components/Pickers.js';
import { toast } from '../components/Toast.js';
import { Icon } from '../icons.js';
import { openMenu } from '../components/Menu.js';
import { usePending } from './_kit.js';
import { PickBakjeSheet } from './transacties.js';

export const goalsQuery = () => api.goals();

/** "mrt 2027" (or "mrt" in the current year) for an ISO date or a period id. */
/** The month of a date without a year: "juli" (short: "jul"). */
export const monthName = (iso, short = false) => monthLabel(iso.slice(0, 7), { year: false, short });

/** The next first-of-month for a month number 1–12, from this month on: a Jaar-potje stores its
 *  month as a date, only the month counts (services/goals.py). */
const nextOfMonth = (m) => {
  const t = todayISO();
  const y = Number(t.slice(0, 4)) + (m < Number(t.slice(5, 7)) ? 1 : 0);
  return `${y}-${String(m).padStart(2, '0')}-01`;
};

const capitalizeFirst = (x) => x.charAt(0).toUpperCase() + x.slice(1);

export const goalMonth = (iso) => (iso ? monthLabel(iso.slice(0, 7), { short: true, year: iso.slice(0, 4) !== todayISO().slice(0, 4) }) : '');

export const KINDS = [['pass', 'Maand'], ['season', 'Jaar'], ['goal', 'Doel'], ['buffer', 'Buffer']];
// one line under the choice, so "Maand" and "Jaar" mean something without opening Uitleg
const KIND_HINT = {
  pass: 'Elke maand erin, en die maand op.',
  season: 'Elke maand erin, één of een paar keer per jaar eruit.',
  goal: 'Een bedrag op een datum.',
  buffer: 'Altijd een vast bedrag achter de hand.',
};

export const STATUS = {
  on_track: null,
  behind: { text: 'Loopt achter', tone: 'warn' },
  short: { text: 'Te weinig', tone: 'warn' },
  reached: { text: 'Gehaald', tone: 'good' },
  // A passed date on an unfinished potje: neutral wording, never red (DECISIONS, Goals).
  overdue: { text: 'Datum voorbij', tone: 'info' },
};

export function StatusChip({ status }) {
  const s = STATUS[status];
  if (!s) return null;
  return html`<span class=${'mini-chip tone-' + s.tone}>${status === 'reached' && html`<${Icon} name="check" size=${11} stroke=${3} />`}${s.text}</span>`;
}

/** The kind's numbers in one line: "€ 600/mnd", "€ 1.200/jaar · uitgave dec", "€ 250/mnd → mrt 2027". */
export function kindLine(g) {
  if (g.kind === 'pass') return html`<span class="num">${euros(g.monthly_cents || 0)}/mnd</span>`;
  if (g.kind === 'season') {
    const when = g.target_date || g.peak;
    // a year learned from fewer than 12 full months is an estimate (audit M9)
    const est = g.learned_months != null && g.learned_months < 12 ? ` (schatting, ${g.learned_months} mnd)` : '';
    return html`<span class="num">${euros(g.yearly_cents || 0)}/jaar${est}${when ? ` · uitgave ${monthName(when, true)}` : ''}</span>`;
  }
  if (g.kind === 'buffer') return g.monthly_cents ? html`<span class="num">${euros(g.monthly_cents)}/mnd</span>` : null;
  if (g.status === 'reached') return null;
  if (!g.target_date) return g.monthly_cents ? html`<span class="num">${euros(g.monthly_cents)}/mnd</span>` : null;
  if (g.status === 'overdue') return html`<span class="num">${goalMonth(g.target_date)}</span>`;
  const per = g.status === 'behind' ? g.needed_per_month_cents : g.monthly_cents || g.needed_per_month_cents;
  return html`<span class="num"><span class=${g.status === 'behind' ? 'c-warn' : ''}>${euros(per || 0)}/mnd</span> → ${goalMonth(g.target_date)}</span>`;
}

// Maand- and Jaarpotjes shift money in time; Spaardoelen (and the buffer) are the real saving
const GROUPS = [
  { key: 'pass', title: 'Maandpotjes', kinds: ['pass'], add: 'Nieuw maandpotje' },
  { key: 'season', title: 'Jaarpotjes', kinds: ['season'], add: 'Nieuw jaarpotje' },
  { key: 'goal', title: 'Spaardoelen', kinds: ['goal', 'buffer'], add: 'Nieuw spaardoel' },
];

/** On a card: what to set per month. Maand: its amount (no saving); Jaar: a month's share and when
 *  it goes out; Doel: what reaches its date (with the amount set now when that is less). */
function adviceLine(g) {
  if (g.kind === 'pass' || g.status === 'overdue' || g.status === 'reached') return kindLine(g);
  const per = g.advice_cents || 0;
  if (!per) return g.kind === 'season' ? kindLine(g) : null;
  const set = g.monthly_set_cents;
  const low = g.kind === 'goal' && set > 0 && set < per;
  const when = g.kind === 'season' ? (g.target_date || g.peak) && ` · uitgave ${monthName(g.target_date || g.peak, true)}`
    : g.kind === 'goal' && g.target_date ? ` · ${goalMonth(g.target_date)}` : '';
  return html`<span class="num">Advies <span class=${low || g.status === 'behind' ? 'c-warn' : ''}>${euros(per)}/mnd</span>${low ? ` (nu ${euros(set)})` : ''}${when || ''}</span>`;
}

export function Potjes() {
  const { data, error, reload } = useQuery('goals', goalsQuery);
  const pending = usePending();
  const listRef = useRef(null);
  useListMotion(listRef);       // cards make room when one is deleted, added or restored
  const add = (prefill) => openSheet(GoalSheet, { prefill, used: data?.goals?.map((g) => g.color) || [] });
  const trailing = html`<${NavButton} icon="plus" label="Nieuw potje" onClick=${() => add()} />`;
  const addMenu = [{ label: 'Nieuw potje', icon: 'potjes', onSelect: () => add() }];

  if (error && !data) {
    return html`<${Screen} title="Potjes" trailing=${trailing} add=${addMenu}>
      <${EmptyState} emoji="🐷" title="Potjes laden niet" subtitle=${error.message} action=${{ label: 'Probeer opnieuw', variant: 'tinted', onClick: () => reload() }} />
    </${Screen}>`;
  }
  if (!data) return html`<${Screen} title="Potjes" trailing=${trailing} add=${addMenu}><${PotjesSkeleton} /></${Screen}>`;

  const goals = (data.goals || []).filter((g) => !pending.has('goal:' + g.id));
  const archived = (data.archived_goals || []).filter((g) => !pending.has('goal:' + g.id));
  const suggestions = data.suggestions || [];
  const empty = !goals.length;

  return html`<${Screen} title="Potjes" trailing=${trailing} add=${addMenu} class="pj">
    ${!empty && html`<${Summary} data=${data} goals=${goals} />`}
    ${!empty && html`<${Moves} plan=${data.plan} goals=${goals} />`}
    ${empty && !suggestions.length && html`<${EmptyState} emoji="🐷" title="Nog geen potjes"
      action=${{ label: 'Nieuw potje', onClick: () => add() }} />`}
    <div class="pj-flip" ref=${listRef}>
    ${GROUPS.map((gr) => {
      const mine = goals.filter((g) => gr.kinds.includes(g.kind));
      const sugg = suggestions.filter((x) => gr.kinds.includes(x.pot_kind || 'goal'));
      if (!mine.length && !sugg.length) return null;
      const per = mine.reduce((t, g) => t + (g.advice_cents || 0), 0);
      return html`<${Section} key=${gr.key} title=${gr.title} class="pj-group"
          trailing=${per > 0 ? html`<span class="pj-group-total num" aria-label=${`${euros(per)} per maand`}>${euros(per)}/mnd</span>` : null}>
        <div class="pj-grid" role="list">
          ${mine.map((g) => html`<${GoalCard} key=${g.id} g=${g} account=${accountLabel(data.plan, g)} />`)}
          ${sugg.map((x) => html`<${SuggestionCard} key=${'s' + x.kind + (x.category_id || '')} s=${x} onClick=${() => add(fromSuggestion(x))} />`)}
          <${GhostCard} key="new" label=${gr.add} onClick=${() => add({ kind: gr.kinds[0] })} />
        </div>
      </${Section}>`;
    })}
    <${Archived} goals=${archived} />
    </div>
  </${Screen}>`;
}

/** Two or more potjes accounts (1.18; 1.20 the user's choice): the three blocks Maand / Jaar /
 *  Spaardoelen stay, every card names its account; balance and "vrij" per account are in the
 *  summary. A potje on no (known) account: "Zonder rekening". One account: no label at all. */
function accountLabel(plan, g) {
  const accounts = plan?.accounts;
  if (!accounts) return null;
  return accounts.find((a) => a.id === g.account_id)?.name || 'Zonder rekening';
}

/* ---------- Header: savings and how they are divided; the monthly saving ---------- */

function Summary({ data, goals }) {
  const plan = data.plan || {};
  const fs = data.free_savings;
  const bal = plan.balance_cents;
  const room = data.room;
  // everything saved on the savings account is in the advice; Maand is budget
  const monthly = goals.filter((g) => g.kind !== 'pass').reduce((t, g) => t + (g.advice_cents || 0), 0);
  const diff = plan.real_difference_cents;
  return html`<section class="pj-head" aria-label="Samenvatting">
    <div class="pj-head-label">${bal != null ? 'Spaarsaldo' : 'In potjes'}</div>
    <div class="pj-head-amount rounded"><${Amount} cents=${bal != null ? bal : goals.reduce((s, g) => s + Math.max(0, g.balance_cents || 0), 0)} whole animate /></div>
    <div class="pj-head-sub num">
      ${fs && html`<span class="pj-split">
        <span>Potjes ${euros(fs.pots_cents)}</span>
        ${fs.buffer_cents > 0 && html`<span>Buffer ${euros(fs.buffer_cents)}</span>`}
        <span>Vrij ${euros(fs.free_cents)}</span>
        ${plan.shortfall_cents > 0 && html`<span class="c-warn">Niet gedekt ${euros(plan.shortfall_cents)}</span>`}
      </span>`}
      ${plan.accounts && html`<span class="pj-split pj-accts">
        ${plan.accounts.map((a) => html`<span key=${a.id}>${a.name} ${a.balance_cents == null ? '' : `${euros(a.balance_cents)} · vrij ${euros(a.free_cents)}`}</span>`)}
      </span>`}
      <span class="pj-split">
        ${diff != null && Math.abs(diff) >= 1000 && html`<span class="c-warn" aria-label=${'Verschil met spaarsaldo ' + money(diff, { signed: true, negative: true })}>${money(diff, { signed: true, negative: true, whole: true })}</span>`}
        <button type="button" class="section-link pj-real-btn" onClick=${() => openSheet(BalancesSheet, { goals, plan })}>Saldi invoeren</button>
      </span>
    </div>
    ${room ? html`<${MonthCard} room=${room} plural=${!!plan.accounts} />`
      : monthly > 0 && html`<div class="pj-month card"><div class="pj-month-stats">
          <${Stat} label="Advies" value=${monthly} sub="per maand" />
        </div></div>`}
  </section>`;
}

function Stat({ label, value, sub, tone }) {
  return html`<div class="pj-stat">
    <span class="pj-stat-label">${label}</span>
    <span class=${'pj-stat-value num' + (tone ? ' c-' + tone : '')}>${euros(value)}</span>
    <span class="pj-stat-sub">${sub}</span>
  </div>`;
}

/** Sparen we genoeg (services/goals.py room_for): Potjes are the savings account(s). One verdict,
 *  what came onto them against the advice of everything saved there; the figures on a tap. */
/** The months "erbij" averages are the full months with data: say when one in the window is
 *  missing (natelling L2), so "gem. 3 mnd" over four calendar months adds up. */
function gapNote(room) {
  const ids = (room.per_month || []).map((m) => m.period).filter(Boolean).sort();
  if (ids.length < 2) return '';
  const idx = (id) => Number(id.slice(0, 4)) * 12 + Number(id.slice(5, 7));
  const gap = idx(ids.at(-1)) - idx(ids[0]) + 1 - ids.length;
  return gap > 0 ? ` · ${gap} ${gap === 1 ? 'maand' : 'maanden'} zonder gegevens` : '';
}

function MonthCard({ room, plural = false }) {
  const MARGIN = 2500;                          // € 25: no verdict on small differences
  const [open, setOpen] = useState(false);
  const saved = room.saved_cents;
  const advice = room.advice_cents;
  const where = room.source === 'accounts' ? (plural ? 'spaarrekeningen' : 'spaarrekening') : 'Sparen';
  const grew = `${money(saved, { signed: true, negative: true, whole: true })} per maand op je ${where}`;
  const verdict = advice <= 0 ? { ok: saved >= 0, text: grew }
    : saved >= advice - MARGIN ? { ok: true, text: `Op koers: ${grew}, advies ${euros(advice)}` }
    : { ok: false, text: `${euros(advice - saved)} per maand minder dan het advies (${euros(advice)})` };
  const wrong = room.misfiled_ids || [];
  const flow = room.savings_flow || {};
  const from = [
    flow.from_checking_cents > 0 && `van betaalrekening +${euros(flow.from_checking_cents)}`,
    flow.from_elsewhere_cents > 0 && `van elders +${euros(flow.from_elsewhere_cents)}`,
    flow.interest_cents > 0 && `rente +${euros(flow.interest_cents)}`,
    flow.to_checking_cents > 0 && `naar betaalrekening −${euros(flow.to_checking_cents)}`,
    flow.to_elsewhere_cents > 0 && `naar elders −${euros(flow.to_elsewhere_cents)}`,
  ].filter(Boolean);
  // "erbij" is the balance change of the potjes account(s), over the app's one month (1.24)
  const win = room.window;
  const span = win && `${shortDate(win.from, { today: win.to })} – ${shortDate(win.to, { today: '0000-01-01' })}`;
  const accounts = room.source === 'accounts' ? room.accounts || [] : [];
  const noIban = accounts.filter((a) => !a.iban);
  // Erbij leaves the one-offs out (natelling M2 1.30): which months had one
  const onceMonths = (room.per_month || []).filter((m) => m.once_cents);
  return html`<div class="pj-month card">
    <button type="button" class=${'pj-month-verdict ' + (verdict.ok ? 'is-ok' : 'is-warn')} aria-expanded=${open} onClick=${() => setOpen(!open)}>
      <${Icon} name=${verdict.ok ? 'check' : 'warning'} size=${16} stroke=${2.4} />
      <span>${verdict.text}</span>
      <${Icon} name=${open ? 'chevron-up' : 'chevron-down'} size=${14} stroke=${2.6} />
    </button>
    ${open && html`<div class="pj-month-more">
      <div class="pj-month-stats">
        <${Stat} label="Erbij" value=${saved} sub=${`per maand · gem. ${room.months} mnd${gapNote(room)}${room.source === 'accounts' && room.interest_known === false ? ' · zonder rente' : ''}`} />
        <${Stat} label="Advies" value=${advice} sub="jaarpotjes, doelen en buffer" />
      </div>
      ${onceMonths.length > 0 && html`<p class="pj-advice-note num">${onceMonths.map((m) => `zonder eenmalig ${euros(Math.abs(m.once_cents))} (${monthLabel(m.period, { short: true, year: false })})`).join(' · ')}</p>`}
      ${span && html`<p class="pj-advice-note num">${span}</p>`}
      ${room.per_month?.length > 0 && html`<ul class="pj-months num">${room.per_month.map((m) => html`<li key=${m.period}>
        <span>${monthLabel(m.period)}${m.once_cents ? html` <span class="c-2">· eenmalig</span>` : null}</span><span>${money(m.cents, { signed: true, negative: true, whole: true })}</span></li>`)}</ul>`}
      ${from.length > 0 && html`<p class="pj-advice-note num">${from.join(' · ')}</p>`}
      ${room.balance_check_cents != null && html`<p class="pj-advice-note num">Saldo volgens de bank: ${money(room.balance_check_cents, { signed: true, negative: true, whole: true })} per maand</p>`}
      ${noIban.map((a) => html`<p class="pj-advice-note c-warn" key=${'n' + a.id}>${a.name} heeft geen rekeningnummer: er is niets aan gekoppeld.</p>`)}
      ${accounts.filter((a) => a.iban).map((a) => html`<button type="button" class="section-link pj-month-link" key=${a.id}
        onClick=${() => navigate('/transacties', { query: { transfer_account_id: a.id, ...(room.window ? { from: room.window.from, to: room.window.to } : {}) } })}>${accounts.length > 1 ? `Bekijk overboekingen ${a.name}` : 'Bekijk overboekingen'}</button>`)}
      ${room.pass_cents > 0 && html`<p class="pj-advice-note num">Maandpotjes (${euros(room.pass_cents)} per maand) gaan binnen de maand heen en weer en tellen niet mee.</p>`}
    </div>`}
    ${wrong.length > 0 && html`<button type="button" class="pj-misfiled" onClick=${() => openSheet(MisfiledSheet, { ids: wrong })}>
      <${Icon} name="warning" size=${16} stroke=${2.2} />
      <span>${wrong.length === 1 ? '1 overboeking' : `${wrong.length} overboekingen`} naar of van je spaarrekening ${wrong.length === 1 ? 'telt' : 'tellen'} als uitgave</span>
      <${Icon} name="chevron-right" size=${14} stroke=${2.6} />
    </button>`}
  </div>`;
}

/** Transfers to or from the savings account outside bakje Sparen: they count as spending and
 *  lower "over". One button puts them all in Sparen; each can also be opened on its own. */
function MisfiledSheet({ close, ids }) {
  const { data } = useQuery('misfiled:' + ids.join(','), () => Promise.all(ids.map((id) => api.transaction(id))));
  const [busy, setBusy] = useState(false);
  const txs = (data || []).map((r) => r.transaction || r).filter(Boolean);
  const fix = async () => {
    setBusy(true);
    try {
      await api.bulkUpdate({ ids, category_id: categoryByKey('sparen').id });
      invalidate();
      close();
      toast({ icon: 'check', text: `${ids.length === 1 ? 'Overboeking' : `${ids.length} overboekingen`} in Sparen` });
    } catch (err) {
      toast({ icon: 'warning', text: err.message });
      setBusy(false);
    }
  };
  return html`<${Sheet} title="Overboekingen naar sparen" detents=${['large']}
      leading=${html`<${SheetButton} onClick=${close}>Sluit</${SheetButton}>`}>
    <div class="sheet-pad">
      <p class="ps-intro">Geld naar je spaarrekening is geen uitgave. Deze staan nu in een ander bakje.</p>
      ${!data ? html`<${Skeleton} h=${160} r=${12} />`
        : html`<ul class="inset">${txs.map((tx) => html`<${TxRow} key=${tx.id} tx=${tx} date onClick=${() => openTransaction(tx)} />`)}</ul>`}
      <div class="ps-actions"><${Button} block onClick=${fix} loading=${busy} disabled=${!data}>Zet ${ids.length === 1 ? 'hem' : `alle ${ids.length}`} in Sparen</${Button}></div>
    </div>
  </${Sheet}>`;
}

/** "€ 150 Spulletjes → Cadeaus": the transfers that bring the typed balances to the advice. */
function Moves({ plan, goals }) {
  const list = plan?.moves || [];
  if (!list.length) return null;
  const emoji = (id, fallback) => goals.find((g) => g.id === id)?.emoji || fallback || '';
  // done in the bank app? The row opens Saldi with both balances already moved: check, Bewaar
  const open = (m) => openSheet(BalancesSheet, { goals, plan, move: m });
  return html`<${Section} title="Overboeken" class="pj-moves">
    <${List} footer="Overgeboekt in je bank-app? Tik om de saldi bij te werken.">
      ${list.map((m) => html`<${ListRow} key=${m.from_id + '-' + m.to_id} chevron onClick=${() => open(m)}
        subtitle=${m.from_account ? `Overboeking ${m.from_account} → ${m.to_account}` : null}
        title=${html`<span class="pj-move">${emoji(m.from_id, m.from_emoji)} ${m.from_name} <${Icon} name="arrow" size=${14} stroke=${2.4} /> ${emoji(m.to_id, m.to_emoji)} ${m.to_name}</span>`}
        value=${html`<span class="num">${euros(m.cents)}</span>`} />`)}
    </${List}>
  </${Section}>`;
}

/* ---------- Cards ---------- */

function GoalCard({ g, account = null }) {
  const pct = Math.round(g.progress * 100);
  const real = g.real_cents != null;
  const target = g.kind === 'goal' ? g.target_cents : g.advised_cents;
  // goal and buffer: "van" the target; jaar: what it should hold, next to a typed balance;
  // maand runs down every month (the ring is what is left of the month's amount)
  // two numbers only: what it has (typed from the bank app) and what it should hold; without a
  // typed balance the card shows "hoort" (Cents' division of the savings is no balance)
  const saving = g.kind === 'goal' || g.kind === 'buffer';
  const full = saving && !real && (g.advised_cents || 0) >= (target || 0);
  const off = real && g.kind === 'season' && Math.abs(g.real_cents - g.advised_cents) >= 1000;
  const shown = real ? g.real_cents : full ? target || 0 : g.advised_cents;
  const lead = real ? '' : full ? 'Doel ' : g.kind === 'pass' ? 'Nog ' : 'Hoort nu ';
  const right = real ? (saving ? `van ${euros(target || 0)}` : g.kind === 'season' ? `hoort ${euros(target || 0)}` : '')
    : saving && !full ? `· doel ${euros(target || 0)}` : '';
  return html`<div role="listitem" class="pj-cell" data-flip=${'g' + g.id}>
    <${Card} class=${'pj-card' + (g.status === 'reached' ? ' is-reached' : '')} onClick=${() => navigate(`/potjes/${g.id}`)}
      label=${`${g.name}, ${lead}${euros(shown)} ${right}, ${pct} procent`}>
      <span class="pj-card-top">
        <${ProgressRing} value=${g.progress} color=${g.status === 'reached' ? 'green' : g.color} size=${64} stroke=${8} emoji=${g.emoji} label=${`${pct} procent`} />
        <${StatusChip} status=${g.status} />
      </span>
      <span class="pj-card-name">${g.name}</span>
      <span class="pj-card-amount num">${lead && html`<span>${lead}</span>`}<b class=${off ? 'c-warn' : ''}>${euros(shown)}</b>${right && html` <span class="num">${right}</span>`}</span>
      <span class="pj-card-sub">${adviceLine(g)}</span>
      ${account && html`<span class="pj-card-acct">${account}</span>`}
    </${Card}>
  </div>`;
}

/** A suggested potje: clearly a proposal (dimmed, "Voorstel"), with one action. */
function SuggestionCard({ s, onClick }) {
  return html`<div role="listitem" class="pj-cell">
    <div class="pj-card pj-sugg card">
      <span class="pj-card-top">
        <span class="pj-ghost-ring" aria-hidden="true"><span>${s.emoji || '🎯'}</span></span>
        <span class="mini-chip tone-info">Voorstel</span>
      </span>
      <span class="pj-card-name">${s.name}</span>
      ${s.target_cents != null && html`<span class="pj-card-amount num"><b>${euros(s.target_cents)}</b>${s.pot_kind === 'season' ? '/jaar' : ''}</span>`}
      ${s.per_month_cents > 0 && html`<span class="pj-card-sub num">${euros(s.per_month_cents)}/mnd</span>`}
      <button type="button" class="btn btn-tinted btn-small pj-sugg-btn" onClick=${onClick}
        aria-label=${`Maak potje ${s.name}${s.target_cents ? ', ' + euros(s.target_cents) : ''}`}>Maak potje</button>
    </div>
  </div>`;
}

function GhostCard({ onClick, label = 'Nieuw potje' }) {
  return html`<div role="listitem" class="pj-cell">
    <button class="pj-card pj-ghost card is-pressable is-blank" onClick=${onClick} aria-label=${label}>
      <span class="pj-card-top">
        <span class="pj-ghost-ring" aria-hidden="true"><${Icon} name="plus" size=${26} stroke=${2.4} /></span>
      </span>
      <span class="pj-card-name">${label}</span>
    </button>
  </div>`;
}

const fromSuggestion = (s) => ({ name: s.name, emoji: s.emoji, kind: s.pot_kind || 'goal', target_cents: s.target_cents, category_id: s.category_id ?? null });

/* ---------- Archived ---------- */

function Archived({ goals }) {
  const [open, setOpen] = useState(false);
  if (!goals.length) return null;
  return html`<div class="pj-archived">
    <button class="show-all" aria-expanded=${open ? 'true' : 'false'} onClick=${() => setOpen(!open)}>
      ${open ? 'Verberg gearchiveerd' : `Gearchiveerd (${goals.length})`}
    </button>
    ${open && html`<${List}>
      ${goals.map((g) => html`<${ListRow} key=${g.id} emoji=${g.emoji} color=${g.color} title=${g.name}
        value=${html`<span class="num">${euros(g.balance_cents ?? g.saldo_cents)}</span>`} chevron onClick=${() => navigate(`/potjes/${g.id}`)} />`)}
    </${List}>`}
  </div>`;
}

/* ---------- Saldi invoeren: every potje at once, as the bank app shows them ---------- */

export function BalancesSheet({ close, goals, plan, only = null, move = null }) {
  // from Overboeken: the two potjes of the transfer first, their balances already moved
  const moved = move ? [move.from_id, move.to_id] : [];
  const list = only ? goals.filter((g) => g.id === only)
    : [...goals.filter((g) => moved.includes(g.id)), ...goals.filter((g) => !moved.includes(g.id))];
  const start = (g) => {
    const real = g.real_cents ?? null;
    if (!move || real == null) return real;
    return g.id === move.from_id ? real - move.cents : g.id === move.to_id ? real + move.cents : real;
  };
  const [values, setValues] = useState(() => Object.fromEntries(list.map((g) => [g.id, start(g)])));
  const [date, setDate] = useState(todayISO());
  const [busy, setBusy] = useState(false);
  const typed = Object.values(values).filter((v) => v != null);
  const total = typed.reduce((s, v) => s + v, 0);
  const bal = plan?.balance_cents;
  const allTyped = !only && typed.length === goals.length;
  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.setGoalBalances({ date, balances: list.map((g) => ({ goal_id: g.id, real_cents: values[g.id] })) });
      invalidate();
      close();
      toast({ text: only ? `Saldo ${list[0].name} bewaard` : 'Saldi bewaard', icon: 'check' });
    } catch (err) {
      setBusy(false);
      toast({ text: err.message, icon: 'warning' });
    }
  };
  return html`<${Sheet} title=${only ? 'Saldo' : 'Saldi'} detents=${['large']}
      leading=${html`<${SheetButton} onClick=${close}>Annuleer</${SheetButton}>`}
      trailing=${html`<${SheetButton} bold onClick=${save} disabled=${busy}>Bewaar</${SheetButton}>`}>
    <div class="sheet-pad pj-bal">
      <${List}>
        ${list.map((g) => html`<${AmountField} key=${g.id} label=${`${g.emoji || ''} ${g.name}`} cents=${values[g.id]}
          placeholder=${g.real_cents == null && (g.balance_cents ?? g.saldo_cents) ? euros(g.balance_cents ?? g.saldo_cents).replace('€ ', '') : '0'}
          onChange=${(c) => setValues((v) => ({ ...v, [g.id]: c }))} />`)}
      </${List}>
      <${List}>
        <${DateField} label="Datum" value=${date} onChange=${(d) => setDate(d || todayISO())} max=${todayISO()} />
        ${!only && html`<${ListRow} title="Totaal" value=${html`<span class="num">${euros(total)}</span>`} />`}
        ${!only && bal != null && html`<${ListRow} title="Spaarsaldo" value=${html`<span class="num">${euros(bal)}</span>`} />`}
        ${allTyped && bal != null && Math.abs(total - bal) >= 1000 && html`<${ListRow} title="Verschil"
          value=${html`<span class="num c-warn">${money(total - bal, { signed: true, negative: true, whole: true })}</span>`} />`}
      </${List}>
    </div>
  </${Sheet}>`;
}

/* ---------- Nieuw potje / Wijzig potje ---------- */

const COLORS = ['teal', 'cyan', 'orange', 'pink', 'indigo', 'purple', 'mint', 'blue', 'yellow', 'green', 'brown', 'red'];

// Starting points by kind (generic household potjes; every field can be changed)
const TEMPLATES = [
  { name: 'Boodschappen', emoji: '🛒', kind: 'pass', bakje: 'boodschappen' },
  { name: 'Uit eten', emoji: '🍽️', kind: 'pass', bakje: 'uit-eten' },
  { name: 'Cadeaus', emoji: '🎁', kind: 'season', bakje: 'cadeaus' },
  { name: 'Vakantie', emoji: '✈️', kind: 'season', bakje: 'vakantie' },
  { name: 'Auto', emoji: '🚗', kind: 'season', bakje: 'vervoer' },
  { name: 'Huis onderhoud', emoji: '🏠', kind: 'season', bakje: 'huis-tuin' },
  { name: 'Huisdier', emoji: '🐶', kind: 'season', bakje: 'huisdieren' },
  { name: 'Kleding', emoji: '👕', kind: 'pass', bakje: 'kleding' },
  { name: 'Spaardoel', emoji: '🎯', kind: 'goal' },
  { name: 'Buffer', emoji: '🛟', kind: 'buffer' },
];

export function GoalSheet({ close, goal = null, prefill = null, used = [] }) {
  const edit = !!goal;
  const src = goal || prefill || {};
  const [kind, setKind] = useState(src.kind || 'goal');
  const [emoji, setEmoji] = useState(src.emoji || '🎯');
  const [name, setName] = useState(src.name || '');
  const [target, setTarget] = useState(src.target_cents || null);
  const [monthly, setMonthly] = useState(src.monthly_set_cents ?? src.monthly_cents ?? null);
  const [date, setDate] = useState(src.target_date || null);
  const [start, setStart] = useState(src.start_date || null);
  const [yearly, setYearly] = useState(src.repeat === 'yearly');
  const [catId, setCatId] = useState(src.category_id ?? null);
  // the savings account it sits on: only asked with two or more potjes accounts (1.18)
  const { data: all } = useQuery('goals', goalsQuery);
  const accounts = all?.pots_accounts || [];
  const [accId, setAccId] = useState(src.account_id ?? null);
  const [color, setColor] = useState(goal?.color || COLORS.find((c) => !used.includes(c)) || 'teal');
  const [busy, setBusy] = useState(false);
  const cat = catId != null ? categoryById(catId) : null;
  // one bakje belongs to at most one active potje (1.19.1)
  const taken = Object.fromEntries((all?.goals || []).filter((g) => g.id !== goal?.id && !g.archived && g.category_id != null)
    .map((g) => [g.category_id, g.name]));
  const valid = name.trim() && (kind !== 'goal' || target > 0) && (kind !== 'pass' || monthly > 0 || catId != null);

  const useTemplate = (t) => {
    setKind(t.kind); setName(t.name); setEmoji(t.emoji);
    setCatId(t.bakje ? categoryByKey(t.bakje)?.id ?? null : null);
    if (t.kind !== 'goal') { setDate(null); setYearly(false); }
  };

  const save = async () => {
    if (!valid || busy) return;
    setBusy(true);
    const body = {
      name: name.trim(), emoji, color, kind,
      target_cents: kind === 'pass' ? null : target || null,
      monthly_cents: monthly || null,
      target_date: kind === 'goal' || kind === 'season' ? date || null : null,
      repeat: kind === 'goal' && date && yearly ? 'yearly' : kind === 'season' && date ? 'yearly' : 'none',
      category_id: kind === 'pass' || kind === 'season' ? catId : null,
    };
    if (accounts.length >= 2) body.account_id = accounts.some((a) => a.id === accId) ? accId : null;
    if (kind === 'goal' && start) body.start_date = start;
    try {
      if (edit) {
        await api.updateGoal(goal.id, body);
        invalidate();
        close();
      } else {
        const res = await api.createGoal(body);
        listAction();
        invalidate();
        const id = res?.id ?? res?.goal?.id;
        if (id != null) navigate(`/potjes/${id}`); else close();
      }
    } catch (err) {
      setBusy(false);
      toast({ text: err.message, icon: 'warning' });
    }
  };

  const bakjeRow = html`<${ListRow} title="Bakje" value=${cat ? `${cat.emoji} ${cat.name}` : 'Geen'} chevron
    onClick=${() => openSheet(PickBakjeSheet, { value: catId, taken, onPick: (c) => setCatId(c.id), onUnsorted: () => setCatId(null) })} />`;

  return html`<${Sheet} title=${edit ? 'Wijzig potje' : 'Nieuw potje'} detents=${['large']}
      leading=${html`<${SheetButton} onClick=${close}>Annuleer</${SheetButton}>`}
      trailing=${html`<${SheetButton} bold onClick=${save} disabled=${!valid || busy}>${edit ? 'Klaar' : 'Voeg toe'}</${SheetButton}>`}>
    <div class="sheet-pad">
      ${!edit && !prefill?.name && html`<div class="pj-templates" role="group" aria-label="Begin met">
        ${TEMPLATES.filter((t) => !prefill?.kind || t.kind === kind).map((t) => html`<${Chip} key=${t.name} emoji=${t.emoji} selected=${name === t.name && kind === t.kind} onClick=${() => useTemplate(t)}>${t.name}</${Chip}>`)}
      </div>`}
      <${EmojiPicker} value=${emoji} onChange=${setEmoji} color=${color} collapsed
        suggestions=${['✈️', '🛟', '🛒', '🍽️', '🎁', '🏠', '🚗', '🐶', '🎂', '👕', '📱', '🎉', '🔧', '🎄', '🚲', '🎓', '💍', '🛋️', '💻', '🏕️', '⛷️', '👶', '🦷', '🎯']} />
      <${List}>
        <${TextField} label="Naam" value=${name} onInput=${setName} placeholder="Vakantie" enterkeyhint="next" maxLength=${60} />
      </${List}>
      <${List} header="Soort" footer=${KIND_HINT[kind]}>
        <li class="field-row pj-kind-row"><${Segmented} value=${kind} onChange=${setKind} options=${KINDS} label="Soort" /></li>
      </${List}>
      ${kind === 'pass' && html`<${List}>
        <${AmountField} label="Per maand" cents=${monthly} onChange=${setMonthly} />
        ${bakjeRow}
      </${List}>`}
      ${kind === 'season' && html`<${List}>
        <${AmountField} label="Per jaar" cents=${target} onChange=${setTarget} placeholder=${cat ? 'auto' : '0'} />
        ${bakjeRow}
        <${ListRow} title="Uitgave in" value=${date ? capitalizeFirst(monthName(date)) : (cat ? 'Zoals het bakje' : 'Verspreid')} chevron
          onClick=${(e) => openMenu(e.currentTarget, [
            { label: cat ? 'Zoals het bakje' : 'Verspreid over het jaar', icon: !date ? 'check' : undefined, onSelect: () => setDate(null) },
            ...Array.from({ length: 12 }, (_, i) => ({ label: capitalizeFirst(monthName(`2000-${String(i + 1).padStart(2, '0')}-01`)),
              icon: date && Number(date.slice(5, 7)) === i + 1 ? 'check' : undefined, onSelect: () => setDate(nextOfMonth(i + 1)) })),
          ])} />
      </${List}>`}
      ${kind === 'goal' && html`<${List}>
        <${AmountField} label="Doelbedrag" cents=${target} onChange=${setTarget} />
        <${DateField} label="Datum" value=${date} onChange=${setDate} optional min=${addDays(todayISO(), 1)} />
        ${date && html`<${DateField} label="Vanaf" value=${start || (edit ? goal.start_date || goal.created_at : todayISO())} onChange=${setStart} optional max=${date} />`}
        ${date && html`<li class="field-row">
          <label class="field-label pj-grow" for="pj-yearly">Elk jaar</label>
          <${Switch} id="pj-yearly" checked=${yearly} onChange=${setYearly} label="Elk jaar" />
        </li>`}
        <${AmountField} label="Per maand" cents=${monthly} onChange=${setMonthly} placeholder="auto" />
      </${List}>`}
      ${kind === 'buffer' && html`<${List}>
        <${AmountField} label="Doelbedrag" cents=${target} onChange=${setTarget} placeholder="auto" />
      </${List}>`}
      ${accounts.length >= 2 && html`<${List}>
        <${ListRow} title="Rekening" value=${accounts.find((a) => a.id === accId)?.name || 'Zonder rekening'} chevron
          onClick=${(e) => openMenu(e.currentTarget, [
            ...accounts.map((a) => ({ label: a.name, icon: accId === a.id ? 'check' : undefined, onSelect: () => setAccId(a.id) })),
            { label: 'Zonder rekening', icon: !accounts.some((a) => a.id === accId) ? 'check' : undefined, onSelect: () => setAccId(null) },
          ])} />
      </${List}>`}
      ${edit && html`<${List} header="Kleur"><li class="field-row is-block"><${ColorPicker} value=${color} onChange=${setColor} /></li></${List}>`}
    </div>
  </${Sheet}>`;
}

/* ---------- Skeleton ---------- */

function PotjesSkeleton() {
  return html`<div class="pj" aria-busy="true" aria-label="Laden">
    <div class="pj-head">
      <${Skeleton} w=${90} h=${15} />
      <${Skeleton} w=${170} h=${44} r=${12} style=${{ margin: '8px 0 8px' }} />
      <${Skeleton} w=${220} h=${15} />
      <div class="pj-advice card"><${Skeleton} w=${36} h=${36} r=${10} /><${Skeleton} w="60%" h=${18} /></div>
    </div>
    <div class="pj-grid">
      ${[0, 1, 2, 3].map(() => html`<div class="pj-cell"><div class="pj-card card">
        <${Skeleton} w=${64} h=${64} r=${32} />
        <${Skeleton} w="70%" h=${16} style=${{ marginTop: '14px' }} />
        <${Skeleton} w="85%" h=${14} style=${{ marginTop: '8px' }} />
      </div></div>`)}
    </div>
  </div>`;
}
