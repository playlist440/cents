// Money with tabular numerals. `animate` counts up/down from the previous value (hero numbers
// and ring centres only; lists never animate).
//
//   html`<${Amount} cents=${-4120} />`                       → € 41,20
//   html`<${Amount} cents=${64000} whole animate signed />`  → +€ 640 (counting)

import { html, useEffect, useRef, useState } from '../vendor/preact-htm.js';
import { money } from '../format.js';
import { canAnimate } from '../anim.js';

// A critically damped spring (response .5, as --spring-smooth): 1 - (1 + ωt)·e^(-ωt), ω = 2π/0.5.
// t is in seconds; the curve is normalised so it lands exactly on 1 at the end.
const W = (2 * Math.PI) / 0.5;
const springAt = (sec) => 1 - (1 + W * sec) * Math.exp(-W * sec);

/** Small differences tick quickly, large ones count a little longer (350–700 ms). */
const durationFor = (delta) => Math.round(Math.min(700, Math.max(350, 250 + 120 * Math.log10(Math.abs(delta) / 100 + 1))));

/** Animated number: returns the value to display this frame. */
export function useCountUp(target, { duration: fixed = null, from = null, enabled = true } = {}) {
  // Base state is the target: only count when frames are really being drawn.
  const initial = enabled && canAnimate() ? (from ?? target) : target;
  const [value, setValue] = useState(initial);
  const shown = useRef(initial);
  useEffect(() => {
    if (target == null) return;
    const start = shown.current ?? 0;
    if (!enabled || !canAnimate() || start === target) { shown.current = target; setValue(target); return; }
    let raf;
    const t0 = performance.now();
    const duration = fixed ?? durationFor(target - start);
    const end = springAt(duration / 1000);
    const step = (now) => {
      const p = Math.min(1, (now - t0) / duration);
      const v = p >= 1 ? target : Math.round(start + (target - start) * (springAt(p * duration / 1000) / end));
      shown.current = v;
      setValue(v);
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    // Frames throttled (background tab, busy thread): land on the target anyway.
    const settle = setTimeout(() => { cancelAnimationFrame(raf); shown.current = target; setValue(target); }, duration + 150);
    return () => { cancelAnimationFrame(raf); clearTimeout(settle); };
  }, [target]);
  return value;
}

export function Amount({ cents, whole = false, signed = false, negative = false, animate = false, from = null, class: cls = '', income = false }) {
  const counted = useCountUp(cents, { from: animate ? from : cents, enabled: animate });
  const v = animate ? counted : cents;
  const pos = income || (signed && cents > 0);
  return html`<span class=${'amount num' + (pos ? ' is-income' : '') + (cls ? ' ' + cls : '')}
    aria-label=${animate ? money(cents, { whole, signed, negative }) : null}>${money(v, { whole, signed, negative })}</span>`;
}
