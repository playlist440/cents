// Uitleg: the words Cents uses, each in one or two plain sentences (usability test 2026-11:
// "bakje", "potje", "netto gespaard" and "aflossing" were not clear to people without a
// financial background). This is the ONE place for definitions (audit 2026-12): the global (i)
// (desktop toolbar, Meer on the iPhone) opens it as a sheet; the screens themselves show
// figures, labels and visual rules, not sentences. Other screens add or adjust entries in WORDS.

import { html, useState, useEffect, useRef } from '../vendor/preact-htm.js';
import { Screen } from '../components/Screen.js';
import { List } from '../components/List.js';
import { Sheet } from '../components/Sheet.js';
import { openSheet, current } from '../router.js';
import { SearchField } from '../components/Controls.js';
import { useLayout } from '../hooks.js';

// Groups: a string entry starts the next group (its header). The (i) opens at the group of the
// screen you are on (GROUP_OF).
const WORDS = [
  'Algemeen',
  ['Maand', 'Eén maand loopt van de dag bij Maand begint op tot de dag ervoor, ook als die niet op de 1e begint; dan staan de datums erbij. Deze maand loopt tot je laatste import.'],
  ['Per maand', 'Altijd een gemiddelde over volle maanden, zonder de lopende maand. Erbij staat over hoeveel: gem. 12 mnd.'],
  ['Jaar', 'De twaalf maanden met dat jaartal. Afgelopen 12 mnd: de laatste twaalf volle maanden.'],
  ['Bakje', 'Een soort uitgave of inkomen, zoals Boodschappen of Wonen. Elke betaling komt in één bakje; zo zie je waar het geld heen gaat.'],
  ['Beoordelen', 'Een bakje kiezen voor betalingen die Cents niet herkende. Wat je één keer kiest, onthoudt Cents voor die winkel.'],
  ['Eigen regel', 'Een regel die je zelf maakt bij Slimme aannames of met Maak regel… bij een betaling: als de winkel, een woord in de omschrijving of de tegenrekening klopt, dan dit bakje. Gaat voor wat Cents leerde; een keuze voor één betaling gaat er weer voor.'],
  ['Potje', 'Geld dat je opzij zet voor een doel, zoals een vakantie. Maand: elke maand erin en die maand op. Jaar: hetzelfde als Maand, maar met een jaarcyclus: elke maand erin en één of een paar keer per jaar eruit, zoals onderhoud van de auto of cadeaus in december. Daarna is het leeg en begint de volgende ronde; de maand van de uitgave komt elk jaar terug. Doel: een bedrag op een datum; nodig per maand rekent met een storting bij elk begin van een maand vóór die datum. Buffer: altijd een vast bedrag.'],
  ['Hoort nu', 'Wat een potje nu minstens moet hebben. Maand: loopt elke maand leeg en is nooit te laag; Cents gaat uit van het saldo dat je invoert, anders van het maandbedrag min wat het bakje al uitgaf. Jaar: genoeg voor de drukste maanden die komen, met wat er nog bij komt. Doel: het deel van het doel dat bij de datum van vandaag past. Is er minder spaargeld dan alle potjes samen horen, dan gaat eerst wat binnen drie maanden nodig is, dan de buffer, dan de rest naar verhouding.'],
  ['Extra inkomen', 'Loon dat niet elke maand komt, zoals vakantiegeld, een dertiende maand of een bonus. Telt pas mee in Nog te besteden als het binnen is.'],
  ['Vaste lasten', 'Wat elke maand of elk jaar terugkomt en lastig te schrappen is: wonen, energie, verzekeringen, abonnementen. De hele hypotheekbetaling hoort erbij, ook de aflossing: dat geld gaat echt van je rekening af.'],
  ['Dagelijks', 'Uitgaven die je zelf kiest en die wisselen: boodschappen, uit eten, kleding. Het onregelmatige deel (vakantie, kleding, cadeaus, huis & tuin) komt een paar keer per jaar.'],
  ['Normaal', 'Wat een bakje in een gewone maand kost: het middelste bedrag van de afgelopen zes volle maanden.'],
  ['Meer dan normaal', 'Minstens € 25 en 20% boven normaal. Kleinere verschillen noemt Cents niet.'],
  ['Recent', 'Een prijswijziging of nieuwe vaste last is recent als hij in de laatste drie volle maanden of in deze maand viel.'],
  ['Normaal tot nu toe', 'Halverwege de maand: het middelste bedrag van die zes maanden tot dezelfde dag. Meer of minder dan normaal en het streepje bij Dagelijks rekenen hiermee.'],
  ['Over of tekort', 'Inkomen min vaste lasten en dagelijkse uitgaven: het geld dat echt overblijft. Wat je spaart is geen uitgave: dat zit in wat er over is.'],
  ['Nog te besteden', 'Wat er op de betaalrekening overblijft tot je salaris, als je in je normale tempo uitgeeft. Is het negatief, dan heet het Tekort. Het is een bestedingsbudget: creditcardaankopen tellen al mee, ook als ze pas na je salaris worden afgeschreven.'],
  ['Sparen min opnemen', 'Geld tussen je eigen rekeningen is nooit inkomen of een uitgave. Voor Nog te besteden telt wat tot je salaris nog naar je spaarrekening gaat, min wat terugkomt, zoals wekelijks terugstorten uit een potje.'],
  ['Geld dat binnenkomt zonder bakje', 'Een tikkie, terugbetaling of verkoop zonder bakje maakt je dagelijkse uitgaven lager; het is geen inkomen. Vanaf € 500 telt Cents het in die maand wel als inkomen, met waarvan niet gesorteerd erbij. In Hoe staan we ervoor telt het pas mee als je het sorteert.'],
  ['Inkomen per maand', 'Je echte inkomen, gemiddeld over de laatste twaalf volle maanden, met vakantiegeld en een dertiende maand. Elk "x % van je inkomen" rekent hiermee.'],
  ['Gem. over per maand', 'Het gemiddelde van Over of tekort over de laatste drie volle maanden. Het Overzicht en de meldingen gebruiken hetzelfde getal. "Tekort sinds" zegt Cents alleen als elke maand sindsdien tekort was.'],
  ['Komt nog', 'Vaste lasten van de dag na je laatste saldo tot je salaris: Nog te besteden, Binnenkort en de Kalender. Nog bij de tegel Vaste lasten loopt tot het eind van de maand.'],
  ['Nog niet afgeschreven', 'Oranje klokje met een datum: een vaste last die eerder deze maand verwacht was, maar nog niet in je bankbestand staat. Cents houdt het geld ervoor apart tot hij er is.'],
  ['Tekort en ondergrens', 'Je betaalrekening komt voor je salaris onder je ondergrens (standaard € 0, aan te passen bij Slimme aannames). Cents zegt wat je kunt doen: minder uitgeven aan wat kan wachten, zoals uit eten en winkelen, tot het laagste punt. Boodschappen, vervoer en verzorging blijven zoals ze zijn. De rest vul je aan uit je buffer of vrij spaargeld, vóór de dag dat het misgaat; daar is een buffer voor. Het bedrag om over te zetten is overal hetzelfde, afgerond op € 50.'],
  ['Streepje op een balk', 'De norm om mee te vergelijken: bij Dagelijks wat je normaal tot vandaag uitgeeft, bij Hoe staan we ervoor een vuistregel (van je netto inkomen: woonlasten hooguit een derde, vaste lasten tot 60%, gespaard en belegd samen 10%, aflossen zonder norm; buffer je doel). Woonlasten en vaste lasten zijn wat je echt betaalde, gem. 12 mnd.'],
  ['Grijs en gestippeld', 'Grijs telt niet mee in het totaal ernaast. Gestippeld telt pas mee als het binnen is, zoals vakantiegeld.'],
  ['Vrij spaargeld', 'Je spaargeld min de potjes en de buffer: wat je zonder plan opzij hebt staan. Een potje telt met het saldo dat je invoerde, anders met wat het hoort te hebben. Heb je geen buffer-potje, dan vult je spaargeld eerst de buffer; pas wat daarboven zit is vrij.'],
  ['Buffer', 'Spaargeld voor onverwachte uitgaven, zoals een kapotte wasmachine, of als je inkomen even wegvalt. Cents telt het in maanden van wat je normaal uitgeeft: vaste lasten plus je normale dagelijkse uitgaven. Het doel is het bedrag van je buffer-potje; zonder potje standaard drie maanden, aan te passen bij Slimme aannames.'],
  ['Vermogensopbouw', 'Gespaard, belegd en afgelost samen: hoeveel je vermogen groeide door wat je zelf deed. Drie verschillende dingen, daarom ook apart.'],
  ['Gespaard', 'Wat er netto op je spaar- en depositorekeningen bijkwam: wat je erop zette min wat je eraf haalde, zonder rente (dat is inkomen). Het rekeningnummer beslist: een overboeking naar je spaarrekening is altijd sparen, nooit een uitgave. Een Sparen-betaling zonder dat nummer telt niet mee ("niet gekoppeld"). Zonder spaarrekening in Cents is het een schatting uit het bakje Sparen. Van spaarrekening naar beleggen telt als belegd.'],
  ['Belegd', 'Wat je netto naar je beleggingsrekening overmaakte (altijd, in welk bakje ook), in het bakje Beleggen zette of in een eigen spaarbakje dat je op Belegd zette.'],
  ['Over na sparen', 'Wat er op je betaalrekening overblijft. Alleen wat van je betaalrekening naar sparen of beleggen ging telt; wat je van je spaarrekening direct uitgeeft, was daar nooit.'],
  ['Erbij (Potjes)', 'Hoeveel het saldo van je spaarrekening(en) met potjes veranderde, met rente, per maand over de laatste drie afgesloten maanden met gegevens. Alleen overboekingen met het rekeningnummer van die rekening tellen mee. Zonder het bestand van de spaarrekening zelf kent Cents de rente niet ("zonder rente").'],
  ['Afgelost', 'Het deel van je hypotheek- of leningbetaling waarmee de schuld kleiner wordt. Het zit in je vaste lasten, want het gaat van je rekening af, en telt mee in je vermogensopbouw.'],
  ['Rente, dividend en koers', 'Rente op je spaarrekening telt als inkomen. Dividend en koerswinst blijven in je beleggingen en zie je terug in je vermogen, niet als inkomen.'],
  ['Creditcard in je vermogen', 'Cents kent de openstaande creditcardschuld alleen van aankopen die je zelf invult in het creditcard-bestand. Zonder die regels zie je de schuld pas bij de afschrijving.'],
  ['Verantwoord', 'Het deel van je uitgaven dat in een bakje zit dat zegt waarvoor het was. Contant geld en "Overig" tellen als onbekend.'],
  ['Koersen automatisch ophalen', 'Eén keer per dag na 18:30 haalt Cents de slotkoersen van je fondsen op (alleen de ISIN, geen bedragen) en wisselkoersen bij de ECB. Staat het uit, dan gaat er niets naar internet en gebruikt Cents de koersen uit je export of wat je zelf invult.'],
  ['Saldo sluit niet aan', 'Het saldo na een dag past niet bij het saldo ervoor plus de betalingen: daar mist waarschijnlijk een import.'],
  ['Met de hand toegevoegd abonnement', 'Voor abonnementen die niet in je bankbestand staan. Betaal je met de creditcard, dan zet Cents elke betaling als kaartaankoop in het bakje van het abonnement: het telt mee in je vaste lasten en dat deel van de afrekening is verklaard. Privé betaald telt alleen mee in je abonnementen, niet in je vaste lasten of Nog te besteden.'],
  ['Eenmalig', 'Een uitgave of storting die niet terugkomt, zoals een extra aflossing, een grote reparatie of een bonus op je spaarrekening. Hij telt in zijn eigen maand ("waarvan eenmalig"), maar niet in gemiddelden, normaal, tempo en Hoe staan we ervoor. Cents stelt het voor in Beoordelen vanaf € 1.000 en meer dan drie keer normaal; je zet het ook zelf bij de betaling. Zit een extra aflossing in je gewone termijn, dan is alleen het extra deel eenmalig. Het werkt aan beide kanten: ook geld dat binnenkomt, een betaling van je spaarrekening en geld dat je eraf haalt voor zo\'n uitgave. Is één kant van een overboeking eenmalig, dan de hele overboeking.'],
  ['Checklist', 'Bij Vaste lasten: per vaste last die bijna elk huishouden heeft, of Cents hem vond. Een post kan meer vaste lasten hebben, zoals drie zorgverzekeringen; die tellen samen. Elke vaste last telt bij één post. Met Koppel betaling… zeg je zelf waar een betaling bij hoort; volgende betalingen aan dezelfde partij tellen dan vanzelf mee. Betaal je één partij voor twee posten, zoals KPN of een belastingsamenwerking, dan telt de betaling bij één post en zegt de andere "inbegrepen bij …". Beoordelen vraagt één keer waarvoor je die partij betaalt.'],
  ['Uitsmeren', 'Voor kosten die wel terugkomen, maar niet elke maand, zoals een auto die je elke acht jaar koopt: de betaling telt in gelijke delen over de maanden die je kiest.'],
  ['Bezitting', 'Iets dat je later verkoopt, zoals een auto. De aankoop telt niet als uitgave; elke maand telt het waardeverlies. Betaal je hem van je betaalrekening, dan staat in die maand "Bezitting gekocht": het geld is weg, maar het telt niet in gemiddelden. Van je spaarrekening telt hij als eenmalig.'],
  ['Geen persoonlijk advies', 'Cents rekent met wat jij invult en met vuistregels. Het is geen persoonlijk financieel advies: je geldverstrekker, je broker en de Belastingdienst zijn leidend.'],
  'Vermogen',
  ['Bank', 'Je betaal- en spaarrekeningen min wat open staat op de creditcard (daarom met een minteken). Potjes en buffer zitten erin.'],
  ['Vast of deposito', 'Een deposito of termijnrekening. Telt mee in je vermogen en als gespaard, maar niet als vrij geld: geen potjes, niet in Nog te besteden en de buffer.'],
  ['Voor een ander', 'Bijvoorbeeld een kinderrekening. Geen eigen geld: wat je ernaartoe overmaakt is een uitgave. Telt niet als gespaard en niet in potjes of buffer; in je vermogen alleen als je dat aanzet.'],
  ['Potjes per rekening', 'Heb je twee of meer spaarrekeningen met potjes, dan kies je per potje de rekening. Een potje krijgt eerst geld van zijn eigen rekening; potjes zonder rekening en de buffer delen wat over is.'],
  ['Doorgestreept bedrag', 'Telt niet mee in je totale vermogen, zoals pensioen (pas later beschikbaar). Aanzetten kan met Meetellen in vermogen. Bij een betaling: die telt niet als uitgave of inkomen, omdat hij bij een bezitting hoort.'],
  ['Ingelegd', 'Wat je naar je beleggingsrekening overmaakte min wat je eraf haalde, volgens je bank of het overzicht van je broker. Staat dat niet in Cents, dan is het wat je kocht plus de kosten.'],
  ['Aankoopwaarde', 'Wat je betaalde voor de stukken van een fonds die je nu hebt, met kosten. Na verkoop is het 0.'],
  ['Resultaat en koersresultaat', 'Resultaat: wat je beleggingen opleverden, met dividend en na kosten. Koersresultaat: alleen wat de koersen deden. Dividend dat op je bankrekening kwam of kosten die je apart betaalde, zitten wel in het resultaat maar niet in de waarde.'],
  ['Geschat', 'Tussen de bedragen die je zelf invulde rekent Cents met je overboekingen en aflossingen. Bij beleggingen: geld bij de broker dat nog niet belegd is.'],
  ['Overwaarde', 'Woningwaarde (je laatste taxatie, WOZ of koopsom) min de openstaande hypotheek. De schuld schat Cents vanaf je laatste jaaropgave, min wat je sindsdien aflost. De WOZ loopt ruim een jaar achter en is geen verkoopprijs.'],
  ['Waardeverlies', 'Een bezitting verliest elke maand wat waarde, tot de verwachte verkoopprijs; gelijkmatig of sneller in het begin, zoals bij een auto. Verkoop je voor meer of minder dan de waarde in Cents, dan telt het verschil één keer.'],
  'Woning en hypotheek',
  ['Jaaropgave hypotheek', 'Neem per leningdeel het restant op 1 januari en 31 december en de betaalde rente over; afgelost rekent Cents uit. Nieuwe lening dat jaar: vul bij 1 januari 0 in en daarna het bedrag bij ingang.'],
  ['Leningdeel', 'Vul per deel de vorm, rente, rentevast tot, einddatum en hoofdsom in (op je offerte of in de app van je geldverstrekker). Daarmee rekent Cents het verloop tot de einddatum, met betaling achteraf per maand en een twaalfde van de jaarrente. Het blijft een schatting: het aflossingsoverzicht van je geldverstrekker is leidend.'],
  ['Schuld tegenover woningwaarde', 'Je schuld gedeeld door de laatste woningwaarde (LTV). Geldverstrekkers rekenen een lagere rente in een lagere risicoklasse, meestal per 10% (60, 70, 80, 90, 100%). Kom je eronder, vraag dan een lagere rente aan; soms gaat het vanzelf. Geldverstrekkers rekenen met een taxatie, niet met de WOZ: Cents gebruikt je laatste taxatie als die er is. Met NHG geldt meestal één tarief.'],
  ['Renteaftrek en eigenwoningforfait', 'De rente van je hypotheek mag je aftrekken, maar je telt een klein deel van de WOZ-waarde (het eigenwoningforfait, 0,35%) op bij je inkomen. Het verschil maal het aftrektarief krijg je terug, bijvoorbeeld via een voorlopige aanslag. De WOZ die telt is die van 1 januari van het jaar ervoor. Cents rekent per kalenderjaar met het hoogste aftrektarief; met een lager inkomen krijg je iets minder terug. Een aflossingsvrij deel van 2013 of later is meestal niet aftrekbaar (met overgangsrecht wel); dat zet je per leningdeel. Is het forfait hoger dan je rente, dan telt maar een deel van het verschil (Wet Hillen).'],
  ['Renteherziening', 'Aan het eind van de rentevaste periode krijgt een leningdeel een nieuwe rente. Cents rekent dan met de aanname bij Woning en berekent de maandlast opnieuw over de looptijd die over is.'],
  ['Extra aflossen', 'Meestal mag je per jaar 10% van de hoofdsom boetevrij extra aflossen. Daarna gaat je maandlast omlaag of ben je eerder klaar; dat bepaalt je geldverstrekker. Kies het deel met de hoogste rente na belasting: rendement na belasting is de rente die je bespaart min de renteaftrek die je misloopt. Afgelost geld kun je niet meer gebruiken, dus houd eerst je buffer op peil. Heb je zelf extra afgelost? Vul dat in bij de jaaropgave (Waarvan extra afgelost), dan splitst Cents het gewone maandbedrag goed in aflossing en rente. Een betaling aan je geldverstrekker die veel groter is dan normaal telt Cents helemaal als aflossing.'],
  ['WOZ-waarde', 'Staat op de aanslag van je gemeente of in de Berichtenbox van MijnOverheid. Eerdere jaren vind je op het WOZ-waardeloket; Cents haalt ze niet automatisch op (dat staat de wet niet toe), je vult ze zelf in.'],
  ['Afgelost per betaling', 'Bij een gekoppelde betaling van je hypotheek of lening is dit deel aflossing en de rest rente; samen zijn ze vaste lasten. Cents haalt het uit de rente en aflossing die je invulde.'],
  ['Waar vind ik het bedrag?', 'WOZ-waarde: op je aanslag van de gemeente. Opgebouwd pensioen: mijnpensioenoverzicht.nl of je UPO. Studieschuld: Mijn DUO.'],
];

function groups() {
  const out = [];
  for (const w of WORDS) {
    if (typeof w === 'string') out.push({ title: w, words: [] });
    else out[out.length - 1].words.push(w);
  }
  return out;
}

/** The group a screen's (i) opens at. */
const GROUP_OF = (path = '') => (path.startsWith('/vermogen/woning') ? 'Woning en hypotheek'
  : path.startsWith('/vermogen') ? 'Vermogen' : null);
const anchor = (title) => 'uitleg-' + title.toLowerCase().replace(/[^a-z]+/g, '-');

function Glossary({ q = '' }) {
  const needle = q.trim().toLowerCase();
  const shown = groups().map((g) => ({ ...g, words: needle ? g.words.filter(([w, t]) => (w + ' ' + t).toLowerCase().includes(needle)) : g.words }))
    .filter((g) => g.words.length);
  if (!shown.length) return html`<p class="uitleg-none">Geen woord gevonden voor “${q.trim()}”.</p>`;
  return shown.map((g) => html`<div id=${anchor(g.title)} key=${g.title}><${List} header=${g.title}>
    ${g.words.map(([word, text]) => html`<li class="row-li" key=${word}><div class="row is-two uitleg-row">
      <span class="row-main"><span class="row-title">${word}</span><span class="row-sub">${text}</span></span>
    </div></li>`)}
  </${List}></div>`);
}

function UitlegSheet({ section }) {
  const [q, setQ] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    if (section) ref.current?.querySelector('#' + anchor(section))?.scrollIntoView({ block: 'start' });
  }, []);
  return html`<${Sheet} title="Uitleg" detents=${['large']} class="uitleg-sheet">
    <div class="sheet-pad uitleg" ref=${ref}>
      <div class="uitleg-search"><${SearchField} value=${q} onInput=${setQ} placeholder="Zoek een woord" /></div>
      <${Glossary} q=${q} />
    </div>
  </${Sheet}>`;
}

/** The global (i): the glossary as a sheet, from any screen; opens at that screen's words. */
export function openUitleg() {
  openSheet(UitlegSheet, { section: GROUP_OF(current()?.path) });
}

/** `#/uitleg` keeps working (old links, bookmarks): the same glossary as a screen. */
export function Uitleg() {
  const desk = useLayout() === 'wide';
  return html`<${Screen} title="Uitleg" back=${desk ? false : undefined} class="uitleg">
    <${Glossary} />
  </${Screen}>`;
}
