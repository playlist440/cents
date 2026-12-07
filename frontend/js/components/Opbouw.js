// Vermogensopbouw (1.25, DECISIONS 2026-12-07): Gespaard + Belegd + Afgelost, three separate
// figures and their sum. The same words on the Overzicht, Inzichten, Terugblik and Hoe staan we
// ervoor. Afgelost is also part of the vaste lasten ("waarvan aflossing"): a chart that stacks
// spending and saving shows only Gespaard + Belegd, so nothing is counted twice.

import { html } from '../vendor/preact-htm.js';
import { euros } from '../format.js';

export const OPBOUW = [['saved_cents', 'Gespaard'], ['invested_cents', 'Belegd'], ['repaid_cents', 'Afgelost']];

/** The sum; older payloads without `built_cents` add up the parts. */
export const builtOf = (x) => x.built_cents ?? (x.saved_cents || 0) + (x.invested_cents || 0) + (x.repaid_cents || 0);

/** What was put aside (a stacked bar next to vast and dagelijks): Gespaard + Belegd. */
export const asideOf = (x) => (x.saved_cents || 0) + (x.invested_cents || 0);

/** "gespaard € 400 · belegd € 200": the parts that are not zero. */
export const opbouwText = (x) => OPBOUW.filter(([k]) => x[k]).map(([k, l]) => `${l.toLowerCase()} ${euros(x[k])}`).join(' · ');

/** The three parts, one per line (a tile or a stat). `all`: also the parts that are zero. */
export function OpbouwLines({ x, all = true }) {
  const lines = OPBOUW.filter(([k]) => all || x[k]).map(([k, l]) => html`<span class="opb-line num" key=${k}>${l} ${euros(x[k] || 0)}</span>`);
  // without a savings account Gespaard is bakje Sparen: an estimate (natelling M2)
  if (x.saving_source === 'bakjes' && x.saved_cents) lines.push(html`<span class="opb-line opb-note" key="est">schatting uit bakje Sparen</span>`);
  // bakje Sparen without the link to a savings account counts nowhere: shown so the sum closes (M6)
  if (x.unlinked_cents > 0) lines.push(html`<span class="opb-line opb-note num" key="unl">niet gekoppeld ${euros(x.unlinked_cents)}</span>`);
  // Eenmalig (1.27): counts in this month's opbouw, not in the average
  if (x.once?.built_cents > 0) lines.push(html`<span class="opb-line opb-note num" key="once">waarvan eenmalig ${euros(x.once.built_cents)}</span>`);
  return lines;
}
