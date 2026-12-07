// Translucent sidebar (≥ 1000 px, DESIGN §5): destinations from routes.js, with the views of
// Transacties as indented sub items (Mail, Muziek) and Beoordelen with a count badge while
// merchants wait, and Importeren / Instellingen at the bottom.
//
//   html`<${Sidebar} />`

import { html } from '../vendor/preact-htm.js';
import { Icon } from '../icons.js';
import { useRoute } from '../router.js';
import { sidebar } from '../routes.js';
import { activeTab, goTab } from '../shell/tabs.js';
import { openImport } from '../shell/actions.js';
import { useStore } from '../store.js';

export function Sidebar() {
  const route = useRoute();
  const active = activeTab(route);
  const name = useStore((s) => s.boot?.settings?.household_name);
  const review = useStore((s) => s.boot?.review_count || 0);      // one counter: row, sidebar, tab
  const main = sidebar.filter((s) => !s.bottom && (s.badge !== 'review' || review > 0 || s.id === active));
  const bottom = sidebar.filter((s) => s.bottom);
  const item = (s) => {
    const on = s.id === active || (s.id === 'terugblik' && route.path.startsWith('/terugblik'));
    const go = () => goTab(s.id);
    const n = s.badge === 'review' ? review : 0;
    return html`<li><button class=${'side-item' + (on ? ' is-active' : '') + (s.group ? ' side-sub' : '')} aria-current=${on ? 'page' : null} onClick=${go}
        aria-label=${n ? `${s.label}, ${n} te beoordelen` : null}>
      ${s.icon && html`<${Icon} name=${on && !s.noFill ? s.icon + '-fill' : s.icon} size=${18} stroke=${1.8} />`}
      <span class="side-label">${s.label}</span>
      ${n > 0 && html`<span class="side-badge num" aria-hidden="true">${n}</span>`}
    </button></li>`;
  };
  return html`<nav class="sidebar" aria-label="Hoofdmenu">
    <div class="side-head">
      <img class="side-logo" src="icons/icon.svg" alt="" width="26" height="26" />
      <div class="side-title">Cents${name && html`<span class="side-sub">${name}</span>`}</div>
    </div>
    <ul class="side-list">${main.map(item)}</ul>
    <div class="side-foot">
      <ul class="side-list">
        <li><button class="side-item side-import" onClick=${() => openImport()}>
          <${Icon} name="import" size=${18} stroke=${1.9} /><span class="side-label">Importeren</span>
        </button></li>
        ${bottom.map(item)}
      </ul>
    </div>
  </nav>`;
}
