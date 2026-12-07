// One look for "Top winkels" (1.20.1): a rank tile, the name, bakje and count, the total, and a
// tap that lists the payments. Used by Inzichten (month and 12 months) and the bakje detail.
//
//   html`<${MerchantRows} items=${r.merchants} limit=${6} period=${period} />`

import { html } from '../vendor/preact-htm.js';
import { categoryById } from '../store.js';
import { euros, number } from '../format.js';
import { List, ListRow } from '../components/List.js';
import { navigate } from '../router.js';

export function MerchantRows({ items, limit = 6, period, showCategory = true }) {
  return html`<${List}>
    ${items.slice(0, limit).map((m, i) => html`<${ListRow} key=${m.merchant_key || 'm' + i}
      leading=${html`<span class="jo-rank num" aria-hidden="true">${i + 1}</span>`}
      title=${m.merchant_name}
      subtitle=${[showCategory && categoryById(m.category_id)?.name, `${number(m.count)}×`].filter(Boolean).join(' · ')}
      value=${html`<span class="num jo-total">${euros(Math.abs(m.cents))}</span>`}
      chevron=${linkable(m)} onClick=${linkable(m) ? () => navigate('/transacties', { query: { merchant_key: m.merchant_key, ...(period ? { period } : {}) } }) : null} />`)}
  </${List}>`;
}

// a spread part of a possession (asset:…) or a row without a merchant has no payments list
const linkable = (m) => !!m.merchant_key && !m.merchant_key.startsWith('asset:');
