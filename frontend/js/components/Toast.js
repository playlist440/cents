// Glass capsule toast with an optional undo action. One at a time; a new one replaces it.
//
//   toast({ text: '12 betalingen naar Boodschappen', action: { label: 'Herstel', onClick: undo } })
//   toast({ text: 'Gekopieerd', icon: 'check' })

import { html, useEffect, useRef, useState } from '../vendor/preact-htm.js';
import { Icon } from '../icons.js';

let push = () => {};

export function toast(spec) {
  push({ ...(typeof spec === 'string' ? { text: spec } : spec), key: Date.now() + Math.random() });
}

export function ToastHost() {
  const [t, setT] = useState(null);
  const [leaving, setLeaving] = useState(false);
  const timer = useRef(null);
  push = (spec) => { setLeaving(false); setT(spec); };

  // Undo toasts for more than one payment stay ≥ 10 s; any toast pauses while hovered or
  // focused and resumes (with at least 3 s) when the pointer or focus leaves.
  const lengthOf = (x) => x.duration ?? (x.action ? (/\b([2-9]|\d{2,}) betalingen\b/.test(x.text) ? 10000 : 6000) : 2600);
  const start = (ms) => { clearTimeout(timer.current); timer.current = setTimeout(() => dismiss(), ms); };
  useEffect(() => {
    if (!t) return;
    start(lengthOf(t));
    return () => clearTimeout(timer.current);
  }, [t]);
  const pause = () => clearTimeout(timer.current);
  const resume = () => { if (t && !t.done) start(Math.max(3000, Math.round(lengthOf(t) / 2))); };

  const dismiss = () => {
    setLeaving(true);
    setTimeout(() => { setT(null); setLeaving(false); }, 230);
  };

  // After "Herstel" the toast says so for a moment before it goes (1.22).
  // An undo that returns false came too late (already saved): say so instead of "Hersteld".
  const act = () => {
    const ok = t.action.onClick() !== false;
    clearTimeout(timer.current);
    setT({ ...t, action: null, emoji: null, icon: ok ? 'undo' : 'warning', text: ok ? 'Hersteld' : 'Al verwerkt', done: true });
    timer.current = setTimeout(dismiss, 900);
  };

  // iPhone: swipe the toast down to send it away (40 px, or a quick flick).
  const drag = useRef(null);
  const onDown = (e) => {
    if (e.pointerType !== 'touch' || e.target.closest('button')) return;
    drag.current = { y: e.clientY, t: performance.now(), dy: 0, el: e.currentTarget };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.classList.add('is-dragging');
    pause();
  };
  const onMove = (e) => {
    const d = drag.current;
    if (!d) return;
    const dy = e.clientY - d.y;
    d.dy = dy > 0 ? dy : -Math.sqrt(-dy) * 2;          // rubber band upwards
    d.el.style.transform = `translateY(${d.dy}px)`;
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    d.el.classList.remove('is-dragging');
    const v = d.dy / Math.max(1, performance.now() - d.t);
    if (d.dy > 40 || v > 0.5) { d.el.style.transform = ''; dismiss(); return; }
    d.el.classList.add('is-settling');
    d.el.style.transform = '';
    setTimeout(() => d.el.classList.remove('is-settling'), 500);
    resume();
  };

  return html`<div class="toast-host" role="status" aria-live="polite">
    ${t && html`<div key=${t.key} class=${'toast' + (leaving ? ' is-leaving' : '') + (t.done ? ' is-done' : '')}
        onPointerEnter=${pause} onPointerLeave=${() => { if (!drag.current) resume(); }} onFocusIn=${pause} onFocusOut=${resume}
        onPointerDown=${onDown} onPointerMove=${onMove} onPointerUp=${onUp} onPointerCancel=${onUp}>
      ${t.emoji ? html`<span class="toast-emoji" aria-hidden="true">${t.emoji}</span>`
        : t.icon !== null && html`<span class="toast-icon"><${Icon} name=${t.icon || 'check'} size=${18} stroke=${2.4} /></span>`}
      <span class="toast-text">${t.text}</span>
      ${t.action && html`<button class="toast-action" onClick=${act}>${t.action.label}</button>`}
    </div>`}
  </div>`;
}
