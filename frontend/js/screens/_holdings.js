// Holdings of an investment account (SPEC §7.1), on the account's Vermogen detail screen, laid
// out like an investment app: the verdeling over the funds, the positions (tile, name, value,
// result in € and %; tap → #/vermogen/fonds/<isin>), "Aankoop toevoegen" (TradeSheet), then the
// rendement (total, koers, dividend, costs, ingelegd). Also TradeRows for a fund.

import { html, useEffect, useState } from '../vendor/preact-htm.js';
import { api } from '../api.js';
import { useQuery, invalidate } from '../store.js';
import { navigate, openSheet } from '../router.js';
import { money, longDate, todayISO, number } from '../format.js';
import { List, ListRow } from '../components/List.js';
import { Segmented } from '../components/Controls.js';
import { Skeleton } from '../components/Feedback.js';
import { Sheet, SheetButton } from '../components/Sheet.js';
import { TextField, AmountField, DateField } from '../components/Fields.js';
import { openMenu } from '../components/Menu.js';
import { toast } from '../components/Toast.js';
import { EmojiTile } from '../components/EmojiTile.js';
import { StackedCapsule } from '../charts/StackedCapsule.js';
import { colorVar } from '../colors.js';

export const pct = (f) => (f == null ? '' : `${f > 0 ? '+' : f < 0 ? '−' : ''}${Math.abs(f * 100).toFixed(1).replace('.', ',')}%`);
const qty = (q) => number(Math.round(q * 10000) / 10000);

// Obligaties (een "%" in de naam) noteren in procenten van de nominale waarde: 0,985 per
// euro nominaal tonen we als 98,50 %, zoals DEGIRO.
const isBond = (f) => (f.name || '').includes('%');
const px = (f, cents) => (isBond(f)
  ? `${(cents).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`
  : money(cents));

/* ---------- Positions, as investment apps show them ---------- */

const FUND_COLORS = ['indigo', 'teal', 'orange', 'pink', 'green', 'purple', 'cyan', 'red'];
/** A stable colour per fund (by ISIN), the same in the verdeling bar and the tiles. */
export const fundColor = (isin) => FUND_COLORS[[...String(isin || '')].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % FUND_COLORS.length];

const KEEP_UPPER = new Set(['ETF', 'UCITS', 'MSCI', 'FTSE', 'S&P', 'USD', 'EUR', 'ESG', 'SRI', 'EM', 'ACC', 'DIST', 'NV', 'SA', 'AG', 'PLC', 'AEX', 'II', 'III']);
const BRANDS = { ISHARES: 'iShares', VANECK: 'VanEck', SPDR: 'SPDR', XTRACKERS: 'Xtrackers', AMUNDI: 'Amundi', NT: 'NT' };
/** "VANGUARD FTSE ALL-WORLD UCITS ETF" → "Vanguard FTSE All-World", the way apps name a position. */
export function fundName(name) {
  const words = String(name || '').trim().split(/\s+/);
  const shout = words.filter((w) => /[a-z]/.test(w)).length === 0;
  const nice = words.map((w) => (BRANDS[w.toUpperCase()] || (!shout || KEEP_UPPER.has(w.toUpperCase()) || /\d/.test(w) ? w
    : w.toLowerCase().replace(/(^|[-/(])([a-z])/g, (m, a, b) => a + b.toUpperCase()))));
  while (nice.length > 2 && /^(ucits|etf|acc|dist)$/i.test(nice.at(-1))) nice.pop();
  return nice.join(' ');
}
/** Two letters for the position tile: "Vanguard FTSE …" → "VF". */
export const fundInitials = (name) => fundName(name).split(/[\s-]+/).filter((w) => /^[A-Za-z]/.test(w)).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '•';

const tileText = (f) => (f.symbol && /^[A-Z0-9.]{1,5}$/i.test(f.symbol) ? f.symbol.toUpperCase().slice(0, 4) : fundInitials(f.name));
export const FundTile = ({ f, size = 36 }) => html`<${EmojiTile} emoji=${tileText(f)} color=${fundColor(f.isin)} size=${size} class="vm-fund-tile" />`;

/** "Verdeling": one capsule over the funds held, with the share of each. */
export function Allocation({ funds }) {
  const held = funds.filter((f) => f.quantity > 0 && f.value_cents > 0).sort((a, b) => b.value_cents - a.value_cents);
  const total = held.reduce((t, f) => t + f.value_cents, 0);
  if (held.length < 2 || total <= 0) return null;
  return html`<section class="vm-alloc" aria-label="Verdeling">
    <${StackedCapsule} label="Verdeling" segments=${held.map((f) => ({ key: f.isin, value: f.value_cents, color: fundColor(f.isin), label: fundName(f.name) }))} />
    <ul class="vm-alloc-legend">
      ${held.map((f) => html`<li key=${f.isin}><i style=${{ background: colorVar(fundColor(f.isin)) }}></i><span>${fundName(f.name)}</span><b class="num">${Math.round((f.value_cents / total) * 100)}%</b></li>`)}
    </ul>
  </section>`;
}

/** One position: tile, name, "28 stuks · € 118,15", value and the result in € and %. */
export function PositionRow({ f, sub }) {
  const held = f.quantity > 0;
  const res = f.result_cents;
  const frac = f.cost_cents > 0 && res != null ? res / f.cost_cents : null;
  const value = html`<span class="vm-value">
    <span class=${'num vm-balance' + (held ? '' : ' vm-excluded')}>${held ? money(f.value_cents) : 'verkocht'}</span>
    ${res != null && html`<span class=${'num vm-result ' + (res > 0 ? 'is-income' : res < 0 ? 'is-expense' : '')}>${resultText(res, held ? frac : null)}</span>`}
  </span>`;
  return html`<${ListRow} leading=${html`<${FundTile} f=${f} />`} title=${fundName(f.name)} subtitle=${html`<span class="num">${sub}</span>`} value=${value} chevron
    onClick=${() => navigate(`/vermogen/fonds/${f.isin}`)} label=${`${fundName(f.name)}, ${held ? money(f.value_cents) : 'verkocht'}${res != null ? ', ' + resultText(res, held ? frac : null) : ''}`} />`;
}

export function resultText(cents, fraction) {
  if (cents == null) return '';
  return `${money(cents, { whole: true, signed: true, negative: true })}${fraction != null ? ` · ${pct(fraction)}` : ''}`;
}

export function HoldingsPart({ account }) {
  const q = useQuery(`holdings:${account.id}`, () => api.holdings(account.id));
  const h = q.data;
  if (!h) {
    return html`<div class="inset" aria-busy="true" aria-label="Laden">${[0, 1, 2].map(() => html`<div class="row"><span class="row-main"><${Skeleton} w="60%" h=${15} /></span></div>`)}</div>`;
  }
  const open = h.holdings.filter((x) => x.quantity > 0);
  const closed = h.holdings.filter((x) => x.quantity <= 0);
  const addTrade = () => openSheet(TradeSheet, { account });
  const res = (c) => (c > 0 ? ' is-income' : c < 0 ? ' is-expense' : '');
  return html`
    <${Allocation} funds=${open} />
    <${List} header="Posities" footer=${h.price_date && html`<span class=${h.price_stale ? 'vm-stale' : ''}>Koers ${longDate(h.price_date)}</span>`}>
      ${open.map((f) => html`<${FundRow} key=${f.isin} f=${f} />`)}
      ${closed.map((f) => html`<${FundRow} key=${f.isin} f=${f} />`)}
      <${ListRow} icon="plus" title="Aankoop toevoegen" tint onClick=${addTrade} />
    </${List}>
    <${List} header="Resultaat">
      <${ListRow} title="Resultaat"
        value=${html`<span class=${'num' + res(h.result_cents)}>${resultText(h.result_cents, h.result_pct)}</span>`} />
      <${ListRow} title="Koersresultaat"
        value=${html`<span class=${'num' + res(h.price_result_cents)}>${resultText(h.price_result_cents, h.price_result_pct)}</span>`} />
      ${h.dividends_cents !== 0 && html`<${ListRow} title="Dividend" value=${html`<span class="num">${money(h.dividends_cents, { negative: true })}</span>`} />`}
      <${ListRow} title="Kosten" value=${html`<span class="num">${money(h.costs_cents)}</span>`} />
      <${ListRow} title="Ingelegd" value=${html`<span class="num">${money(h.invested_cents)}</span>`} />
      <${ListRow} title="Waarde fondsen" value=${html`<span class="num">${money(h.market_value_cents)}</span>`} />
      ${h.cash_cents > 0 && html`<${ListRow} title="Geld bij de broker" subtitle="geschat" value=${html`<span class="num">${money(h.cash_cents)}</span>`} />`}
    </${List}>
    ${h.proceeds_unknown_cents > 0 && html`<p class="list-footer">Verkocht voor ${money(h.proceeds_unknown_cents)}. Zonder rekeningoverzicht van de broker weet Cents niet of dat geld er nog staat; het telt niet mee in de waarde.</p>`}
    ${h.unknown_sales?.length > 0 && html`<p class="list-footer">Verkocht zonder bekende aankoop: ${h.unknown_sales.map((u) => `${u.name} (${qty(u.quantity)} stuks)`).join(', ')}. De aankoop is ouder dan de export; importeer een langere periode voor een juist resultaat.</p>`}`;
}

function FundRow({ f }) {
  const held = f.quantity > 0;
  const sub = held
    ? `${qty(f.quantity)} × ${f.price_cents != null ? px(f, f.price_cents) : '—'}${f.avg_price_cents ? ` · gem. ${px(f, f.avg_price_cents)}` : ''}`
    : `${f.trades.length} transacties`;
  return html`<${PositionRow} f=${f} sub=${sub} />`;
}

/** Buys and sells of one fund, newest first; a trade entered by hand can be deleted. */
export function TradeRows({ trades, showAccount = false }) {
  const [gone, setGone] = useState(new Set());
  const remove = (e, t) => openMenu(e.currentTarget, [{
    label: 'Verwijder', icon: 'trash', destructive: true, onSelect: async () => {
      try {
        await api.deleteTrade(t.id);
        setGone((g) => new Set([...g, t.id]));
        invalidate();
        toast({ text: 'Verwijderd', icon: 'trash' });
      } catch (err) { toast({ text: err.message, icon: 'warning' }); }
    },
  }]);
  return html`<${List}>
    ${trades.filter((t) => !gone.has(t.id)).map((t) => html`<${ListRow} key=${t.id} title=${`${t.quantity > 0 ? 'Koop' : 'Verkoop'} ${qty(Math.abs(t.quantity))} × ${t.currency === 'EUR' ? money(Math.round(t.price * 100)) : `${t.price.toFixed(2).replace('.', ',')} ${t.currency}`}`}
      subtitle=${[longDate(t.date), showAccount && t.account_name, t.fees_cents ? `kosten ${money(t.fees_cents)}` : null, t.manual ? 'handmatig' : null].filter(Boolean).join(' · ')}
      value=${html`<span class="num">${money(t.value_eur_cents, { signed: true, negative: true })}</span>`}
      onClick=${t.manual ? (e) => remove(e, t) : undefined} />`)}
  </${List}>`;
}

export function TradeSheet({ close, account }) {
  const [side, setSide] = useState('buy');
  const [query, setQuery] = useState('');
  const [found, setFound] = useState([]);
  const [fund, setFund] = useState(null);         // { isin, name }
  const [name, setName] = useState('');
  const [amount, setAmount] = useState('');
  const [price, setPrice] = useState(null);
  const [fees, setFees] = useState(null);
  const [date, setDate] = useState(todayISO());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api.securities(query.trim()).then((r) => live && setFound(r)).catch(() => {});
    return () => { live = false; };
  }, [query]);
  const isin = fund?.isin || (/^[A-Za-z]{2}[A-Za-z0-9]{9}\d$/.test(query.trim()) ? query.trim().toUpperCase() : null);
  const quantity = /^\s*\d+([.,]\d+)?\s*$/.test(amount) ? Number(amount.trim().replace(',', '.')) : null;
  const ready = date && isin && quantity > 0 && price > 0 && (fund || name.trim());
  const save = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      await api.addTrade(account.id, { date, isin, name: fund ? undefined : name.trim(), side, quantity, price_cents: price, fees_cents: fees || 0 });
      invalidate();
      toast({ text: side === 'buy' ? 'Aankoop bewaard' : 'Verkoop bewaard' });
      close();
    } catch (err) {
      setBusy(false);
      toast({ text: err.message, icon: 'warning' });
    }
  };
  return html`<${Sheet} title=${side === 'buy' ? 'Aankoop toevoegen' : 'Verkoop toevoegen'} detents=${['large']}
      leading=${html`<${SheetButton} onClick=${close}>Annuleer</${SheetButton}>`}
      trailing=${html`<${SheetButton} bold onClick=${save} disabled=${!ready || busy}>Bewaar</${SheetButton}>`}>
    <div class="sheet-pad">
      <div class="vm-trade-side"><${Segmented} value=${side} onChange=${setSide} options=${[['buy', 'Koop'], ['sell', 'Verkoop']]} label="Soort" /></div>
      <${List} header="Fonds">
        ${fund
          ? html`<${ListRow} title=${fund.name} subtitle=${fund.isin} value="Wijzig" onClick=${() => { setFund(null); setQuery(''); }} />`
          : html`<${TextField} label="Zoek" value=${query} onInput=${setQuery} placeholder="Naam of ISIN" maxLength=${60} />
            ${found.slice(0, 6).map((s) => html`<${ListRow} key=${s.isin} title=${s.name} subtitle=${s.isin} onClick=${() => setFund(s)} />`)}
            ${isin && !found.some((s) => s.isin === isin) && html`<${TextField} label="Naam" value=${name} onInput=${setName} placeholder="Naam van het fonds" maxLength=${120} />`}`}
      </${List}>
      <${List}>
        <${TextField} label="Aantal" value=${amount} onInput=${setAmount} inputmode="decimal" placeholder="0" />
        <${AmountField} label="Koers" cents=${price} onChange=${setPrice} />
        <${AmountField} label="Kosten" cents=${fees} onChange=${setFees} />
        <${DateField} label="Datum" value=${date} onChange=${setDate} max=${todayISO()} />
      </${List}>
      ${quantity > 0 && price > 0 && html`<p class="vm-trade-total num">Totaal ${money(Math.round(quantity * price) + (side === 'buy' ? 1 : -1) * (fees || 0))}</p>`}
    </div>
  </${Sheet}>`;
}
