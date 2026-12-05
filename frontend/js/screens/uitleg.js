// Uitleg: the words Cents uses, each in one or two plain sentences (usability test 2026-11:
// "bakje", "potje", "netto gespaard" and "aflossing" were not clear to people without a
// financial background). Reachable from Meer and from Hoe staan we ervoor.

import { html } from '../vendor/preact-htm.js';
import { Screen } from '../components/Screen.js';
import { List } from '../components/List.js';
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
  ['Vaste lasten als deel van je inkomen', 'Zonder aflossing: dat deel van je hypotheek maakt je schuld kleiner en is sparen, net als bij Over of tekort. De buffer rekent wel met de hele betaling, want die moet je echt betalen.'],
  ['Vrij spaargeld', 'Je spaargeld min de potjes en de buffer: wat je zonder plan opzij hebt staan. Heb je geen buffer-potje, dan vult je vrije spaargeld eerst de buffer; pas wat daarboven zit is vrij.'],
  ['Buffer', 'Spaargeld voor onverwachte uitgaven, zoals een kapotte wasmachine. Cents telt het in maanden vaste lasten.'],
  ['Aflossing', 'Het deel van je hypotheek- of leningbetaling waarmee de schuld kleiner wordt. Cents telt het als sparen, niet als kosten: je vermogen groeit erdoor.'],
  ['Gespaard', 'Wat naar sparen en beleggen ging, min wat je eraf haalde, plus de aflossing.'],
  ['Rente, dividend en koers', 'Rente op je spaarrekening telt als inkomen. Dividend en koerswinst blijven in je beleggingen en zie je terug in je vermogen, niet als inkomen.'],
  ['Creditcard in je vermogen', 'Cents kent de openstaande creditcardschuld alleen van aankopen die je zelf invult in het creditcard-bestand. Zonder die regels zie je de schuld pas bij de afschrijving.'],
  ['Extra aflossen', 'Heb je in een jaar zelf extra afgelost? Vul dat in bij de jaaropgave (Waarvan extra afgelost). Dan rekent Cents het gewone maandbedrag goed uit in aflossing en rente.'],
  ['Verantwoord', 'Het deel van je uitgaven dat in een bakje zit dat zegt waarvoor het was. Contant geld en "Overig" tellen als onbekend.'],
  ['Verdelen en bezitting', 'Een grote aankoop die je jaren gebruikt, kun je over maanden verdelen. Iets dat je later verkoopt, zoals een auto, wordt een bezitting: elke maand telt het waardeverlies.'],
  // Vermogen
  ['Geld op de bank', 'Je betaal- en spaarrekeningen min wat open staat op de creditcard. Potjes en buffer zitten erin, vaste rekeningen niet.'],
  ['Vaste rekening', 'Een deposito of termijnrekening. Telt mee in je vermogen, maar niet als vrij geld: niet in Geld op de bank, Nog te besteden en de buffer.'],
  ['Doorgestreept bedrag', 'Telt niet mee in je totale vermogen, zoals pensioen (pas later beschikbaar). Aanzetten kan met Meetellen in vermogen. Bij een betaling: die telt niet als uitgave of inkomen, omdat hij bij een bezitting hoort.'],
  ['Ingelegd', 'Wat je naar je beleggingsrekening overmaakte min wat je eraf haalde, volgens je bank of het overzicht van je broker. Staat dat niet in Cents, dan is het wat je kocht plus de kosten.'],
  ['Aankoopwaarde', 'Wat je betaalde voor de stukken van een fonds die je nu hebt, met kosten. Na verkoop is het 0.'],
  ['Resultaat en koersresultaat', 'Resultaat: wat je beleggingen opleverden, met dividend en na kosten. Koersresultaat: alleen wat de koersen deden. Dividend dat op je bankrekening kwam of kosten die je apart betaalde, zitten wel in het resultaat maar niet in de waarde.'],
  ['Geschat', 'Tussen de bedragen die je zelf invulde rekent Cents met je overboekingen en aflossingen. Bij beleggingen: geld bij de broker dat nog niet belegd is.'],
  ['Overwaarde', 'Woningwaarde min de openstaande hypotheek. De schuld schat Cents vanaf je laatste jaaropgave, min wat je sindsdien aflost.'],
  ['Jaaropgave hypotheek', 'Neem per leningdeel het restant op 1 januari en 31 december en de betaalde rente over; afgelost rekent Cents uit. Nieuwe lening dat jaar: vul bij 1 januari 0 in en daarna het bedrag bij ingang.'],
  ['Afgelost per betaling', 'Bij een gekoppelde betaling van je hypotheek of lening telt dit deel als afgelost (gespaard), de rest als vaste lasten. Cents haalt het uit de rente en aflossing die je invulde.'],
  ['Waar vind ik het bedrag?', 'WOZ-waarde: op je aanslag van de gemeente. Opgebouwd pensioen: mijnpensioenoverzicht.nl of je UPO. Studieschuld: Mijn DUO.'],
  ['Waardeverlies', 'Een bezitting verliest elke maand wat waarde, tot de verwachte verkoopprijs; gelijkmatig of sneller in het begin, zoals bij een auto. Verkoop je voor meer of minder dan de waarde in Cents, dan telt het verschil één keer.'],
];

export function Uitleg() {
  const desk = useLayout() === 'wide';
  return html`<${Screen} title="Uitleg" back=${desk ? false : undefined} class="uitleg">
    <${List}>
      ${WORDS.map(([word, text]) => html`<li class="row-li" key=${word}><div class="row is-two uitleg-row">
        <span class="row-main"><span class="row-title">${word}</span><span class="row-sub">${text}</span></span>
      </div></li>`)}
    </${List}>
  </${Screen}>`;
}
