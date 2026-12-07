// Draw-in animations that can never leave a screen in a wrong state.
//
// Principle (DESIGN §4/§5 review fix): the element's *base style is the end state*; the
// animation only runs *from* a start state. When animations are throttled (background tab,
// busy main thread, screenshots) or reduced, the final state is still correct:
//   - reduced motion or a hidden document: no animation at all;
//   - otherwise a Web Animation with fill "backwards" plus a timer that finishes it shortly
//     after its planned end, even when frames are not being produced.
//
//   drawIn(el, [{ transform: 'scaleX(0)' }, {}], { duration: 800, delay: 40 })
//   html`<span ref=${useDrawIn([{ opacity: 0 }, {}])} />`       // once per mount

import { useRef, useEffect, useLayoutEffect } from './vendor/preact-htm.js';
import { reducedMotion } from './hooks.js';

export const EASE_OUT = 'cubic-bezier(.22, 1, .36, 1)';
export const EASE_IN = 'cubic-bezier(.4, 0, 1, 1)';
export const SPRING = 'cubic-bezier(.34, 1.3, .64, 1)';

/* The spring tokens of tokens.css (1.22), for Web Animations: { easing, duration }. Read once
   from the stylesheet so CSS and JS never drift apart; a browser without linear() gets the
   @supports fallbacks from the same place. */
const FALLBACK = { smooth: 560, snappy: 480, 'bouncy-ios': 600, sheet: 520, quick: 320 };
let springs = null;
export function spring(name) {
  if (!springs) {
    springs = {};
    const cs = typeof document !== 'undefined' ? getComputedStyle(document.documentElement) : null;
    for (const [k, ms] of Object.entries(FALLBACK)) {
      const easing = cs?.getPropertyValue('--spring-' + k).trim() || EASE_OUT;
      const d = parseFloat(cs?.getPropertyValue(k === 'sheet' ? '--d-sheet-spring' : '--d-' + (k === 'bouncy-ios' ? 'bouncy' : k)) || '') || ms;
      springs[k] = { easing: CSS.supports?.('transition-timing-function', easing) ? easing : EASE_OUT, duration: d };
    }
  }
  return springs[name] || springs.smooth;
}

export function canAnimate() {
  return typeof document !== 'undefined' && document.visibilityState === 'visible' && !reducedMotion();
}

/** Animate `el` from the first keyframe to its own (final) style. Returns the Animation or null. */
export function drawIn(el, keyframes, { duration = 800, delay = 0, easing = EASE_OUT } = {}) {
  if (!el || typeof el.animate !== 'function' || !canAnimate()) return null;
  let a;
  try {
    a = el.animate(keyframes, { duration, delay, easing, fill: 'backwards' });
  } catch {
    return null;
  }
  const settle = () => { try { if (a.playState !== 'finished') a.finish(); } catch { /* detached */ } };
  const t = setTimeout(settle, delay + duration + 250);
  const onHide = () => { if (document.visibilityState !== 'visible') settle(); };
  document.addEventListener('visibilitychange', onHide);
  a.addEventListener?.('finish', () => { clearTimeout(t); document.removeEventListener('visibilitychange', onHide); });
  a.addEventListener?.('cancel', () => { clearTimeout(t); document.removeEventListener('visibilitychange', onHide); });
  return a;
}

/** Ref callback that runs drawIn once for the lifetime of the component. */
export function useDrawIn(keyframes, opts) {
  const done = useRef(false);
  const cb = useRef(null);
  if (!cb.current) {
    cb.current = (el) => {
      if (!el || done.current) return;
      done.current = true;
      drawIn(el, keyframes, opts);
    };
  }
  return cb.current;
}

/**
 * For lists of animated parts: `const first = useFirstRender();` then
 * `ref=${(el) => first.current && drawIn(el, …)}` animates only on the first commit.
 */
export function useFirstRender() {
  const first = useRef(true);
  useEffect(() => { first.current = false; });
  return first;
}

/** Reduced motion's only path for Web Animation helpers: a short fade in. */
export function fadeOnly(el, ms = 160) {
  if (!el || typeof el.animate !== 'function' || document.visibilityState !== 'visible') return null;
  try { return el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ms, easing: 'linear', fill: 'backwards' }); } catch { return null; }
}

/** The liquid "stretch" of a thumb or lens that just moved (segmented, tab bar). Uses the
 *  individual `scale` property, so it never fights the transform that places the element. */
export function stretch(el, dir = 1) {
  if (!el || typeof el.animate !== 'function' || !canAnimate()) return;
  const s = spring('snappy');
  try {
    el.animate([{ scale: '1 1' }, { scale: `${dir ? 1.16 : 1.08} .92`, offset: .35 }, { scale: '1 1' }],
      { duration: 420, easing: s.easing });
  } catch { /* individual transforms unsupported: no stretch */ }
}

/**
 * List motion for rows a user action moves (FLIP). Each row carries `data-flip=${id}`.
 * Rows animate only right after `listAction()` (delete, undo, a bakje that moves a row out
 * of a filtered list, a potje added): filtering, searching and loading never animate.
 *
 *   listAction();               // in the handler, before the state change
 *   useListMotion(listRef);     // in the component that renders the rows
 */
let liveUntil = 0;
export function listAction() { liveUntil = performance.now() + 1500; }

export function useListMotion(ref) {
  const before = useRef(null);
  // snapshot during render: the DOM still shows the previous commit
  const live = performance.now() < liveUntil;
  if (ref.current && live) {
    const map = new Map();
    for (const el of ref.current.querySelectorAll('[data-flip]')) {
      const r = el.getBoundingClientRect();
      map.set(el.dataset.flip, { top: r.top, el, h: r.height, left: r.left, w: r.width });
    }
    before.current = map;
  } else before.current = null;
  useLayoutEffect(() => {
    const prev = before.current;
    before.current = null;
    const root = ref.current;
    if (!prev || !root) return;
    if (!canAnimate()) return;
    const rows = [...root.querySelectorAll('[data-flip]')];
    if (rows.length > 120) return;
    const seen = new Set();
    const sm = spring('smooth');
    let moved = 0;
    for (const el of rows) {
      const k = el.dataset.flip;
      seen.add(k);
      const was = prev.get(k);
      const r = el.getBoundingClientRect();
      const dx = was ? was.left - r.left : 0;
      const dy = was ? was.top - r.top : 0;
      if (!was) {
        el.animate([{ opacity: 0, transform: 'translateY(-6px)' }, { opacity: 1, transform: 'none' }],
          { duration: 220, easing: EASE_OUT, fill: 'backwards' });
      } else if ((Math.abs(dy) > 1 || Math.abs(dx) > 1) && ++moved <= 40) {
        el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: sm.duration, easing: sm.easing });
      }
    }
    // removed rows: a ghost on the old spot that folds away
    for (const [k, was] of prev) {
      if (seen.has(k) || !was.el) continue;
      const ghost = was.el.cloneNode(true);
      ghost.removeAttribute('data-flip');
      ghost.setAttribute('aria-hidden', 'true');
      Object.assign(ghost.style, {
        position: 'fixed', top: `${was.top}px`, left: `${was.left}px`, width: `${was.w}px`, height: `${was.h}px`,
        margin: '0', pointerEvents: 'none', zIndex: '5', transformOrigin: 'top', background: 'var(--bg-grouped-2, var(--bg))',
      });
      document.body.appendChild(ghost);
      const a = ghost.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scaleY(.6)' }],
        { duration: 220, easing: EASE_IN, fill: 'forwards' });
      const rm = () => ghost.remove();
      a.addEventListener('finish', rm);
      setTimeout(rm, 400);
    }
  });
}
