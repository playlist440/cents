// Meer (iPhone tab, DESIGN §3): Terugblik and Tags, Importeren, then Instellingen, and the
// version at the bottom. The (i) in its nav bar is the global Uitleg (glossary sheet).

import { html, useState } from '../vendor/preact-htm.js';
import { Screen, NavButton } from '../components/Screen.js';
import { List, ListRow } from '../components/List.js';
import { navigate, openSheet } from '../router.js';
import { Sheet } from '../components/Sheet.js';
import { Icon } from '../icons.js';
import { useStore } from '../store.js';
import { openImport } from '../shell/actions.js';
import { openUitleg } from './uitleg.js';

export function Meer() {
  const version = useStore((s) => s.session?.version);
  // the global (i): the glossary (Uitleg) as a sheet
  return html`<${Screen} title="Meer" class="meer" trailing=${html`<${NavButton} icon="info" label="Uitleg: wat betekenen de woorden?" onClick=${() => openUitleg()} />`}>
    <${HomeHint} />
    <${List}>
      <${ListRow} icon="clock" iconColor="teal" title="Terugblik" chevron onClick=${() => navigate('/terugblik')} />
      <${ListRow} icon="tag" iconColor="pink" title="Tags" chevron onClick=${() => navigate('/tags')} />
    </${List}>
    <${List}>
      <${ListRow} icon="import" iconColor="green" title="Importeren" chevron onClick=${() => openImport()} />
    </${List}>
    <${List}>
      <${ListRow} icon="instellingen" iconColor="gray" title="Instellingen" chevron onClick=${() => navigate('/instellingen')} />
      <${ListRow} icon="info" iconColor="blue" title="Uitleg" chevron onClick=${() => openUitleg()} />
    </${List}>
    ${version && html`<p class="meer-version">Cents ${version} · <a href="https://github.com/playlist440/cents" target="_blank" rel="noopener noreferrer">Broncode</a> · AGPL-3.0</p>`}
  </${Screen}>`;
}

// In a Safari tab on the iPhone: one quiet row, until dismissed. On the home screen Cents has no
// Safari bar under it and edge swipe works (DECISIONS 1.21: no banner, no toast).
const HINT_KEY = 'cents.hint.homescreen';

function HomeHint() {
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return false; } });
  const d = document.documentElement.dataset;
  if (hidden || d.ios !== 'true' || d.standalone !== 'false') return null;
  const hide = () => { try { localStorage.setItem(HINT_KEY, '1'); } catch { /* private mode */ } setHidden(true); };
  return html`<${List} class="meer-hint">
    <li class="row-li meer-hint-li">
      <button class="row has-lead is-two is-button" onClick=${() => openSheet(HomeHintSheet)}>
        <span class="row-lead"><span class="row-icon" style=${{ '--c': 'var(--tint)' }}><${Icon} name="share" size=${20} stroke=${1.9} /></span></span>
        <span class="row-main"><span class="row-title">Zet Cents op je beginscherm</span><span class="row-sub">Zonder Safari-balk, als een app</span></span>
      </button>
      <button type="button" class="meer-hint-x" onClick=${hide} aria-label="Verberg"><${Icon} name="xmark" size=${12} stroke=${2.6} /></button>
    </li>
  </${List}>`;
}

function HomeHintSheet() {
  return html`<${Sheet} title="Op je beginscherm">
    <ol class="meer-hint-steps sheet-pad">
      <li><span class="num">1</span><span>Tik in Safari op <${Icon} name="share" size=${17} stroke=${2} /> Deel (of op ⋯)</span></li>
      <li><span class="num">2</span><span>Kies Zet op beginscherm</span></li>
      <li><span class="num">3</span><span>Open Cents vanaf je beginscherm</span></li>
    </ol>
  </${Sheet}>`;
}
