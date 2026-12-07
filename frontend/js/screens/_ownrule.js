// Eigen regel (SPEC §13, 1.19): "Als [winkel / omschrijving bevat / tegenrekening] dan bakje …
// [onder € X ander bakje] [tag]". Live voorbeeld (de nieuwste 3, "Alle N" klapt de rest uit) en
// het effect ("Verandert N betalingen in M maanden"); "Ook op bestaande betalingen" staat aan,
// uit = alleen vanaf vandaag. Bewaren geeft een toast met Herstel (= regel weer weg).
// Open with openOwnRule({ match_kind, pattern, category_id }) (vooringevuld vanuit een
// betaling) or openOwnRule({ rule }) to change an existing rule.

import { html, useEffect, useState } from '../vendor/preact-htm.js';
import { listAction } from '../anim.js';
import { api } from '../api.js';
import { invalidate, categoryById, tagById } from '../store.js';
import { money, euros, plural, shortDate } from '../format.js';
import { Segmented, Switch, Button } from '../components/Controls.js';
import { List, ListRow } from '../components/List.js';
import { TextField, AmountField } from '../components/Fields.js';
import { Sheet, SheetButton } from '../components/Sheet.js';
import { EmojiTile } from '../components/EmojiTile.js';
import { openMenu } from '../components/Menu.js';
import { toast } from '../components/Toast.js';
import { openSheet } from '../router.js';
import { Icon } from '../icons.js';
import { PickBakjeSheet, PickTagSheet } from './transacties.js';

const KINDS = [['merchant', 'Winkel'], ['description', 'Omschrijving'], ['iban', 'Rekening']];
const FIELD = {
  merchant: { label: 'Winkel', placeholder: 'Albert Heijn' },
  description: { label: 'Bevat', placeholder: 'huur' },
  iban: { label: 'Rekening', placeholder: 'NL00 BANK 0000 0000 00' },
};

export function openOwnRule(init = {}) { openSheet(OwnRuleSheet, { init }); }

/** "Maak regel…" from a payment: by merchant, else by the counter account, else by its text. */
export function openRuleFor(tx, unsortedId = null) {
  const key = tx.merchant_key || '';
  const person = key.startsWith('p:') || key.startsWith('via:');
  const init = { category_id: tx.category_id === unsortedId || categoryById(tx.category_id)?.key === 'unsorted' ? null : tx.category_id };
  if (key && !person) Object.assign(init, { match_kind: 'merchant', pattern: tx.merchant_name || key });
  else if (tx.counterparty_iban) Object.assign(init, { match_kind: 'iban', pattern: tx.counterparty_iban });
  else Object.assign(init, { match_kind: 'description', pattern: (tx.merchant_name || '').toLowerCase() });
  openOwnRule(init);
}

/** Open the own rule a payment follows (reason "own:<id>"). */
export async function openRuleById(id) {
  try {
    const r = (await api.ownRules()).find((x) => x.id === id);
    if (r) openOwnRule({ rule: r });
  } catch (err) { toast({ text: err.message, icon: 'warning' }); }
}

/** Short text for a rule's condition, as the backend's own_rule_label. */
export function ruleCondition(r) {
  if (r.match_kind === 'iban') return `Tegenrekening ${r.pattern}`;
  if (r.match_kind === 'description') return `Omschrijving bevat “${r.pattern}”`;
  return r.name || r.pattern;
}

const fail = (err) => toast({ text: err.message, icon: 'warning' });

function OwnRuleSheet({ close, init }) {
  const rule = init.rule || null;
  const [kind, setKind] = useState(rule?.match_kind || init.match_kind || 'description');
  const [pattern, setPattern] = useState(rule ? (rule.match_kind === 'merchant' ? rule.name || rule.pattern : rule.pattern) : init.pattern || '');
  const [catId, setCatId] = useState(rule?.category_id ?? init.category_id ?? null);
  const [useBelow, setUseBelow] = useState(rule?.below_cents != null);
  const [below, setBelow] = useState(rule?.below_cents ?? 1500);
  const [belowCat, setBelowCat] = useState(rule?.below_category_id ?? null);
  const [tagId, setTagId] = useState(rule?.tag_id ?? null);
  const [retro, setRetro] = useState(true);
  const [prev, setPrev] = useState(null);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const cat = catId != null ? categoryById(catId) : null;
  const bcat = belowCat != null ? categoryById(belowCat) : null;
  const tag = tagId != null ? tagById(tagId) : null;
  const withBelow = useBelow && below > 0 && belowCat != null;
  const body = {
    match_kind: kind, pattern: rule && rule.match_kind === 'merchant' ? rule.pattern : pattern.trim(), category_id: catId,
    below_cents: withBelow ? below : null, below_category_id: withBelow ? belowCat : null, tag_id: tagId, retro,
  };
  const minLen = kind === 'iban' ? 8 : kind === 'description' ? 3 : 1;
  const matchable = body.pattern.replace(/\s+/g, '').length >= minLen;
  const ready = catId != null && matchable;
  const key = JSON.stringify(body) + all;

  // live preview, a moment after typing stops
  useEffect(() => {
    if (!matchable) { setPrev(null); return undefined; }
    let gone = false;
    const timer = setTimeout(() => {
      api.previewOwnRule(body, all).then((p) => { if (!gone) setPrev(p); }, (err) => { if (!gone) setPrev({ error: err.message }); });
    }, 250);
    return () => { gone = true; clearTimeout(timer); };
  }, [key, matchable]);

  const save = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      if (rule) {
        const before = { category_id: rule.category_id, below_cents: rule.below_cents, below_category_id: rule.below_category_id, tag_id: rule.tag_id };
        await api.updateOwnRule(rule.id, { category_id: catId, below_cents: body.below_cents, below_category_id: body.below_category_id, tag_id: tagId });
        invalidate();
        close();
        toast({ text: 'Regel aangepast', icon: 'check', action: { label: 'Herstel', onClick: async () => { try { await api.updateOwnRule(rule.id, before); invalidate(); } catch (err) { fail(err); } } } });
        return;
      }
      const saved = await api.createOwnRule(body);
      invalidate();
      close();
      const n = retro ? prev?.changed ?? 0 : 0;
      toast({
        emoji: cat?.emoji,
        text: n ? `Regel bewaard · ${plural(n, 'betaling', 'betalingen')} ${withBelow ? 'verplaatst' : `naar ${cat?.name}`}` : 'Regel bewaard',
        action: { label: 'Herstel', onClick: async () => { try { await api.deleteOwnRule(saved.id); invalidate(); } catch (err) { fail(err); } } },
      });
    } catch (err) { setBusy(false); fail(err); }
  };
  const remove = (e) => openMenu(e.currentTarget, [{ label: 'Verwijder regel', icon: 'trash', destructive: true, onSelect: () => { close(); forgetOwnRule(rule); } }]);

  const f = FIELD[kind];
  const effect = !prev || prev.error ? null
    : !prev.count ? 'Nog geen betalingen die passen'
      : catId == null ? plural(prev.count, 'betaling past', 'betalingen passen')
      : !retro ? `${plural(prev.count, 'betaling past', 'betalingen passen')} · die blijven zoals ze zijn`
        : prev.changed ? `Verandert ${plural(prev.changed, 'betaling', 'betalingen')} in ${plural(prev.months, 'maand', 'maanden')}`
          : `${plural(prev.count, 'betaling past', 'betalingen passen')} · staan al goed`
  // transfers and card settlements a rule never moves (engine, 1.19.1)
  const skipped = prev?.skipped ? (prev.skipped === 1 ? '1 overboeking blijft staan' : `${prev.skipped} overboekingen blijven staan`) : null;
  return html`<${Sheet} title=${rule ? 'Regel' : 'Nieuwe regel'} detents=${['large']} class="or-sheet"
      leading=${html`<${SheetButton} onClick=${close}>Annuleer</${SheetButton}>`}
      trailing=${html`<${SheetButton} bold onClick=${save} disabled=${!ready || busy}>Bewaar</${SheetButton}>`}>
    <div class="sheet-pad">
      <${List} header="Als">
        ${rule ? html`<${ListRow} title=${ruleCondition(rule)} subtitle=${KINDS.find((k) => k[0] === rule.match_kind)?.[1]} />`
          : html`<li class="field-row"><${Segmented} value=${kind} onChange=${(k) => { setKind(k); setAll(false); }} options=${KINDS} label="Soort regel" size="small" /></li>
            <${TextField} key=${kind} label=${f.label} value=${pattern} onInput=${(v) => { setPattern(v); setAll(false); }} placeholder=${f.placeholder} maxLength=${kind === 'iban' ? 40 : 80}
              autoFocus=${!pattern} autocapitalize=${kind === 'iban' ? 'characters' : 'off'} />`}
      </${List}>
      <${List} header="Dan">
        <${ListRow} leading=${html`<${EmojiTile} emoji=${cat?.emoji} color=${cat?.color} dashed=${!cat} size=${28} />`} title="Bakje"
          value=${cat ? cat.name : 'Kies'} chevron onClick=${() => openSheet(PickBakjeSheet, { value: catId, onPick: (c) => setCatId(c.id) })} />
        <li class="field-row"><label class="field-label sa-grow" for="or-below">Kleine bedragen apart</label>
          <${Switch} id="or-below" checked=${useBelow} onChange=${setUseBelow} label="Kleine bedragen in een ander bakje" /></li>
        ${useBelow && html`<${AmountField} label="Onder" cents=${below} onChange=${setBelow} />
          <${ListRow} class="sa-indent" title="Bakje onder" value=${bcat ? `${bcat.emoji} ${bcat.name}` : 'Kies'} chevron
            onClick=${() => openSheet(PickBakjeSheet, { value: belowCat, onPick: (c) => setBelowCat(c.id), title: `Onder ${euros(below || 0)}` })} />`}
        <${ListRow} title="Tag" value=${tag ? `${tag.emoji ? tag.emoji + ' ' : ''}${tag.name}` : 'Geen'} chevron
          onClick=${(e) => (tag ? openMenu(e.currentTarget, [
            { label: 'Andere tag', icon: 'tag', onSelect: () => openSheet(PickTagSheet, { value: tagId, onPick: (t) => setTagId(t.id), allowCreate: true }) },
            { label: 'Geen tag', icon: 'xmark', onSelect: () => setTagId(null) },
          ]) : openSheet(PickTagSheet, { value: tagId, onPick: (t) => setTagId(t.id), allowCreate: true }))} />
      </${List}>
      ${!rule && html`<${List} footer=${retro ? null : 'Alleen betalingen vanaf vandaag.'}>
        <li class="field-row"><label class="field-label sa-grow" for="or-retro">Ook op bestaande betalingen</label>
          <${Switch} id="or-retro" checked=${retro} onChange=${setRetro} label="Ook op bestaande betalingen" /></li>
      </${List}>`}
      ${matchable && html`<${Preview} prev=${prev} effect=${effect && skipped ? `${effect} · ${skipped}` : effect} all=${all} setAll=${setAll} retro=${retro || !!rule} />`}
      ${rule && html`<${List}><li class="field-row vm-add-row"><${Button} variant="plain" size="medium" block onClick=${remove}>Verwijder…</${Button}></li></${List}>`}
    </div>
  </${Sheet}>`;
}

function Preview({ prev, effect, all, setAll, retro }) {
  // the number that matters first, in the text colour; a fixed minimum height so the sheet
  // does not jump when the preview comes in (1.20)
  if (!prev) return html`<div class="or-preview-wrap" aria-busy="true"><p class="or-effect is-lead"> </p></div>`;
  if (prev.error) return html`<div class="or-preview-wrap"><p class="or-effect is-lead c-red">${prev.error}</p></div>`;
  const rows = prev.examples || [];
  return html`<div class="or-preview-wrap"><p class="or-effect is-lead" aria-live="polite">${effect}</p>
  <${List} header="Voorbeeld" class="or-preview">
    ${rows.map((t) => {
      const from = categoryById(t.category_id);
      const to = categoryById(t.to_category_id);
      const moves = retro && t.to_category_id !== t.category_id;
      return html`<${ListRow} key=${t.id}
        leading=${html`<${EmojiTile} emoji=${(moves ? to : from)?.emoji} color=${(moves ? to : from)?.color} size=${28} />`}
        title=${t.merchant_name || t.description}
        subtitle=${html`${shortDate(t.date)}${moves ? html` · <span class="or-move">${from?.name || 'Zonder bakje'} <${Icon} name="arrow" size=${10} stroke=${2.4} /> ${to?.name}</span>` : ''}`}
        value=${html`<span class="num">${money(t.amount_cents, { signed: true })}</span>`} />`;
    })}
    ${!all && prev.count > rows.length && html`<${ListRow} title=${`Alle ${prev.count}`} tint onClick=${() => setAll(true)} />`}
  </${List}></div>`;
}

/** Delete an own rule with an undo toast (Herstel makes it again, with the same start). */
export async function forgetOwnRule(r) {
  try {
    await api.deleteOwnRule(r.id);
    listAction();
    invalidate();
    toast({
      text: 'Regel verwijderd', icon: 'trash',
      action: { label: 'Herstel', onClick: async () => {
        try {
          await api.createOwnRule({ match_kind: r.match_kind, pattern: r.pattern, category_id: r.category_id, below_cents: r.below_cents,
            below_category_id: r.below_category_id, tag_id: r.tag_id, retro: !r.since_date });
          listAction();
          invalidate();
        } catch (err) { fail(err); }
      } },
    });
  } catch (err) { fail(err); }
}
