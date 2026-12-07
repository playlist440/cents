// The tab bar next to Safari's own bar (1.21). In a Safari tab on the iPhone, Safari folds its
// bottom bar into a small address pill when you scroll down and unfolds it when you scroll up or
// reach the end. Our floating capsule follows the same trigger (scroll direction, not resize:
// resize only arrives after Safari's animation) and slides away while Safari's bar is folded, so
// the two never overlap. As an app on the home screen nothing moves.
//
//   installChrome()   once, from main.js

import { isScrollLocked } from '../scroll.js';

const DY = 8;      // px of movement before it counts as a direction
const TOP = 40;    // near the top the bar always shows

export function installChrome() {
  const root = document.documentElement;
  trackScrolled(root);
  if (root.dataset.standalone !== 'false' || root.dataset.ios !== 'true') return;
  let last = window.scrollY;
  let ticking = false;
  const set = (min) => root.classList.toggle('is-chrome-min', min);
  const update = () => {
    ticking = false;
    if (isScrollLocked() || window.innerWidth >= 1000) return;
    const y = window.scrollY;
    const dy = y - last;
    const atEnd = window.innerHeight + y >= document.documentElement.scrollHeight - 2;
    if (y < TOP || atEnd) { set(false); last = y; return; }
    if (dy > DY) { set(true); last = y; }
    else if (dy < -DY) { set(false); last = y; }
  };
  window.addEventListener('scroll', () => {
    if (!ticking) { ticking = true; requestAnimationFrame(update); }
  }, { passive: true });
}

/** A new screen starts with the bar in view (TabBar calls this on every route). */
export function showChrome() {
  document.documentElement.classList.remove('is-chrome-min');
}

/** html[data-scrolled] while the page is scrolled away from its top (1.23): the bar's edge only
 *  blurs then. At rest it stays a plain, clear area (glass.css; a live backdrop-filter at
 *  opacity 0 still hazes in WebKit, and counts against the blur budget). */
function trackScrolled(root) {
  let raf = 0;
  const set = () => {
    raf = 0;
    const on = window.scrollY > 0;
    if (on !== root.hasAttribute('data-scrolled')) root.toggleAttribute('data-scrolled', on);
  };
  window.addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(set); }, { passive: true });
  set();
}
