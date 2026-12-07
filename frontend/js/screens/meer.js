// Meer (iPhone tab, DESIGN §3): Terugblik and Tags, Importeren, then Instellingen, and the
// version at the bottom. The (i) in its nav bar is the global Uitleg (glossary sheet).

import { html } from '../vendor/preact-htm.js';
import { Screen, NavButton } from '../components/Screen.js';
import { List, ListRow } from '../components/List.js';
import { navigate } from '../router.js';
import { useStore } from '../store.js';
import { openImport } from '../shell/actions.js';
import { openUitleg } from './uitleg.js';

export function Meer() {
  const version = useStore((s) => s.session?.version);
  // the global (i): the glossary (Uitleg) as a sheet
  return html`<${Screen} title="Meer" class="meer" trailing=${html`<${NavButton} icon="info" label="Uitleg: wat betekenen de woorden?" onClick=${() => openUitleg()} />`}>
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
