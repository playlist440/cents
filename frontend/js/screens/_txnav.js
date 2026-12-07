// Transacties on the phone (1.16): one large title "Transacties", the three views as segments
// under it (Lijst | Inzichten | Vaste lasten) and, while something waits, the Beoordelen row on
// Lijst only (1.20; the tab's counter says it elsewhere) — a task that ends, not a view. On ≥ 1000 px the sidebar carries the views (sub items) and
// Beoordelen (badge), so this renders nothing there.
//
//   html`<${TxViews} current="lijst" />`      txTitle('Vaste lasten', desk) -> the screen title

import { html } from '../vendor/preact-htm.js';
import { navigate } from '../router.js';
import { useStore } from '../store.js';
import { useLayout } from '../hooks.js';
import { Icon } from '../icons.js';
import { Segmented } from '../components/Controls.js';

export const TX_VIEWS = [
  ['lijst', 'Lijst', '/transacties'],
  ['inzichten', 'Inzichten', '/transacties/inzichten'],
  ['vaste-lasten', 'Vaste lasten', '/transacties/vaste-lasten'],
];

/** On the phone every view is titled Transacties (the segment says which); on the Mac its own name. */
export const txTitle = (name, desk) => (desk ? name : 'Transacties');

export function TxViews({ current }) {
  const desk = useLayout() === 'wide';
  const n = useStore((s) => s.boot?.review_count || 0);
  if (desk) return null;
  const go = (v) => {
    const to = TX_VIEWS.find(([id]) => id === v)?.[2];
    if (to && v !== current) navigate(to, { replace: true, direction: 'tab' });   // a short fade, the thumb glides (1.23)
  };
  return html`<div class="txv">
    <${Segmented} value=${current} onChange=${go} label="Weergave" memory="tx" options=${TX_VIEWS.map(([v, l]) => [v, l])} />
    ${n > 0 && current === 'lijst' && html`<button type="button" class="txv-review card" onClick=${() => navigate('/transacties/beoordelen')}>
      <span class="txv-dot num" aria-hidden="true">${n}</span>
      <span class="txv-text">${n} te beoordelen</span>
      <span class="txv-go">Begin</span>
      <${Icon} name="chevron-right" size=${14} stroke=${2.6} />
    </button>`}
  </div>`;
}
