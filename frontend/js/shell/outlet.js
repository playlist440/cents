// The outlet keeps recently visited screens mounted (hidden) so going back is instant and
// keeps scroll and state, and animates between them while the document stays the scroller.
//
// Transitions: the leaving page is taken out of flow ("frozen": absolute, pinned where it was
// on screen) while the entering page sits in flow at its own scroll position.

import { html, Component, useState, useEffect, useLayoutEffect, useRef } from '../vendor/preact-htm.js';
import { useRoute, scrollMemory } from '../router.js';
import { PageContext } from '../context.js';
import { setScrollY, scrollY } from '../scroll.js';
import { reducedMotion, isWide } from '../hooks.js';

const MAX_PAGES = 8;
const els = new Map();

/** Imperative access for the edge-swipe gesture. */
export const outlet = {
  el: (key) => els.get(key) || null,
};

class PageView extends Component {
  shouldComponentUpdate(next) {
    const p = this.props;
    return next.active !== p.active || next.full !== p.full || next.cls !== p.cls || next.hidden !== p.hidden;
  }
  render({ page, active, hidden, cls }) {
    const ctx = { key: page.path, active, route: page.route, params: page.params, query: page.query, full: page.full };
    const Screen = page.route.screen;
    return html`<div class=${'page ' + cls} hidden=${hidden} data-key=${page.path}
      ref=${(el) => { if (el) els.set(page.path, el); else els.delete(page.path); }}>
      <${PageContext.Provider} value=${ctx}>
        <${Screen} params=${page.params} query=${page.query} />
      </${PageContext.Provider}>
    </div>`;
  }
}

const ANIM = {
  push: ['anim-push-in', 'anim-push-out is-dimmed', 'in'],
  pop: ['anim-pop-in is-dimmed', 'anim-pop-out is-top', 'out'],
  cover: ['anim-cover-in is-top', '', 'in'],
  uncover: ['', 'anim-cover-out is-top', 'out'],
  tab: ['anim-fade-in', null, 'in'],
  // reduced motion: the new page fades in over the old one, which stays until covered
  fade: ['anim-xfade-in', '', 'in'],
};

export function Outlet() {
  const route = useRoute();
  const [st, setSt] = useState(() => ({
    pages: [toPage(route)],
    active: route.path,
    leaving: null,
    anim: null,
  }));
  const pending = useRef(null);
  const vtDone = useRef(null);

  // React to route changes.
  useEffect(() => {
    // View Transitions (1.22; default on the iPhone since 1.23, off with ?vt=0): the browser
    // snapshots the old page, we commit without our own classes, and CSS animates the snapshots
    // (base.css). Not on the Mac and not with reduced motion: the outlet does those.
    const dir = route.direction;
    if (vtWanted() && (dir === 'push' || dir === 'pop') && !isWide() && !reducedMotion()) {
      const root = document.documentElement;
      root.dataset.vt = dir;
      try {
        const t = document.startViewTransition(() => new Promise((res) => {
          vtDone.current = res;
          setSt((s) => advance(s, 'vt'));
          setTimeout(res, 300);          // never hold the page if the commit is skipped
        }));
        t.finished.finally(() => { if (root.dataset.vt === dir) delete root.dataset.vt; });
        return;
      } catch { delete root.dataset.vt; }
    }
    setSt((s) => advance(s));
  }, [route]);

  function advance(s, force) {
    const key = route.path;
    let pages = s.pages.filter((p) => p.path !== key);
    const existing = s.pages.find((p) => p.path === key);
    const page = existing ? { ...existing, ...toPage(route) } : toPage(route);
    pages.push(page);
    if (key === s.active) return { ...s, pages: s.pages.map((p) => (p.path === key ? page : p)) };
    // `dir` is what happened (push, pop, …) and decides eviction and scroll restore; `type` is
    // only how it looks. They differ under View Transitions, on the Mac and with reduced motion
    // (1.23: a VT pop kept the popped page, and a later push restored its old scroll and state).
    const dir = route.direction || 'none';
    let type = dir;
    if (force === 'vt') type = 'none';
    if (reducedMotion() && type !== 'none') type = 'fade';
    // Mac: no sliding pages; pushed screens cross-fade like the sidebar destinations.
    if (isWide() && (type === 'push' || type === 'pop')) type = 'tab';
    if (type === 'tab' && !ANIM.tab) type = 'none';
    // Drop a page that was popped while we are leaving it.
    const popped = dir === 'pop' || dir === 'uncover' || (dir === 'none' && isPopLike(s.active, key));
    pending.current = { type, dir, from: s.active, to: key, existed: !!existing, popped };
    while (pages.length > MAX_PAGES) {
      const i = pages.findIndex((p) => p.path !== key && p.path !== s.active);
      if (i < 0) break;
      pages.splice(i, 1);
    }
    return { pages, active: key, leaving: ANIM[type] && ANIM[type][1] !== null ? s.active : null, anim: type };
  }

  // Before paint: scroll the entering page into place, pin the leaving page where it was.
  useLayoutEffect(() => {
    const t = pending.current;
    if (!t) return;
    pending.current = null;
    const vt = vtDone.current;
    vtDone.current = null;
    const fromScroll = scrollMemory.get(t.from) || 0;
    const restore = t.dir !== 'push' && t.dir !== 'cover' && t.existed;
    const toScroll = restore ? scrollMemory.get(t.to) || 0 : 0;
    setScrollY(toScroll);
    const fromEl = els.get(t.from);
    if (fromEl && st.leaving) fromEl.style.setProperty('--freeze-top', `${scrollY() - fromScroll}px`);
    const toEl = els.get(t.to);
    const done = () => {
      setSt((s) => ({
        ...s,
        leaving: null,
        anim: null,
        pages: t.popped ? s.pages.filter((p) => p.path !== t.from || p.path === s.active) : s.pages,
      }));
      if (fromEl) fromEl.style.removeProperty('--freeze-top');
    };
    vt?.();
    const spec = ANIM[t.type];
    if (!spec) { done(); return; }
    const watch = spec[2] === 'in' ? toEl : fromEl;
    let finished = false;
    const finish = () => { if (!finished) { finished = true; done(); } };
    watch?.addEventListener('animationend', function onEnd(e) {
      if (e.target !== watch) return;
      watch.removeEventListener('animationend', onEnd);
      finish();
    });
    setTimeout(finish, 700);
  }, [st.active]);

  return html`<div class="outlet">
    ${st.pages.map((p) => {
      const isActive = p.path === st.active;
      const isLeaving = p.path === st.leaving;
      const spec = ANIM[st.anim];
      let cls = '';
      if (isActive && spec) cls = spec[0];
      if (isLeaving && spec) cls = 'is-frozen ' + (spec[1] || '');
      return html`<${PageView} key=${p.path} page=${p} full=${p.full} active=${isActive}
        hidden=${!isActive && !isLeaving} cls=${cls} />`;
    })}
  </div>`;
}

/** View Transitions wherever the browser has them (1.23), unless turned off with ?vt=0
 *  (remembered; ?vt=1 turns them back on). */
function vtWanted() {
  if (typeof document.startViewTransition !== 'function') return false;
  try {
    const q = new URLSearchParams(location.search).get('vt');
    if (q != null) localStorage.setItem('cents.vt', q === '0' ? '0' : '1');
    return localStorage.getItem('cents.vt') !== '0';
  } catch { return true; }
}

function toPage(route) {
  return { path: route.path, full: route.full, route: route.route, params: route.params, query: route.query };
}

// A silent pop (after the edge-swipe gesture) arrives as 'none'; still evict the popped page.
function isPopLike(from, to) {
  return from.startsWith(to + '/');
}
