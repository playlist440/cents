// Uitleg: the words Cents uses, each in one or two plain sentences (usability test 2026-11:
// "bakje", "potje", "netto gespaard" and "aflossing" were not clear to people without a
// financial background). This is the ONE place for definitions (audit 2026-12): the global (i)
// (desktop toolbar, Meer on the iPhone) opens it as a sheet; the screens themselves show
// figures, labels and visual rules, not sentences. Other screens add or adjust entries in WORDS.

import { html } from '../vendor/preact-htm.js';
import { Screen } from '../components/Screen.js';
import { List } from '../components/List.js';
import { Sheet } from '../components/Sheet.js';
import { openSheet } from '../router.js';
import { useLayout } from '../hooks.js';

const WORDS = [
  ['Bakje', 'Een soort uitgave of inkomen, zoals Boodschappen of Wonen. Elke betaling komt in één bakje; zo zie je waar het geld heen gaat.'],
  ['Sorteren', 'Een bakje kiezen voor betalingen die Cents niet herkende. Wat je één keer kiest, onthoudt Cents voor die winkel.'],
  ['Potje', 'Geld dat je opzij zet voor een doel, zoals een vakantie. Het blijft gewoon op je spaarrekening staan; Cents houdt bij welk deel van wie is.'],
  ['Extra inkomen', 'Loon dat niet elke maand komt, zoals vakantiegeld, een dertiende maand of een bonus. Telt pas mee in Nog te besteden als het binnen is.'],
  ['Vaste lasten', 'Wat elke maand of elk jaar terugkomt en lastig te schrappen is: wonen, energie, verzekeringen, abonnementen.'],
  ['Dagelijks', 'Uitgaven die je zelf kiest en die wisselen: boodschappen, uit eten, kleding. Het onregelmatige deel (vakantie, kleding, cadeaus, huis & tuin) komt een paar keer per jaar.'],
  ['Normaal', 'Wat een bakje in een gewone maand kost: het middelste bedrag van de afgelopen zes maanden. Halverwege de maand vergelijkt Cents met een gewone maand tot dezelfde dag.'],
  ['Over of tekort', 'Inkomen min vaste lasten en dagelijkse uitgaven. Wat je spaart is geen uitgave: dat zit in wat er over is.'],
  ['Nog te besteden', 'Wat er op de betaalrekening overblijft tot je salaris, als je in je normale tempo uitgeeft. Is het negatief, dan heet het Tekort. Het is een bestedingsbudget: creditcardaankopen tellen al mee, ook als ze pas na je salaris worden afgeschreven.'],
  ['Sparen min opnemen', 'Geld tussen je eigen rekeningen is nooit inkomen of een uitgave. Voor Nog te besteden telt wat tot je salaris nog naar je spaarrekening gaat, min wat terugkomt, zoals wekelijks terugstorten uit een potje.'],
  ['Geld dat binnenkomt zonder bakje', 'Een tikkie, terugbetaling of verkoop zonder bakje maakt je dagelijkse uitgaven lager; het is geen inkomen. Vanaf € 500 telt Cents het wel als inkomen, tot je het sorteert.'],
  ['Inkomen per maand', 'Je echte inkomen, gemiddeld over de laatste twaalf volle maanden, met vakantiegeld en een dertiende maand. Elk "x % van je inkomen" rekent hiermee.'],
  ['Vaste lasten als deel van je inkomen', 'Vaste lasten per maand gedeeld door je inkomen per maand. Met de hele hypotheekbetaling, ook de aflossing: dat geld gaat echt van je betaalrekening af. Zo rekent ook de buffer.'],
  ['Over of tekort per maand', 'Het gemiddelde van Over of tekort over de laatste drie volle maanden. Eén getal: het Overzicht, Potjes en de meldingen gebruiken hetzelfde.'],
  ['Komt nog', 'Vaste lasten van de dag na je laatste saldo tot je salaris. Overal dezelfde: Nog te besteden, Vaste lasten, Binnenkort en de Kalender. Sparen telt daar niet als kosten.'],
  ['Nog niet afgeschreven', 'Oranje klokje met een datum: een vaste last die eerder deze maand verwacht was, maar nog niet in je bankbestand staat. Cents houdt het geld ervoor apart tot hij er is.'],
  ['Tekort en ondergrens', 'Het laagste punt van je betaalrekening voor je salaris, onder je ondergrens (standaard € 0, aan te passen bij Slimme aannames). Het Overzicht en de waarschuwing tonen hetzelfde bedrag en dezelfde dag, met hoeveel je kunt overzetten van je spaarrekening.'],
  ['Streepje op een balk', 'De norm om mee te vergelijken: bij Dagelijks wat je normaal tot vandaag uitgeeft, bij Hoe staan we ervoor een vuistregel (woonlasten hooguit een derde, vaste lasten tot 60 %, sparen 10 %, buffer je doel).'],
  ['Grijs en gestippeld', 'Grijs telt niet mee in het totaal ernaast. Gestippeld telt pas mee als het binnen is, zoals vakantiegeld.'],
  ['Vrij spaargeld', 'Je spaargeld min de potjes en de buffer: wat je zonder plan opzij hebt staan. Heb je geen buffer-potje, dan vult je vrije spaargeld eerst de buffer; pas wat daarboven zit is vrij.'],
  ['Buffer', 'Spaargeld voor onverwachte uitgaven, zoals een kapotte wasmachine. Cents telt het in maanden vaste lasten.'],
  ['Aflossing', 'Het deel van je hypotheek- of leningbetaling waarmee de schuld kleiner wordt. Cents telt het als sparen, niet als kosten: je vermogen groeit erdoor.'],
  ['Gespaard', 'Wat naar sparen en beleggen ging, min wat je eraf haalde, plus de aflossing.'],
  ['Rente, dividend en koers', 'Rente op je spaarrekening telt als inkomen. Dividend en koerswinst blijven in je beleggingen en zie je terug in je vermogen, niet als inkomen.'],
  ['Creditcard in je vermogen', 'Cents kent de openstaande creditcardschuld alleen van aankopen die je zelf invult in het creditcard-bestand. Zonder die regels zie je de schuld pas bij de afschrijving.'],
  ['Extra aflossen', 'Heb je in een jaar zelf extra afgelost? Vul dat in bij de jaaropgave (Waarvan extra afgelost). Dan rekent Cents het gewone maandbedrag goed uit in aflossing en rente.'],
  ['Verantwoord', 'Het deel van je uitgaven dat in een bakje zit dat zegt waarvoor het was. Contant geld en "Overig" tellen als onbekend.'],
  ['Koersen automatisch ophalen', 'Eén keer per dag na 18:30 haalt Cents de slotkoersen van je fondsen op (alleen de ISIN, geen bedragen) en wisselkoersen bij de ECB. Staat het uit, dan gaat er niets naar internet en gebruikt Cents de koersen uit je export of wat je zelf invult.'],
  ['Saldo sluit niet aan', 'Het saldo na een dag past niet bij het saldo ervoor plus de betalingen: daar mist waarschijnlijk een import.'],
  ['Met de hand toegevoegd abonnement', 'Voor abonnementen die niet in je bankbestand staan, zoals op een privérekening. Ze tellen mee in je abonnementen, niet in je vaste lasten of Nog te besteden.'],
  ['Verdelen en bezitting', 'Een grote aankoop die je jaren gebruikt, kun je over maanden verdelen. Iets dat je later verkoopt, zoals een auto, wordt een bezitting: elke maand telt het waardeverlies.'],
];

function Glossary() {
  return html`<${List}>
    ${WORDS.map(([word, text]) => html`<li class="row-li" key=${word}><div class="row is-two uitleg-row">
      <span class="row-main"><span class="row-title">${word}</span><span class="row-sub">${text}</span></span>
    </div></li>`)}
  </${List}>`;
}

function UitlegSheet() {
  return html`<${Sheet} title="Uitleg" detents=${['large']} class="uitleg-sheet">
    <div class="sheet-pad uitleg"><${Glossary} /></div>
  </${Sheet}>`;
}

/** The global (i): the glossary as a sheet, from any screen. */
export function openUitleg() {
  openSheet(UitlegSheet);
}

/** `#/uitleg` keeps working (old links, bookmarks): the same glossary as a screen. */
export function Uitleg() {
  const desk = useLayout() === 'wide';
  return html`<${Screen} title="Uitleg" back=${desk ? false : undefined} class="uitleg">
    <${Glossary} />
  </${Screen}>`;
}
