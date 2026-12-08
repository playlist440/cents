// Stocks-style line/area chart with scrubbing (vertical rule + dot). The parent shows the
// scrubbed value in its header via onScrub(index|null). Put a Segmented range control above it.
// `axis` adds value labels on the right and a few x labels; on pointer devices the crosshair
// carries a read-out (label + value). `markers` ([{ i, kind: 'buy'|'sell', text }]) put a small
// K / V dot on the line at point i, as investment apps mark buys and sells; the read-out lists them.
// `pan` (usePanZoom, charts/pan.js; points carry `t` in ms) makes the time axis draggable: x
// follows the window pan.t0…pan.t1, the value axis glides to the visible part, the gestures of
// pan.js replace the plain scrubbing (1.31).
//
//   html`<${LineChart} points=${series.map((r) => ({ label: monthLabel(r.month), short: 'nov', value: r.total_cents }))}
//          onScrub=${setI} label="Vermogen per maand" axis />`

import { html, useEffect, useRef, useState } from '../vendor/preact-htm.js';
import { useWidth, monotonePath, scrubHandlers, uid, Readout } from './util.js';
import { euros, axisMoney } from '../format.js';
import { canHover, reducedMotion } from '../hooks.js';
import { drawIn, useFirstRender } from '../anim.js';

export function LineChart({ points, color = 'var(--tint)', height = 200, area = true, onScrub, scrub = null, label = 'Lijndiagram', valueFormat = euros, baseline = 'min', axis = false, readout, compare = null, compareLabel = '', markers = [], step = false, pan = null }) {
  // step: a balance moves per booking, not gradually — draw it as a staircase (bank accounts)
  const [ref, w] = useWidth();
  const gid = useRef(uid('lg')).current;
  const first = useFirstRender();
  const [hover, setHover] = useState(false);
  const svg = useRef(null);
  const smooth = useRef(null);
  const [, tick] = useState(0);
  const cmp = compare && compare.length === points.length ? compare : null;
  // the indices inside the window (all of them without pan) and one neighbour on each side
  const win = pan && points.length > 1;
  let vis = points.map((_, i) => i);
  let iLo = 0, iHi = points.length - 1;
  if (win) {
    vis = vis.filter((i) => points[i].t >= pan.t0 && points[i].t <= pan.t1);
    const a = points.findIndex((p) => p.t >= pan.t0), b = points.findLastIndex((p) => p.t <= pan.t1);
    iLo = Math.max(0, (a < 0 ? points.length : a) - 1);
    iHi = Math.min(points.length - 1, (b < 0 ? -1 : b) + 1);
    if (!vis.length) vis = [iLo, iHi];
  }
  const vals = vis.map((i) => points[i].value);
  const cvals = cmp ? vis.map((i) => cmp[i]) : [];
  let lo = Math.min(...vals, ...cvals);
  let hi = Math.max(...vals, ...cvals);
  // the value axis glides to the visible part (rAF, one step per frame)
  const target = [lo, hi];
  if (win && (!smooth.current || reducedMotion())) smooth.current = target;
  useEffect(() => {
    if (!win) return undefined;
    const cur = smooth.current;
    const eps = Math.max(1, (target[1] - target[0]) * 0.002);
    if (Math.abs(cur[0] - target[0]) < eps && Math.abs(cur[1] - target[1]) < eps) {
      if (cur[0] !== target[0] || cur[1] !== target[1]) { smooth.current = target; tick((n) => n + 1); }
      return undefined;
    }
    const id = requestAnimationFrame(() => {
      smooth.current = [cur[0] + (target[0] - cur[0]) * 0.25, cur[1] + (target[1] - cur[1]) * 0.25];
      tick((n) => n + 1);
    });
    return () => cancelAnimationFrame(id);
  });
  useEffect(() => (win && svg.current ? pan.bind(svg.current) : undefined), [win, pan]);
  if (!points.length) return html`<div class="chart" ref=${ref} style=${{ height: height + 'px' }}></div>`;
  if (win) [lo, hi] = smooth.current;
  if (baseline === 'zero') lo = Math.min(0, lo);
  if (hi === lo) { hi += 100; lo -= 100; }
  const pad = (hi - lo) * 0.12;
  lo -= baseline === 'zero' ? 0 : pad;
  hi += pad;
  const padR = axis ? 52 : 0;
  const padT = 10;
  const padB = axis ? 26 : 10;
  const plotW = Math.max(40, w - padR);
  const x = win
    ? (i) => 2 + ((points[i].t - pan.t0) / (pan.t1 - pan.t0)) * (plotW - 4)
    : (i) => (points.length === 1 ? plotW / 2 : 2 + (i / (points.length - 1)) * (plotW - 4));
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (height - padT - padB);
  const pts = points.map((p, i) => [x(i), y(p.value)]);
  const drawn = pts.slice(iLo, iHi + 1);
  const d = step ? 'M' + drawn.map(([px, py], i) => (i ? `H${px}V${py}` : `${px},${py}`)).join('') : monotonePath(drawn);
  const dCmp = cmp ? monotonePath(cmp.slice(iLo, iHi + 1).map((v, i) => [x(iLo + i), y(v)])) : null;
  const bottom = height - padB;
  const fill = `${d}L${drawn.at(-1)[0]},${bottom}L${drawn[0][0]},${bottom}Z`;
  const inside = (i) => pts[i] && pts[i][0] >= -1 && pts[i][0] <= plotW + 1;
  const indexAt = win
    ? (px) => {
      const t = pan.t0 + ((px - 2) / (plotW - 4)) * (pan.t1 - pan.t0);
      return vis.reduce((best, i) => (Math.abs(points[i].t - t) < Math.abs(points[best].t - t) ? i : best), vis[0]);
    }
    : (px) => Math.max(0, Math.min(points.length - 1, Math.round(((px - 2) / (plotW - 4)) * (points.length - 1))));
  const handlers = win ? {} : scrubHandlers({ indexAt, onChange: (i) => onScrub?.(i) });
  if (win) pan.geom = { plotW, indexAt, onScrub: (i) => onScrub?.(i) };
  const onKey = (e) => {
    if (win) { pan.key(e); return; }
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const cur = scrub ?? points.length - 1;
    onScrub?.(Math.max(0, Math.min(points.length - 1, cur + (e.key === 'ArrowRight' ? 1 : -1))));
  };
  const lineRef = (el) => first.current && drawIn(el, [{ strokeDasharray: '1', strokeDashoffset: 1 }, { strokeDasharray: '1', strokeDashoffset: 0 }], { duration: 800 });
  const areaRef = (el) => first.current && drawIn(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 800 });

  // Axis: three "nice" levels inside the visible range, x labels at the ends and in between.
  let yTicks = [];
  if (axis) {
    const raw = Math.max(100, (hi - lo) / 4);
    const pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((x) => x >= raw);
    const startT = Math.ceil(lo / step) * step;
    for (let t = startT; t <= hi && yTicks.length < 5; t += step) yTicks.push(t);
  }
  const xEvery = Math.max(1, Math.ceil(vis.length / Math.max(2, Math.floor(plotW / 90))));
  // with pan the labels hang on fixed moments (the first point in each time bucket), so they
  // slide along and keep an even spacing where days and weeks meet
  const bucket = win ? (pan.t1 - pan.t0) / Math.max(2, Math.floor(plotW / 90)) : 1;
  const xLabel = (i) => (win ? inside(i) && (i === 0 || Math.floor(points[i].t / bucket) !== Math.floor(points[i - 1].t / bucket))
    : (i % xEvery === 0 || i === points.length - 1) && (i === points.length - 1 || points.length - 1 - i >= xEvery / 2));
  const showRo = (readout ?? canHover()) && hover && scrub != null && pts[scrub];
  const clip = gid + 'c';

  return html`<div class="chart linechart" ref=${ref} onPointerEnter=${(e) => e.pointerType === 'mouse' && setHover(true)} onPointerLeave=${() => setHover(false)}>
    <svg width=${w} height=${height} role="img" aria-label=${label} tabindex="0" onKeyDown=${onKey} ref=${svg}
      onFocus=${() => setHover(true)} onBlur=${() => { setHover(false); onScrub?.(null); }}
      style=${{ touchAction: 'pan-y' }} ...${handlers}>
      <defs><linearGradient id=${gid} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color=${color} stop-opacity="0.22" /><stop offset="1" stop-color=${color} stop-opacity="0" />
      </linearGradient><clipPath id=${clip}><rect x="0" y="0" width=${plotW} height=${height} /></clipPath></defs>
      ${axis && yTicks.map((t) => html`<g>
        <line x1="0" x2=${plotW} y1=${y(t)} y2=${y(t)} class="axis-grid" />
        <text x=${plotW + 8} y=${y(t) + 4} class="axis-label">${axisMoney(t, Math.max(...yTicks.map(Math.abs)))}</text>
      </g>`)}
      ${axis && html`<line x1="0" x2=${plotW} y1=${bottom + 0.5} y2=${bottom + 0.5} class="axis-base" />`}
      ${axis && points.map((p, i) => xLabel(i) && html`<text
        x=${Math.max(12, Math.min(plotW - 12, pts[i][0]))} y=${height - 7} text-anchor="middle" class=${'axis-label is-x' + (scrub === i ? ' is-active' : '')}>${p.short || p.label}</text>`)}
      <g clip-path=${win ? `url(#${clip})` : null}>
      ${area && html`<path d=${fill} fill=${`url(#${gid})`} ref=${areaRef} />`}
      ${dCmp && html`<path d=${dCmp} class="chart-line-thin is-compare" />`}
      <path d=${d} class="chart-line" pathLength="1" style=${{ stroke: color }} ref=${lineRef} />
      ${markers.filter((m) => pts[m.i] && inside(m.i)).map((m) => html`<g class=${'chart-marker is-' + m.kind} key=${'m' + m.i + m.kind} aria-hidden="true">
        <circle cx=${pts[m.i][0]} cy=${pts[m.i][1]} r="7" />
        <text x=${pts[m.i][0]} y=${pts[m.i][1] + 3} text-anchor="middle">${m.kind === 'sell' ? 'V' : 'K'}</text>
      </g>`)}
      </g>
      ${scrub != null && pts[scrub] && html`<g>
        <line x1=${pts[scrub][0]} x2=${pts[scrub][0]} y1=${axis ? padT : 0} y2=${bottom} class="scrub-rule" />
        <circle cx=${pts[scrub][0]} cy=${pts[scrub][1]} r="5" class="scrub-dot" style=${{ fill: color }} />
      </g>`}
      ${scrub == null && inside(points.length - 1) && html`<circle cx=${pts.at(-1)[0]} cy=${pts.at(-1)[1]} r="4" class="end-dot" style=${{ fill: color }} />`}
    </svg>
    ${showRo && html`<${Readout} x=${pts[scrub][0]} width=${plotW} top=${Math.max(0, pts[scrub][1] - 64)}>
      <div class="ro-title">${points[scrub].label}</div>
      <div class="ro-row"><b class="num">${valueFormat(points[scrub].value)}</b></div>
      ${cmp && html`<div class="ro-row ro-sub">${compareLabel} <span class="num">${valueFormat(cmp[scrub])}</span></div>`}
      ${markers.filter((m) => m.i === scrub).map((m) => html`<div class=${'ro-row ro-sub ro-marker is-' + m.kind}>${m.text}</div>`)}
    </${Readout}>`}
    <table class="vh"><caption>${label}</caption><tbody>
      ${points.map((p) => html`<tr><th scope="row">${p.label}</th><td>${valueFormat(p.value)}</td></tr>`)}
    </tbody></table>
  </div>`;
}
