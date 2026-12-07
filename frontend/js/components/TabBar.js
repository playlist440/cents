// Bottom tab bar (< 1000 px). Tabs come from routes.js. Tapping another tab returns to where
// you were in it; tapping the active tab pops to its root, or scrolls to the top.
//
//   html`<${TabBar} />`

import { html, useEffect, useLayoutEffect, useRef } from '../vendor/preact-htm.js';
import { canAnimate, spring } from '../anim.js';
import { Icon } from '../icons.js';
import { useRoute } from '../router.js';
import { tabs } from '../routes.js';
import { activeTab, goTab } from '../shell/tabs.js';
import { useStore } from '../store.js';
import { showChrome } from '../shell/chrome.js';

export function TabBar() {
  const route = useRoute();
  const active = activeTab(route);
  // the one tab badge: open questions in Beoordelen (DECISIONS 1.16, an exception to "no badges")
  const review = useStore((s) => s.boot?.review_count || 0);
  useEffect(showChrome, [route]);   // a new screen starts with the bar in view
  // the icon of the tab you switch to springs in (1.22); its fill already swaps
  const bar = useRef(null);
  const prev = useRef(active);
  useLayoutEffect(() => {
    if (prev.current === active) return;
    prev.current = active;
    const icon = bar.current?.querySelector('.tab.is-active .tab-icon');
    if (!icon || !canAnimate() || typeof icon.animate !== 'function') return;
    const s = spring('bouncy-ios');
    try { icon.animate([{ scale: '.86' }, { scale: '1' }], { duration: 480, easing: s.easing }); } catch { /* no individual transforms */ }
  }, [active]);
  return html`<nav class="tabbar" aria-label="Hoofdmenu" ref=${bar}>
    <div class="tabbar-inner">
      ${tabs.map((t) => {
        const on = t.id === active;
        const n = t.badge === 'review' ? review : 0;
        return html`<button class=${'tab' + (on ? ' is-active' : '')} aria-current=${on ? 'page' : null}
          onClick=${() => goTab(t.id)} aria-label=${n ? `${t.label}, ${n} te beoordelen` : null}>
          <span class="tab-icon">
            <${Icon} name=${on ? t.icon + '-fill' : t.icon} size=${26} stroke=${1.7} />
            ${n > 0 && html`<span class="tab-badge num" aria-hidden="true">${n > 99 ? '99+' : n}</span>`}
          </span>
          <span class="tab-label">${t.label}</span>
        </button>`;
      })}
    </div>
  </nav>`;
}
