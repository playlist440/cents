// Draggable time axis for the line charts (1.31): a window { t0, t1 } (ms) over a series that
// runs from `min` to `max` (the first and last point). The parent owns it (period chips and the
// "Nu" button drive it), LineChart binds the gestures to its svg.
//   iPhone: swipe pans (inertia, rubber band at both ends), long-press (300 ms) then slide reads
//           the value, two fingers pinch-zoom. The page still scrolls vertically: the direction
//           locks after 8 px and the svg keeps touch-action: pan-y.
//   Mac:    drag pans, hover reads, trackpad pinch (ctrl/⌘ + wheel, Safari gestures) zooms,
//           horizontal scroll pans.
//   Keys:   ← → pan, + − zoom.
// Motion runs on rAF with a spring whose settle time is the --d-smooth token (1.22); with
// prefers-reduced-motion there is no inertia and every move jumps.
//
//   const pan = usePanZoom({ min, max, minSpan: 14 * DAY, span: 366 * DAY });
//   pan.t0, pan.t1, pan.jump(92 * DAY), pan.toNow(), pan.atEnd()

import { useEffect, useRef, useState } from '../vendor/preact-htm.js';
import { reducedMotion } from '../hooks.js';
import { spring } from '../anim.js';

export const DAY = 864e5;
/** ISO date (yyyy-mm-dd) to ms, noon UTC so a day never slips. */
export const tOf = (iso) => Date.parse(iso + 'T12:00:00Z');
/** Month (yyyy-mm) to ms of its last day: the series of month ends. */
export const tOfMonth = (m) => Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0, 12);

const MONTHS = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
/** The visible period in words: "12 okt – 8 nov 2026", "mrt – sep 2026", "nov 2025 – mrt 2026". */
export function periodLabel(t0, t1) {
  const a = new Date(t0), b = new Date(t1);
  const [ya, yb] = [a.getUTCFullYear(), b.getUTCFullYear()];
  const [ma, mb] = [MONTHS[a.getUTCMonth()], MONTHS[b.getUTCMonth()]];
  if (t1 - t0 < 62 * DAY) {
    const da = `${a.getUTCDate()} ${ma}`, db = `${b.getUTCDate()} ${mb} ${yb}`;
    return ya === yb ? `${da} – ${db}` : `${da} ${ya} – ${db}`;
  }
  if (ya === yb) return ma === mb ? `${mb} ${yb}` : `${ma} – ${mb} ${yb}`;
  return `${ma} ${ya} – ${mb} ${yb}`;
}

export function usePanZoom({ min, max, minSpan = 14 * DAY, span = 366 * DAY }) {
  const [, force] = useState(0);
  const ref = useRef(null);
  if (!ref.current) ref.current = createPan(() => force((n) => (n + 1) % 1e9));
  const p = ref.current;
  p.bounds(min, max, minSpan, span);
  useEffect(() => () => p.stop(), []);
  return p;
}

function createPan(render) {
  const s = { t0: 0, t1: 1, min: 0, max: 1, minSpan: DAY, ready: false, raf: 0, geom: null };
  const width = () => s.t1 - s.t0;
  const full = () => Math.max(1, s.max - s.min);
  const fitSpan = (w) => Math.min(full(), Math.max(Math.min(s.minSpan, full()), w));
  const fitT0 = (t0, w) => Math.max(s.min, Math.min(s.max - w, t0));
  const set = (t0, t1) => { s.t0 = t0; s.t1 = t1; render(); };
  const stop = () => { if (s.raf) cancelAnimationFrame(s.raf); s.raf = 0; };
  // critically damped spring that settles in about --d-smooth
  const k = () => { const w = 6.6 / ((spring('smooth').duration || 560) / 1000); return [w * w, 2 * w]; };
  const loop = (step) => {
    stop();
    let last = performance.now();
    const frame = (now) => {
      const dt = Math.min(0.032, Math.max(0.001, (now - last) / 1000));
      last = now;
      const more = step(dt) !== false;
      render();
      s.raf = more ? requestAnimationFrame(frame) : 0;
    };
    s.raf = requestAnimationFrame(frame);
  };

  function animateTo(a0, a1) {
    if (reducedMotion()) { stop(); set(a0, a1); return; }
    const [K, C] = k();
    let v0 = 0, v1 = 0;
    loop((dt) => {
      v0 += (-K * (s.t0 - a0) - C * v0) * dt; v1 += (-K * (s.t1 - a1) - C * v1) * dt;
      s.t0 += v0 * dt; s.t1 += v1 * dt;
      const eps = (a1 - a0) * 0.0005;
      if (Math.abs(s.t0 - a0) < eps && Math.abs(s.t1 - a1) < eps && Math.abs(v0 * dt) < eps && Math.abs(v1 * dt) < eps) {
        s.t0 = a0; s.t1 = a1; return false;
      }
    });
  }
  // release: coast with iOS-like friction, a spring pulls it back inside the ends
  function fling(v) {
    const w = width();
    if (reducedMotion()) { stop(); const t = fitT0(s.t0, w); set(t, t + w); return; }
    const [K, C] = k();
    loop((dt) => {
      const out = s.t0 - fitT0(s.t0, w);
      if (out) v += (-K * out - C * v) * dt;
      else v *= Math.pow(0.998, dt * 1000);
      s.t0 += v * dt; s.t1 = s.t0 + w;
      const eps = w * 0.0004;
      if (Math.abs(v * dt) < eps && Math.abs(s.t0 - fitT0(s.t0, w)) < eps) {
        s.t0 = fitT0(s.t0, w); s.t1 = s.t0 + w; return false;
      }
    });
  }
  // past an end the window follows ever more slowly (rubber band)
  const rubber = (raw, w) => {
    const t = fitT0(raw, w), d = raw - t;
    if (!d || reducedMotion()) return t;
    const D = w * 0.2;
    return t + Math.sign(d) * (1 - 1 / ((Math.abs(d) * 0.55) / D + 1)) * D;
  };
  const zoomTo = (frac, w, animate) => {
    const W = fitSpan(w);
    const anchor = s.t0 + frac * width();
    const t0 = fitT0(anchor - frac * W, W);
    if (animate) animateTo(t0, t0 + W); else { stop(); set(t0, t0 + W); }
  };

  const api = {
    get t0() { return s.t0; },
    get t1() { return s.t1; },
    get min() { return s.min; },
    get max() { return s.max; },
    set geom(g) { s.geom = g; },
    stop,
    bounds(min, max, minSpan, span) {
      if (min == null || max == null) return;              // no data yet: start once it is there
      if (!(max > min)) max = min + DAY;
      const moved = s.min !== min || s.max !== max;
      s.min = min; s.max = max; s.minSpan = minSpan;
      if (!s.ready) { s.ready = true; const w = fitSpan(span); s.t1 = max; s.t0 = max - w; return; }
      if (moved && !s.raf) { const w = fitSpan(width()); const t0 = fitT0(s.t0, w); s.t0 = t0; s.t1 = t0 + w; }
    },
    atEnd: () => s.t1 >= s.max - width() * 0.01,
    /** the window is `span` wide and ends now (a period chip) */
    is: (span) => api.atEnd() && Math.abs(width() - fitSpan(span)) <= fitSpan(span) * 0.02,
    jump(span) { const w = fitSpan(span); animateTo(s.max - w, s.max); },
    toNow() { const w = width(); animateTo(s.max - w, s.max); },
    key(e) {
      const w = width();
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const t0 = fitT0(s.t0 + (e.key === 'ArrowRight' ? 0.2 : -0.2) * w, w);
        animateTo(t0, t0 + w);
      } else if (e.key === '+' || e.key === '=' || e.key === '-' || e.key === '_') {
        zoomTo(api.atEnd() ? 1 : 0.5, w * (e.key === '+' || e.key === '=' ? 0.7 : 1 / 0.7), true);
      } else return false;
      e.preventDefault();
      return true;
    },
    bind(el) {
      const ptrs = new Map();
      let g = null;
      let timer = 0;
      const G = () => s.geom || { plotW: el.clientWidth, indexAt: () => null, onScrub: () => {} };
      const lx = (x) => x - el.getBoundingClientRect().left;
      const scrubAt = (x) => G().onScrub?.(G().indexAt(lx(x)));
      const clear = () => { clearTimeout(timer); timer = 0; };
      const pinch = () => {
        const [a, b] = [...ptrs.values()];
        const mid = lx((a.x + b.x) / 2) / G().plotW;
        g = { mode: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, w0: width(), mid, anchor: s.t0 + mid * width() };
      };
      const down = (e) => {
        stop();
        ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const touch = e.pointerType !== 'mouse';
        if (touch && ptrs.size === 2) { clear(); G().onScrub?.(null); pinch(); return; }
        if (!touch && e.button !== 0) return;
        g = { mode: 'wait', touch, id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, t0: s.t0, w: width(), samples: [[performance.now(), s.t0]] };
        if (!touch) { el.setPointerCapture?.(e.pointerId); return; }
        timer = setTimeout(() => { if (g?.mode === 'wait') { g.mode = 'scrub'; scrubAt(g.x); } }, 300);
      };
      const move = (e) => {
        if (ptrs.has(e.pointerId)) ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (g?.mode === 'pinch') {
          if (ptrs.size < 2) return;
          const [a, b] = [...ptrs.values()];
          const W = fitSpan(g.w0 * g.d0 / (Math.hypot(a.x - b.x, a.y - b.y) || 1));
          const t0 = fitT0(g.anchor - g.mid * W, W);
          set(t0, t0 + W);
          return;
        }
        if (!g) { if (e.pointerType === 'mouse') scrubAt(e.clientX); return; }
        if (e.pointerId !== g.id) return;
        g.x = e.clientX;
        const dx = e.clientX - g.x0, dy = e.clientY - g.y0;
        if (g.mode === 'wait') {
          if (g.touch && Math.abs(dy) > 8 && Math.abs(dy) >= Math.abs(dx)) { clear(); g = null; return; }  // the page scrolls
          if (Math.abs(dx) > (g.touch ? 8 : 3) && Math.abs(dx) > Math.abs(dy)) {
            clear(); g.mode = 'pan'; g.x0 = e.clientX; G().onScrub?.(null);
            el.setPointerCapture?.(e.pointerId);
          }
          return;
        }
        if (g.mode === 'scrub') { scrubAt(e.clientX); return; }
        if (g.mode === 'pan') {
          const t = rubber(g.t0 - ((e.clientX - g.x0) / G().plotW) * g.w, g.w);
          set(t, t + g.w);
          const now = performance.now();
          g.samples.push([now, s.t0]);
          while (g.samples.length > 2 && now - g.samples[0][0] > 100) g.samples.shift();
        }
      };
      const up = (e, cancel = false) => {
        ptrs.delete(e.pointerId);
        clear();
        if (g?.mode === 'pinch') { if (ptrs.size < 2) { g = null; const w = width(); animateTo(fitT0(s.t0, w), fitT0(s.t0, w) + w); } return; }
        if (!g || e.pointerId !== g.id) return;
        if (g.mode === 'pan') {
          const [a, b] = [g.samples[0], g.samples.at(-1)];
          const dt = b[0] - a[0];
          const fresh = performance.now() - b[0] < 80;
          fling(!cancel && fresh && dt > 0 ? ((b[1] - a[1]) / dt) * 1000 : 0);
        }
        if (g.mode === 'scrub' || cancel) G().onScrub?.(null);
        g = null;
        if (e.pointerType === 'mouse' && !cancel) scrubAt(e.clientX);
      };
      const leave = (e) => { if (e.pointerType === 'mouse' && !g) G().onScrub?.(null); };
      // once we pan, scrub or pinch the page must not scroll or zoom along
      const tmove = (e) => { if (e.touches.length > 1 || (g && g.mode !== 'wait')) e.preventDefault(); };
      const wheel = (e) => {
        const w = width(), W = G().plotW;
        if (e.ctrlKey || e.metaKey) {                      // trackpad pinch (Chrome, Firefox)
          e.preventDefault();
          zoomTo(Math.max(0, Math.min(1, lx(e.clientX) / W)), w * Math.exp(e.deltaY * 0.01), false);
        } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {  // horizontal scroll pans
          e.preventDefault();
          stop();
          const t0 = fitT0(s.t0 + (e.deltaX / W) * w, w);
          set(t0, t0 + w);
        }
      };
      let gs = null;                                       // Safari trackpad pinch
      const gstart = (e) => { e.preventDefault(); gs = { w: width(), frac: Math.max(0, Math.min(1, lx(e.clientX) / G().plotW)) }; };
      const gchange = (e) => { e.preventDefault(); if (gs && !ptrs.size && e.scale > 0) zoomTo(gs.frac, gs.w / e.scale, false); };
      const on = [['pointerdown', down], ['pointermove', move], ['pointerup', (e) => up(e)], ['pointercancel', (e) => up(e, true)],
        ['pointerleave', leave], ['touchmove', tmove, { passive: false }], ['wheel', wheel, { passive: false }],
        ['gesturestart', gstart], ['gesturechange', gchange]];
      for (const [n, f, o] of on) el.addEventListener(n, f, o);
      return () => { clear(); for (const [n, f, o] of on) el.removeEventListener(n, f, o); };
    },
  };
  return api;
}
