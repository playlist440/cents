// Beoordelen, until 1.16 Sorteren (#/transacties/beoordelen; DESIGN §3): one queue of open
// questions (1.16.2, GET /review), in this order: own money in a spending bakje, merchants
// without a bakje, a newly recognised fixed cost, a new price. A question card has its answers as
// buttons (keys 1–3, swipe right = the first); a merchant card is the sorting card: the suggested
// bakje is a big button, every other bakje a tile below. A tap makes the card fly into the chosen tile while the next card springs
// in; nothing waits for the network (the queue is prefetched, saves run in the background).
// Swipe the card right = suggestion, left = skip (buttons always do the same). Undo via toast,
// the nav-bar button or ⌘Z. Keys: 1 suggestion, 2–9 tiles, space skip, Esc done.

import { html, useEffect, useRef, useState } from '../vendor/preact-htm.js';
import { api } from '../api.js';
import { useStore, categoryById, categoryByKey, invalidate } from '../store.js';
import { navigate, back as routerBack, previousEntry } from '../router.js';
import { usePage, reducedMotion, canHover, isWide } from '../hooks.js';
import { money, plural, shortDate, freqLabel } from '../format.js';
import { Screen, NavButton } from '../components/Screen.js';
import { Button } from '../components/Controls.js';
import { Icon } from '../icons.js';
import { Skeleton } from '../components/Feedback.js';
import { EmojiTile } from '../components/EmojiTile.js';
import { toast } from '../components/Toast.js';
import { colorVar } from '../colors.js';
import { BakjeGrid, METHOD_LABEL } from './_tx.js';
import { openBakjePopover } from './_txdesk.js';
import { useDrawIn, spring } from '../anim.js';

export function Sorteren() {
  useStore((s) => s.boot);
  const page = usePage();
  const [s, setS] = useState({ queue: null, i: 0, total: 0, mTotal: 0, done: 0, txDone: 0, skipped: [], history: [], used: [], error: null });
  const st = useRef(s);
  st.current = s;
  const cardRef = useRef(null);
  const tiles = useRef(new Map());
  const primaryRef = useRef(null);
  const answersRef = useRef(null);
  const soRef = useRef(null);
  const fetching = useRef(false);

  const load = async (append = false) => {
    if (fetching.current) return;
    fetching.current = true;
    try {
      if (append) {
        const res = await api.sortQueue();
        setS((cur) => {
          // more merchants go before the fixed costs and prices at the end
          const seen = new Set(cur.queue.filter(isMerchant).map((x) => x.merchant_key));
          const add = res.items.filter((x) => !seen.has(x.merchant_key)).map(asMerchant);
          let at = cur.queue.findIndex((x, k) => k >= cur.i && TAIL.includes(x.kind));
          if (at < 0) at = cur.queue.length;
          return { ...cur, queue: [...cur.queue.slice(0, at), ...add, ...cur.queue.slice(at)] };
        });
        return;
      }
      const [rv, res] = await Promise.all([api.review(), api.sortQueue()]);
      const merchants = res.items.map(asMerchant);
      const queue = [...rv.items.filter((x) => !TAIL.includes(x.kind)), ...merchants, ...rv.items.filter((x) => TAIL.includes(x.kind))];
      const mTotal = res.remaining ?? merchants.length;
      setS((cur) => ({ ...cur, queue, i: 0, mTotal, total: rv.total - (rv.counts?.merchants || 0) + mTotal, done: 0, txDone: 0, skipped: [], history: [], used: [], error: null }));
    } catch (err) {
      setS((cur) => ({ ...cur, error: err, queue: cur.queue || [] }));
    } finally { fetching.current = false; }
  };

  // Fresh queue every time the flow opens.
  useEffect(() => { if (page.active) load(); }, [page.active]);

  const item = s.queue?.[s.i] || null;
  const merchant = isMerchant(item);
  const acts = item && !merchant ? answers(item) : [];
  const sign = item && item.total_cents > 0 ? 'in' : 'out';
  const suggestions = (item?.suggestions || []).map(categoryById).filter((c) => c && c.key !== 'unsorted' && !c.hidden);
  const fallback = categoryByKey(sign === 'in' ? 'inkomen-overig' : 'overig');
  // Persons and payment intermediaries (p: / via:) get no suggested bakje: skipping is the
  // primary action; any tile below still sorts them.
  const person = merchant && (item.is_person || /^(p|via):/.test(item.merchant_key || ''));
  const primary = !merchant || person ? null : suggestions[0] || fallback;
  const others = suggestions.slice(1).map((c) => c.id);

  // Prefetch more when the local queue runs low (the API returns at most 200 merchants).
  useEffect(() => {
    if (!s.queue) return;
    const loaded = s.queue.filter(isMerchant).length;
    const last = s.queue.map(isMerchant).lastIndexOf(true);
    if (s.mTotal > loaded && s.i >= last - 5) load(true);
  }, [s.i]);

  /* ---------- Actions ---------- */

  const advance = (patch) => setS((cur) => ({ ...cur, ...patch(cur), i: cur.i + 1 }));

  const pick = (cat, target) => {
    const it = st.current.queue?.[st.current.i];
    if (!it || !cat) return;
    fly(cardRef.current, target || tiles.current.get(cat.id) || primaryRef.current, cat);
    advance((cur) => ({
      done: cur.done + 1,
      txDone: cur.txDone + it.count,
      history: [...cur.history, { kind: 'sort', item: it, index: cur.i, cat }],
      used: cur.used.includes(cat.emoji) ? cur.used : [...cur.used, cat.emoji],
    }));
    api.sort(it.merchant_key, cat.id).then(() => invalidate(), (err) => {
      toast({ text: err.message, icon: 'warning' });
      // Put it back so nothing is lost.
      setS((cur) => ({ ...cur, queue: [...cur.queue.slice(0, cur.i), it, ...cur.queue.slice(cur.i)], done: cur.done - 1, txDone: cur.txDone - it.count, history: cur.history.filter((h) => h.item !== it) }));
    });
    toast({ emoji: cat.emoji, text: `${it.merchant_name} → ${cat.name}`, action: { label: 'Herstel', onClick: () => undoItem(it) }, duration: 6000 });
  };

  /** A question card's answer: saved in the background, undone from the toast or ⌘Z. */
  const answer = (act, target) => {
    const it = st.current.queue?.[st.current.i];
    if (!it || !act) return;
    if (act.pick) {                    // first a bakje (Niet gekoppeld: "Is een uitgave", natelling M6)
      const anchor = target || answersRef.current;
      if (anchor) openBakjePopover(anchor, { sign: 'out', title: it.name, onPick: (c) => answer(act.pick(c), target) });
      return;
    }
    if (target) fly(cardRef.current, target); else flyOff(cardRef.current, 1);
    advance((cur) => ({ done: cur.done + 1, history: [...cur.history, { kind: 'answer', item: it, index: cur.i, act }] }));
    act.run().then(() => invalidate(), (err) => {
      toast({ text: err.message, icon: 'warning' });
      setS((cur) => ({ ...cur, queue: [...cur.queue.slice(0, cur.i), it, ...cur.queue.slice(cur.i)], done: cur.done - 1, history: cur.history.filter((h) => h.item !== it) }));
    });
    toast({ emoji: act.emoji, icon: act.emoji ? undefined : 'check', text: act.done, action: act.undo ? { label: 'Herstel', onClick: () => undoItem(it) } : undefined, duration: act.undo ? 6000 : 2400 });
  };

  const skip = (dir = -1) => {
    const it = st.current.queue?.[st.current.i];
    if (!it) return;
    flyOff(cardRef.current, dir);
    advance((cur) => ({ skipped: [...cur.skipped, it], history: [...cur.history, { kind: 'skip', item: it, index: cur.i }] }));
  };

  function undo() {
    const cur = st.current;
    const last = cur.history[cur.history.length - 1];
    if (!last || (last.kind === 'answer' && !last.act.undo)) return;
    // Undo is "go back one card": anything after it in history is gone too (it is the last one).
    setS((c) => ({
      ...c,
      i: last.index,
      queue: c.queue[last.index] === last.item ? c.queue : [...c.queue.slice(0, last.index), last.item, ...c.queue.slice(last.index)],
      history: c.history.slice(0, -1),
      done: last.kind !== 'skip' ? c.done - 1 : c.done,
      txDone: last.kind === 'sort' ? c.txDone - last.item.count : c.txDone,
      skipped: last.kind === 'skip' ? c.skipped.filter((x) => x !== last.item) : c.skipped,
    }));
    if (last.kind === 'sort') {
      const unsorted = categoryByKey('unsorted');
      api.sort(last.item.merchant_key, unsorted.id).then(() => invalidate(), (err) => toast({ text: err.message, icon: 'warning' }));
      toast({ icon: 'undo', text: `${last.item.merchant_name} terug`, duration: 1800 });
    }
    if (last.kind === 'answer') {
      last.act.undo().then(() => invalidate(), (err) => toast({ text: err.message, icon: 'warning' }));
      toast({ icon: 'undo', text: `${last.item.name} terug`, duration: 1800 });
    }
  }

  /** Undo one specific sort (from its toast): that merchant becomes the current card again. */
  function undoItem(it) {
    const cur = st.current;
    const h = cur.history.find((x) => x.kind !== 'skip' && x.item === it);
    if (!h) return;
    setS((c) => {
      const rest = c.queue.filter((x, k) => !(x === it && k < c.i));
      const removedBefore = c.queue.slice(0, c.i).includes(it) ? 1 : 0;
      const i = c.i - removedBefore;
      return {
        ...c,
        queue: [...rest.slice(0, i), it, ...rest.slice(i)],
        i,
        history: c.history.filter((x) => x !== h),
        done: c.done - 1,
        txDone: h.kind === 'sort' ? c.txDone - it.count : c.txDone,
      };
    });
    const back = h.kind === 'sort' ? api.sort(it.merchant_key, categoryByKey('unsorted').id) : h.act.undo();
    back.then(() => invalidate(), (err) => toast({ text: err.message, icon: 'warning' }));
  }

  const again = () => setS((cur) => ({ ...cur, queue: cur.skipped, i: 0, skipped: [], history: [], total: cur.skipped.length + cur.done }));
  // "Klaar" goes back to where you came from (Controle, Overzicht, …), else to Overzicht.
  const close = () => {
    invalidate();
    if (previousEntry()) routerBack();
    else navigate('/overzicht', { replace: true, direction: isWide() ? 'tab' : 'uncover' });
  };

  /* ---------- Keyboard ---------- */
  useEffect(() => {
    if (!page.active) return;
    const onKey = (e) => {
      if (/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName) || document.querySelector('.sheet-layer')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (!st.current.queue?.[st.current.i]) return;
      if (e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); skip(); return; }
      if (/^[1-9]$/.test(e.key)) {
        e.preventDefault();
        const n = Number(e.key);
        const cur = st.current.queue[st.current.i];
        if (!isMerchant(cur)) {
          const el = answersRef.current?.querySelectorAll('[data-answer]')[n - 1];
          if (el) el.click();
          return;
        }
        if (n === 1) { if (primaryRef.current?.__cat) pick(primaryRef.current.__cat, primaryRef.current); else skip(); return; }
        const el = soRef.current?.querySelectorAll('.so-grid .bk-tile')[n - 2];   // not via the card: it is null between two cards
        if (el) el.click();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [page.active]);

  /* ---------- Render ---------- */
  const finished = s.queue && !item;
  const position = Math.min(s.total, s.done + s.skipped.length + 1);
  const progress = s.total ? (s.done + s.skipped.length) / s.total : 0;
  const hints = canHover();

  // only the position: the toolbar already says "Beoordelen" (no title twice, 1.20)
  const titleView = s.queue && !finished
    ? html`<span class="so-count num" aria-live="polite">${position} van ${s.total}</span>`
    : null;

  return html`<${Screen} title="Beoordelen" large=${false} back=${false} titleView=${titleView} class="so-screen"
      leading=${s.history.length > 0 && !finished ? html`<${NavButton} icon="undo" label="Herstel vorige" onClick=${undo} />` : null}
      trailing=${finished ? null : html`<${NavButton} text="Klaar" bold onClick=${close} />`}>
    <div class="so-progress" aria-hidden="true"><span style=${{ transform: `scaleX(${finished ? 1 : progress})` }}></span></div>
    ${!s.queue
      ? html`<${SortSkeleton} />`
      : finished
        ? html`<${Finished} done=${s.done} txDone=${s.txDone} skipped=${s.skipped.length} used=${s.used} onAgain=${again} onClose=${close} error=${s.error} />`
        : html`<div class="so" ref=${soRef}>
            <div class=${'so-deck' + (s.total - position > 0 ? ' has-more' : '')}>
            <${Card} key=${item.merchant_key || item.key} item=${item} cardRef=${cardRef} primary=${primary} yes=${acts[0]?.label}
              onAccept=${() => (!merchant ? answer(acts[0]) : primary ? pick(primary, primaryRef.current) : skip(1))} onSkip=${() => skip(-1)} />
            </div>
            ${!merchant ? html`<div class="so-answers" ref=${answersRef}>
              ${acts.map((a, k) => html`<button key=${a.label} type="button" data-answer class=${k === 0 ? 'so-primary' : 'so-skip so-answer'}
                  onClick=${(e) => answer(a, e.currentTarget)}>
                ${k === 0 && a.emoji && html`<span class="so-primary-emoji" aria-hidden="true">${a.emoji}</span>`}
                <span class="so-primary-name">${a.label}</span>
                ${hints && html`<kbd class="so-key" aria-hidden="true">${k + 1}</kbd>`}
              </button>`)}
              <button type="button" class="so-skip so-answer" onClick=${() => skip(-1)}>
                <span class="so-primary-name">Sla over</span>${hints ? html`<kbd class="so-key" aria-hidden="true">spatie</kbd>` : ''}
              </button>
            </div>` : html`<div class="so-actions">
              ${primary
                ? html`<button class="so-primary" ref=${(el) => { primaryRef.current = el; if (el) el.__cat = primary; }}
                    style=${{ '--c': colorVar(primary?.color) }} onClick=${(e) => pick(primary, e.currentTarget)}>
                    <span class="so-primary-emoji" aria-hidden="true">${primary?.emoji}</span>
                    <span class="so-primary-name">${primary?.name}</span>
                    ${hints && html`<kbd class="so-key" aria-hidden="true">1</kbd>`}
                  </button>
                  <button class="so-skip" onClick=${() => skip(-1)}>
                    Sla over${hints ? html`<kbd class="so-key" aria-hidden="true">spatie</kbd>` : ''}
                  </button>`
                : html`<button class="so-primary is-skip" ref=${(el) => { primaryRef.current = el; if (el) el.__cat = null; }} onClick=${() => skip(-1)}>
                    <span class="so-primary-name">Sla over</span>
                    ${hints && html`<kbd class="so-key" aria-hidden="true">spatie</kbd>`}
                  </button>`}
            </div>
            <div class="so-grid">
              <${BakjeGrid} sign=${sign} first=${others} exclude=${primary ? [primary.id] : []} hints=${hints} size=${46}
                label="Ander bakje" onPick=${(c, el) => pick(c, el)} tileRef=${(id, el) => { if (el) tiles.current.set(id, el); else tiles.current.delete(id); }} />
            </div>`}
          </div>`}
  </${Screen}>`;
}

/* ---------- The questions ---------- */

const TAIL = ['recurring', 'once', 'party', 'price'];               // after the merchants
const isMerchant = (x) => !!x && (!x.kind || x.kind === 'merchant');
const asMerchant = (x) => ({ ...x, kind: 'merchant' });
const KIND_LABEL = { own: 'Eigen geld', recurring: 'Nieuwe vaste last', price: 'Nieuwe prijs', pots: 'Twee potjes', card: 'Niet afgerekend', unlinked: 'Niet gekoppeld', once: 'Eenmalig?', party: 'Waarvoor?' };
const ONCE_WHY = { large: 'Veel meer dan normaal in dit bakje', extra: 'Extra aflossing', saved: 'Grote storting op je spaarrekening',
  income: 'Veel meer dan normaal binnen', withdrawal: 'Opname van je spaarrekening' };

/** The answers of a question card: [{ label, emoji, done (toast), run, undo }], the first is primary. */
function answers(it) {
  if (it.kind === 'own') {
    const to = (key) => {
      const c = categoryByKey(key);
      return c && { label: c.name, emoji: c.emoji, done: `${it.name} → ${c.name}`,
        run: () => api.bulkUpdate({ ids: [it.tx_id], category_id: c.id }),
        undo: () => api.bulkUpdate({ ids: [it.tx_id], category_id: it.category_id }) };
    };
    const own = to('intern');
    return [to('sparen'), own && { ...own, label: 'Eigen rekening' }, { label: 'Laat zo', done: `${it.name} blijft in ${categoryById(it.category_id)?.name || 'zijn bakje'}`,
      run: () => api.reviewDone(it.key), undo: () => api.reviewUndo(it.key) }].filter(Boolean);
  }
  if (it.kind === 'pots') {
    // keep one potje on the bakje; the others let go of it (1.19.1)
    return it.goals.map((g) => {
      const rest = it.goals.filter((o) => o.id !== g.id);
      return { label: g.name, emoji: g.emoji || '🎯', done: `${it.name} → ${g.name}`,
        // no undo: putting the bakje back on two potjes is what the card resolves
        run: () => Promise.all(rest.map((o) => api.updateGoal(o.id, { category_id: null }))) };
    });
  }
  if (it.kind === 'card') {
    // purchases still open after two settlements no longer count as open on the card (1.20.1)
    return [
      { label: 'Klopt', done: `${it.name}: klopt`, run: () => api.reviewDone(it.key), undo: () => api.reviewUndo(it.key) },
      { label: 'Bekijk', done: it.name, run: () => { navigate('/transacties', { query: { account_id: it.account_id } }); return Promise.resolve(); } },
    ];
  }
  if (it.kind === 'unlinked') {
    // not linked to a savings account by its account number: no part of Potjes "erbij" (1.24).
    // "Is een uitgave" puts them in a bakje (natelling M6); linking by hand does not exist.
    // Herstel puts back each payment's own bakje, as the bulk answer reported it (1.28).
    return [
      { label: 'Bekijk', done: 'Niet gekoppeld', run: () => { navigate('/transacties', { query: { unlinked: 1 } }); return Promise.resolve(); } },
      { label: 'Is een uitgave', pick: (c) => {
        let saved = Promise.resolve({});
        return { label: c.name, emoji: c.emoji, done: `${it.name} → ${c.name}`,
          run: () => (saved = api.bulkUpdate({ ids: it.tx_ids || [], category_id: c.id })),
          undo: () => saved.then((r) => (r.previous?.length ? api.bulkRestore(r.previous) : null)) };
      } },
      { label: 'Klopt', done: 'Niet gekoppeld: klopt', run: () => api.reviewDone(it.key), undo: () => api.reviewUndo(it.key) },
    ];
  }
  if (it.kind === 'once') {
    // Eenmalig (1.27): in its own month, out of every average; Uitsmeren is the other choice
    // with the withdrawal from the savings account for it: both are one-offs (natelling H2 1.30)
    const ids = [it.tx_id, it.pair_tx_id].filter((x) => x != null);
    const set = (changes, all = false) => () => Promise.all((all ? ids : [it.tx_id]).map((id) => api.updateTransaction(id, changes)));
    const back = set({ once: null }, true);
    return [
      { label: ids.length > 1 ? 'Beide eenmalig' : 'Eenmalig', done: `${it.name}: ${ids.length > 1 ? 'beide eenmalig' : 'eenmalig'}`, run: set({ once: true }, true), undo: back },
      { label: 'Gewoon', done: `${it.name}: gewoon`, run: set({ once: false }), undo: back },
      it.spreadable && { label: 'Uitsmeren', done: `${it.name}: over 12 maanden verdeeld`, run: set({ spread_months: 12 }), undo: () => api.updateTransaction(it.tx_id, { spread_months: null, once: null }) },
    ].filter(Boolean);
  }
  if (it.kind === 'party') {
    // "Waarvoor betaal je KPN?" (natelling M4 1.30): the checklist counts it at that post
    const back = () => api.checklistParty(it.party, null);
    return [...it.choices].sort((a, b) => (b.key === it.default) - (a.key === it.default)).map((c) => (
      { label: c.name, done: `${it.name}: ${c.name.toLowerCase()}`, run: () => api.checklistParty(it.party, c.key), undo: back }));
  }
  if (it.kind === 'recurring') {
    return [
      { label: 'Ja', done: `${it.name}: vaste last`, run: () => api.reviewDone(it.key), undo: () => api.reviewUndo(it.key) },
      { label: 'Geen vaste last', done: `${it.name}: geen vaste last`, run: () => api.ignoreRecurring(it.key), undo: () => api.unignoreRecurring(it.key) },
    ];
  }
  if (it.kind === 'price' && it.pin_id != null) {
    const from = it.to_amount_cents < 0 ? -it.from_cents : it.from_cents;
    return [
      { label: 'Overnemen', done: `${it.name}: ${money(it.to_cents)}`, run: () => api.pinAmount(it.pin_id, it.to_amount_cents), undo: () => api.pinAmount(it.pin_id, from, true) },
      { label: 'Klopt niet', done: `${it.name}: blijft ${money(it.from_cents)}`, run: () => api.reviewDone(it.key), undo: () => api.reviewUndo(it.key) },
    ];
  }
  return [{ label: 'Gezien', done: `${it.name}: gezien`, run: () => api.reviewDone(it.key), undo: () => api.reviewUndo(it.key) }];
}

/** What a question card says: [facts, meta] (no explanations; the effect where it matters). */
function questionLines(it) {
  const cat = categoryById(it.category_id);
  const bakje = cat ? `${cat.emoji} ${cat.name}` : '';
  if (it.kind === 'own') {
    const tail = it.account_iban ? ` · NL•• ${it.account_iban.slice(-4)}` : '';
    return [`${money(it.amount_cents, { signed: true })} · ${shortDate(it.date)}${tail}`,
      `${bakje} · zelfde bedrag als op je spaarrekening · telt nu als ${it.counts_as === 'income' ? 'inkomen' : 'uitgave'}`];
  }
  if (it.kind === 'pots') {
    return [`Hoort bij ${it.goals.length} potjes · kies er één`, it.goals.map((g) => g.name).join(' · ')];
  }
  if (it.kind === 'card') {
    return [`${money(it.open_cents)} · ${shortDate(it.since)}${it.until !== it.since ? ` – ${shortDate(it.until)}` : ''}`,
      'Oude kaartaankopen · tellen niet meer als open'];
  }
  if (it.kind === 'unlinked') {
    return [`${money(it.total_cents, { signed: true })} · ${shortDate(it.since)}${it.until !== it.since ? ` – ${shortDate(it.until)}` : ''}`,
      'Geen rekeningnummer van je spaarrekening · telt niet bij Potjes'];
  }
  if (it.kind === 'party') {
    return [`Waarvoor betaal je ${it.name}?`, `${money(it.amount_cents, { signed: true })} · ${shortDate(it.date)}`];
  }
  if (it.kind === 'once') {
    const pair = it.pair_tx_id != null ? `Van je spaarrekening ${money(it.pair_amount_cents)} · ${shortDate(it.pair_date)}`
      : it.reason === 'withdrawal' ? `Voor ${money(it.for_amount_cents, { signed: true })} · ${shortDate(it.for_date)}` : null;
    return [`${money(it.amount_cents, { signed: true })} · ${shortDate(it.date)}`, pair || [bakje, ONCE_WHY[it.reason]].filter(Boolean).join(' · ')];
  }
  if (it.kind === 'recurring') {
    return [`${money(Math.abs(it.amount_cents))} ${freqLabel(it.frequency) || ''} · sinds ${shortDate(it.first_date)}`.replace(/\s+·/, ' ·'),
      [bakje, cat && (cat.grp === 'fixed' ? 'telt als vaste last' : null)].filter(Boolean).join(' · ')];
  }
  return [`${money(it.from_cents)} → ${money(it.to_cents)} · sinds ${shortDate(it.since)}`,
    `${money(it.extra_per_year_cents, { whole: true, signed: true })} per jaar${it.pin_id != null ? ' · nog niet overgenomen' : ''}`];
}

/* ---------- The card (with swipe) ---------- */

function Card({ item, cardRef, primary, yes, onAccept, onSkip }) {
  const drag = useRef(null);
  const [dx, setDx] = useState(0);
  // The next card springs in (end state is the base style; see anim.js).
  const springIn = useDrawIn([{ opacity: 0, transform: 'translateY(14px) scale(.94)' }, { opacity: 1, transform: 'none' }], { duration: 600, easing: spring('bouncy-ios').easing });
  const question = !isMerchant(item);
  const income = item.total_cents > 0;
  const facts = question ? [] : [
    plural(item.count, 'betaling', 'betalingen'),
    money(item.total_cents, { whole: Math.abs(item.total_cents) >= 10000, signed: true }),
    item.count > 1 ? `laatst ${shortDate(item.last_date)}` : shortDate(item.last_date),
  ];
  const meta = question ? '' : [item.is_person ? 'Persoon' : null, METHOD_LABEL[item.method], item.city].filter(Boolean).join(' · ');
  const [qFacts, qMeta] = question ? questionLines(item) : [];
  const qCat = question ? categoryById(item.category_id) : null;

  const down = (e) => {
    if (e.button > 0 || e.target.closest('button')) return;
    drag.current = { x: e.clientX, y: e.clientY, lock: null, id: e.pointerId };
  };
  const move = (e) => {
    const d = drag.current;
    if (!d) return;
    const x = e.clientX - d.x;
    const y = e.clientY - d.y;
    if (!d.lock && (Math.abs(x) > 8 || Math.abs(y) > 8)) {
      d.lock = Math.abs(x) > Math.abs(y) ? 'x' : 'y';
      if (d.lock === 'x') e.currentTarget.setPointerCapture(d.id);
    }
    if (d.lock === 'x') setDx(x);
  };
  const up = () => {
    const d = drag.current;
    drag.current = null;
    if (!d || d.lock !== 'x') { setDx(0); return; }
    const x = dx;
    if (x > 110) onAccept();
    else if (x < -110) onSkip();
    else setDx(0);
  };

  const t = Math.max(-1, Math.min(1, dx / 140));
  // while dragged the card lifts a little (it is content: a shadow, no glass)
  const style = dx ? { transform: `translateX(${dx}px) rotate(${dx / 28}deg) scale(1.02)`, transition: 'none', boxShadow: 'var(--pop-shadow)' } : null;
  const setRef = (el) => { if (typeof cardRef === 'function') cardRef(el); else if (cardRef) cardRef.current = el; springIn(el); };
  if (question) {
    return html`<article class=${'so-card is-question is-' + item.kind} ref=${setRef} style=${style}
        onPointerDown=${down} onPointerMove=${move} onPointerUp=${up} onPointerCancel=${up} aria-label=${`${KIND_LABEL[item.kind]}: ${item.name}`}>
      ${yes && html`<span class="so-badge is-yes" style=${{ opacity: Math.max(0, t), '--c': 'var(--tint)' }} aria-hidden="true">${yes}</span>`}
      <span class="so-badge is-no" style=${{ opacity: Math.max(0, -t) }} aria-hidden="true">Sla over</span>
      <span class="so-kind">${item.kind === 'own' ? html`<${Icon} name="warning" size=${13} stroke=${2.4} />` : null}${KIND_LABEL[item.kind]}</span>
      <span class="so-avatar" aria-hidden="true">${item.kind === 'own' ? html`<${EmojiTile} emoji="🐷" color="pink" size=${56} />`
        : item.kind === 'card' ? html`<${EmojiTile} emoji="💳" color="blue" size=${56} />`
        : item.kind === 'unlinked' ? html`<${EmojiTile} emoji="🔗" color="orange" size=${56} />`
        : qCat ? html`<${EmojiTile} emoji=${qCat.emoji} color=${qCat.color} size=${56} />` : html`<${EmojiTile} dashed size=${56} />`}</span>
      <h2 class="so-name">${item.kind === 'own' && item.account_name ? `${item.amount_cents < 0 ? 'Naar' : 'Van'} ${item.account_name}` : item.name}</h2>
      <p class="so-facts num">${qFacts}</p>
      ${qMeta && html`<p class="so-meta">${qMeta}</p>`}
    </article>`;
  }
  return html`<article class=${'so-card' + (item.is_person ? ' is-person' : '')} ref=${setRef} style=${style}
      onPointerDown=${down} onPointerMove=${move} onPointerUp=${up} onPointerCancel=${up} aria-label=${item.merchant_name}>
    ${primary && html`<span class="so-badge is-yes" style=${{ opacity: Math.max(0, t), '--c': colorVar(primary.color) }} aria-hidden="true">${primary.emoji} ${primary.name}</span>`}
    <span class="so-badge is-no" style=${{ opacity: Math.max(0, -t) }} aria-hidden="true">Sla over</span>
    <span class="so-avatar" aria-hidden="true">${item.is_person ? '👤' : html`<${EmojiTile} dashed size=${56} />`}</span>
    <h2 class="so-name">${item.merchant_name}</h2>
    <p class=${'so-facts num' + (income ? ' is-income' : '')}>${facts.join(' · ')}</p>
    ${meta && html`<p class="so-meta">${meta}</p>`}
    ${item.sample_description && html`<p class="so-sample">${item.sample_description}</p>`}
  </article>`;
}

/* ---------- Motion ---------- */

function fly(card, target, cat) {
  if (!card) return;
  if (reducedMotion() || !target) { ghost(card, [{ opacity: 1 }, { opacity: 0 }], 160); return; }
  const a = card.getBoundingClientRect();
  const b = target.getBoundingClientRect();
  const tx = b.left + b.width / 2 - (a.left + a.width / 2);
  const ty = b.top + b.height / 2 - (a.top + a.height / 2);
  const s = Math.max(0.08, Math.min(b.width / a.width, 0.3));
  const cur = getComputedStyle(card).transform;
  ghost(card, [
    { transform: cur === 'none' ? 'none' : cur, opacity: 1, borderRadius: '28px' },
    { transform: `translate(${tx * 0.55}px, ${ty * 0.55}px) scale(${(1 + s) / 2})`, opacity: 0.9, offset: 0.5 },
    { transform: `translate(${tx}px, ${ty}px) scale(${s})`, opacity: 0, borderRadius: '60px' },
  ], 480, spring('smooth').easing);
  // The tile "catches" the card (scale, so it never fights the tile's own transform).
  setTimeout(() => {
    try { target.animate?.([{ scale: '1' }, { scale: '1.12' }, { scale: '1' }], { duration: 480, easing: spring('bouncy-ios').easing }); } catch { /* no individual transforms */ }
  }, 320);
}

function flyOff(card, dir) {
  if (!card) return;
  if (reducedMotion()) { ghost(card, [{ opacity: 1 }, { opacity: 0 }], 160); return; }
  const cur = getComputedStyle(card).transform;
  ghost(card, [
    { transform: cur === 'none' ? 'none' : cur, opacity: 1 },
    { transform: `translateX(${dir * 120}vw) rotate(${dir * 14}deg)`, opacity: 0.6 },
  ], 320, 'cubic-bezier(.4, 0, .6, 1)');
}

/** Animate a detached copy of the card so the real one can show the next merchant at once. */
function ghost(card, frames, duration, easing = 'linear') {
  const r = card.getBoundingClientRect();
  const g = card.cloneNode(true);
  g.removeAttribute('id');
  g.setAttribute('aria-hidden', 'true');
  g.classList.add('so-ghost');
  Object.assign(g.style, { position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px', margin: '0', zIndex: '60', pointerEvents: 'none', transition: 'none' });
  document.body.appendChild(g);
  const anim = g.animate(frames, { duration, easing, fill: 'forwards' });
  const done = () => g.remove();
  anim.onfinish = done;
  setTimeout(done, duration + 200);
}

/* ---------- Finished ---------- */

function Finished({ done, txDone, skipped, used, onAgain, onClose, error }) {
  if (error && !done) {
    return html`<div class="so-end">
      <div class="so-end-emoji" aria-hidden="true">📡</div>
      <h2 class="so-end-title">Niet geladen</h2>
      <p class="so-end-sub">${error.message}</p>
      <${Button} size="medium" onClick=${onClose}>Klaar</${Button}>
    </div>`;
  }
  const all = skipped === 0;
  return html`<div class="so-end">
    ${all && html`<div class="so-burst" aria-hidden="true">
      ${used.slice(0, 10).map((em, i) => html`<span style=${{ '--i': i, '--n': Math.min(used.length, 10) }}>${em}</span>`)}
    </div>`}
    <div class=${'so-check' + (all ? '' : ' is-partial')} aria-hidden="true">
      <svg viewBox="0 0 96 96" width="96" height="96">
        <circle class="so-check-ring" cx="48" cy="48" r="44" pathLength="100" />
        ${all ? html`<path class="so-check-mark" d="M30 49.5l12 12 25-26" pathLength="100" />`
          : html`<text x="48" y="58" text-anchor="middle" class="so-check-num">${skipped}</text>`}
      </svg>
    </div>
    <h2 class="so-end-title">${all ? 'Alles beoordeeld' : `${skipped} overgeslagen`}</h2>
    ${done > 0 && html`<p class="so-end-sub">${plural(done, 'antwoord', 'antwoorden')}${txDone > 0 ? ` · ${plural(txDone, 'betaling', 'betalingen')} gesorteerd` : ''}</p>`}
    <div class="so-end-actions">
      ${!all && html`<${Button} variant="tinted" size="medium" onClick=${onAgain}>Bekijk ze nog eens</${Button}>`}
      <${Button} size="medium" onClick=${onClose}>Klaar</${Button}>
    </div>
  </div>`;
}

function SortSkeleton() {
  return html`<div class="so" aria-busy="true" aria-label="Laden">
    <div class="so-card">
      <${Skeleton} w=${56} h=${56} r=${16} />
      <${Skeleton} w="60%" h=${28} r=${8} style=${{ marginTop: '14px' }} />
      <${Skeleton} w="75%" h=${16} style=${{ marginTop: '10px' }} />
    </div>
    <div class="so-actions"><${Skeleton} h=${56} r=${16} /></div>
  </div>`;
}

