// Potjes (DESIGN §3): the savings balance and how it is divided over the potjes (what each
// should hold now, "vrij", a shortfall), the monthly saving against "over per maand", the
// transfers between potjes when balances from the bank app are typed in, a grid of ring cards,
// "Nog te verdelen" (savings transfers without a potje), suggestions as ghost cards, archived
// potjes. Also exports the "Nieuw potje" / edit sheet and the sheet to type in all balances.

import { html, useState } from '../vendor/preact-htm.js';
import { api } from '../api.js';
import { useQuery, invalidate, categoryById, categoryByKey } from '../store.js';
import { navigate, openSheet } from '../router.js';
import { euros, money, shortDate, monthLabel, todayISO, addDays } from '../format.js';
import { Screen, NavButton } from '../components/Screen.js';
import { Amount } from '../components/Amount.js';
import { Card } from '../components/Card.js';
import { Section, List, ListRow } from '../components/List.js';
import { Chip, Switch, Segmented } from '../components/Controls.js';
import { Skeleton, EmptyState, ProgressRing } from '../components/Feedback.js';
import { Sheet, SheetButton } from '../components/Sheet.js';
import { TextField, AmountField, DateField } from '../components/Fields.js';
import { EmojiPicker, ColorPicker } from '../components/Pickers.js';
import { toast } from '../components/Toast.js';
import { Icon } from '../icons.js';
import { usePending } from './_kit.js';
import { PickBakjeSheet } from './transacties.js';

export const goalsQuery = () => api.goals();

/** "mrt 2027" (or "mrt" in the current year) for an ISO date or a period id. */
export const goalMonth = (iso) => (iso ? monthLabel(iso.slice(0, 7), { short: true, year: iso.slice(0, 4) !== todayISO().slice(0, 4) }) : '');

export const KINDS = [['pass', 'Maand'], ['season', 'Jaar'], ['goal', 'Doel'], ['buffer', 'Buffer']];

export const STATUS = {
  on_track: null,
  behind: { text: 'Loopt achter', tone: 'warn' },
  short: { text: 'Tekort', tone: 'warn' },
  reached: { text: 'Gehaald', tone: 'good' },
  // A passed date on an unfinished potje: neutral wording, never red (DECISIONS, Goals).
  overdue: { text: 'Datum voorbij', tone: 'info' },
};

export function StatusChip({ status }) {
  const s = STATUS[status];
  if (!s) return null;
  return html`<span class=${'mini-chip tone-' + s.tone}>${status === 'reached' && html`<${Icon} name="check" size=${11} stroke=${3} />`}${s.text}</span>`;
}

/** The kind's numbers in one line: "€ 600/mnd", "€ 1.200/jr · piek dec", "€ 250/mnd → mrt 2027". */
export function kindLine(g) {
  if (g.kind === 'pass') return html`<span class="num">${euros(g.monthly_cents || 0)}/mnd</span>`;
  if (g.kind === 'season') {
    return html`<span class="num">${euros(g.yearly_cents || 0)}/jr${g.peak ? ` · piek ${goalMonth(g.peak)}` : ''}</span>`;
  }
  if (g.kind === 'buffer') return g.monthly_cents ? html`<span class="num">${euros(g.monthly_cents)}/mnd</span>` : null;
  if (g.status === 'reached') return null;
  if (!g.target_date) return g.monthly_cents ? html`<span class="num">${euros(g.monthly_cents)}/mnd</span>` : null;
  if (g.status === 'overdue') return html`<span class="num">${goalMonth(g.target_date)}</span>`;
  const per = g.status === 'behind' ? g.needed_per_month_cents : g.monthly_cents || g.needed_per_month_cents;
  return html`<span class="num"><span class=${g.status === 'behind' ? 'c-warn' : ''}>${euros(per || 0)}/mnd</span> → ${goalMonth(g.target_date)}</span>`;
}

export function Potjes() {
  const { data, error, reload } = useQuery('goals', goalsQuery);
  const pending = usePending();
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
    ${(goals.length > 0 || suggestions.length > 0) && html`<div class="pj-grid" role="list">
      ${goals.map((g) => html`<${GoalCard} key=${g.id} g=${g} />`)}
      ${suggestions.map((s) => html`<${SuggestionCard} key=${'s' + s.kind + (s.category_id || '')} s=${s} onClick=${() => add(fromSuggestion(s))} />`)}
      <${GhostCard} key="new" onClick=${() => add()} />
    </div>`}
    <${Unassigned} items=${data.unassigned || []} goals=${goals} onNew=${(u) => add(prefillFrom(u))} />
    <${Archived} goals=${archived} />
  </${Screen}>`;
}

/* ---------- Header: savings and how they are divided; the monthly saving ---------- */

function Summary({ data, goals }) {
  const plan = data.plan || {};
  const fs = data.free_savings;
  const bal = plan.balance_cents;
  const room = data.room;
  const monthly = data.total_advice_cents || 0;
  const parts = goals.filter((g) => g.monthly_advice_cents > 0);
  const diff = plan.real_difference_cents;
  return html`<section class="pj-head" aria-label="Samenvatting">
    <div class="pj-head-label">${bal != null ? 'Spaarsaldo' : 'In potjes'}</div>
    <div class="pj-head-amount rounded"><${Amount} cents=${bal != null ? bal : goals.reduce((s, g) => s + Math.max(0, g.balance_cents || 0), 0)} whole animate /></div>
    <div class="pj-head-sub num">
      ${fs && html`<span class="pj-split">
        <span>Potjes ${euros(fs.pots_cents)}</span>
        ${fs.buffer_cents > 0 && html`<span>Buffer ${euros(fs.buffer_cents)}</span>`}
        <span>Vrij ${euros(fs.free_cents)}</span>
        ${plan.shortfall_cents > 0 && html`<span class="c-warn">Tekort ${euros(plan.shortfall_cents)}</span>`}
      </span>`}
      <span class="pj-split">
        ${plan.real_cents != null && html`<span>Ingevoerd ${euros(plan.real_cents)}${plan.real_date ? ` · ${shortDate(plan.real_date)}` : ''}</span>`}
        ${diff != null && Math.abs(diff) >= 1000 && html`<span class="c-warn" aria-label=${'Verschil met spaarsaldo ' + money(diff, { signed: true, negative: true })}>${money(diff, { signed: true, negative: true, whole: true })}</span>`}
        <button type="button" class="section-link pj-real-btn" onClick=${() => openSheet(BalancesSheet, { goals, plan })}>Saldi invoeren</button>
      </span>
    </div>
    ${monthly > 0 && html`<div class="pj-advice card">
      <span class="pj-advice-icon" aria-hidden="true"><${Icon} name="calendar" size=${20} stroke=${2} /></span>
      <span class="pj-advice-main">
        <span class="pj-advice-value num">${euros(monthly)}/mnd
          ${room && (room.fits
            ? html` <span class="pj-advice-state is-fits"><${Icon} name="check" size=${14} stroke=${2.8} /> past</span>`
            : html` <span class="pj-advice-state is-tight">${euros(-room.difference_cents)} te veel</span>`)}
        </span>
        ${room && html`<span class="pj-advice-note num">Gem. over ${euros(room.avg_over_cents)}${room.investing_cents > 0 ? ` · beleggen −${euros(room.investing_cents)}` : ''}</span>`}
        ${parts.length > 1 && html`<span class="pj-advice-note num">${parts.map((g) => `${g.name} ${euros(g.monthly_advice_cents)}`).join(' · ')}</span>`}
      </span>
    </div>`}
  </section>`;
}

/** "€ 150 Spulletjes → Cadeaus": the transfers that bring the typed balances to the advice. */
function Moves({ plan, goals }) {
  const list = plan?.moves || [];
  if (!list.length) return null;
  const emoji = (id, fallback) => goals.find((g) => g.id === id)?.emoji || fallback || '';
  return html`<${Section} title="Overboeken" class="pj-moves">
    <${List}>
      ${list.map((m) => html`<${ListRow} key=${m.from_id + '-' + m.to_id}
        title=${html`<span class="pj-move">${emoji(m.from_id, m.from_emoji)} ${m.from_name} <${Icon} name="arrow" size=${14} stroke=${2.4} /> ${emoji(m.to_id, m.to_emoji)} ${m.to_name}</span>`}
        value=${html`<span class="num">${euros(m.cents)}</span>`} />`)}
    </${List}>
  </${Section}>`;
}

/* ---------- Cards ---------- */

function GoalCard({ g }) {
  const pct = Math.round(g.progress * 100);
  const real = g.real_cents != null;
  const target = g.kind === 'goal' ? g.target_cents : g.advised_cents;
  // goal and buffer: "van" the target; maand/jaar: what it should hold, next to a typed balance
  const right = g.kind === 'goal' || g.kind === 'buffer' ? `van ${euros(target || 0)}` : real ? `hoort ${euros(target || 0)}` : '';
  const off = real && g.kind !== 'goal' && Math.abs(g.real_cents - g.advised_cents) >= 1000;
  return html`<div role="listitem" class="pj-cell">
    <${Card} class=${'pj-card' + (g.status === 'reached' ? ' is-reached' : '')} onClick=${() => navigate(`/potjes/${g.id}`)}
      label=${`${g.name}, ${euros(g.balance_cents)} ${right}, ${pct} procent`}>
      <span class="pj-card-top">
        <${ProgressRing} value=${g.progress} color=${g.status === 'reached' ? 'green' : g.color} size=${64} stroke=${8} emoji=${g.emoji} label=${`${pct} procent`} />
        <${StatusChip} status=${g.status} />
      </span>
      <span class="pj-card-name">${g.name}</span>
      <span class="pj-card-amount num"><b class=${off ? 'c-warn' : ''}>${euros(g.balance_cents)}</b>${right && html` <span class="num">${right}</span>`}${g.shortfall_cents > 0 && !real && html` <span class="c-warn num">−${euros(g.shortfall_cents)}</span>`}</span>
      <span class="pj-card-sub">${kindLine(g)}</span>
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
      ${s.target_cents != null && html`<span class="pj-card-amount num"><b>${euros(s.target_cents)}</b>${s.pot_kind === 'season' ? '/jr' : ''}</span>`}
      ${s.per_month_cents > 0 && html`<span class="pj-card-sub num">${euros(s.per_month_cents)}/mnd</span>`}
      <button type="button" class="btn btn-tinted btn-small pj-sugg-btn" onClick=${onClick}
        aria-label=${`Maak potje ${s.name}${s.target_cents ? ', ' + euros(s.target_cents) : ''}`}>Maak potje</button>
    </div>
  </div>`;
}

function GhostCard({ onClick }) {
  return html`<div role="listitem" class="pj-cell">
    <button class="pj-card pj-ghost card is-pressable is-blank" onClick=${onClick} aria-label="Nieuw potje">
      <span class="pj-card-top">
        <span class="pj-ghost-ring" aria-hidden="true"><${Icon} name="plus" size=${26} stroke=${2.4} /></span>
      </span>
      <span class="pj-card-name">Nieuw potje</span>
    </button>
  </div>`;
}

const fromSuggestion = (s) => ({ name: s.name, emoji: s.emoji, kind: s.pot_kind || 'goal', target_cents: s.target_cents, category_id: s.category_id ?? null });

/* ---------- Nog te verdelen ---------- */

function Unassigned({ items, goals, onNew }) {
  const [done, setDone] = useState(() => new Set());
  const [all, setAll] = useState(false);
  const open = items.filter((u) => !done.has(u.transaction_id));
  if (!open.length) return null;
  const shown = all ? open : open.slice(0, 4);
  const choose = async (u, g) => {
    setDone((s) => new Set(s).add(u.transaction_id));
    try {
      const res = await api.addGoalEntry(g.id, { transaction_id: u.transaction_id });
      const entryId = res?.entry?.id ?? res?.id;
      invalidate();
      toast({
        emoji: g.emoji,
        text: `${euros(Math.abs(u.amount_cents))} naar ${g.name}`,
        action: entryId != null && {
          label: 'Herstel',
          onClick: async () => {
            await api.deleteGoalEntry(entryId).catch((e) => toast({ text: e.message, icon: 'warning' }));
            setDone((s) => { const n = new Set(s); n.delete(u.transaction_id); return n; });
            invalidate();
          },
        },
      });
    } catch (err) {
      setDone((s) => { const n = new Set(s); n.delete(u.transaction_id); return n; });
      toast({ text: err.message, icon: 'warning' });
    }
  };
  return html`<${Section} title="Nog te verdelen" trailing=${html`<span class="section-value num">${open.length}</span>`}>
    <ul class="inset pj-ua-list">
      ${shown.map((u) => html`<li key=${u.transaction_id} class="pj-ua">
        <div class="pj-ua-top">
          <span class="pj-ua-title">${cleanDescription(u.description)}</span>
          <span class=${'pj-ua-amount num' + (u.amount_cents > 0 ? ' is-income' : '')}>${money(u.amount_cents, { signed: true, negative: true })}</span>
        </div>
        <div class="pj-ua-sub">${shortDate(u.date)}</div>
        <div class="pj-ua-chips" role="group" aria-label=${'Kies een potje voor ' + money(u.amount_cents)}>
          ${goals.map((g) => html`<${Chip} key=${g.id} emoji=${g.emoji} color=${g.color} onClick=${() => choose(u, g)}>${g.name}</${Chip}>`)}
        </div>
      </li>`)}
    </ul>
    ${shown.length < open.length && html`<button class="show-all" onClick=${() => setAll(true)}>Toon alle ${open.length}</button>`}
    <button class="show-all pj-ua-new" onClick=${() => onNew(open[0])}><${Icon} name="plus" size=${14} stroke=${2.6} /> Nieuw potje</button>
  </${Section}>`;
}

/** A new potje from a transfer: its 5-digit code (so history matches at once) or its words as name. */
function prefillFrom(u) {
  const text = cleanDescription(u.description);
  const code = (text.match(/(?:^|\D)([1-9]\d{4})(?!\d)/) || [])[1] || null;
  const words = text.replace(/[1-9]\d{4}/g, '').replace(/\b(spaardoel|sparen|naar|spaarrekening|overboeking)\b/gi, '').replace(/\s+/g, ' ').trim();
  return { name: words ? words[0].toUpperCase() + words.slice(1) : '', code, emoji: '🎯' };
}

function cleanDescription(d) {
  const s = (d || '').replace(/\s+/g, ' ').trim();
  return s || 'Naar spaarrekening';
}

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
        value=${html`<span class="num">${euros(g.saldo_cents)}</span>`} chevron onClick=${() => navigate(`/potjes/${g.id}`)} />`)}
    </${List}>`}
  </div>`;
}

/* ---------- Saldi invoeren: every potje at once, as the bank app shows them ---------- */

export function BalancesSheet({ close, goals, plan, only = null }) {
  const list = only ? goals.filter((g) => g.id === only) : goals;
  const [values, setValues] = useState(() => Object.fromEntries(list.map((g) => [g.id, g.real_cents ?? null])));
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
  const [code, setCode] = useState(src.code || '');
  const [color, setColor] = useState(goal?.color || COLORS.find((c) => !used.includes(c)) || 'teal');
  const [busy, setBusy] = useState(false);
  const cat = catId != null ? categoryById(catId) : null;
  const codeOk = !code || /^[1-9]\d{4}$/.test(code);
  const valid = name.trim() && codeOk && (kind !== 'goal' || target > 0) && (kind !== 'pass' || monthly > 0 || catId != null);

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
    if (kind === 'goal' && start) body.start_date = start;
    if (code && code !== goal?.code) body.code = code;
    try {
      if (edit) {
        await api.updateGoal(goal.id, body);
        invalidate();
        close();
      } else {
        const res = await api.createGoal(body);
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
    onClick=${() => openSheet(PickBakjeSheet, { value: catId, onPick: (c) => setCatId(c.id), onUnsorted: () => setCatId(null) })} />`;

  return html`<${Sheet} title=${edit ? 'Wijzig potje' : 'Nieuw potje'} detents=${['large']}
      leading=${html`<${SheetButton} onClick=${close}>Annuleer</${SheetButton}>`}
      trailing=${html`<${SheetButton} bold onClick=${save} disabled=${!valid || busy}>${edit ? 'Klaar' : 'Voeg toe'}</${SheetButton}>`}>
    <div class="sheet-pad">
      ${!edit && !prefill && html`<div class="pj-templates" role="group" aria-label="Begin met">
        ${TEMPLATES.map((t) => html`<${Chip} key=${t.name} emoji=${t.emoji} selected=${name === t.name && kind === t.kind} onClick=${() => useTemplate(t)}>${t.name}</${Chip}>`)}
      </div>`}
      <${EmojiPicker} value=${emoji} onChange=${setEmoji} color=${color}
        suggestions=${['✈️', '🛟', '🛒', '🍽️', '🎁', '🏠', '🚗', '🐶', '🎂', '👕', '📱', '🎉', '🔧', '🎄', '🚲', '🎓', '💍', '🛋️', '💻', '🏕️', '⛷️', '👶', '🦷', '🎯']} />
      <${List}>
        <${TextField} label="Naam" value=${name} onInput=${setName} placeholder="Vakantie" enterkeyhint="next" maxLength=${60} />
        <li class="field-row pj-kind-row"><${Segmented} value=${kind} onChange=${setKind} options=${KINDS} label="Soort" /></li>
      </${List}>
      ${kind === 'pass' && html`<${List}>
        <${AmountField} label="Per maand" cents=${monthly} onChange=${setMonthly} />
        ${bakjeRow}
      </${List}>`}
      ${kind === 'season' && html`<${List}>
        <${AmountField} label="Per jaar" cents=${target} onChange=${setTarget} placeholder=${cat ? 'auto' : '0'} />
        ${bakjeRow}
        <${DateField} label="Piek" value=${date} onChange=${setDate} optional />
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
      ${(edit || src.code) && html`<${List}>
        <${TextField} label="Code" value=${code} onInput=${(v) => setCode(v.replace(/\D/g, '').slice(0, 5))} inputmode="numeric" maxLength=${5} invalid=${!codeOk} placeholder="12345" />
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
