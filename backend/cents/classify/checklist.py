"""Checklist of common fixed costs and subscriptions in a Dutch household (Vaste lasten, 1.17).

Static library list: Cents shows per post whether it found it (a recurring item, or a payment in
the last year), so a household sees what may be missing or sorted wrongly. The posts follow the
fixed costs in the Nibud budget examples and the sources built on them:
- Nibud, minimumvoorbeeldbegrotingen (juli 2025): huur, energie, water, gemeentelijke heffingen,
  waterschapsheffingen, zorgverzekering, aansprakelijkheid/inboedel, telefoon/internet,
  contributies en abonnementen, vervoer, kinderopvang, onderwijs
  (https://www.nvvk.nl/ -> "nibud minimumvoorbeeldbegrotingen juli 2025")
- CBS, "Wat is genoeg om van te leven?" (2024, bijlage met de Nibud-posten)
  (https://www.cbs.nl/nl-nl/longread/rapportages/2024/wat-is-genoeg-om-van-te-leven-)
- KvK, privébegroting (https://www.kvk.nl/geldzaken/privebegroting/)
- NN, vaste lasten overzicht (https://www.nn.nl/Beter-met-geld/vaste-lasten-overzicht.htm)
The common subscriptions (streaming, cloud, maaltijdbox, scheermesjes, ...) are the well-known
Dutch services; keywords are matched as whole words on the (normalised) name of a payment.
`basic`: in (almost) every household budget (Nibud); the rest is common but optional.
`bakje`: any recurring payment in this bakje counts as found (the bakje means exactly this post).
`methods`: a payment of this kind (bank costs: `fee`) counts as found.
`weak`: generic or short words ("gemeente", "kosten", "ns") that count only for a recurring item
or a payment in a fixed-costs bakje (a passport at the gemeente is no gemeentelijke belasting).
The same list is in frontend/js/mock/mock.js (CHECKLIST); tests/test_checklist.py keeps them equal.
"""

from __future__ import annotations

SECTIONS = ["Wonen", "Verzekeringen", "Vervoer", "Telefoon en internet", "Abonnementen", "Overig"]

CHECKLIST: list[dict] = [
    # Wonen
    {"key": "huur-hypotheek", "name": "Huur of hypotheek", "section": "Wonen", "basic": True, "bakje": "wonen",
     "keywords": ["huur", "hypotheek", "woningcorporatie", "woonstichting", "verhuur"]},
    {"key": "energie", "name": "Energie", "section": "Wonen", "basic": True, "bakje": "energie",
     "keywords": ["energie", "eneco", "vattenfall", "essent", "greenchoice", "vandebron", "engie", "oxxio",
                  "budget energie", "frank energie", "zonneplan", "tibber", "energiedirect", "pure energie"]},
    {"key": "water", "name": "Drinkwater", "section": "Wonen", "basic": True,
     "keywords": ["vitens", "evides", "dunea", "pwn", "brabant water", "waternet", "wml", "oasen", "wmd",
                  "waterbedrijf", "drinkwater"]},
    {"key": "gemeente", "name": "Gemeentelijke belastingen", "section": "Wonen", "basic": True,
     "keywords": ["gemeentelijke belastingen", "belastingsamenwerking", "bsgw", "svhw", "bghu", "gbtwente", "afvalstoffenheffing", "rioolheffing", "ozb"], "weak": ["gemeente", "gbt"]},
    {"key": "vve", "name": "VvE-bijdrage", "section": "Wonen",
     "keywords": ["vereniging van eigenaren", "vve bijdrage", "servicekosten vve"], "weak": ["vve"]},
    {"key": "waterschap", "name": "Waterschapsbelasting", "section": "Wonen", "basic": True,
     "keywords": ["waterschap", "hoogheemraadschap", "wetterskip", "waterschapsbelasting"]},
    # Verzekeringen
    {"key": "zorg", "name": "Zorgverzekering", "section": "Verzekeringen", "basic": True,
     "keywords": ["zorgverzekering", "zilveren kruis", "vgz", "menzis", "ditzo", "zekur", "dsw", "unive zorg", "fbto zorg", "ohra zorg", "a s r zorg", "anderzorg", "salland", "zorg en zekerheid", "stad holland"], "weak": ["iza", "cz"]},
    {"key": "aansprakelijkheid", "name": "Aansprakelijkheidsverzekering", "section": "Verzekeringen", "basic": True,
     "keywords": ["aansprakelijkheid", "aansprakelijkheidsverzekering", "avp"]},
    {"key": "inboedel", "name": "Inboedel- en opstalverzekering", "section": "Verzekeringen", "basic": True,
     "keywords": ["inboedel", "opstal", "woonverzekering", "inboedelverzekering", "opstalverzekering"]},
    {"key": "autoverzekering", "name": "Autoverzekering", "section": "Verzekeringen",
     "keywords": ["autoverzekering", "casco", "wa verzekering"]},
    {"key": "reis", "name": "Reisverzekering", "section": "Verzekeringen",
     "keywords": ["reisverzekering", "doorlopende reisverzekering"]},
    {"key": "rechtsbijstand", "name": "Rechtsbijstand", "section": "Verzekeringen",
     "keywords": ["rechtsbijstand", "arag", "achmea rechtsbijstand"], "weak": ["das"]},
    {"key": "uitvaart", "name": "Uitvaart- of overlijdensrisicoverzekering", "section": "Verzekeringen",
     "keywords": ["uitvaart", "uitvaartverzekering", "overlijdensrisico", "dela", "monuta", "yarden"]},
    {"key": "huisdier", "name": "Huisdierverzekering", "section": "Verzekeringen",
     "keywords": ["huisdierverzekering", "petplan", "dierenverzekering"]},
    # Vervoer
    {"key": "wegenbelasting", "name": "Wegenbelasting", "section": "Vervoer",
     "keywords": ["motorrijtuigenbelasting", "wegenbelasting", "mrb"]},
    {"key": "lease", "name": "Autolease", "section": "Vervoer",
     "keywords": ["private lease", "leaseplan", "ayvens", "directlease", "justlease"], "weak": ["lease"]},
    {"key": "ov", "name": "OV-abonnement", "section": "Vervoer",
     "keywords": ["ns reizigers", "ov chipkaart", "translink", "ovpay", "gvb", "arriva", "qbuzz", "connexxion", "keolis"], "weak": ["ns", "ret", "htm"]},
    # Telefoon en internet
    {"key": "mobiel", "name": "Mobiel abonnement", "section": "Telefoon en internet", "basic": True,
     "keywords": ["kpn", "vodafone", "t mobile", "odido", "simyo", "lebara", "tele2", "youfone", "hollandsnielsen", "budget mobiel", "lycamobile"], "weak": ["ben", "mobiel", "simpel"]},
    {"key": "internet", "name": "Internet en tv", "section": "Telefoon en internet", "basic": True,
     "keywords": ["ziggo", "kpn", "odido", "caiway", "freedom internet", "canal digitaal", "solcon", "glaspoort"], "weak": ["internet", "delta"]},
    # Abonnementen
    {"key": "streaming", "name": "Streaming (films en series)", "section": "Abonnementen",
     "keywords": ["netflix", "disney", "videoland", "hbo max", "prime video", "amazon prime", "viaplay", "skyshowtime", "npo plus", "apple tv"], "weak": ["max"]},
    {"key": "muziek", "name": "Muziek", "section": "Abonnementen",
     "keywords": ["spotify", "apple music", "deezer", "tidal", "youtube premium", "youtube"]},
    {"key": "cloud", "name": "Cloudopslag (iCloud, Google One)", "section": "Abonnementen",
     "keywords": ["icloud", "apple com bill", "google one", "google storage", "dropbox", "onedrive",
                  "microsoft 365", "proton"]},
    {"key": "apps", "name": "Apps, software en games", "section": "Abonnementen",
     "keywords": ["adobe", "1password", "chatgpt", "openai", "playstation", "xbox", "nintendo", "microsoft",
                  "app store", "google play"]},
    {"key": "krant", "name": "Krant of tijdschrift", "section": "Abonnementen",
     "keywords": ["volkskrant", "nrc", "telegraaf", "trouw", "parool", "algemeen dagblad", "dpg media", "mediahuis", "fd mediagroep", "blendle", "readly", "tijdschrift"], "weak": ["krant"]},
    {"key": "maaltijdbox", "name": "Maaltijdbox", "section": "Abonnementen",
     "keywords": ["hellofresh", "marley spoon", "ekomenu", "factor"]},
    {"key": "scheermesjes", "name": "Scheermesjes en verzorging", "section": "Abonnementen",
     "keywords": ["gillette", "dollar shave", "harrys", "wilkinson", "scheermes", "scheermesjes"]},
    # Overig
    {"key": "sport", "name": "Sport (sportschool, club)", "section": "Overig",
     "keywords": ["basic fit", "sportcity", "anytime fitness", "fit for free", "trainmore", "sportschool",
                  "fitness", "tennis", "voetbal", "hockey", "golf", "zwembad"]},
    {"key": "contributie", "name": "Contributies en lidmaatschappen", "section": "Overig",
     "keywords": ["contributie", "lidmaatschap", "anwb", "fnv", "cnv", "vakbond"], "weak": ["vereniging"]},
    {"key": "kinderopvang", "name": "Kinderopvang", "section": "Overig", "bakje": "opvang-school",
     "keywords": ["kinderopvang", "bso", "gastouder", "kdv", "kinderdagverblijf"]},
    {"key": "school", "name": "School en studie", "section": "Overig",
     "keywords": ["ouderbijdrage", "schoolgeld", "collegegeld", "wijsneus"], "weak": ["school"]},
    {"key": "studieschuld", "name": "Studieschuld (DUO)", "section": "Overig",
     "keywords": ["dienst uitvoering onderwijs", "studieschuld", "studielening"], "weak": ["duo"]},
    {"key": "alimentatie", "name": "Alimentatie", "section": "Overig",
     "keywords": ["alimentatie", "kinderalimentatie", "partneralimentatie"]},
    {"key": "goede-doelen", "name": "Goede doelen", "section": "Overig",
     "keywords": ["unicef", "kwf", "rode kruis", "artsen zonder grenzen", "greenpeace", "wnf", "natuurmonumenten",
                  "amnesty", "war child", "hartstichting", "oxfam", "novib", "goede doel", "donatie"]},
    {"key": "loterij", "name": "Loterij", "section": "Overig",
     "keywords": ["postcode loterij", "staatsloterij", "vriendenloterij", "bankgiro loterij", "lotto"]},
    {"key": "bankkosten", "name": "Bankkosten", "section": "Overig", "basic": True, "methods": ["fee"],
     "keywords": ["bankkosten", "kosten betaalrekening", "betaalpakket"], "weak": ["kosten", "bank"]},
]
