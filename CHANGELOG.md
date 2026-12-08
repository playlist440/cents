# Changelog

## 1.31.0 — 2026-12-08

Sleepbare grafieken in Vermogen
- De grafiek van Vermogen en die van elke rekening, de beleggingen, een fonds, de woning en een bezitting schuift nu door de tijd. De hele geschiedenis zit erin; je kijkt door een venster.
- iPhone: vegen schuift, met vaart en een veer aan het begin en het eind. Lang drukken en dan schuiven leest de waarde af. Knijpen met twee vingers zoomt. Op en neer vegen scrolt gewoon de pagina.
- Mac: slepen schuift, aanwijzen leest af, knijpen op het trackpad zoomt en zijwaarts scrollen schuift.
- 1M · 3M · 1J · 5J · Alles springen naar die periode tot vandaag. Onder de grafiek staat de periode die je ziet ("mrt – sep 2026"), met "Nu" als je ergens anders bent.
- De verandering onder het bedrag gaat over wat je ziet. De waarde-as past zich vloeiend aan.
- Toetsenbord: pijltjes schuiven, plus en min zoomen. Met minder beweging aan geen uitloop.

## 1.30.0 — 2026-12-08

Eenmalig aan beide kanten
- Het tempo ("per maand tekort") rekent zonder eenmalige uitgaven en inkomsten, met de regel "zonder eenmalig € X". Een auto maakt geen tekort meer.
- Eenmalig kan nu ook bij geld dat binnenkomt (vanaf € 1.000), zoals een bonus of een erfenis.
- Eenmalig telt ook aan de kant van de spaarrekening: een keuken die je van je spaarrekening betaalt, of geld dat je eraf haalt voor een auto. Is één kant van een overboeking eenmalig, dan de hele overboeking.
- Beoordelen ziet het paar: een eenmalige uitgave en een opname van je spaarrekening van ongeveer hetzelfde bedrag binnen twee weken. Eén vraag, "Beide eenmalig".
- Een bezitting die je van je spaarrekening betaalt, telt vanzelf als eenmalig in de opbouw.
- Potjes: Erbij noemt "zonder eenmalig € X (maand)"; de maand staat gemarkeerd in de lijst.
- Inzichten: het gemiddelde per bakje laat eenmalig weg, met "waarvan eenmalig € X" bij het totaal en bij Vaste lasten en Dagelijks.

Bezitting
- Koop je een bezitting van je betaalrekening, dan staat in de maand "Bezitting gekocht € X (geen uitgave)". Over en Nog te besteden tellen het geld wel als weg; gemiddelden niet.

Checklist
- Partijen voor meer posten (KPN, Odido, Ziggo, Delta en belastingsamenwerkingen als BSOB, BghU, SVHW en GBLT): Beoordelen vraagt één keer "Waarvoor betaal je …?", met de posten en Allebei.
- Zonder antwoord: KPN, Odido, Ziggo en Delta bij Internet en tv; een belastingsamenwerking bij Gemeentelijke belastingen, en Waterschapsbelasting "inbegrepen bij Gemeentelijke belastingen (BSOB)".
- Een gecombineerde betaling telt bij één post; de andere zegt "inbegrepen bij …" en brengt je erheen. Zelf koppelen neemt dat niet weg.

Woordenlijst
- Kosten bij Besparen tellen over de laatste 12 volle maanden; achteraf betalen over de recente maanden. Beoordelen, de checklist en vaste lasten gebruiken dezelfde maanden in plaats van 365 of 92 dagen.
- Een grote losse uitgave heet in Inzichten "Uitschieter", zodat Eenmalig alleen jouw eigen keuze is.
- Verborgen rekeningen tellen nergens mee, ook niet bij "niet gekoppeld".

## 1.29.0 — 2026-12-07

Eén betekenis per woord (audit, de kleine punten)
- Recent is overal de laatste drie volle maanden plus deze maand: prijswijzigingen in Inzichten, Beoordelen, het label bij Vaste lasten en de testmodus.
- Dit jaar is overal de twaalf maanden met dat jaartal.
- Meer dan normaal is overal minstens € 25 en 20% erboven, ook in het Jaaroverzicht.
- Waar het heen ging t/m … loopt tot je laatste import, niet tot vandaag.
- Een gestopte vaste last: "Spotify: laatst betaald op 14 november".
- Laatste import N dagen geleden telt echt vanaf je laatste import.
- Het tempo noemt de maanden ("sep–nov") in plaats van een aantal.
- Jaaroverzicht: de kolom heet Uitgegeven. Prijsgeschiedenis: "sinds eerste" en "Eerste in Cents".
- Dubbele afschrijving: de link toont de dubbele betalingen, ook als ze vóór deze maand vielen.
- Kwartaal-, halfjaar- en jaarbetalingen schuiven per kalendermaand, net als in de kalender (15 jan → 15 apr, niet 16 apr).
- Controle: Geen betalingen in … telt in jouw maanden (Maand begint op), niet in kalendermaanden.

Testmodus
- Inzichten (trends, potjes die achterlopen) rekenen zoals de backend. tools/mock_parity.py: 0 verschillen.

## 1.28.0 — 2026-12-07

Checklist
- Koppel betaling… per post: kies een vaste last of zoek een betaling. Volgende betalingen aan dezelfde partij tellen vanzelf mee. Ontkoppelen kan bij de post.
- Bij een betaling: "Hoort bij checklist: …", met Andere post… en Ontkoppel.
- Een post toont alle vaste lasten die erbij passen, zoals "3 posten · € 412 per maand", en klapt uit.
- Elke vaste last telt bij één post: wat je zelf koppelt gaat voor, anders wint de eerste post in de lijst.

Eenmalig
- Zit een extra aflossing in je gewone termijn, dan is alleen het extra deel eenmalig. De gewone termijn blijft een vaste last in de gemiddelden.

Beoordelen
- "Is een uitgave" kun je herstellen: elke betaling krijgt zijn eigen bakje terug.

Onder de motorkap
- tools/mock_parity.py laadt weer (abonnementen via de creditcard) en vergelijkt ook de checklist. Geen verschillen tussen de testmodus en de backend.

## 1.27.0 — 2026-12-07

Eenmalig
- Een betaling kan eenmalig zijn: hij telt in zijn eigen maand ("waarvan eenmalig € X" bij de hero, de tegels en Inzichten), maar niet in gemiddelden, normaal, tempo, Hoe staan we ervoor, 12 mnd en Potjes "erbij".
- Beoordelen vraagt "Eenmalig?" bij een uitgave vanaf € 1.000 die meer dan drie keer normaal is voor zijn bakje, bij een extra aflossing en bij een grote storting op je spaarrekening: Eenmalig, Gewoon of Uitsmeren.
- Bij een betaling: Gewoon, Eenmalig, Uitsmeren of Bezitting. Een storting op je spaarrekening krijgt een schakelaar Eenmalig.
- Een extra aflossing of grote storting telt in de opbouw van die maand, niet in de gemiddelde opbouw.
- Terugblik: een lijst Eenmalig.

Het rekeningnummer beslist
- Een overboeking naar je eigen spaar- of depositorekening is altijd sparen, ook als je hem eerder in een uitgavebakje zette. Je kunt hem niet meer in een uitgavebakje zetten.
- Naar je beleggingsrekening is altijd Belegd.
- Over na sparen en Nog te besteden tellen alleen wat van je betaalrekening ging. Een keuken die je van je spaarrekening betaalt, maakt je maand niet krapper.

Vermogensopbouw
- De opbouwtegel toont "niet gekoppeld € X" voor Sparen-betalingen zonder rekeningnummer. In Beoordelen kun je ze een uitgave maken.
- Zonder spaarrekening in Cents: "schatting uit bakje Sparen", en geen vraag over niet gekoppelde betalingen. Bij je eerste spaarrekening zegt Cents wat er verandert.
- Hoe staan we ervoor: de vuistregel van 10% gaat over gespaard en belegd; aflossen heeft geen norm.
- Een eigen spaarbakje kan Gespaard of Belegd zijn.
- Inzichten 12 mnd: de laatste twaalf volle maanden.
- Potjes: "Bekijk overboekingen" toont de maanden van "erbij". Met "zonder rente" als het bestand van de spaarrekening ontbreekt, en hoeveel maanden zonder gegevens.
- Terugblik: vermogen groeit ook door rente, koers en waarde; vermogensopbouw is alleen wat je zelf opzij zette.
- Hoe vers je gegevens zijn, volgt je betaalrekening.

## 1.26.0 — 2026-12-07

Elk getal zegt over welke maanden het gaat
- Vaste lasten-tegel: "nog" telt tot het eind van de maand, niet meer de huur van volgende maand. Binnenkort en Nog te besteden lopen nog steeds tot je salaris.
- Hoe staan we ervoor: elke rij zegt zijn venster. Gemiddelden "gem. 12 mnd", buffer en schulden "nu".
- Jaar op het Overzicht en Inzichten: "per maand" is het gemiddelde over de volle maanden, met "gem. N mnd". Totalen en gemiddelden in Inzichten tellen de lopende maand niet mee; de grafiek toont hem wel.
- Terugblik: vaste lasten per maand is wat je echt betaalde, gemiddeld over de volle maanden van die periode.
- Betaling openen: aantal, "meestal", sparkline en totaal gaan over dezelfde 12 maanden plus deze maand, met "sinds …" erbij. Terugbetalingen tellen mee.
- Vermogen: de grafiek zegt "sinds eind …".
- Bakje en Besparen: "normaal" zonder "per maand".

Vaste lasten
- De regel boven de lijst zegt "per jaar" en de aflossing per maand apart.
- Abonnementen: wat je privé betaalt staat apart ("+ € X privé"), het totaal is wat uit je budget gaat.

Potjes
- Nodig per maand rekent met een storting bij elk begin van een maand vóór de datum, volgens je eerste dag van de maand. Halverwege de maand telt de lopende maand niet meer mee.
- Jaarpotje: de maand van de uitgave volgt je eerste dag van de maand. Met minder dan een jaar historie staat er "schatting".

Niet gesorteerd
- Geld dat binnenkomt zonder bakje vanaf € 500 telt in die maand als inkomen, met "waarvan € X niet gesorteerd". In Hoe staan we ervoor telt het pas mee als je het sorteert.

## 1.25.0 — 2026-12-07

Vermogensopbouw
- Gespaard heet op het Overzicht nu Vermogensopbouw: gespaard, belegd en afgelost, elk apart en samen. Ook in Inzichten (Maand en 12 mnd), de Terugblik, Hoe staan we ervoor en de meldingen.
- Gespaard telt alleen overboekingen met het rekeningnummer van je spaar- of depositorekening, zonder rente. Naar je beleggingsrekening of in bakje Beleggen is Belegd; van spaarrekening naar beleggen verschuift van Gespaard naar Belegd.
- Een Sparen-betaling zonder koppeling telt niet als gespaard; hij blijft in Beoordelen staan.
- In de grafieken per maand heet het groene deel "Gespaard en belegd": de aflossing zit al in de vaste lasten.

Eén betekenis per woord
- Terugblik: het vermogen aan het begin en eind is dat van de eerste en laatste dag van die maand, met de datums erbij, ook als je maand niet op de 1e begint.
- Rente op een spaarrekening telt niet meer als maand met gegevens: gemiddelden lopen vanaf je eerste maand op de betaalrekening.
- Hoe staan we ervoor: woonlasten en vaste lasten zijn wat je echt betaalde, gemiddeld over 12 maanden. Woonlasten is nooit meer dan vaste lasten.
- "€ X meer" bij een bakje vergelijkt met wat je normaal tot dezelfde dag uitgeeft, net als de melding.
- "Tekort sinds …" alleen als elke maand sindsdien tekort was; anders "gem. sep–nov".
- Kalender: huur rond de maandwissel staat weer rond de 1e, niet halverwege de maand.
- Begint je maand niet op de 1e, dan toont de maandkiezer de datums als tip.
- Uitleg: Maand, Per maand, Jaar, Normaal tot nu toe, Vermogensopbouw, Gespaard en Belegd.

## 1.24.0 — 2026-12-07

Spaarrekening alleen via rekeningnummer
- Een overboeking hoort alleen nog bij een spaarrekening als het rekeningnummer klopt. Trefwoorden gelden niet meer voor spaarrekeningen, ook niet voor een kinderrekening; die pakt dus geen overboekingen meer af. Creditcard, betaal- en beleggingsrekening houden hun trefwoorden.
- Zonder rekeningnummer koppelt Cents niets aan een spaarrekening; het rekeningblad zegt dat.
- Overboekingen die hun koppeling kwijtraakten, en Sparen-rijen zonder koppeling, staan samen op één kaart in Beoordelen, met Bekijk.

Erbij in Potjes
- Erbij is hoeveel het saldo van je spaarrekening veranderde: de gekoppelde overboekingen, met rente. Geen schatting meer via bakje Sparen.
- Per maand over de laatste drie afgesloten maanden, volgens je eerste dag van de maand. De kaart toont de periode, elke maand, de rente en "Bekijk overboekingen".
- Met geïmporteerde saldi van de spaarrekening staat ook "Saldo volgens de bank" erbij.
- Transacties heeft een filter "Overboekingen met {rekening}".

## 1.23.0 — 2026-12-07

Glas en beweging afgebouwd
- De tabbalk heeft één glazen lens die naar het gekozen tabblad schuift en even meerekt. Hij blijft binnen de capsule, ook bij het eerste en laatste tabblad.
- De knoppen bovenin staan op dezelfde afstand van de rand als de inhoud. In donker zijn ze helderder.
- Bovenaan een scherm is de bovenbalk helemaal rustig: geen waas meer rond de knoppen. De groene veeg naast de klok (de verborgen link "Naar de inhoud") is weg.
- De glazen rand van de bovenbalk dekt achter de knoppen en loopt pas daaronder uit.
- Schermovergangen gebruiken op de iPhone standaard de nieuwe overgang van de browser (uit met `?vt=0`). De tabbalk en meldingen blijven daarbij rustig staan, de pagina eronder dimt, en na terugvegen in Safari speelt Cents de overgang niet nog een keer af.
- Een sheet die je van half naar helemaal open sleept, wordt geleidelijk dekkend in plaats van in één keer.
- Bij een andere maand schuiven de nieuwe cijfers in beeld, in één beweging.
- De keuzebalk in Transacties, Vaste lasten en Inzichten schuift ook als het scherm wisselt.
- Verwijderen en herstellen beweegt nu ook in Bakjes, Tags, Vaste lasten, regels, Importgeschiedenis en eerdere waarden.
- Met "Minder beweging" vervaagt het nieuwe scherm over het oude, zonder lege flits.
- Herstel na het verwijderen van een tag werkt zolang de melding staat.
- Mac: knoppen onderin een sheet zijn capsules.

## 1.22.1 — 2026-12-07

- Herstel na het verwijderen werkt de hele tijd dat de melding staat. Voorheen werd het verwijderen na 5,3 s al opgeslagen, terwijl de melding 6 s bleef staan; Herstel zei dan "Hersteld" terwijl het weg bleef. Komt Herstel toch te laat, dan zegt de melding "Al verwerkt".

## 1.22.0 — 2026-12-07

Beweging
- Alle animaties gebruiken dezelfde vijf veren, zoals in iOS: rustig, vlot, verend, sheet en kort. Wegtikken gaat sneller dan verschijnen.
- Een sheet veert omhoog en omlaag. Sleep je hem van half naar helemaal open, dan groeit hij vloeiend van zwevend naar rand tot rand. Een snelle veeg omlaag sluit hem.
- De schuifknop van een keuzebalk rekt even mee, het tab-icoon veert bij wisselen.
- Beoordelen: de volgende kaart piept onder de huidige uit, de kaart vliegt naar zijn bakje en dat tegeltje tikt terug.
- Rijen die verdwijnen of terugkomen (verwijderen, ongedaan maken) schuiven op hun plek in Transacties en Potjes.
- Bedragen tellen veerkrachtig naar hun nieuwe waarde bij een andere maand; de inhoud schuift mee met de richting.
- Indrukken verkleint knoppen en kaarten licht, zonder dimmen.
- Laden: het skelet verschijnt pas na een korte pauze en de inhoud vloeit erin.
- Meldingen veren in, zijn omlaag weg te vegen en tonen "Hersteld" na Herstel.
- De grote titel vervaagt mee met scrollen en rekt licht als je verder dan bovenaan trekt.
- "Selecteer", "Alles" en "Klaar" zijn glazen capsules; de knoppen in de selectiebalk ook.
- Met "Verminder beweging" blijft alleen vervagen over.

Proef
- Schuiven tussen schermen met View Transitions staat achter `?vt=1`; zonder blijft de huidige overgang, die ook het vegen vanaf de rand doet.

## 1.21.0 — 2026-12-07

Uiterlijk
- Glas zoals in iOS 26, alleen op de navigatie: tabbalk, bovenbalk bij scrollen, sheets, menu's, meldingen en zwevende knoppen. Kaarten en lijsten blijven effen en goed leesbaar.
- Staat "Verminder transparantie" aan, dan zijn alle balken dekkend. Bij "Verhoog contrast" is het glas bijna dekkend.

iPhone
- De tabbalk is een zwevende capsule. In Safari staat hij net boven de balk van Safari, in dezelfde vormtaal. Scrol je omlaag en klapt Safari zijn balk in, dan schuift de tabbalk mee weg; omhoog scrollen brengt hem terug.
- Als app op het beginscherm zweeft de capsule boven het streepje onderin.
- Een sheet die half open staat, zweeft als glas. Helemaal open is hij effen.
- Selecteren in Transacties: de knoppen Bakje en Tag zweven als capsule boven de tabbalk.
- In Safari staat bovenaan Meer één rij "Zet Cents op je beginscherm", met de drie stappen. Weg te klikken.
- Transacties scrolt soepeler: de dagkopjes en de zoekbalk zijn niet meer doorschijnend.

Mac
- De zijbalk zweeft als paneel met afgeronde hoeken. De werkbalk wordt pas glas als er inhoud onder schuift.

## 1.20.1 — 2026-12-07

Creditcard
- Een kaartaankoop die na twee afrekeningen nog openstaat, telt niet meer als openstaand bij Nog te besteden en Vermogen. Beoordelen vraagt er één keer per kaart naar: Klopt of Bekijk.

Transacties
- Top winkels ziet er in Inzichten en bij een bakje hetzelfde uit, en een tik toont de betalingen.
- Op de iPhone staat het lijntje in Inzichten los van de tekst ernaast.
- Een filter op rekening, bakje, winkel of maand begint de lijst weer bovenaan.
- Checklist: bankkosten staan niet meer bij "Lijkt een vaste last".

Mac
- In de zijbalk verspringt de selectie meteen, zonder dat twee items even tegelijk oplichten.

## 1.20.0 — 2026-12-07

Potjes
- Ook met twee of meer spaarrekeningen staan de potjes weer in de blokken Maandpotjes, Jaarpotjes en Spaardoelen. Elk potje noemt zijn rekening, en bovenaan staan saldo en vrij geld per rekening.
- Een potje zonder rekening heet "Zonder rekening".

Vaste lasten
- Drie weergaven: Alle, Abonnementen en Checklist. Op de iPhone staan ze altijd op dezelfde plek. De kalender opent met de knop rechtsboven.
- "Controle" in Vaste lasten heet nu Checklist.
- Abonnementen: privé betaalde abonnementen staan apart in het totaal. Jaarbedragen staan per jaar. Een prijswijziging van de laatste drie maanden staat als ↑ +x% bij het abonnement. Contracten die al bij Abonnementen staan, staan er niet nog eens onder.
- Tik op een abonnement en je ziet zijn prijsverloop: elke prijs met datum, hoeveel duurder sinds het begin en wat je in totaal betaalde.
- Checklist: "Niet gevonden" staat rechts in de rij, oranje alleen bij wat bijna iedereen heeft. "Hebben we niet" kun je herstellen.

Transacties
- Inzichten: de lopende maand toont "tot nu toe", zonder oranje. Bij een andere maand blijft de vorige staan tot de nieuwe er is.
- Inzichten › Opvallend: een bakje opent binnen Transacties.
- "Nog te sorteren" staat onderaan de bakjes en opent Beoordelen. Overal heet het nu zo.
- De rij "te beoordelen" staat alleen nog bij Lijst. De teller is overal oranje.
- Beoordelen: de kaart Eigen geld toont de rekening en het eind van het rekeningnummer. Op de iPhone staan de knoppen onderaan, binnen bereik van je duim.
- Bij een betaling die al een vaste last is, staat geen "Markeer als abonnement" meer.

Instellingen
- Eigen regels: één + voor een nieuwe regel. Wat een regel verandert staat bovenaan de voorvertoning.
- Kleine bedragen, Koersen en Meldingen staan nu bij Instellingen › Algemeen.
- Slimme aannames en de rekening zelf tonen of een spaarrekening vast is of voor een ander.
- De bakjeskeuze heeft een zoekveld.

## 1.19.1 — 2026-12-07

Abonnementen blijven één abonnement
- Een abonnement dat duurder wordt of van abonnement wisselt (bijvoorbeeld van één persoon naar gezin) blijft één abonnement, met zijn prijsverloop. Twee abonnementen bij dezelfde winkel blijven twee.
- Wat je al bevestigde of op "Geen vaste last" zette, blijft zo. Ook als je later oudere bankbestanden importeert.
- Een abonnement dat je zelf invoert onthoudt zijn prijzen. Pas je het bedrag aan, dan kies je vanaf wanneer. Oude maanden houden hun oude prijs.
- Per abonnement weet Cents nu het prijsverloop, de stijging sinds het begin en wat je in totaal betaalde.

Creditcard-abonnementen kloppen beter
- Cents maakt geen kaartaankopen meer van vóór je eerste bankbestand. Een abonnement "sinds 2022" haalt je Creditcard-bakje niet meer leeg.
- Staat de aankoop in je creditcardbestand onder een andere naam (DPG MEDIA in plaats van Krant), dan telt hij nog steeds één keer. Ook als de betaaldag een paar dagen afwijkt.
- Een abonnement uit je creditcardbestand dat je ook zelf invoerde, staat er één keer in.
- Opgezegd op de betaaldag: die laatste betaling telt nog mee.
- Bij een nieuw abonnement kies je zelf of het met de creditcard of privé betaald wordt.

Getallen
- Een eigen of geleerde regel verplaatst nooit een overboeking of creditcardafrekening. Die zou anders dubbel tellen. De voorvertoning zegt hoeveel overboekingen blijven staan.
- Een regel op het nummer van een eigen rekening kan niet: die blijft een overboeking.
- Geld naar een rekening "Voor een ander" telt altijd als uitgave (Kinderen), ook als je het ooit zelf in Sparen zette.
- Komt een potje op de ene spaarrekening tekort terwijl er op de andere geld vrij is, dan zegt Potjes hoeveel je moet overboeken.
- Beoordelen vraagt alleen naar prijsstijgingen van de laatste drie maanden.
- Een bakje hoort bij hooguit één potje. Hangt een bakje nu aan twee potjes, dan vraagt Beoordelen welke het houdt.

Controle
- Algemene woorden zoals "gemeente" of "kosten" tellen alleen als de betaling in een vast bakje staat. Een paspoort bij de gemeente is geen gemeentelijke belasting.
- Nieuw in de lijst: VvE-bijdrage, studieschuld (DUO) en alimentatie.
- "Eenmalig in een vast bakje" toont geen betalingen meer die jaarlijks kunnen zijn.

## 1.19.0 — 2026-12-07

Eigen regels
- Slimme aannames is nu één lijst in drie delen: Eigen regels, Geleerd en Automatisch.
- Met + maak je een eigen regel: als de winkel, een woord in de omschrijving of de tegenrekening klopt, dan dit bakje. Kleine bedragen kunnen naar een ander bakje, en een tag kan erbij.
- Terwijl je de regel maakt zie je de eerste betalingen die passen (Alle N toont de rest) en wat er verandert: "Verandert 12 betalingen in 6 maanden".
- Een regel geldt ook voor betalingen die er al zijn. Zet "Ook op bestaande betalingen" uit om hem alleen vanaf vandaag te laten gelden.
- Na het bewaren kun je de regel met Herstel meteen weer weghalen. Alles staat dan weer zoals het was, ook de tags.
- Een eigen regel gaat voor wat Cents leerde. Sorteren en Beoordelen veranderen er niets aan. Kies je voor één betaling een ander bakje, dan geldt dat voor die ene betaling.
- Bij een betaling staat waarom hij in zijn bakje zit, zoals "Jouw regel: omschrijving bevat 'huur'". Ook staat er Maak regel…, en die zit ook in het rechtsklikmenu. De regel is dan al ingevuld.
- Onder + staan ook Rekening van ons (een rekening toevoegen) en Vaste last (een abonnement met de hand).

## 1.18.0 — 2026-12-07

Spaarrekeningen met een rol, en potjes per rekening
- Bij een spaarrekening kies je onder Vermogen › Wijzig waarvoor hij is: Sparen (je potjes), Vast of deposito, of Voor een ander. Dit vervangt de schakelaar Vaste rekening.
- Voor een ander, zoals een kinderrekening, is geen eigen geld. Wat je ernaartoe overmaakt telt als uitgave (bakje Kinderen). Het telt niet als gespaard en niet in potjes, buffer of vrij spaargeld, en Beoordelen vraagt er niet naar. In je vermogen staat hij apart en telt hij alleen mee als je dat aanzet.
- Een deposito blijft eigen geld: hij telt als gespaard en in je vermogen, zonder potjes.
- Heb je twee of meer spaarrekeningen met potjes, dan kies je per potje de rekening. Potjes staat dan per rekening, met het saldo en wat er vrij is. Een potje krijgt eerst geld van zijn eigen rekening; potjes zonder rekening en de buffer delen wat over is. Overboeken tussen twee rekeningen staat erbij als echte overboeking.
- Met één spaarrekening verandert er niets.

## 1.17.0 — 2026-12-07

Abonnementen en een controle van je vaste lasten
- Vaste lasten heeft twee nieuwe weergaven: Abonnementen en Controle. "Om naar te kijken" is opgegaan in Abonnementen.
- Abonnementen: alles wat loopt in één lijst, herkend uit de bank en wat je zelf toevoegde. Met het totaal per maand en per jaar, en per abonnement hoe vaak, de volgende betaling, sinds wanneer en hoe de prijs veranderde. Wat lijkt gestopt staat apart onder "Gestopt?". Contracten van langer dan een jaar staan eronder.
- Een abonnement dat je met de creditcard betaalt telt nu mee. Cents zet het op elke betaaldag als kaartaankoop in zijn bakje. Dat deel van de afrekening is dan verklaard en telt niet meer als Creditcard. Typ je dezelfde aankoop toch over, of staat hij in je creditcardbestand, dan telt hij één keer.
- Privé betaalde abonnementen staan in de lijst, maar tellen niet mee in je budget.
- Controle: een lijst met vaste lasten die bijna elk huishouden heeft, van huur en zorgverzekering tot streaming en cloudopslag. Per post zie je of Cents hem vond. Niet gevonden? Zoek de betalingen, voeg een abonnement toe of kies "Hebben we niet".
- Controle laat ook zien wat misschien in het verkeerde bakje staat: een eenmalige betaling in een vast bakje, en iets dat steeds terugkomt maar in een dagelijks bakje staat.

## 1.16.2 — 2026-12-07

Beoordelen: alle vragen op één plek
- Beoordelen is nu één rij vragen, met dezelfde kaarten, toetsen en Herstel als het sorteren van winkels. Het getal bij Transacties, in de zijbalk en op het tabje telt alle open vragen.
- Eerst: een overboeking naar of van je spaarrekening die in een uitgavebakje staat. De kaart laat zien dat die nu als uitgave telt; met één tik zet je hem in Sparen of Eigen rekeningen, of laat je hem zo.
- Dan de winkels zonder bakje, zoals voorheen.
- Dan een nieuw herkende vaste last: Ja of Geen vaste last. Wat Cents al kende vraagt hij niet opnieuw.
- Als laatste een nieuwe prijs: bij een gemarkeerd abonnement Overnemen of Klopt niet, bij een herkende vaste last die duurder werd Gezien. Prijsstijgingen staan daarom niet meer bij Vaste lasten onder "Om naar te kijken".
- Toetsen 2 tot 9 op de bakjes werkten na een overgeslagen winkel niet meer; dat is opgelost.

## 1.16.1 — 2026-12-07

Inzichten per maand
- Inzichten heeft nu twee standen: Maand en 12 mnd. Per maand zie je bovenaan dezelfde getallen als op Overzicht: inkomen, vaste lasten, dagelijks, gespaard en wat er over is. Met de pijltjes blader je door de maanden.
- Per bakje zie je het bedrag, het aandeel, wat normaal is en hoe het de afgelopen 12 maanden ging. Een bakje dat duidelijk boven normaal zit is oranje. Een deel van een verdeelde uitgave of waardeverlies staat erbij als "waarvan € X verdeeld".
- Daarnaast de grootste uitgaven en de winkels waar het meeste heen ging.
- Tik op een bakje voor de details. Met "Toon betalingen" zie je de betalingen van dat bakje in die maand.
- De kaart in Terugblik heet nu "Inzichten · 12 mnd".

## 1.16.0 — 2026-12-07

Nieuwe indeling: alles over je betalingen onder Transacties
- Transacties heeft nu drie weergaven: Lijst, Inzichten en Vaste lasten. Op de iPhone kies je ze bovenaan, op de Mac staan ze onder Transacties in de zijbalk.
- Winkels zonder bakje beoordeel je vanuit Transacties: een rij "14 winkels te beoordelen · Begin" boven de lijst. Het tabje Transacties op de iPhone toont hoeveel er wachten; op de Mac staat het getal bij Beoordelen.
- Inzichten is voorlopig het overzicht van de laatste 12 maanden. Een eigen weergave volgt.
- Besparen is geen apart scherm meer. Abonnementen, prijsstijgingen en contracten van langer dan een jaar staan bij Vaste lasten onder "Om naar te kijken". Achteraf betalen, bakjes boven vorig jaar en bankkosten staan bij Inzichten. Achteraf betalen meldt Cents ook op Overzicht.
- Meer is korter: Terugblik, Tags, Importeren, Instellingen en Uitleg. Bakjes beheren staat nu onder Instellingen.
- Oude links en bladwijzers blijven werken.

## 1.15.2 — 2026-12-07

Vaste rekening telt niet mee op Potjes
- Een vaste spaarrekening (deposito) telde mee in "erbij" op Potjes, maar niet in het geld dat over je potjes wordt verdeeld. Een storting op een deposito liet Potjes daardoor veel te veel sparen zien. Potjes kijkt nu alleen naar de spaarrekeningen waar je potjes op staan. Bij Gespaard op Overzicht en Terugblik telt de deposito gewoon mee.

## 1.15.1 — 2026-12-07

Potjes is je spaarrekening
- Potjes gaat nu alleen over je spaarrekening(en). Bovenaan staat hoeveel er gemiddeld per maand bij kwam, vergeleken met het advies. "Over" staat er niet meer: dat is een getal van je betaalrekening.
- Wat er bij kwam is gewoon hoeveel je spaarsaldo groeide (zonder rente), het getal dat je bank ook laat zien. Geld dat je eraf haalt voor de vakantie of de auto wordt niet meer teruggeteld; een jaarpotje middelt over het jaar uit.
- Het advies telt nu alles wat op de spaarrekening gespaard wordt: jaarpotjes, spaardoelen en de buffer. Alleen maandpotjes tellen niet mee, want die gaan binnen de maand heen en weer.
- Nieuw bij een beleggingsrekening: "Betalingen in Beleggen horen hierbij". Betalingen in het bakje Beleggen die naar een ander rekeningnummer gaan (zoals de bank van je broker), tellen dan als inleg op Vermogen.

## 1.15.0 — 2026-12-07

Eenvoudiger: één Gespaard, één Over
- Aflossing op de hypotheek telt nu als vaste last, net als het van je rekening gaat. "Over" is daardoor wat er echt overblijft, en de tegel Vaste lasten toont hetzelfde als het scherm Vaste lasten. Wat je aflost zie je als "waarvan aflossing" en als vermogensgroei op Vermogen en in Terugblik.
- "Gespaard" betekent overal hetzelfde: wat er netto op je spaar- en beleggingsrekeningen bijkwam, gelezen van de rekeningen zelf. Haal je geld van je spaarrekening voor een jaarpotje (de vakantie) of een bezitting (de auto), dan telt dat niet als minder sparen.
- Potjes: bovenaan staat één regel of jullie op koers zijn. Gespaard wordt vergeleken met het advies voor spaardoelen en de buffer, met wat er over is als bovengrens. Tik voor de getallen erachter. Maandpotjes zijn budget en jaarpotjes beoordeel je op hun eigen kaart, dus die staan er niet meer in. "Ruimte" is weg.
- Een potje toont alleen nog wat erin zit (als je het saldo invoerde) en wat er hoort te zitten. "Ingevoerd" is weg uit de kop.
- Overzicht is rustiger: de bovenste kaart toont alleen deze maand, het gemiddelde over 3 maanden staat op een eigen kaart en het tekort staat er één keer. In "Minder uitgeven" staat per bakje alleen nog wat er nog in zit.
- Jaaroverzicht staat nu onder Terugblik, als "Laatste 12 maanden".
- Vermogen heet bovenaan gewoon "Vermogen" en de creditcard staat met een minteken.
- De melding over overboekingen naar je spaarrekening noemt alleen nog overboekingen die echt als uitgave tellen, over dezelfde maanden als Gespaard.
- Uitleg is bijgewerkt naar deze definities.

## 1.14.1 — 2026-12-07

Gespaard klopt met je spaarrekening
- "Gespaard" op Potjes komt nu van de spaarrekening zelf: wat er netto bij kwam (zonder rente), gemiddeld per maand. Overboekingen die de betaalrekening toont maar die in het bankbestand van de spaarrekening (nog) ontbreken, tellen ook mee. Tot nu toe telde alleen het bakje Sparen; een overboeking naar je spaarrekening in een ander bakje viel daardoor weg.
- Daaronder staat waar het geld vandaan kwam: van de betaalrekening, van elders (een rekening die Cents niet kent), terug naar de betaalrekening.
- Nieuw: Cents zoekt overboekingen naar of van je spaarrekening die niet in Sparen staan (met de hand in een ander bakje gezet, of niet als overboeking herkend). Die telden als uitgave en drukten "Gem. over" en de Ruimte. Tik op de melding om ze te zien en zet ze met één knop in Sparen.

## 1.14.0 — 2026-12-07

Potjes: wat jullie echt sparen
- Bovenaan staan drie getallen: Gespaard (wat er gemiddeld per maand netto van je betaalrekening naar je spaarrekening gaat, over de laatste 3 volle maanden), Advies (wat de jaarpotjes en spaardoelen per maand vragen) en Ruimte (wat er per maand over is). Daaronder of jullie genoeg sparen voor het advies, of het advies past, en een waarschuwing als jullie meer sparen dan er gemiddeld over is.
- De potjes staan in drie blokken: Maandpotjes (elke maand erin en weer op, geen sparen), Jaarpotjes en Spaardoelen (met de buffer), elk met het totaal per maand.
- Elk potje toont zijn advies per maand. Bij een spaardoel dat achterloopt is dat wat nodig is om de datum te halen, met het bedrag dat nu is ingesteld erachter.
- "Nieuw maandpotje", "Nieuw jaarpotje" en "Nieuw spaardoel" openen het blad met die soort al gekozen.

## 1.13.6 — 2026-12-07

Bezitting in delen betaald
- Een auto met een aanbetaling en de rest (of in meer betalingen) hoort nu bij één bezitting. Kies bij een betaling onder Kosten "Bezitting" en dan de bezitting die al in Cents staat; geen tweede bezitting met een tweede waardeverlies meer. Geen van de betalingen telt als uitgave.
- De aankoopprijs groeit mee met de betalingen, tenzij je hem zelf hebt ingevuld. Het bezittingsblad toont alle betalingen. "Hoort niet bij …" maakt een betaling weer een gewone uitgave.
- Database: nieuwe tabel voor de extra betalingen (schema 18), gaat vanzelf bij het opstarten.

## 1.13.5 — 2026-12-07

Past het sparen?
- Een Maandpotje is geen sparen: het gaat er elke maand in en diezelfde maand weer uit, en die uitgaven zitten al in "Gem. over". Maandpotjes tellen niet meer mee in het spaarbedrag, of ze nu aan een bakje hangen of niet. Ze staan op een eigen regel: "Maandpotjes, geen sparen". 1.13.4 trok alleen terug wat in het gekoppelde bakje werd uitgegeven; een maandpotje zonder bakje ging er nog helemaal af.

## 1.13.4 — 2026-12-07

Past het sparen?
- Een Maand- of Seizoen-potje dat aan een bakje hangt (Boodschappen, Vakantie, Cadeaus) werd dubbel geteld: de uitgaven in dat bakje gaan al van "Gem. over" af, en het maandbedrag van het potje ging er nog eens af. Wat zulke potjes in dezelfde maanden betaalden telt nu weer mee, per maand hoogstens hun maandbedrag. De kaart toont het als "al uitgegeven uit potjes".

## 1.13.3 — 2026-12-07

Een senior designer keek mee op Mac en iPhone. Alle punten zijn afgewerkt.

Popups
- Bevestigen op de Mac: een compacte dialoog met twee even brede knoppen, de actie rechts.
- Sheets sluiten zonder dat je klik erna verloren gaat. De zijbalk reageert meteen na Esc.
- Een melding (toast) staat boven een open sheet, niet erachter.
- Abonnement, vastzetten en nieuw potje: nette marges, "Betaald met" als keuzechips, de emoji-kiezer ingeklapt tot je hem nodig hebt, een korte uitleg per soort potje.
- Uitleg: met een zoekveld, gegroepeerd (Algemeen, Vermogen, Woning en hypotheek), en hij opent bij het onderwerp van het scherm waar je bent.
- Menu's op de Mac: iconen in een kolom links. Lange namen worden netjes afgekapt.

Duidelijker
- Overzicht: "Bijvullen vandaag" of "Bijvullen vóór …", en de uitsplitsing telt op tot het bedrag (minder uitgeven + bijvullen).
- Potjes: een overboeking tik je aan en dan opent Saldi invoeren, met de bedragen al ingevuld.
- Vermogen: de verdeling staat als eigen blok boven de kaarten. Een creditcard toont het openstaande bedrag als positief getal.
- Rekening: het saldo als traplijn, met de laatste vijf betalingen eronder.
- Terug gaat altijd terug binnen hetzelfde tabblad. De zijbalk op de Mac brengt je altijd naar de lijst.
- Transactie: "Geldt voor" staat boven de bakjes, zodat je eerst kiest waarvoor het geldt.
- Huidige maand gemarkeerd in de maandkiezer en het periodefilter.

Afwerking
- Grafieken: assen in "€ 5k" vanaf € 10.000, met echt minteken.
- Transacties op de Mac: kolommen schuiven netjes in bij smallere vensters.
- Woning, Jaaroverzicht, Besparen, Aannames, Tags en Importgeschiedenis: bedragen in hele euro's waar het een schatting is, tekst die niet meer wordt afgekapt, iconen in Slimme aannames, "+ Nieuwe tag" onder de tagslijst, terugdraaien van een import onder een knop die verschijnt als je eroverheen beweegt (op de iPhone onder "…").
- Grotere tikvlakken voor links als "Alle" en voor het tonen en kopiëren van een IBAN.

## 1.13.2 — 2026-12-07

Getest met gesimuleerde huishoudens
- Nieuw: twee verzonnen huishoudens (een gezin met hypotheek, creditcard, twee salarissen en een extra aflossing; een huurder) met een vol jaar aan boekingen. Ze gaan als ASN-bankbestand door de echte import. Een eigen rekenmodel, los van Cents, controleert per maand inkomen, vaste lasten, dagelijks, sparen, aflossing, resultaat en elk bakje, plus Normaal, Tempo, het jaar, saldi, creditcard, hypotheekschuld, vermogen, buffer, vrij spaargeld en Nog te besteden. Ruim 640 getallen, allemaal gelijk.
- Salaris herkennen: een salaris op de 1e dat vóór een weekend vervroegd binnenkomt (vrijdag 31 oktober voor 1 november), werd nooit als salaris herkend. Nu wel.

## 1.13.1 — 2026-12-07

Overal hetzelfde getal
- Potjes: het blok op Overzicht en de Terugblik tonen nu het saldo dat je uit je bank-app invoert, net als Potjes. Een potje zonder doel staat niet meer als "€ 210 van € 0".
- Beleggen: Waarde min Ingelegd is nu altijd het Resultaat. Ontvangen dividend telt als opnieuw belegd, ook als Cents geen stortingen van je bank ziet.
- Overzicht: Vaste lasten en Dagelijks tellen in hele euro's op tot het totaal van "Waar het heen ging".
- Woning: het lopende jaar staat altijd in de jaartabel, ook in december als de laatste betaling al geweest is, als heel kalenderjaar. Extra aflossen zegt nu "Maandlast wordt € 96,75 (€ 10,75 minder)".
- Terugblik: "€ 1.598 minder" in plaats van "−€ 1.598 minder".
- Demo: rekent nu ook per bakje (inkomen en sparen), per tag, bij beleggingen, de creditcard en de hypotheek precies als de echte app.

## 1.13.0 — 2026-12-07

Een financieel adviseur keek mee: berekeningen, code en teksten zijn nagelopen en verbeterd.

Kloppende bedragen
- "Past het sparen?" telde de aflossing op je hypotheek als vrij geld. Dat geld staat niet meer op je rekening; het gaat er nu af.
- Een extra aflossing aan je hypotheekverstrekker telt nu helemaal als aflossing, niet grotendeels als woonlast.
- Eén vergeten creditcardaankoop verlaagde "Nog te besteden" maand na maand. Cents verwacht nu alleen een onverklaard bedrag als dat de laatste maanden vaker voorkwam.
- Een spaardoel waar je nog niets in hebt gestort staat niet meer "op schema".
- Het rendement over een periode op de fondspagina telt nu ook de winst uit verkopen mee.
- Beleggen: een verkoop zonder bekende aankoop (een onvolledige export) maakt de waarde niet meer negatief, en het rendement in % na een verkoop klopt weer.
- Salaris dat een paar dagen te vroeg binnenkomt telt in de maand waarvoor het bedoeld is, ook in de daggrafiek en de bakjeslijst.
- Jaaroverzicht: "per maand" deelt alleen door de volledige maanden.
- Een uitgave die je zelf invoerde en die later via de bank binnenkomt, wordt bij het importeren samengevoegd (zelfde rekening en bedrag, hooguit drie dagen verschil). Je bakje en notitie blijven.

Tekort voorkomen
- Cents knijpt alleen in de makkelijke bakjes (uit eten, winkelen, kleding, vrije tijd); boodschappen, verzorging en vervoer blijven buiten schot. De rest komt uit je buffer of vrij spaargeld.
- "Bijvullen vóór" noemt nu de dag dat je onder je ondergrens komt, niet het laagste punt, met één bedrag overal.

Buffer
- De buffer telt nu in maanden uitgaven (vaste lasten plus je normale dagelijkse uitgaven), niet alleen vaste lasten.

Woning
- Renteaftrek per kalenderjaar, alleen over aftrekbare leningdelen. Aflossingsvrij is sinds 2013 standaard niet aftrekbaar; per deel kun je dat aanpassen. De cijfers voor 2027 heten "voorlopig".
- Extra aflossen kijkt naar het rendement na belasting en zegt dat je geldverstrekker bepaalt of je maandlast omlaag gaat of je eerder klaar bent.
- Schuld tegenover woningwaarde gebruikt bij voorkeur je laatste taxatie. Een renteherziening op de eerste van de maand geldt vanaf die maand.
- Overwaarde, schuldvrij en netto heten "geschat" of "verwachting".

Teksten
- Eén naam per begrip: "Vaste lasten", "Resultaat", "Woning", "Niet gedekt" bij potjes; overal /mnd en /jaar en 12% zonder spatie. De Uitleg is bijgewerkt en zegt dat Cents geen persoonlijk advies geeft.

## 1.12.0 — 2026-12-05

Minder uitgeven
- Cents probeert een dreigend tekort nu helemaal op te vangen met minder uitgeven, in stappen van makkelijk naar moeilijk: uit eten, winkelen, kleding en vrije tijd tot 60% minder, daarna boodschappen, verzorging en vervoer tot 15%, daarna de makkelijke bakjes helemaal en de noodzakelijke tot de helft. Alleen wat dan nog overblijft moet van de spaarrekening komen.
- De kaart is klikbaar. De popup toont per bakje wat je normaal uitgeeft tot die dag, wat je hooguit nog kunt uitgeven en hoeveel per week, met een balk voor hoeveel minder dat is. Daaronder staat hoe het optelt (minder uitgeven, eventueel bijvullen, het tekort) en het maximum per dag. Tik op een bakje om het te openen.

## 1.11.1 — 2026-12-05

- Beleggingen: het rendement over een periode kon rood zijn terwijl je in de plus stond. Dat gebeurde als er meer gekocht was dan Cents aan overboekingen naar je broker zag, bijvoorbeeld door een storting van vóór je bankexport of herbelegd dividend. Ingelegd is nu nooit minder dan wat je aankopen en kosten nodig hadden (min dividend). Grafiek, rendement en Ingelegd kloppen weer met elkaar.

## 1.11.0 — 2026-12-05

Bijsturen in plaats van alleen "Tekort"
- Dreigt je betaalrekening voor je salaris onder de ondergrens te komen, dan zegt Cents nu wat je kunt doen: "Minder uitgeven tot 23 dec", met per bakje hoeveel minder en wat je er nog aan kunt uitgeven, en een maximum per dag. Wat al is uitgegeven telt niet: het gaat om de dagen tot het krapste moment.
- Eerst waar het makkelijk kan (uit eten, winkelen, kleding, vrije tijd), daarna een klein beetje bij boodschappen, verzorging en vervoer. Bakjes die uit een potje betalen blijven erbuiten.
- Is minder uitgeven niet genoeg, dan staat er "Bijvullen vóór …" met alleen het deel dat nog van je spaarrekening moet komen.

Potjes
- Een Jaar-potje werkt als een Maand-potje met een jaarcyclus: elke maand erin, één of een paar keer per jaar eruit (zoals onderhoud van de auto), daarna weer leeg voor de volgende ronde. In plaats van een "Piek" met een datum kies je de maand van de uitgave; die komt elk jaar terug. Een datum in een eerder jaar telt gewoon als die maand.

## 1.10.0 — 2026-12-05

Woning en hypotheek, veel uitgebreider
- Per leningdeel vul je vorm (annuïtair, lineair, aflossingsvrij), rente, rentevast tot, ingangsdatum, einddatum en hoofdsom in. Daarmee rekent Cents je hypotheek vooruit tot de einddatum.
- Nu: woningwaarde, schuld, overwaarde, afgelost, gemiddelde rente en wanneer je schuldvrij bent (of welke restschuld er overblijft).
- Schuld tegenover woningwaarde: je percentage met de risicoklassen 60–100%, hoeveel extra aflossen je nodig hebt voor de volgende klasse en wanneer je er vanzelf komt.
- Per maand: bruto maandlast als rente en aflossing, de renteaftrek min het eigenwoningforfait, de netto maandlast en een check tegen de afschrijving van je bank.
- Per jaar: schuld en betalingen (rente en aflossing) van je jaaropgaven en de verwachting tot het eind.
- Renteherziening: wat je maandlast doet als een rentevaste periode afloopt, met een rente die je zelf kiest.
- Extra aflossen: kies een leningdeel en bedrag en zie hoeveel lager je maandlast wordt, hoeveel rente je bespaart (ook na belasting), het netto rendement en je boetevrije ruimte per jaar.
- WOZ en woningwaarde: WOZ per jaar (met peildatum), taxatie of koopsom, met de stijging per jaar en sinds aankoop. Cents haalt WOZ-waarden niet automatisch op (dat staat de Wet WOZ niet toe), maar linkt naar het WOZ-waardeloket.
- Aannames (rente na herziening, aftrektarief, boetevrij %) zijn aan te passen. Uitleg staat onder (i).

## 1.9.0 — 2026-12-05

Een fonds openen, zoals in een beleggingsapp
- Bovenaan staan de tegel, de naam en de ticker met ISIN.
- In de grafiek staat bij elke aankoop een K en bij elke verkoop een V. Scrub je over zo'n punt, dan zie je hoeveel stuks en voor welk bedrag. Dezelfde markeringen staan in de grafiek van een beleggingsrekening.
- Wissel tussen Waarde (je positie, met aankoopwaarde) en Koers (alleen de koers van het fonds, met de koersverandering over de periode).
- Positie: aantal, laatste koers met datum, gemiddelde aankoopkoers, waarde, aankoopwaarde, rendement in euro en procent, dividend, kosten en het deel van je beleggingen.

## 1.8.0 — 2026-12-05

Beleggingen, zoals een beleggingsapp
- Onder de waarde staat het rendement over de gekozen periode in euro en procent, groen of rood, met "afgelopen maand", "afgelopen jaar" of "sinds begin". Wat je in die periode inlegde telt niet als winst. Bij scrubben loopt het mee tot die dag.
- De lijn kleurt groen bij winst en rood bij verlies. Nieuwe periode: 1M.
- Verdeling: één balk over je fondsen met het aandeel van elk.
- Posities: elk fonds met een gekleurde tegel (ticker of initialen), een leesbare naam ("Vanguard FTSE All-World"), aantal en koers, waarde en rendement in euro en procent.
- Rendement (totaal, koers, dividend, kosten, ingelegd) staat onder de posities.

## 1.7.1 — 2026-12-05

- Overzicht van een afgelopen maand: de grafiek onder "Over" of "Tekort" toont nu datzelfde getal dag voor dag (inkomen min vaste lasten min dagelijkse uitgaven). Een grote rekening zakt zichtbaar onder nul, extra inkomen zoals vakantiegeld trekt hem weer omhoog, en de lijn eindigt precies op het grote getal. De lopende maand blijft de dagelijkse uitgaven tegen normaal tonen.

## 1.7.0 — 2026-12-05

Potjes
- Cents koppelt geen overboekingen tussen betaal- en spaarrekening meer aan potjes. De potjescode, het herkennen op naam of trefwoord, geleerde koppelingen, "Nog te verdelen" en de potjeskeuze bij een overboeking zijn weg. Een potje volgt het saldo dat je uit de bank-app invoert en het bakje waaruit het betaalt. Oude boekingen blijven als geschiedenis staan.
- Een Maand-potje (zoals boodschappen) loopt elke maand leeg: geen "hoort", geen Tekort en nooit een overboeking van een ander potje. De ring toont wat er van het maandbedrag over is.
- Zonder ingevoerd saldo rekent een Maand-potje met het maandbedrag min wat het bakje deze maand uitgaf; zonder maandbedrag met wat het bakje gemiddeld per maand kost.

## 1.6.1 — 2026-12-05

- Nog te besteden: wat je uitgeeft in een bakje dat aan een potje gekoppeld is (zoals Boodschappen aan het boodschappenpotje), betaal je uit dat potje. Die uitgaven tellen niet meer mee als normale dagelijkse uitgaven van de betaalrekening, en het geld dat daarvoor van de spaarrekening terugkomt ook niet. Alleen het bakje bepaalt dit: overboekingen worden nooit aan een potje gekoppeld.
- Brandstof blijft een uitgave van de betaalrekening, ook als Auto & vervoer aan een autopotje hangt.
- In de opbouw heet de regel dan "Dagelijks, buiten potjes".

## 1.6.0 — 2026-12-05

Potjes
- Potjes hebben een soort: Maand (zoals boodschappen), Jaar met seizoen (zoals cadeaus en vakantie), Doel (bedrag en datum) of Buffer, met sjablonen en een optioneel bakje.
- Cents rekent per potje uit wat er nu hoort te staan en verdeelt je echte spaarsaldo over de potjes. Is er te weinig, dan gaat eerst wat binnenkort nodig is, dan de buffer, dan de rest naar verhouding.
- Saldi uit je bank-app invoeren in één scherm geeft een lijst overboekingen tussen potjes.
- "Splits af" maakt van één potje twee, bijvoorbeeld Hond en Hond later.

Vermogen
- Tik op een rekening, belegging, fonds, woning of pensioen voor het verloop in de tijd (3M · 1J · 5J · Alles).
- Beleggingen: waarde en inleg als twee lijnen, per fonds, per rekening en alles samen. Verkochte fondsen stoppen bij de verkoop.

Eén definitie per begrip
- Het Tekort en de waarschuwing voor de betaalrekening tonen hetzelfde bedrag en dezelfde dag, ook met een ondergrens.
- "Komt nog" loopt overal tot je salaris: Overzicht, Vaste lasten-tegel, Binnenkort en Kalender. Sparen telt in de Kalender niet meer als kosten.
- "Nog niet afgeschreven" is overal hetzelfde: een oranje klokje met de datum.
- Vaste lasten als % van je inkomen rekent met de hele hypotheekbetaling, net als het bedrag ernaast en de woonlasten.
- Eén "over per maand" en één vrij spaargeld voor Overzicht en Potjes. Geen buffer-voorstel meer als de buffer al gevuld is. Geen "zet in een potje" meer naast een tekort.

Minder tekst
- Eén (i)-knop opent de uitleg van alle woorden. Uitlegzinnen op de schermen zijn vervangen door balken, streepjes, grijs en labels.

## 1.5.0 — 2026-12-05

- Nieuw bakje Betaalverzoeken (📲): Tikkies en betaalverzoeken van de bank, betaald of ontvangen, komen daar vanzelf in, ook als er een naam bij staat. Tikkies die je eerder in Overig had gezet, verhuizen één keer mee. Een ontvangen tikkie telt als minder uitgegeven, niet als inkomen.
- Nog te besteden: een krapste dag die maar een paar euro onder het eindbedrag ligt, telt niet meer. Dan klopt het bedrag per dag weer met het grote getal.

## 1.4.1 — 2026-12-05

- Nog te besteden en de waarschuwing voor de betaalrekening spreken elkaar niet meer tegen. Komt de betaalrekening voor je salaris op een dag lager uit (vaste lasten vroeg, een toeslag later), dan is dat krapste moment het grote getal, met dezelfde datum als de waarschuwing. In de opbouw staat het als "Krapste dag".
- Het bedrag per dag onder Nog te besteden is nu wat je per dag extra hebt, bovenop je normale uitgaven. Daarmee meet het hetzelfde als het grote getal.

## 1.4.0 — 2026-12-05

- Extra inkomen: vakantiegeld, een dertiende maand of een bonus (in het bakje Salaris, per kwartaal, half jaar of jaar) staat op Vaste lasten onder een eigen kopje en telt niet meer mee in het vaste inkomen per maand.
- De betaaldag komt alleen nog van inkomen dat elke maand (of elke 2 of 4 weken) binnenkomt. Was vakantiegeld groter dan het salaris, dan rekende Nog te besteden tot eind mei en gaf het een groot tekort.
- Nog te besteden en de verwachting voor de maand tellen extra inkomen pas mee als het binnen is. Kinderbijslag per kwartaal blijft gewoon vast inkomen.

## 1.3.3 — 2026-11-19

- Koersen: vindt Yahoo een aandeel niet op ISIN (vaak bij Amerikaanse aandelen), dan zoekt Cents ook op ticker en op naam.
- Verkochte aandelen worden niet meer elke dag bijgewerkt: Cents haalt alleen nog ontbrekende koersen tot de verkoop op. Vindt Yahoo een verkocht aandeel niet, dan is dat geen fout.

## 1.3.2 — 2026-11-19

- Koersen: bij "Laatste poging lukte niet" staat nu waarom (per fonds, of de fout zelf), en "Nu bijwerken" meldt de reden direct. Een onverwachte fout overschrijft ook een oude melding, zodat je altijd de laatste ziet.

## 1.3.1 — 2026-11-19

- Koersen bijwerken na het toevoegen van eToro:
  - Eén fonds met een onverwacht antwoord breekt het bijwerken van de andere fondsen niet meer af.
  - Vraagt Yahoo om te wachten (te veel verzoeken), dan bewaart Cents wat het al had en gaat de volgende keer verder. Fondsen met een bekend symbool gaan eerst; hooguit 8 nieuwe opzoekacties per keer.
  - eToro-posities zonder ISIN zoekt Cents op ticker (ook als crypto-paar) of naam, niet op de eigen eToro-code. Vindt Yahoo er een niet, dan houdt Cents de koers uit je eToro-export aan en meldt dat niet als fout.

## 1.3.0 — 2026-11-19

- Markeer als abonnement: bij een transactie markeer je die betaling als abonnement. Cents volgt daarna precies de betalingen met dezelfde naam, tegenrekening, hetzelfde bedrag en dezelfde omschrijving (datums, maanden en nummers tellen niet mee), ook als het ritme niet helemaal klopt. Voor het bewaren zie je welke betalingen er gekoppeld worden.
- Een nieuw bedrag wordt nooit vanzelf overgenomen: bij de vaste last vraagt Cents "Is dat de nieuwe prijs?" en pas na "Nieuw bedrag overnemen" horen die betalingen erbij. Oude betalingen blijven gekoppeld.
- "Markering opheffen" in het detailscherm zet het terug. (Database-schema v14.)

## 1.2.1 — 2026-11-19

- Abonnementen die je met de hand toevoegt staan ook in de kalender (op hun verwachte dagen, niet in de totalen) en bij Besparen onder Abonnementen. Tik erop om ze te wijzigen.

## 1.2.0 — 2026-11-19

- Abonnementen met de hand: in Vaste lasten (+ → Abonnement toevoegen) voeg je abonnementen toe die Cents niet in je bankbestand ziet, zoals op de creditcard of een privérekening. Naam, bedrag, per week, 4 weken, maand of jaar, betaaldag, bakje en "betaald met". Ze staan onder een eigen kopje en tellen mee in het abonnementenoverzicht, maar niet in je vaste lasten of Nog te besteden (dat geld is al ergens anders geteld). Wijzigen, opzeggen en verwijderen met een tik. (Database-schema v13.)

## 1.1.5 — 2026-11-19

- Vaste lasten: een vast bedrag elke maand (zakgeld naar een privérekening) wordt herkend, ook als er naar dezelfde rekening veel losse bedragen van allerlei grootte gaan (dingen die privé zijn betaald en met de hand teruggeboekt). Die losse bedragen vormden samen met het zakgeld één onregelmatige groep; nu haalt Cents de betalingen met precies hetzelfde bedrag en een vast ritme eruit.

## 1.1.4 — 2026-11-19

- Vaste lasten: elke uitgaande overboeking met een rekeningnummer wordt herkend aan rekeningnummer én omschrijving, niet alleen wat Cents als persoon herkende. Inkomende overboekingen (salaris) blijven op rekeningnummer.
- Detailscherm van een vaste last: bij elke betaling staat de omschrijving uit je bankbestand, en "Toon alle betalingen" laat de hele lijst zien. Zo zie je wat Cents bij die vaste last telt.

## 1.1.3 — 2026-11-19

- Vaste lasten: de omschrijving van een overboeking aan een persoon hoeft niet precies gelijk te zijn. "Zakgeld", "Zakgeld Tim", "zakgeld tim nov 2025" en een typefout als "Zakgeldd" horen bij dezelfde vaste opdracht. Duidelijk andere omschrijvingen ("Bioscoop") blijven apart. Potjes op je eigen spaarrekening worden niet zo samengevoegd.

## 1.1.2 — 2026-11-19

- Vaste lasten: overboekingen aan een persoon worden herkend aan rekeningnummer én omschrijving. Een vaste opdracht ("Zakgeld") staat los van losse overboekingen naar dezelfde persoon, ook bij hetzelfde bedrag. Omschrijvingen die elke keer anders zijn, vallen terug op het rekeningnummer. Heeft één persoon zo meer vaste posten, dan heten ze "Naam · Omschrijving".

## 1.1.1 — 2026-11-19

- Vaste lasten: een maandelijkse overboeking aan een persoon (zakgeld) blijft een vaste last, ook als er tussendoor andere, losse overboekingen naar dezelfde persoon gaan. Die regel ("een winkel waar je ook los komt") geldt alleen nog voor winkels en restaurants.

## 1.1.0 — 2026-11-19

Financiële controle: alle adviezen van de review verwerkt. Sommige bedragen veranderen hierdoor.

- Hypotheek: bij de jaaropgave vul je "Waarvan extra afgelost" in. Extra (boetevrij) aflossen telt niet meer mee in hoe Cents elke gewone maandbetaling verdeelt over aflossing en rente, en de geschatte restschuld daalt niet meer te snel. (Database-schema v12.)
- Nog te besteden: het salaris telt nooit als "komt nog binnen", ook niet als het door een weekend vóór de ingestelde salarisdag binnenkomt.
- Geld dat binnenkomt zonder bakje (tikkie, terugbetaling, Marktplaats) maakt de dagelijkse uitgaven lager in plaats van het inkomen hoger. Vanaf € 500 telt het als inkomen tot je het sorteert.
- Vaste lasten als deel van je inkomen rekent zonder aflossing, net als Over of tekort. De buffer blijft rekenen met de hele betaling.
- Zonder vaste lasten valt Cents terug op het middelste bedrag (mediaan) van zes maanden in plaats van het gemiddelde.
- Uitleg: nieuwe of aangevulde woorden voor bestedingsbudget, sparen min opnemen, geld zonder bakje, vrij spaargeld zonder buffer-potje, rente tegenover dividend, de creditcard in je vermogen en extra aflossen.

## 1.0.3 — 2026-11-19

- Nog te besteden rekent met sparen min opnemen: wat tot je salaris nog naar je spaarrekening gaat, min wat terugkomt (zoals het wekelijks terugstorten uit een boodschappen-potje). Het blijft geen inkomen, maar het geld dat terugkomt telt wel mee.

## 1.0.2 — 2026-11-19

- Geld van en naar je eigen rekeningen (spaarrekening, potjes, wekelijks terugstorten) telt nooit als vast inkomen of als vaste last. In Vaste lasten staat het samen onder één kopje: "Sparen en potjes".
- Het salaris dat Cents voor de vooruitblik gebruikt, kan geen overboeking van je eigen spaarrekening meer zijn.

## 1.0.1 — 2026-11-19

- Hypotheek koppelen biedt geen betaling meer aan die al bij een andere schuld hoort. "Niet koppelen" krijgt een vinkje als het gekozen is.
- Schuld: eerdere bedragen staan met een minteken, net als het huidige bedrag.
- Sorteren: "Volgende" sorteert op vroegst of laatst eerst, "Hoe vaak" op vaakst eerst. Geen "Z–A" meer bij datums.
- Terugblik: "Aandeel" is een eigen sorteerkolom met het juiste label.
- Importgeschiedenis past op de iPhone: de regels lopen door en de knop heet "Terugdraaien".
- Mac: ⇧-klik voegt een reeks toe aan regels die je met ⌘ koos, zoals in de Finder.

## 1.0.0 — 2026-11-19

De eerste stabiele versie. Cents vervangt Firefly III voor een huishouden: bankbestanden importeren,
bakjes, vaste lasten, potjes, vermogen, hypotheek en inzichten, op de Mac en op de iPhone.

### Bugronde voor 1.0
- Vaste lasten: elke post is stabiel, ook als een betaling één keer naar een andere rekening ging.
  Een betaling aan het eind van de maand blijft aan het eind van de maand staan, en nummering verspringt niet meer.
- Vaste lasten via de creditcard tellen niet dubbel mee in de vooruitblik of in "te laat".
- "Te laat" wacht bij twee- en vierwekelijkse betalingen niet langer dan de helft van de periode, en negeert bedragen die sterk afwijken.
- Na een bulkwijziging laat de inspector de nieuwe bakjes zien.
- Een nieuwe zoekopdracht of filter begint bovenaan de lijst.
- Het blok Bezitting en de kostenverdeling passen binnen de inspector. Openen scrolt niet meer met de pagina mee.
- Popovers sluiten als je van scherm wisselt.
- Lange toelichtingen bij Vermogen lopen netjes af en duwen geen kaarten meer weg.
- Filters op bakje en tag blijven staan op de iPhone (het sluiten van het blad zette ze terug).
- Bedragvelden selecteren hun waarde bij een tik, zodat typen de waarde vervangt.
- Een nieuwe bezitting krijgt de naam van de winkel, niet altijd "Auto".
- Jaaroverzicht: de voetnoot loopt door op de volgende regel. Terugknoppen heten niet meer "Terug naar Terug".
- Jaaropgave: als bewaren nog niet kan, staat er wat je nog moet invullen.
- Een rooktest roept elk scherm aan na elk soort wijziging. Geen enkel antwoord mag een serverfout zijn.
- Het Docker-image krijgt ook het versielabel (`:1.0.0`) naast `:latest`.
