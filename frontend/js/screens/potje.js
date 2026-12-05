// Potje detail (push from Potjes): large ring, what the potje has (the typed balance, else its
// share of the savings) against what it should hold, the kind's numbers ("€ 250/mnd → mrt 2027"),
// Saldo invoeren, a split-off potje (Hond → Hond later), the 5-digit code with a copy button,
// history of matched transfers, edit, archive, delete with undo.
// Reaching 100 % gets a quiet celebration.

import { html, useEffect, useRef, useState } from '../vendor/preact-htm.js';
import { api } from '../api.js';
import { useQuery, invalidate, categoryById } from '../store.js';
import { openSheet, back } from '../router.js';
import { euros, money, shortDate } from '../format.js';
import { Screen, NavButton } from '../components/Screen.js';
import { Amount } from '../components/Amount.js';
import { Card } from '../components/Card.js';
import { Section, List, ListRow } from '../components/List.js';
import { Button } from '../components/Controls.js';
import { Skeleton, EmptyState, ProgressRing } from '../components/Feedback.js';
import { openMenu } from '../components/Menu.js';
import { toast } from '../components/Toast.js';
import { Icon } from '../icons.js';
import { reducedMotion, useLayout } from '../hooks.js';
import { goalsQuery, goalMonth, StatusChip, GoalSheet, BalancesSheet, kindLine, KINDS } from './potjes.js';
import { commitLater, usePending, copyText } from './_kit.js';

export function Potje({ params }) {
  const id = Number(params.id);
  const { data, error, reload } = useQuery('goals', goalsQuery);
  const pending = usePending();
  const fromList = data?.goals?.find((g) => g.id === id);
  const archived = !fromList ? data?.archived_goals?.find((g) => g.id === id) : null;
  const g = fromList || archived;
  const celebrate = useCelebration(g);
  const desk = useLayout() === 'wide';

  if (!data) {
    return html`<${Screen} title="Potje" large=${false}>
      ${error ? html`<${EmptyState} emoji="🐷" title="Potje laadt niet" subtitle=${error.message} action=${{ label: 'Probeer opnieuw', variant: 'tinted', onClick: () => reload() }} />` : html`<${DetailSkeleton} />`}
    </${Screen}>`;
  }
  if (!g || pending.has('goal:' + id)) {
    return html`<${Screen} title="Potje" large=${false}><${EmptyState} emoji="🐷" title="Potje niet gevonden" /></${Screen}>`;
  }

  const edit = () => openSheet(GoalSheet, { goal: g });
  const has = g.balance_cents ?? g.saldo_cents;
  const target = g.kind === 'goal' ? g.target_cents : g.advised_cents;
  const kindName = (KINDS.find(([k]) => k === g.kind) || [])[1];
  const header = html`<header class=${'pjd-head' + (celebrate ? ' is-celebrating' : '')}>
    <div class="pjd-ring">
      <${ProgressRing} value=${g.progress} color=${g.color} size=${172} stroke=${20} emoji=${g.emoji}
        label=${`${g.name}, ${Math.round(g.progress * 100)} procent`} />
      ${g.status === 'reached' && html`<span class="pjd-badge" aria-hidden="true">🎉</span>`}
    </div>
    <h1 class="pjd-name">${g.name}</h1>
    <div class="pjd-saldo rounded"><${Amount} cents=${has} whole animate negative /></div>
    ${!archived && (g.kind === 'goal' || g.kind === 'buffer' || g.real_cents != null || g.shortfall_cents > 0) && html`<div class="pjd-target num">${g.kind === 'goal' || g.kind === 'buffer' ? 'van' : 'hoort'} ${euros(target || 0)}${g.kind === 'goal' && g.target_date ? ` · ${goalMonth(g.target_date)}` : ''}${g.repeat === 'yearly' && g.kind === 'goal' ? ' · elk jaar' : ''}</div>`}
    <div class="pjd-status">${kindName && html`<span class="mini-chip tone-info">${kindName}</span>`}<${StatusChip} status=${g.status} />${archived && html`<span class="mini-chip tone-info">Gearchiveerd</span>`}</div>
    ${!archived && html`<p class="pjd-advice">${kindLine(g)}</p>`}
  </header>`;

  const actions = !archived && html`<div class="pjd-actions">
      <${Button} variant="tinted" icon="pencil" onClick=${() => openSheet(BalancesSheet, { goals: data.goals, plan: data.plan, only: g.id })}>Saldo invoeren</${Button}>
      <${Button} variant="gray" icon="plus" onClick=${() => openSheet(GoalSheet, { prefill: splitOff(g), used: data.goals.map((x) => x.color) })}>Splits af</${Button}>
    </div>`;
  const manage = html`<${List} class="pjd-manage">
      ${archived
        ? html`<${ListRow} icon="undo" title="Zet terug" tint onClick=${() => setArchived(g, false)} />`
        : html`<${ListRow} icon="doc" title="Archiveer" tint onClick=${() => setArchived(g, true)} />`}
      <${ListRow} title="Verwijder potje" destructive onClick=${(e) => askDelete(e, g)} />
    </${List}>`;
  const editBtn = html`<${NavButton} text="Wijzig" onClick=${edit} />`;

  // Mac: two columns — ring, numbers and actions on the left, the history on the right.
  if (desk) {
    return html`<${Screen} title=${g.name} class="pjd is-desk-split" trailing=${editBtn}>
      <div class="dk-grid pjd-grid">
        <div class="dk-col-5 dk-stack">
          <div class="dk-card pjd-left">${header}${actions}</div>
          <${Numbers} g=${g} archived=${!!archived} />
          <${CodeCard} code=${g.code} />
          ${manage}
        </div>
        <div class="dk-col-7"><${History} g=${g} desk /></div>
      </div>
    </${Screen}>`;
  }

  return html`<${Screen} title=${g.name} header=${header} class="pjd" trailing=${editBtn}>
    ${actions}
    <${Numbers} g=${g} archived=${!!archived} />
    <${CodeCard} code=${g.code} />
    <${History} g=${g} />
    ${manage}
  </${Screen}>`;
}

/** Hond → "Hond later", Huis onderhoud → one goal per big project: a separate savings goal. */
function splitOff(g) {
  return { kind: 'goal', name: g.kind === 'goal' ? '' : `${g.name} later`, emoji: g.emoji };
}

/** The figures behind the advice, as labelled numbers. */
function Numbers({ g, archived }) {
  if (archived) return null;
  const cat = g.category_id != null ? categoryById(g.category_id) : null;
  const rows = [
    ['Hoort nu', euros(g.advised_cents || 0)],
    g.shortfall_cents > 0 && ['Krijgt', html`${euros(g.allocated_cents)} <span class="c-warn">−${euros(g.shortfall_cents)}</span>`],
    g.real_cents != null && [`Staat · ${shortDate(g.real_date)}`, euros(g.real_cents)],
    g.kind === 'pass' && g.used_cents > 0 && ['Eraf deze maand', euros(g.used_cents)],
    g.kind === 'season' && g.used_cents > 0 && ['Uitgegeven deze maand', euros(g.used_cents)],
    g.monthly_cents > 0 && ['Per maand', euros(g.monthly_cents)],
    g.kind === 'goal' && g.needed_per_month_cents > 0 && ['Nodig per maand', html`<span class=${g.status === 'behind' ? 'c-warn' : ''}>${euros(g.needed_per_month_cents)}</span>`],
    cat && ['Bakje', `${cat.emoji} ${cat.name}`],
  ].filter(Boolean);
  return html`<${List} class="pjd-numbers">
    ${rows.map(([k, v]) => html`<${ListRow} key=${k} title=${k} value=${html`<span class="num">${v}</span>`} />`)}
  </${List}>`;
}

/** True for a moment when the potje crosses 100 % while this screen is open. */
function useCelebration(g) {
  const prev = useRef(null);
  const [on, setOn] = useState(false);
  const reached = g?.status === 'reached';
  useEffect(() => {
    if (!g) return;
    if (prev.current === false && reached) {
      setOn(true);
      const t = setTimeout(() => setOn(false), reducedMotion() ? 10 : 2400);
      prev.current = reached;
      return () => clearTimeout(t);
    }
    prev.current = reached;
  }, [g?.id, reached]);
  return on;
}

/* ---------- Spaaropdracht ---------- */

function CodeCard({ code }) {
  if (!code) return null;
  const copy = async () => {
    const ok = await copyText(code);
    toast(ok ? { text: `${code} gekopieerd`, icon: 'copy' } : { text: 'Kopiëren lukt hier niet', icon: 'warning' });
  };
  return html`<${Card} class="pjd-code">
    <div class="pjd-code-row">
      <span class="pjd-code-label">Code</span>
      <span class="pjd-code-pill num" aria-label=${'Code ' + code.split('').join(' ')}>${code}</span>
      <${Button} variant="tinted" size="small" icon="copy" onClick=${copy} aria-label=${'Kopieer code ' + code}>Kopieer</${Button}>
    </div>
  </${Card}>`;
}

/* ---------- History ---------- */

const KIND = { auto: 'Overboeking', manual: 'Zelf toegevoegd', adjust: 'Saldo aangepast' };

function History({ g, desk = false }) {
  const pending = usePending();
  const [all, setAll] = useState(false);
  const entries = (g.entries || []).filter((e) => !pending.has('entry:' + e.id));
  if (!entries.length) return desk ? html`<section class="dk-card"><div class="dk-card-h"><h2>Geschiedenis</h2></div><p class="quiet">Nog geen boekingen</p></section>` : null;
  const limit = desk ? 14 : 7;
  const shown = all || entries.length <= limit ? entries : entries.slice(0, limit - 1);
  const remove = (e, entry) => openMenu(e.currentTarget, [
    { label: 'Verwijder', icon: 'trash', destructive: true, onSelect: () => removeEntry(g, entry) },
  ]);
  return html`<${Section} title="Geschiedenis">
    <${List}>
      ${shown.map((e) => html`<${ListRow} key=${e.id}
        leading=${html`<span class=${'pjd-kind kind-' + e.kind} aria-hidden="true"><${Icon} name=${e.kind === 'auto' ? 'arrow' : e.kind === 'adjust' ? 'pencil' : 'plus'} size=${16} stroke=${2.2} /></span>`}
        title=${e.note || KIND[e.kind] || 'Boeking'} subtitle=${shortDate(e.date)}
        value=${html`<span class=${'num pjd-entry' + (e.amount_cents > 0 ? ' is-income' : '')}>${money(e.amount_cents, { signed: true, negative: true })}</span>`}
        onClick=${(ev) => remove(ev, e)} label=${`${KIND[e.kind] || 'Boeking'} ${shortDate(e.date)}, ${money(e.amount_cents, { negative: true })}. Opties`} />`)}
    </${List}>
    ${shown.length < entries.length && html`<button class="show-all" onClick=${() => setAll(true)}>Toon meer</button>`}
  </${Section}>`;
}

function removeEntry(g, entry) {
  const undo = commitLater('entry:' + entry.id, () => api.deleteGoalEntry(entry.id), { ms: 5300 });
  toast({ text: `${money(Math.abs(entry.amount_cents))} uit ${g.name} gehaald`, icon: 'trash', action: { label: 'Herstel', onClick: undo } });
}

/* ---------- Archive / delete ---------- */

async function setArchived(g, archived) {
  try {
    await api.updateGoal(g.id, { archived });
    invalidate();
    if (archived) {
      back('/potjes');
      toast({
        emoji: g.emoji, text: `${g.name} gearchiveerd`,
        action: { label: 'Herstel', onClick: async () => { await api.updateGoal(g.id, { archived: false }).catch(() => {}); invalidate(); } },
      });
    } else {
      toast({ emoji: g.emoji, text: `${g.name} staat weer bij je potjes` });
    }
  } catch (err) {
    toast({ text: err.message, icon: 'warning' });
  }
}

function askDelete(e, g) {
  openMenu(e.currentTarget, [
    { label: `Verwijder ${g.name}`, icon: 'trash', destructive: true, onSelect: () => {
      const undo = commitLater('goal:' + g.id, () => api.deleteGoal(g.id));
      back('/potjes');
      toast({ emoji: g.emoji, text: `${g.name} verwijderd`, action: { label: 'Herstel', onClick: undo } });
    } },
  ]);
}

/* ---------- Skeleton ---------- */

function DetailSkeleton() {
  return html`<div class="pjd-head" aria-busy="true" aria-label="Laden">
    <${Skeleton} w=${172} h=${172} r=${86} />
    <${Skeleton} w=${140} h=${24} style=${{ marginTop: '18px' }} />
    <${Skeleton} w=${120} h=${36} r=${10} style=${{ marginTop: '10px' }} />
    <${Skeleton} w=${220} h=${16} style=${{ marginTop: '14px' }} />
  </div>`;
}
