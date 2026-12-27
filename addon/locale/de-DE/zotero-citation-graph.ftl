# Citation Graph for Zotero -- deutsche Übersetzung.
#
# Siehe locale/en-US/zotero-citation-graph.ftl für die Quelle und für die Regeln: eine
# Nachricht pro Zeile, Variablen als { $name }, Plurale als Selektor, dessen
# Varianten und schließende Klammer je eine eigene Zeile haben. Deutsch hat
# dieselben zwei CLDR-Kategorien wie Englisch (one, other).
#
# Die Seitenleiste schreibt wie Zotero: jede Beschriftung beginnt groß, im
# Englischen die Abschnittstitel zudem in Title Case.


## Das Sammlungsmenü.

zotero-citation-graph-view-citation-graph =
    .label = Zitationsgraph anzeigen


## Die Abschnitte der Seitenleiste.

zotero-citation-graph-section-collapse = Abschnitt einklappen
zotero-citation-graph-section-expand = Abschnitt anzeigen

zotero-citation-graph-section-physics = Graphphysik
zotero-citation-graph-section-energy = Energie
zotero-citation-graph-section-forces = Kräfte anpassen
zotero-citation-graph-section-items = Eintragsauswahl
zotero-citation-graph-section-display = Graphdarstellung
zotero-citation-graph-section-strategies = Referenzstrategien

zotero-citation-graph-scope-subcollections = Untersammlungen
zotero-citation-graph-scope-subcollections-hint = Einträge aus allen Untersammlungen einbeziehen
zotero-citation-graph-scope-external = Externe Referenzen
zotero-citation-graph-scope-external-hint = Zitierte Arbeiten anzeigen, die nicht in diesem Graphen sind
zotero-citation-graph-scope-min-cites = Zitiert von ≥
zotero-citation-graph-scope-min-cites-hint = Externe Referenzen ausblenden, die von weniger als so vielen deiner Einträge zitiert werden
zotero-citation-graph-scope-enrich = Metadaten abfragen
zotero-citation-graph-scope-enrich-hint = Zitationszahlen sowie Titel und Autoren externer Referenzen nachschlagen (nutzt die OpenAlex-API)
zotero-citation-graph-scope-enrich-done-hint = Alle Arbeiten in diesem Graphen wurden abgefragt. Die Pfeile fragen OpenAlex erneut.
zotero-citation-graph-scope-enrich-running-hint = OpenAlex wird abgefragt…
zotero-citation-graph-scope-enrich-again = Alle erneut abfragen
zotero-citation-graph-scope-enrich-wait-hint = Nach der ersten Abfrage verfügbar
zotero-citation-graph-scope-enrich-again-hint = OpenAlex erneut nach aktuellen Titeln, Autoren und Zitationszahlen fragen

zotero-citation-graph-scope-hide-external-names = Externe Namen ausblenden
zotero-citation-graph-scope-hide-external-names-hint = Externe Referenzen im Graphen nicht beschriften, sodass sie unbeschriftete Punkte bleiben.

zotero-citation-graph-color-by = Knotenfarbe
zotero-citation-graph-color-by-year = Jahr
zotero-citation-graph-color-by-collection = Sammlung
zotero-citation-graph-color-by-cluster = Teilgebiet
zotero-citation-graph-color-by-author = Erstautor
zotero-citation-graph-color-by-publication = Publikation
zotero-citation-graph-color-by-type = Eintragsart

zotero-citation-graph-size-by = Knotengröße
zotero-citation-graph-size-by-here = Hier zitiert
zotero-citation-graph-size-by-global = Zitationen weltweit

zotero-citation-graph-layout = Layout
zotero-citation-graph-layout-even = Gleichmäßig
zotero-citation-graph-layout-classic = Klassisch
zotero-citation-graph-layout-hint = Gleichmäßig hält jeden Eintrag etwa gleich weit von seinen Nachbarn entfernt. Klassisch ist das Layout vor 0.79.0: dichte Cluster, unverbundene Einträge in einem Ring darum.

zotero-citation-graph-link-pull = Kantenzug
zotero-citation-graph-link-pull-hint = Wie stark eine Kante ihre beiden Knoten zusammenzieht. Niedriger zieht einen dichten Graphen auseinander.

zotero-citation-graph-center-pull = Mittelzug
zotero-citation-graph-center-pull-hint = Wie stark die Mitte der Fläche jeden Knoten hält. Bei 0 treiben unverbundene Einträge davon; höher packt den Graphen enger zusammen.

# Die Stärke aller Anker zugleich, nicht die eines einzelnen: die Fähnchen
# stehen auf der Fläche, aber wie stark sie ziehen, ist eine Layout-Einstellung
# wie die beiden darüber.
zotero-citation-graph-group-pull = Gruppenzug
zotero-citation-graph-group-pull-hint = Wie stark jeder Anker die Einträge anzieht, die er benennt. Bei 0 benennen sie sie, ohne sie zu bewegen.

zotero-citation-graph-pin-pull = Nadelzug
zotero-citation-graph-pin-pull-hint = Wie viel stärker die Kanten eines angehefteten Knotens ziehen. Bei 0 hält eine Nadel nur den Knoten, auf dem sie steckt.
zotero-citation-graph-drag-alpha = Ziehenergie
zotero-citation-graph-drag-alpha-hint = Wie stark ein gezogener Knoten den übrigen Graphen aufrührt. Bei 0 bewegt sich nur der Knoten, den du ziehst; bei 1 antwortet das ganze Layout.
zotero-citation-graph-hold = In Bewegung halten
zotero-citation-graph-hold-hint = Hält das Layout auf gleichbleibender Energie in Arbeit, so wie während ein Knoten gehalten wird. Bei 0 ist es aus; höher köchelt stärker. Es hält von selbst nie an.
zotero-citation-graph-hold-off = aus
zotero-citation-graph-settle = Stopp bei Energie
zotero-citation-graph-settle-hint = Die Energie, unter der das Layout anhält. Höher hält früher an, bevor jeder Knoten seinen Platz gefunden hat; bei 0 hält es nie an.
zotero-citation-graph-settle-never = nie

zotero-citation-graph-item-pane-failed = Zoteros Infobereich konnte hier nicht geöffnet werden.

zotero-citation-graph-perf-mode = Leistungsmodus
zotero-citation-graph-perf-hint = Zeichnet einen großen Graphen schneller: das Layout wird einmal gesetzt und bleibt stehen, statt fünfzehn Sekunden lang einzuschwingen, und Kanten geben Pfeile, Krümmung und Strategiefarben auf. Namen bleiben unangetastet, und Knoten lassen sich weiterhin ziehen – und bleiben liegen, wo sie fallen gelassen werden. Die Schieber darunter haben nichts zu tun, solange er aktiv ist.

zotero-citation-graph-filter-placeholder = Filter — Autor:, Jahr:, …
zotero-citation-graph-filter-hint = Ein Begriff oder feld:wert. Filter stapeln sich: jeder engt weiter ein.

zotero-citation-graph-min-confidence = Mindestkonfidenz
zotero-citation-graph-color-edges = Kanten nach Strategie färben
zotero-citation-graph-edge-tips = Kantendetails beim Überfahren
zotero-citation-graph-hide-isolated = Unverbundene ausblenden
zotero-citation-graph-isolate-depth = Isolationstiefe
zotero-citation-graph-isolate-depth-hint = Wie viele Kanten weit um einen isolierten Knoten herum hell bleibt. 0 zeigt nur die isolierten Knoten selbst.
zotero-citation-graph-rebuild = Neu aufbauen
zotero-citation-graph-autobuild = Autoaufbau

# Kurzinfos für die Bedienelemente der Seitenleiste.
zotero-citation-graph-min-confidence-hint = Kanten ausblenden, die unsicherer sind als dieser Wert. Jede Strategie bewertet, wie sicher sie sich jeder gefundenen Kante ist; bei 0 werden alle gezeichnet.
zotero-citation-graph-color-edges-hint = Jede Kante in der Farbe der stärksten Strategie zeichnen, die sie gefunden hat. Aus: Jede Kante wird im selben Grau und in derselben Breite gezeichnet, egal wie sicher sie ist.
zotero-citation-graph-edge-tips-hint = Jede Strategie, die eine Kante gefunden hat, und ihre DOI nennen, sobald der Zeiger darauf ruht. Aus werden Kanten gar nicht erst überfahren, sodass in einem dichten Graphen nichts dem Zeiger hinterherläuft.
zotero-citation-graph-hide-isolated-hint = Einträge weglassen, die im aktuell gefilterten Graphen keine Kante mehr haben.
zotero-citation-graph-size-by-hint = Was die Größe eines Knotens zeigt: wie viele Einträge hier ihn zitieren oder wie oft er weltweit zitiert wird (führt „Metadaten abfragen“ aus).
zotero-citation-graph-color-by-hint = Was die Farbe eines Knotens zeigt. Die Legende darunter listet die sichtbaren Farben.
zotero-citation-graph-rebuild-hint = Den Graphen aus diesen Einträgen in ihrem jetzigen Stand neu aufbauen.
zotero-citation-graph-rebuild-pending-hint = Die Optionen haben sich geändert, seit dieser Graph aufgebaut wurde. Ihn aus diesen Einträgen in ihrem jetzigen Stand neu aufbauen.
zotero-citation-graph-autobuild-hint = Neu aufbauen, sobald sich eine Option ändert, die das erfordert. Aus wird nichts neu abgeleitet, bis du auf „Neu aufbauen“ drückst.
zotero-citation-graph-strategy-pdf-links-hint = DOI-Hyperlinks in deinen PDFs. Abwählen blendet die Kanten aus, die nur diese Strategie gefunden hat.
zotero-citation-graph-strategy-text-doi-hint = DOIs in den Literaturverzeichnissen im indexierten Text deiner Einträge. Abwählen blendet die Kanten aus, die nur diese Strategie gefunden hat.
zotero-citation-graph-strategy-title-match-hint = Titel von Einträgen dieses Graphen, gefunden im Literaturverzeichnis eines anderen Eintrags. Abwählen blendet die Kanten aus, die nur diese Strategie gefunden hat.
zotero-citation-graph-strategy-locator-match-hint = Literaturangaben ohne Titel und ohne DOI, erkannt an Zeitschrift, Band und Seite, die sie sehr wohl nennen. Abwählen blendet die Kanten aus, die nur diese Strategie gefunden hat.
zotero-citation-graph-strategy-openalex-hint = Die Werke, die OpenAlex als von einem Eintrag zitiert führt. Abwählen blendet die Kanten aus, die nur diese Strategie gefunden hat.
zotero-citation-graph-strategy-openalex-run = OpenAlex-Referenzen
zotero-citation-graph-strategy-openalex-run-hint = OpenAlex fragen, welche Arbeiten jeder Eintrag mit DOI zitiert. So findet sich auch die Literatur von PDFs, die keine DOIs verlinken oder abdrucken (nutzt die OpenAlex-API; Antworten werden 30 Tage zwischengespeichert). Die externen Referenzen, die dabei gefunden werden, bekommen nur mit „Metadaten abfragen“ einen Namen.
zotero-citation-graph-strategy-ref-strings-hint = Arbeiten, die in den Literaturverzeichnissen deiner Texte genannt werden, aus dem Text der Einträge selbst gelesen. Abwählen, um die Kanten auszublenden, die nur diese Strategie gefunden hat.
zotero-citation-graph-strategy-ref-strings-run = Literaturangaben lesen
zotero-citation-graph-strategy-ref-strings-run-hint = Jeden Eintrag in den Literaturverzeichnissen deiner Texte lesen und die genannten Arbeiten aufnehmen – auch die ganz ohne DOI. Zum Anzeigen ist „Externe Referenzen“ nötig. Funktioniert offline; es entstehen neue Knoten statt nur Kanten, daher wird beim Ankreuzen neu gebaut.
zotero-citation-graph-strategy-other-hint = Abwählen blendet die Kanten aus, die nur diese Strategie gefunden hat.
# Wie jede Strategie heißt: in ihrer Zeile im Panel, im Tooltip einer Kante und
# in der Legende einer exportierten Abbildung.
zotero-citation-graph-strategy-name-pdf-links = PDF-Links
zotero-citation-graph-strategy-name-text-doi = DOIs im Text
zotero-citation-graph-strategy-name-title-match = Titelabgleich
zotero-citation-graph-strategy-name-locator-match = Fundstellenabgleich
zotero-citation-graph-strategy-name-openalex = OpenAlex
zotero-citation-graph-strategy-name-ref-strings = Gelesene Literaturangaben

zotero-citation-graph-reframe-hint = Ganzen Graphen einpassen

## Die obere Leiste: die beiden Bereichsschalter und das Suchfeld.

zotero-citation-graph-side-toggle-hide = Seitenleiste ausblenden
zotero-citation-graph-side-toggle-show = Seitenleiste einblenden

zotero-citation-graph-pane-toggle-show = Infobereich einblenden

zotero-citation-graph-export-hint = Graphen exportieren
zotero-citation-graph-isolation-chip = Isoliert: { $count } Knoten · Tiefe { $depth }

zotero-citation-graph-search-placeholder = Suchen
# Die Taste, die zur Auswahl hinzufügt, wie die Hinweise sie nennen: { $mod }
# in einer Meldung ist eine dieser beiden, je nach Plattform.
zotero-citation-graph-key-mod = Strg
zotero-citation-graph-key-mod-mac = ⌘
zotero-citation-graph-search-hint = Eine Arbeit auf der Fläche finden und ansteuern ({ $mod }+F). Das filtert den Graphen nicht — das tun die Erweiterte Suche ({ $mod }+Umschalt+F) und das Filterfeld in der Seitenleiste.
zotero-citation-graph-search-mode = Schnellsuche-Modus
zotero-citation-graph-search-advanced = Erweiterte Suche
zotero-citation-graph-adv-collapse = Erweiterte Suche einklappen
zotero-citation-graph-adv-expand = Erweiterte Suche ausklappen
zotero-citation-graph-adv-close = Erweiterte Suche schließen
zotero-citation-graph-search-clear = Leeren
zotero-citation-graph-search-empty = Keine angezeigte Arbeit passt dazu


## Statuszeile.

zotero-citation-graph-status-loading = Wird geladen…
zotero-citation-graph-status-rebuilding = Wird neu aufgebaut…
zotero-citation-graph-status-looking-up = Arbeiten werden nachgeschlagen…
zotero-citation-graph-bad-payload = Ungültige Daten: { $message }

zotero-citation-graph-progress-step = Schritt { $step } von { $steps } · { $text }
zotero-citation-graph-progress-count = { NUMBER($done) } / { NUMBER($total) }
zotero-citation-graph-progress-stop = Stoppen
zotero-citation-graph-progress-stop-hint = Diesen Aufbau stoppen und behalten, was er bisher gefunden hat

zotero-citation-graph-scene-reading = Paper lesen…
zotero-citation-graph-scene-authors = Autorennamen raten…
zotero-citation-graph-scene-laundry = DOIs waschen und schleudern…
zotero-citation-graph-scene-handwriting = Unleserliche Handschrift entziffern…
zotero-citation-graph-scene-fonts = Schriftwahl beurteilen…
zotero-citation-graph-scene-experiment = Im Experiment herumstochern…
zotero-citation-graph-scene-world = Die Welt ein bisschen besser machen…
zotero-citation-graph-scene-connecting = Knoten verknüpfen…
zotero-citation-graph-scene-friends = Freunde für isolierte Knoten suchen…
zotero-citation-graph-scene-newton = Newton mit Äpfeln bewerfen…
zotero-citation-graph-scene-catching = Paper aus dem Wind fangen…

zotero-citation-graph-stats-items = { $shown } / { $total } Einträge
zotero-citation-graph-stats-outside = { $count } extern
zotero-citation-graph-stats-named = ({ $count } benannt)
zotero-citation-graph-stats-edges = { $count ->
        [one] { $count } Kante
       *[other] { $count } Kanten
    }
zotero-citation-graph-stats-building = Wird aufgebaut…
zotero-citation-graph-stats-stopped = vorzeitig gestoppt
zotero-citation-graph-canvas-label = Zitationsgraph: { $stats }
zotero-citation-graph-stats-of-picked = { $shown } von { $picked } ausgewählten


## Die Legende.

zotero-citation-graph-legend-outside = Externe Referenzen
zotero-citation-graph-legend-no-date = Ohne Datum
zotero-citation-graph-legend-more = +{ $count } weitere
zotero-citation-graph-legend-row-hint = { $label } — { $count ->
        [one] { $count } Knoten
       *[other] { $count } Knoten
    }
zotero-citation-graph-legend-cluster-quality = { $count ->
        [one] { $count } Teilgebiet
       *[other] { $count } Teilgebiete
    }, Modularität { $q }
zotero-citation-graph-legend-collection-shared = { $count ->
        [one] { $count } Eintrag liegt in mehreren Sammlungen: er wird in Segmente geteilt und unter jeder gezählt
       *[other] { $count } Einträge liegen in mehreren Sammlungen: jeder wird in Segmente geteilt und unter jeder gezählt
    }

zotero-citation-graph-color-no-collection = (Keine Sammlung)
zotero-citation-graph-color-no-cluster = (Kein Teilgebiet)
zotero-citation-graph-color-cluster-n = Teilgebiet { $n }
zotero-citation-graph-color-no-author = (Kein Autor)
zotero-citation-graph-color-no-publication = (Keine Publikation)
zotero-citation-graph-color-unknown-type = (Unbekannte Art)


## Kurzinfos an den Knoten.

# Der Tooltip eines Knotens ist eine Karte mit bis zu drei Zeilen: der Titel;
# wer, wann und wo, mit „ · “ verbunden; und die Zahlen, ebenso verbunden.
zotero-citation-graph-tooltip-not-in-collection = Nicht in diesem Graphen
# Die Zahl setzt die Seite fett: { NUMBER($count) } in jeder Variante
# behalten, die eine Zahl zeigt. NUMBER() gruppiert die Ziffern deutsch (3.904);
# der Selektor bleibt $count.
zotero-citation-graph-tooltip-cited-here = { $count ->
        [0] Hier von keinem Eintrag zitiert
        [one] Hier von { NUMBER($count) } Eintrag zitiert
       *[other] Hier von { NUMBER($count) } Einträgen zitiert
    }
zotero-citation-graph-tooltip-cited-global = { NUMBER($count) } weltweit
zotero-citation-graph-tooltip-citations-total = { $count ->
        [one] { NUMBER($count) } Zitation insgesamt
       *[other] { NUMBER($count) } Zitationen insgesamt
    }
zotero-citation-graph-tooltip-pinned = angeheftet
zotero-citation-graph-tooltip-et-al = { $names } u. a.

# Was die drei Gesten auf einem Eintrag tun. Wird einmal pro Profil in der
# Statuszeile gezeigt, wenn der erste Graph aufgebaut ist.
zotero-citation-graph-hint-gestures = Klick auf einen Eintrag wählt ihn aus ({ $mod } fügt hinzu) · Doppelklick isoliert · Rechtsklick für Aktionen


## Filter-Chips und die Vorschlagsliste.

# Zwei Namen je Facette: field-* ist die Aufschrift auf dem Chip, fieldkey-* das
# Schlüsselwort, das das Filterfeld vor dem Doppelpunkt liest. Das Schlüsselwort
# ist ein einziges Wort ohne Leerzeichen und ohne Doppelpunkt -- alles bis zum
# ersten Doppelpunkt ist der Feldname. Substantive bleiben groß, wie sonst auch
# in dieser Datei; eingetippt wird ohne Rücksicht auf Groß- und Kleinschreibung,
# und die englischen Schlüsselwörter gelten weiterhin zusätzlich.
zotero-citation-graph-field-author = Autor
zotero-citation-graph-field-year = Jahr
zotero-citation-graph-field-tag = Schlagwort
zotero-citation-graph-field-type = Eintragsart
zotero-citation-graph-field-publication = Publikation
zotero-citation-graph-field-collection = Sammlung
zotero-citation-graph-field-cluster = Teilgebiet
zotero-citation-graph-field-title = Titel

zotero-citation-graph-fieldkey-author = Autor
zotero-citation-graph-fieldkey-year = Jahr
zotero-citation-graph-fieldkey-tag = Schlagwort
zotero-citation-graph-fieldkey-type = Art
zotero-citation-graph-fieldkey-publication = Publikation
zotero-citation-graph-fieldkey-collection = Sammlung
zotero-citation-graph-fieldkey-cluster = Teilgebiet
zotero-citation-graph-fieldkey-title = Titel

zotero-citation-graph-field-any-short = Alle
zotero-citation-graph-field-any = Jedes Feld

zotero-citation-graph-chip-remove = Diesen Filter entfernen
zotero-citation-graph-chip-click-to-edit = Zum Bearbeiten klicken
zotero-citation-graph-chip-or-join = { ", oder " }
zotero-citation-graph-chip-is = ist { $value }
zotero-citation-graph-chip-between = liegt zwischen { $lo } und { $hi }
zotero-citation-graph-chip-or-later = ist { $year } oder später
zotero-citation-graph-chip-or-earlier = ist { $year } oder früher
zotero-citation-graph-chip-is-exactly = ist genau „{ $value }“
zotero-citation-graph-chip-contains = enthält „{ $value }“

zotero-citation-graph-suggest-filter-by = Nach { $field } filtern
zotero-citation-graph-suggest-year-span = Ein Zeitraum
zotero-citation-graph-suggest-free = Alles, was das enthält


## Gruppen: die Fahne auf der Fläche und die Karte dazu.

zotero-citation-graph-group-here = Gruppe hier
zotero-citation-graph-group-existing = Gruppe
zotero-citation-graph-group-drag-hint = Ziehen, um diese Karte zu verschieben
zotero-citation-graph-group-placeholder = was hierher gehört — Autor:, Jahr:, …
zotero-citation-graph-group-hint = Ein Begriff oder feld:wert. Filter stapeln sich: jeder engt ein, was dieser Anker anzieht.
zotero-citation-graph-group-remove = Entfernen
zotero-citation-graph-group-done = Fertig
zotero-citation-graph-group-empty = sagen, was hierher gehört
zotero-citation-graph-group-pulls = zieht { $count ->
        [one] { $count } Eintrag hierher
       *[other] { $count } Einträge hierher
    }
# Derselbe Anker, wenn der Gruppenzug im Bedienfeld ganz heruntergedreht ist.
zotero-citation-graph-group-names = benennt { $count ->
        [one] { $count } Eintrag und bewegt ihn nicht
       *[other] { $count } Einträge und bewegt sie nicht
    }
zotero-citation-graph-group-flag-empty = noch nichts


## Die Kontextmenüs.

zotero-citation-graph-menu-zoom-to-fit = Einpassen
zotero-citation-graph-menu-zoom-to-fit-hint = den ganzen Graphen wieder ins Bild holen
zotero-citation-graph-menu-edit-group = Gruppe bearbeiten
zotero-citation-graph-menu-edit-group-hint = ändern, was dieser Anker anzieht
zotero-citation-graph-menu-remove-group = Gruppe entfernen
zotero-citation-graph-menu-remove-group-hint = diese Einträge zurück ins Layout lassen
zotero-citation-graph-menu-group-here = Gruppe hier
zotero-citation-graph-menu-group-here-hint = einen Anker setzen und sagen, was dazugehört

zotero-citation-graph-menu-isolate = Knoten isolieren
zotero-citation-graph-menu-show-whole-graph = Ganzen Graphen zeigen
zotero-citation-graph-menu-isolate-hint-undim = alles wieder aufhellen
zotero-citation-graph-menu-isolate-hint-only = alles außer diesem Knoten abdunkeln
zotero-citation-graph-menu-isolate-hint-depth = alles abdunkeln, was mehr als { $depth ->
        [one] { $depth } Kante
       *[other] { $depth } Kanten
    } entfernt ist
zotero-citation-graph-menu-add-to-isolation = Zur Isolation hinzufügen
zotero-citation-graph-menu-add-to-isolation-hint = die Umgebung dieses Knotens zusätzlich aufhellen, den Rest behalten — oder { $mod }-Doppelklick
zotero-citation-graph-menu-remove-from-isolation = Aus der Isolation nehmen
zotero-citation-graph-menu-remove-from-isolation-hint = die Umgebung dieses Knotens nicht mehr aufhellen — oder { $mod }-Doppelklick

zotero-citation-graph-menu-pin = Knoten anheften
zotero-citation-graph-menu-pin-hint = an dieser Stelle festhalten; zum Verschieben ziehen — oder auswählen und P drücken
zotero-citation-graph-menu-unpin = Knoten lösen
zotero-citation-graph-menu-unpin-hint = das Layout darf ihn wieder bewegen — oder auswählen und P drücken

zotero-citation-graph-menu-show-details = Details anzeigen
zotero-citation-graph-menu-open-in-browser = Im Browser öffnen
zotero-citation-graph-menu-open-in-browser-no-id = kein auflösbarer Bezeichner
zotero-citation-graph-menu-add-to-zotero = Zu Zotero hinzufügen


## Die Karte für externe Referenzen.

zotero-citation-graph-action-add = Zu Zotero hinzufügen
zotero-citation-graph-action-adding = Wird hinzugefügt…
zotero-citation-graph-action-close = Schließen


## Die Karte, die eine leere Sammlung anstelle eines Graphen bekommt.

zotero-citation-graph-empty-title = Nichts zu zeichnen
zotero-citation-graph-empty-body = Diese Sammlung enthält keine regulären Einträge – nur Anhänge, Notizen oder gar nichts.
zotero-citation-graph-empty-body-selection = { $count ->
        [one] Die ausgewählte Zeile ist kein Aufsatz
       *[other] Keine der { $count } ausgewählten Zeilen ist ein Aufsatz
    } – nur Anhänge, Notizen oder Einträge ohne Titel.
zotero-citation-graph-empty-sub = Nicht einbezogen: { $count ->
        [one] eine Untersammlung
       *[other] { $count } Untersammlungen
    }.
zotero-citation-graph-empty-include-sub = Untersammlungen einbeziehen

zotero-citation-graph-empty-filter-title = Kein Eintrag passt zu diesen Filtern
zotero-citation-graph-empty-filter-body = { $count ->
        [one] Der einzige Eintrag hier wird
       *[other] Alle { $count } Einträge werden
    } { $filters ->
        [one] vom Filter
       *[other] von den Filtern
    } { $names } ausgeblendet.
zotero-citation-graph-empty-filter-name = „{ $name }“
zotero-citation-graph-empty-filter-clear = Filter aufheben


## Aufbauphasen, aus dem Chrome auf der Statuszeile gemeldet.

zotero-citation-graph-build-loading-collection = Sammlung wird geladen…
zotero-citation-graph-build-loading-collection-recursive = Sammlung und Untersammlungen werden geladen…
zotero-citation-graph-build-loading-selection = Ausgewählte Einträge werden geladen…
zotero-citation-graph-build-reading-text = Indexierter Text wird gelesen…
zotero-citation-graph-build-reading-text-progress = Indexierter Text wird gelesen… { $done }/{ $total } ({ $provider })
zotero-citation-graph-build-scanning-pdfs = PDFs werden durchsucht…
zotero-citation-graph-build-scanning-pdfs-count = { $count ->
        [one] { $count } PDF wird
       *[other] { $count } PDFs werden
    } nach DOI-Links durchsucht…
zotero-citation-graph-build-scanning-pdfs-progress = PDFs werden nach DOI-Links durchsucht… { $done }/{ $total }
zotero-citation-graph-build-openalex-references = Referenzen werden bei OpenAlex abgefragt…
zotero-citation-graph-build-reading-references = Literaturverzeichnisse werden gelesen…
zotero-citation-graph-build-reading-references-progress = Literaturverzeichnisse werden gelesen… { $done }/{ $total }
zotero-citation-graph-build-openalex-progress = Referenzen werden bei OpenAlex abgefragt… { $done }/{ $total }
zotero-citation-graph-lookup-works = { $count ->
        [one] { $count } Arbeit wird
       *[other] { $count } Arbeiten werden
    } nachgeschlagen…
zotero-citation-graph-lookup-phase = Arbeiten werden nachgeschlagen…
zotero-citation-graph-lookup-progress = Arbeiten werden nachgeschlagen… { $done }/{ $total } ({ $provider })
zotero-citation-graph-build-errors = { $count ->
        [one] Ein Schritt ist fehlgeschlagen
       *[other] { $count } Schritte sind fehlgeschlagen
    }: { $what }
zotero-citation-graph-lookup-nothing = Nichts nachzuschlagen: keine DOIs in diesem Graphen.
zotero-citation-graph-build-failed = Der Graph konnte nicht aufgebaut werden: { $message }
zotero-citation-graph-quota-title = Das OpenAlex-Kontingent ohne Schlüssel ist für heute aufgebraucht
zotero-citation-graph-quota-body = Anfragen ohne Schlüssel teilen sich ein kleines Tageskontingent mit allen in deinem Netzwerk. Ein kostenloser Schlüssel hat ein eigenes, zehnmal so groß. Ohne ihn antwortet OpenAlex in etwa { $hours ->
        [one] einer Stunde
       *[other] { $hours } Stunden
    } wieder.
zotero-citation-graph-quota-get = Kostenlosen Schlüssel holen
zotero-citation-graph-quota-get-hint = Öffnet openalex.org/settings/api im Browser
zotero-citation-graph-quota-key-placeholder = Schlüssel hier einfügen
zotero-citation-graph-quota-continue = Fortsetzen
zotero-citation-graph-quota-continue-hint = Den Schlüssel speichern und dort weitermachen, wo OpenAlex nicht mehr geantwortet hat
zotero-citation-graph-quota-dismiss = Nicht jetzt
zotero-citation-graph-openalex-quota-keyed = Das Tageskontingent deines OpenAlex-Schlüssels ist aufgebraucht. OpenAlex antwortet in etwa { $hours ->
        [one] einer Stunde
       *[other] { $hours } Stunden
    } wieder.
zotero-citation-graph-openalex-key-refused = OpenAlex hat den API-Schlüssel nicht akzeptiert. Prüfe ihn in den Zotero-Einstellungen unter „Zitationsgraph“.
zotero-citation-graph-news-title = Zitationsgraph wurde auf { $version } aktualisiert
zotero-citation-graph-news-full = Alle Versionshinweise
zotero-citation-graph-news-full-hint = Öffnet die Versionshinweise auf GitHub im Browser
zotero-citation-graph-news-dismiss = Verstanden


## Eine externe Referenz zur Bibliothek hinzufügen.

zotero-citation-graph-add-tag-label = Schlagwort
zotero-citation-graph-add-collection-label = Sammlung
zotero-citation-graph-add-new-collection = Neue Sammlung…
zotero-citation-graph-add-cancel = Abbrechen
zotero-citation-graph-add-confirm = Hinzufügen
zotero-citation-graph-add-confirm-held = Zur Sammlung hinzufügen
zotero-citation-graph-add-held-note = Bereits in deiner Bibliothek. Der vorhandene Eintrag wird hier einsortiert; nichts wird doppelt angelegt.
zotero-citation-graph-add-bad-doi = Keine brauchbare DOI: { $doi }
zotero-citation-graph-add-read-only = Diese Bibliothek ist schreibgeschützt, es kann nichts hinzugefügt werden.
zotero-citation-graph-add-adding = { $doi } wird hinzugefügt…
zotero-citation-graph-add-failed = { $doi } konnte nicht hinzugefügt werden: { $message }
zotero-citation-graph-add-no-metadata = Keine Metadaten gefunden für { $doi }
zotero-citation-graph-add-done = „{ $title }“ hinzugefügt
zotero-citation-graph-add-filed = „{ $title }“ einsortiert — war bereits in deiner Bibliothek.
zotero-citation-graph-add-elsewhere = „{ $title }“ zu einer anderen Sammlung hinzugefügt — dieser Graph bleibt unverändert.
zotero-citation-graph-add-rebuilding = „{ $title }“ hinzugefügt — wird neu aufgebaut…


## Der Tab.

zotero-citation-graph-tab-title = { $collection } — Zitationsgraph
zotero-citation-graph-tab-title-selection = { $count ->
        [one] { $count } Eintrag
       *[other] { $count } Einträge
    } — Zitationsgraph
zotero-citation-graph-tab-title-selection-in = { $collection } · { $count ->
        [one] { $count } Eintrag
       *[other] { $count } Einträge
    } — Zitationsgraph

## Fehlende Werke: was die Sammlung zitiert und nicht besitzt.

zotero-citation-graph-menu-gaps = Was fehlt?
zotero-citation-graph-menu-gaps-hide = Fehlendes ausblenden
zotero-citation-graph-menu-gaps-hint = Werke, die deine Einträge zitieren und die diese Bibliothek nicht hat
zotero-citation-graph-gaps-title = Was fehlt?
zotero-citation-graph-gaps-close = Schließen
zotero-citation-graph-gaps-notice = Einige dieser Werke sind nur über ihre DOI bekannt. Abfragen, um die Titel aufzulösen.
zotero-citation-graph-gaps-notice-never = Nicht mehr anzeigen
zotero-citation-graph-gaps-notice-dismiss = Ausblenden
zotero-citation-graph-gaps-caption = Die Zahl sagt, wie viele deiner Einträge das Werk zitieren.
zotero-citation-graph-gaps-empty = Nichts wird von zwei deiner Einträge zitiert und fehlt.
zotero-citation-graph-gaps-building = Die Einträge werden noch gelesen…
zotero-citation-graph-gaps-row-hint = { $count ->
        [one] { $count } Eintrag deiner Bibliothek zitiert das
       *[other] { $count } Einträge deiner Bibliothek zitieren das
    } — klicken zum Hervorheben, doppelklicken zum Isolieren, { $mod } zum Hinzufügen
zotero-citation-graph-gaps-off-screen = Dieses Werk ist nicht im Graphen — ein Filter blendet es aus.
zotero-citation-graph-gaps-add = Zu Zotero hinzufügen
zotero-citation-graph-gaps-add-no-doi = Keine DOI, über die sich das hinzufügen ließe
zotero-citation-graph-gaps-mixed = über { $count } Teilgebiete verteilt
zotero-citation-graph-gaps-more = +{ $count } weitere unterhalb der Grenze
zotero-citation-graph-gaps-lookup-hint = Metadaten abfragen, um diese danach zu sortieren, wie spezifisch sie für deine Bibliothek sind, statt nur nach Anzahl.

## Export: die zwei Einträge im Menü der Zeichenfläche, der Dateidialog und die
## Statuszeile danach.

zotero-citation-graph-menu-export-svg = Als SVG exportieren…
zotero-citation-graph-menu-export-svg-hint = den Graphen wie gezeichnet samt Legende als Abbildung speichern — die Namen bleiben bearbeitbarer Text
zotero-citation-graph-menu-export-graphml = Als GraphML exportieren…
zotero-citation-graph-menu-export-graphml-hint = Knoten, Kanten und Layout für yEd, Gephi oder ein Skript speichern
zotero-citation-graph-export-title = Zitationsgraph exportieren
zotero-citation-graph-export-default-name = Zitationsgraph
zotero-citation-graph-export-filter-svg = SVG-Grafik
zotero-citation-graph-export-filter-graphml = GraphML-Graph
zotero-citation-graph-export-legend-edges = Kanten, nach stärkstem Beleg
zotero-citation-graph-export-saved = { $file } gespeichert
zotero-citation-graph-export-failed = Der Graph konnte nicht exportiert werden.

## Wenn etwas fehlschlägt, worum du gebeten hast.
#
# lib/report.js meldet jeden Fehler einmal, dort, wo man gerade hinschaut: vor
# der Graphseite als kleiner Hinweis in der Ecke des Zotero-Fensters (Titel:
# notice-title), im Graph-Tab auf der Statuszeile, im Infobereich neben dem
# Graphen als Zeile im Bereich. { $message } ist der Fehlertext selbst und
# meist englisch.

zotero-citation-graph-notice-title = Zitationsgraph
zotero-citation-graph-failed-open = Der Graph konnte nicht geöffnet werden: { $message }
zotero-citation-graph-failed-page = Der Graph konnte nicht geladen werden: { $message }
zotero-citation-graph-failed-action = Das ist fehlgeschlagen: { $message }
zotero-citation-graph-failed-new-collection = Die Sammlung konnte nicht angelegt werden: { $message }
zotero-citation-graph-failed-search = Die Suche ist fehlgeschlagen: { $message }
zotero-citation-graph-failed-item = Dieser Eintrag konnte nicht angezeigt werden: { $message }

## Die Seite des Plugins in Zoteros Einstellungen.

zotero-citation-graph-prefs-title = Zitationsgraph
zotero-citation-graph-prefs-cache-heading = Cache
zotero-citation-graph-prefs-cache-description = Aus deinen PDFs gelesene Links und online nachgeschlagene Angaben zu zitierten Werken werden aufbewahrt, damit sich ein Graph öffnet, ohne diese Arbeit zu wiederholen. Leeren ist unbedenklich: Der nächste Graph liest und schlägt alles erneut nach, was länger dauert.
zotero-citation-graph-prefs-clear-cache =
    .label = Cache leeren
zotero-citation-graph-prefs-cache-size = Der Cache belegt { $size }.
zotero-citation-graph-prefs-cache-empty = Der Cache ist leer.
zotero-citation-graph-prefs-cache-cleared = { $size } freigegeben.
zotero-citation-graph-prefs-cache-failed = Der Cache konnte nicht geleert werden: { $message }

zotero-citation-graph-prefs-openalex-heading = OpenAlex
zotero-citation-graph-prefs-openalex-description = „Metadaten abfragen“ und „OpenAlex-Referenzen“ fragen OpenAlex nach den Arbeiten eines Graphen. Das geht ohne Schlüssel, mit etwa einem Zehntel des kostenlosen Tageskontingents. Ein kostenloser Schlüssel von openalex.org/settings/api hebt es auf das volle Kontingent.
zotero-citation-graph-prefs-openalex-key = API-Schlüssel
