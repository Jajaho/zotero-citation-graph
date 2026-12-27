# Citation Graph for Zotero -- user-facing strings.
#
# Every id is prefixed `zotero-citation-graph-`, because Zotero loads a plugin's .ftl
# into the main window's own bundle, alongside core's strings and every other
# plugin's. Both sides of the bridge prepend the prefix themselves, so call
# sites read t('legend-outside') while the file keeps the qualified name.
#
# This is full Fluent: both sides of the bridge format it with @fluent/bundle,
# Fluent's own runtime (content/ftl.js), and `npm test` reads it with Fluent's
# reference parser, the grammar Zotero's own bundle reads it with. Keep each
# message's text on one line: Fluent keeps a wrapped line's break, and every
# string here is drawn as a single line. A select is the exception: each
# variant and the closing brace go on a line of their own.
#
# Adding a locale: create locale/<code>/zotero-citation-graph.ftl and add <code> to
# LOCALES in lib/l10n.js. `npm test` checks the two against each other, and
# against this file's message list.


## The context menus.
#
# One message, two entries: the collection tree's, over a whole collection, and
# the item tree's, over the papers that are selected. They read as one command,
# so they say the same thing.
#
# This one is resolved by Zotero's own Fluent, not by ftl.js: MenuManager reads
# it from the main window's bundle through the l10nID on the menu entry.

zotero-citation-graph-view-citation-graph =
    .label = View Citation Graph


## The sidebar's sections.
#
# The settings are four collapsible sections down the sidebar rather than one
# panel called "settings", so a question has a section to be asked in and the
# answer is not four scrolls away from it. The two tooltips below are shared by
# all four: the title beside the twisty already says which one is being folded.
#
# Capitalised as Zotero capitalises its own panes: section titles in Title Case,
# every label, option and legend entry under them in sentence case.

zotero-citation-graph-section-collapse = Collapse this section
zotero-citation-graph-section-expand = Show this section

# What each anchor, edge and node is pulled by. Layout only: nothing enters or
# leaves the graph when one of these moves.
zotero-citation-graph-section-physics = Graph Physics
zotero-citation-graph-section-energy = Energy
zotero-citation-graph-section-forces = Force Adjustment
# Which items are on the canvas at all.
zotero-citation-graph-section-items = Item Selection
# How the items that are there are drawn.
zotero-citation-graph-section-display = Graph Display
# Where the edges between them are read from.
zotero-citation-graph-section-strategies = Referencing Strategies

zotero-citation-graph-scope-subcollections = Subcollections
zotero-citation-graph-scope-subcollections-hint = Include items from every subcollection
zotero-citation-graph-scope-external = Outside refs
zotero-citation-graph-scope-external-hint = Show cited works that are not in this graph
zotero-citation-graph-scope-min-cites = Cited by ≥
zotero-citation-graph-scope-min-cites-hint = Hide outside references cited by fewer than this many of your papers
zotero-citation-graph-scope-enrich = Query metadata
zotero-citation-graph-scope-enrich-hint = Look up citation counts, and titles and authors for outside references (uses the OpenAlex API)
# Its tooltip once every work has been queried, and while a query runs.
zotero-citation-graph-scope-enrich-done-hint = Every work in this graph has been queried. The arrows ask OpenAlex again.
zotero-citation-graph-scope-enrich-running-hint = Asking OpenAlex…
# The arrows beside it, and their tooltip before the first query.
zotero-citation-graph-scope-enrich-again = Query all again
zotero-citation-graph-scope-enrich-wait-hint = Available after the first query
zotero-citation-graph-scope-enrich-again-hint = Ask OpenAlex again for current titles, authors and citation counts

# Whether the names an outside reference already has are left off the canvas.
# Nothing is fetched for this one -- that is the entry above.
zotero-citation-graph-scope-hide-external-names = Hide outside names
zotero-citation-graph-scope-hide-external-names-hint = Leave the names off every outside reference, so they are drawn as unlabelled dots.

zotero-citation-graph-color-by = Node colour
zotero-citation-graph-color-by-year = Year
zotero-citation-graph-color-by-collection = Collection
zotero-citation-graph-color-by-cluster = Subfield
zotero-citation-graph-color-by-author = First author
zotero-citation-graph-color-by-publication = Publication
zotero-citation-graph-color-by-type = Item type

zotero-citation-graph-size-by = Node size
zotero-citation-graph-size-by-here = Cited here
zotero-citation-graph-size-by-global = Global citations

zotero-citation-graph-layout = Layout
zotero-citation-graph-layout-even = Even
zotero-citation-graph-layout-classic = Classic
zotero-citation-graph-layout-hint = Even spaces every paper about the same distance from its neighbours. Classic is the layout before 0.79.0: tight clusters, unconnected papers in a ring around them.

zotero-citation-graph-link-pull = Edge pull
zotero-citation-graph-link-pull-hint = How hard a link pulls its two nodes together. Lower spreads a crowded graph out.

zotero-citation-graph-center-pull = Centre pull
zotero-citation-graph-center-pull-hint = How hard the middle of the canvas holds every node. At 0 unconnected papers drift away; higher packs the graph tighter.

# Every anchor's strength at once, not one anchor's own: the flags are planted
# on the canvas, but how hard they pull is a layout setting like the two above.
zotero-citation-graph-group-pull = Group pull
zotero-citation-graph-group-pull-hint = How hard every anchor pulls the papers it names. At 0 they name them without moving them.

zotero-citation-graph-pin-pull = Pin pull
zotero-citation-graph-pin-pull-hint = How much harder a pinned node's own citation links pull. At 0 a pin holds only the node it is on.
zotero-citation-graph-drag-alpha = Drag energy
zotero-citation-graph-drag-alpha-hint = How much a dragged node stirs the rest of the graph. At 0 only the node you carry moves; at 1 the whole layout adjusts.
zotero-citation-graph-hold = Keep moving
zotero-citation-graph-hold-hint = Keep the layout working at a constant energy, the way it does while a node is dragged. At 0 it is off; higher simmers harder. It never stops on its own.
zotero-citation-graph-hold-off = off
zotero-citation-graph-settle = Stop at energy
zotero-citation-graph-settle-hint = The energy below which the layout stops moving. Higher stops sooner, before every node has found its place; at 0 it never stops.
zotero-citation-graph-settle-never = never

# What a big collection gives up in order to stay smooth. The hint names the
# losses rather than promising a gain: what it buys back depends on the graph and
# the machine, and only the user can see both.
zotero-citation-graph-perf-mode = Performance mode
zotero-citation-graph-perf-hint = Draw a big graph faster: the layout is struck once and stands still instead of settling for fifteen seconds, and edges give up their arrows, their curve and their strategy colours. Names are untouched, and nodes still move when you drag them — and stay where you drop them. The sliders below have nothing to act on while it is on.

zotero-citation-graph-item-pane-failed = Could not open Zotero's item pane here.

zotero-citation-graph-filter-placeholder = Filter — author:, year:, …
zotero-citation-graph-filter-hint = Type a term, or field:value. Filters stack: each one narrows what is left.

zotero-citation-graph-min-confidence = Min confidence
zotero-citation-graph-color-edges = Colour edges by strategy
zotero-citation-graph-edge-tips = Edge details on hover
zotero-citation-graph-hide-isolated = Hide unconnected
zotero-citation-graph-isolate-depth = Isolation depth
zotero-citation-graph-isolate-depth-hint = How many edges out from an isolated node stays lit. 0 lights the isolated nodes and nothing else.
zotero-citation-graph-rebuild = Rebuild
zotero-citation-graph-autobuild = Autobuild

# Tooltips for the sidebar controls that had none. One per strategy, because
# the page only ever sees their ids; strategy-other-hint is for any new one.
zotero-citation-graph-min-confidence-hint = Hide edges less certain than this. Every strategy rates how sure it is of each edge it finds; at 0 all of them are drawn.
zotero-citation-graph-color-edges-hint = Colour each edge by the strongest strategy that found it. Off, every edge is drawn in the same gray at the same width, however certain it is.
zotero-citation-graph-edge-tips-hint = Name every strategy that found an edge, and its DOI, when the pointer rests on it. Off, edges are not hovered at all, so nothing follows the pointer across a dense graph.
zotero-citation-graph-hide-isolated-hint = Leave out papers that have no edge left on the graph as it is filtered now.
zotero-citation-graph-size-by-hint = What a node's size shows: how many papers here cite it, or how often it is cited worldwide (runs "Query metadata").
zotero-citation-graph-color-by-hint = What a node's colour shows. The key underneath lists the colours on screen.
zotero-citation-graph-rebuild-hint = Build the graph again from these items as they are now.
# Worn by the same button while the panel is ahead of the graph, which only
# happens with Autobuild off.
zotero-citation-graph-rebuild-pending-hint = The options have moved since this graph was built. Build it again from these items as they are now.
zotero-citation-graph-autobuild-hint = Rebuild as soon as an option that needs it changes. Off, nothing is re-derived until you press Rebuild.
zotero-citation-graph-strategy-pdf-links-hint = DOI hyperlinks inside your PDFs. Untick to hide the edges only this strategy found.
zotero-citation-graph-strategy-text-doi-hint = DOIs printed in the reference lists of your papers' indexed text. Untick to hide the edges only this strategy found.
zotero-citation-graph-strategy-title-match-hint = Titles of papers in this graph found in another paper's reference section. Untick to hide the edges only this strategy found.
zotero-citation-graph-strategy-locator-match-hint = References that print no title and no DOI, matched by the journal, volume and page they do print. Untick to hide the edges only this strategy found.
zotero-citation-graph-strategy-openalex-hint = The works OpenAlex lists as referenced by each paper. Untick to hide the edges only this strategy found.
zotero-citation-graph-strategy-openalex-run = OpenAlex references
zotero-citation-graph-strategy-openalex-run-hint = Ask OpenAlex which works each paper with a DOI cites, which finds references in PDFs that neither link nor print DOIs (uses the OpenAlex API; answers are cached for 30 days). The outside references it finds are named only with "Query metadata" on.
zotero-citation-graph-strategy-ref-strings-hint = Works named in your papers’ reference lists, read from the text of the entries themselves. Untick to hide the edges only this strategy found.
zotero-citation-graph-strategy-ref-strings-run = Parsed references
zotero-citation-graph-strategy-ref-strings-run-hint = Read every entry in your papers’ reference lists and add the works they name, including those with no DOI anywhere. Needs "Outside refs" to draw them. Works offline; it adds nodes rather than edges, so ticking it rebuilds.
zotero-citation-graph-strategy-other-hint = Untick to hide the edges only this strategy found.
# What each strategy is called: on its row in the panel, in an edge's tooltip and
# in the key of an exported figure. The page knows them by id only, and one it
# has no name for is shown by its id. ref-strings is the strategy the "Parsed
# references" switch runs, and is called the same.
zotero-citation-graph-strategy-name-pdf-links = PDF links
zotero-citation-graph-strategy-name-text-doi = DOIs in text
zotero-citation-graph-strategy-name-title-match = Title match
zotero-citation-graph-strategy-name-locator-match = Journal locator
zotero-citation-graph-strategy-name-openalex = OpenAlex
zotero-citation-graph-strategy-name-ref-strings = Parsed references

zotero-citation-graph-reframe-hint = Fit the whole graph in view

## The top bar: the two pane toggles, and the search field.

zotero-citation-graph-side-toggle-hide = Hide the sidebar
zotero-citation-graph-side-toggle-show = Show the sidebar

# The button that brings the item pane back, at the other end of the bar. Only
# one string, because the button is only there while the pane is away: putting
# it away is done from the pane's own sidenav, which is Zotero's "Toggle Item
# Pane" and is on screen exactly when this button is not.
zotero-citation-graph-pane-toggle-show = Show the item pane

# The bar's Export button, which opens the two export entries of the canvas
# menu under itself. "What's missing?" beside it has no string of its own: it
# is the menu's entry, and says menu-gaps or menu-gaps-hide as that does.
zotero-citation-graph-export-hint = Export the graph

# The chip the bar shows while something is isolated. $count is how many
# papers were isolated -- not how many are lit around them -- and $depth is the
# "Isolation depth" in force. Its ✕ is menu-show-whole-graph.
zotero-citation-graph-isolation-chip = Isolated: { $count ->
        [one] { $count } paper
       *[other] { $count } papers
    } · depth { $depth }

zotero-citation-graph-search-placeholder = Search
# The key that adds to a pick, as the hints name it: { $mod } in a message is
# one of these two, and which one is the platform's. Nothing asks for them by
# name but the bundle itself (shareModifier in content/ftl.js).
zotero-citation-graph-key-mod = Ctrl
zotero-citation-graph-key-mod-mac = ⌘
zotero-citation-graph-search-hint = Find a paper on the canvas and go to it ({ $mod }+F). This does not filter the graph — Advanced Search ({ $mod }+Shift+F) and the filter box in the sidebar do that.
zotero-citation-graph-search-mode = Quick Search mode
zotero-citation-graph-search-advanced = Advanced Search
zotero-citation-graph-adv-collapse = Collapse Advanced Search
zotero-citation-graph-adv-expand = Expand Advanced Search
zotero-citation-graph-adv-close = Close Advanced Search
zotero-citation-graph-search-clear = Clear
zotero-citation-graph-search-empty = No paper on screen matches


## Status line.

zotero-citation-graph-status-loading = Loading…
zotero-citation-graph-status-rebuilding = Rebuilding…
zotero-citation-graph-status-looking-up = Looking up works…
zotero-citation-graph-bad-payload = Bad payload: { $message }

# A build in flight, drawn as a bar in the status line's place. $text is the
# phase as chrome names it (scanning-pdfs, lookup-phase and the rest), $step
# and $steps which phase of how many; a build of one phase shows $text alone.
# The count is of whatever the phase counts -- papers, mostly.
zotero-citation-graph-progress-step = Step { $step } of { $steps } · { $text }
zotero-citation-graph-progress-count = { NUMBER($done) } / { NUMBER($total) }
zotero-citation-graph-progress-stop = Stop
zotero-citation-graph-progress-stop-hint = Stop this build and keep what it has found so far

# Under the phase while a build runs, one at a time, each beside a small
# animation of what it says: a sheet being read, a head with a question mark, a
# washing machine, a magnifying glass over a scribble, "Aa" in three typefaces,
# a flask poked with a stick, a globe, three nodes sewn together with a needle
# and thread, a node held up while others turn up around it, an apple landing
# on the head of a man in a wig, sheets of paper blown ahead of somebody
# running after them. Jokes, not reports -- none of them says what the build is
# doing, and a translation is free to make its own joke as long as it still
# fits its picture. "DOIng" is "doing" with DOI in it. The flask is the "C'mon,
# do something" meme: it is poked and does nothing.
zotero-citation-graph-scene-reading = Reading papers…
zotero-citation-graph-scene-authors = Guessing author names…
zotero-citation-graph-scene-laundry = DOIng laundry…
zotero-citation-graph-scene-handwriting = Deciphering unreadable handwriting…
zotero-citation-graph-scene-fonts = Judging font choices…
zotero-citation-graph-scene-experiment = Poking at experiment…
zotero-citation-graph-scene-world = Making the world a better place…
zotero-citation-graph-scene-connecting = Connecting nodes…
zotero-citation-graph-scene-friends = Finding friends for isolated nodes…
zotero-citation-graph-scene-newton = Throwing apples at Newton…
zotero-citation-graph-scene-catching = Catching papers from the wind…

# The counts under the panel. Joined with " · " in the order they appear here.
zotero-citation-graph-stats-items = { $shown } / { $total } items
zotero-citation-graph-stats-outside = { $count } outside
zotero-citation-graph-stats-named = ({ $count } named)
zotero-citation-graph-stats-edges = { $count ->
        [one] { $count } edge
       *[other] { $count } edges
    }
zotero-citation-graph-stats-building = Building…
# In the same place, once a build was stopped with the Stop button: the graph
# on screen is finished but is not all of it.
zotero-citation-graph-stats-stopped = stopped early

# What the canvas is called to a screen reader: that it is the graph, and the
# stats line above as $stats, which is the one-sentence account of what is on it.
zotero-citation-graph-canvas-label = Citation graph: { $stats }

# On the stats line of a graph built from a selection, and only when the two
# numbers differ: how many of the rows the user picked became papers. The rest
# were notes, attachments of a paper already here, or records with no title,
# and itemRecord() declines them silently.
zotero-citation-graph-stats-of-picked = { $shown } of { $picked } selected


## The legend.

zotero-citation-graph-legend-outside = Outside refs
zotero-citation-graph-legend-no-date = No date
zotero-citation-graph-legend-more = +{ $count } more
zotero-citation-graph-legend-row-hint = { $label } — { $count ->
        [one] { $count } node
       *[other] { $count } nodes
    }
# How trustworthy the subfield split is: modularity below about 0.3 means the
# clusters are more the algorithm than the library.
zotero-citation-graph-legend-cluster-quality = { $count ->
        [one] { $count } subfield
       *[other] { $count } subfields
    }, modularity { $q }
# Colouring by collection: papers in more than one are cut into wedges and
# counted under each, so the rows can add up to more than the nodes.
zotero-citation-graph-legend-collection-shared = { $count ->
        [one] { $count } paper is in several collections: it is split into wedges and counted under each
       *[other] { $count } papers are in several collections: each is split into wedges and counted under each
    }

# Colour keys for held items missing the facet being coloured by.
zotero-citation-graph-color-no-collection = (No collection)
zotero-citation-graph-color-no-cluster = (No subfield)
# A subfield whose members share no word worth naming it after.
zotero-citation-graph-color-cluster-n = Subfield { $n }
zotero-citation-graph-color-no-author = (No author)
zotero-citation-graph-color-no-publication = (No publication)
zotero-citation-graph-color-unknown-type = (Unknown type)


## Node tooltips.

# A node's tooltip is a card of up to three lines: the title; who, when and
# where, joined with " · "; and the counts, joined the same way. An outside
# reference's second line starts with tooltip-not-in-collection.
zotero-citation-graph-tooltip-not-in-collection = Not in this graph
# The number is set in bold by the page, which finds it in the sentence: keep
# { NUMBER($count) } in every variant that has a number to show. NUMBER() groups
# the digits the way this locale does (3,904); the selector stays $count.
zotero-citation-graph-tooltip-cited-here = { $count ->
        [0] No paper here cites it
        [one] { NUMBER($count) } paper here cites it
       *[other] { NUMBER($count) } papers here cite it
    }
zotero-citation-graph-tooltip-cited-global = { NUMBER($count) } worldwide
# The gap list's line for the same count, which has no "here" beside it to be
# read against.
zotero-citation-graph-tooltip-citations-total = { $count ->
        [one] { NUMBER($count) } citation total
       *[other] { NUMBER($count) } citations total
    }
zotero-citation-graph-tooltip-pinned = pinned
zotero-citation-graph-tooltip-et-al = { $names } et al.

# What the three gestures on a paper do. It was the end of every tooltip; it is
# now said once per profile, on the status line, when the first graph is built.
zotero-citation-graph-hint-gestures = Click a paper to pick it ({ $mod } to add) · double-click to isolate · right-click for actions


## Filter chips and the completion list.

# Two names per facet, and they are not the same thing.
#
# field-* is the label: a noun phrase, shown on the chip and beside a value in
# the completion list, and free to be as long as it needs to be.
#
# fieldkey-* is the keyword the filter box parses -- what goes before the colon.
# One word, no space and no colon in it, because everything up to the first
# colon is the field name and a space in the middle would make the mask
# unreadable; nodeFilters.js falls back to the English keyword for anything that
# breaks that rule. Capitalise it however the language does -- English writes
# its keywords in lower case, German capitalises its nouns and writes "Jahr" -- since
# what is typed is matched case-insensitively either way. The English keywords
# are always accepted as well as the translated ones, so a mask written in one
# language still opens in another.
zotero-citation-graph-field-author = Author
zotero-citation-graph-field-year = Year
zotero-citation-graph-field-tag = Tag
zotero-citation-graph-field-type = Item type
zotero-citation-graph-field-publication = Publication
zotero-citation-graph-field-collection = Collection
zotero-citation-graph-field-cluster = Subfield
zotero-citation-graph-field-title = Title

zotero-citation-graph-fieldkey-author = author
zotero-citation-graph-fieldkey-year = year
zotero-citation-graph-fieldkey-tag = tag
zotero-citation-graph-fieldkey-type = type
zotero-citation-graph-fieldkey-publication = publication
zotero-citation-graph-fieldkey-collection = collection
zotero-citation-graph-fieldkey-cluster = subfield
zotero-citation-graph-fieldkey-title = title

# The chip's own short label for a mask that is not scoped to one field.
zotero-citation-graph-field-any-short = Any
# The same mask, spelled out in the chip's tooltip.
zotero-citation-graph-field-any = Any field

zotero-citation-graph-chip-remove = Remove this filter
zotero-citation-graph-chip-click-to-edit = Click to edit
# The terms of one mask, joined. They widen the mask, hence "or".
zotero-citation-graph-chip-or-join = { ", or " }
zotero-citation-graph-chip-is = is { $value }
zotero-citation-graph-chip-between = is between { $lo } and { $hi }
zotero-citation-graph-chip-or-later = is { $year } or later
zotero-citation-graph-chip-or-earlier = is { $year } or earlier
zotero-citation-graph-chip-is-exactly = is exactly "{ $value }"
zotero-citation-graph-chip-contains = contains "{ $value }"

zotero-citation-graph-suggest-filter-by = Filter by { $field }
zotero-citation-graph-suggest-year-span = A span of years
zotero-citation-graph-suggest-free = Anything containing this


## Groups: the flag on the canvas and the card that names it.

zotero-citation-graph-group-here = Group here
zotero-citation-graph-group-existing = Group
zotero-citation-graph-group-drag-hint = Drag to move this card
zotero-citation-graph-group-placeholder = what belongs here — author:, year:, …
zotero-citation-graph-group-hint = Type a term, or field:value. Filters stack: each one narrows what this anchor pulls.
zotero-citation-graph-group-remove = Remove
zotero-citation-graph-group-done = Done
zotero-citation-graph-group-empty = say what belongs here
zotero-citation-graph-group-pulls = pulls { $count ->
        [one] { $count } paper here
       *[other] { $count } papers here
    }
# The same anchor, with the panel's group pull turned all the way down.
zotero-citation-graph-group-names = names { $count ->
        [one] { $count } paper, and moves it nowhere
       *[other] { $count } papers, and moves them nowhere
    }
# What a flag says before anything has been said about it.
zotero-citation-graph-group-flag-empty = nothing yet


## The context menus.

zotero-citation-graph-menu-zoom-to-fit = Zoom to fit
zotero-citation-graph-menu-zoom-to-fit-hint = put the whole graph back in view
zotero-citation-graph-menu-edit-group = Edit group
zotero-citation-graph-menu-edit-group-hint = change what this anchor pulls
zotero-citation-graph-menu-remove-group = Remove group
zotero-citation-graph-menu-remove-group-hint = let these papers go back to the layout
zotero-citation-graph-menu-group-here = Group here
zotero-citation-graph-menu-group-here-hint = plant an anchor, and say what belongs at it

zotero-citation-graph-menu-isolate = Isolate node
zotero-citation-graph-menu-show-whole-graph = Show whole graph
zotero-citation-graph-menu-isolate-hint-undim = undim everything
zotero-citation-graph-menu-isolate-hint-only = dim everything but this node
zotero-citation-graph-menu-isolate-hint-depth = dim everything more than { $depth ->
        [one] { $depth } edge
       *[other] { $depth } edges
    } away
zotero-citation-graph-menu-add-to-isolation = Add to isolation
zotero-citation-graph-menu-add-to-isolation-hint = light the neighbourhood around this node too, keeping the rest — or { $mod }-double-click it
zotero-citation-graph-menu-remove-from-isolation = Remove from isolation
zotero-citation-graph-menu-remove-from-isolation-hint = stop lighting the neighbourhood around this node — or { $mod }-double-click it

zotero-citation-graph-menu-pin = Pin node
zotero-citation-graph-menu-pin-hint = hold it at this spot; drag it to move the pin — or select it and press P
zotero-citation-graph-menu-unpin = Unpin node
zotero-citation-graph-menu-unpin-hint = let the layout move it again — or select it and press P

zotero-citation-graph-menu-show-details = Show details
zotero-citation-graph-menu-open-in-browser = Open in browser
zotero-citation-graph-menu-open-in-browser-no-id = no resolvable identifier
zotero-citation-graph-menu-add-to-zotero = Add to Zotero


## The outside-reference card.

zotero-citation-graph-action-add = Add to Zotero
zotero-citation-graph-action-adding = Adding…
zotero-citation-graph-action-close = Close


## The card a graph with no items gets in place of one.
#
# The subcollection lines belong to a collection graph alone: a selection has no
# subtree to widen to, so it gets the body below instead and no offer.

zotero-citation-graph-empty-title = Nothing to graph
zotero-citation-graph-empty-body = This collection has no regular items — only attachments, notes, or nothing at all.
zotero-citation-graph-empty-body-selection = { $count ->
        [one] The selected row is not a paper
       *[other] None of the { $count } selected rows is a paper
    } — only attachments, notes, or items with no title.
zotero-citation-graph-empty-sub = Not included: { $count ->
        [one] one subcollection
       *[other] { $count } subcollections
    }.
zotero-citation-graph-empty-include-sub = Include subcollections

# The same card over a graph that HAS papers, when the filters leave none of
# them. $count is how many papers there are, $filters how many filters are
# set, and $names those filters as their chips read, each wrapped by
# empty-filter-name and joined with commas -- an Advanced Search counts as one
# and is named by search-advanced.
zotero-citation-graph-empty-filter-title = No papers match these filters
zotero-citation-graph-empty-filter-body = { $count ->
        [one] The only paper here is
       *[other] All { $count } papers are
    } hidden by { $filters ->
        [one] the filter
       *[other] the filters
    } { $names }.
zotero-citation-graph-empty-filter-name = “{ $name }”
zotero-citation-graph-empty-filter-clear = Clear filters


## Build phases, reported on the status line from chrome.

zotero-citation-graph-build-loading-collection = Loading collection…
zotero-citation-graph-build-loading-collection-recursive = Loading collection and subcollections…
zotero-citation-graph-build-loading-selection = Loading the selected items…
zotero-citation-graph-build-reading-text = Reading indexed text…
zotero-citation-graph-build-reading-text-progress = Reading indexed text… { $done }/{ $total } ({ $provider })
zotero-citation-graph-build-scanning-pdfs = Scanning PDFs…
zotero-citation-graph-build-scanning-pdfs-count = Scanning { $count ->
        [one] { $count } PDF
       *[other] { $count } PDFs
    } for DOI links…
zotero-citation-graph-build-scanning-pdfs-progress = Scanning PDFs for DOI links… { $done }/{ $total }
zotero-citation-graph-build-openalex-references = Asking OpenAlex for references…
zotero-citation-graph-build-openalex-progress = Asking OpenAlex for references… { $done }/{ $total }
zotero-citation-graph-build-reading-references = Reading reference lists…
zotero-citation-graph-build-reading-references-progress = Reading reference lists… { $done }/{ $total }
zotero-citation-graph-lookup-works = Looking up { $count ->
        [one] { $count } work
       *[other] { $count } works
    }…
zotero-citation-graph-lookup-phase = Looking up works…
zotero-citation-graph-lookup-progress = Looking up works… { $done }/{ $total } ({ $provider })
# What a build or a lookup says when it ends having lost a strategy or a request:
# how many failed, and the first of them, as "strategy: message". The rest are in
# the error console.
zotero-citation-graph-build-errors = { $count ->
        [one] One step failed
       *[other] { $count } steps failed
    }: { $what }
zotero-citation-graph-lookup-nothing = Nothing to look up: no DOIs in this graph.
zotero-citation-graph-build-failed = Could not build the graph: { $message }
# OpenAlex has stopped answering for the day. Without a key that is a card on
# the graph, with a link to a free key, a field for it and Continue; with a key
# there is only the wait, and with a key OpenAlex does not know only the
# correction, so those two are status lines. { $hours } is whole hours until
# midnight UTC, never fewer than one.
zotero-citation-graph-quota-title = OpenAlex's allowance without a key is used up for today
zotero-citation-graph-quota-body = Requests without a key share one small daily allowance with everyone on your network. A free key has its own, ten times the size. Without one, OpenAlex answers again in about { $hours ->
        [one] an hour
       *[other] { $hours } hours
    }.
zotero-citation-graph-quota-get = Get a free key
zotero-citation-graph-quota-get-hint = Opens openalex.org/settings/api in your browser
zotero-citation-graph-quota-key-placeholder = Paste the key here
zotero-citation-graph-quota-continue = Continue
zotero-citation-graph-quota-continue-hint = Keep the key and go on from where OpenAlex stopped answering
zotero-citation-graph-quota-dismiss = Not now
zotero-citation-graph-openalex-quota-keyed = Your OpenAlex key's allowance for today is used up. OpenAlex answers again in about { $hours ->
        [one] an hour
       *[other] { $hours } hours
    }.
zotero-citation-graph-openalex-key-refused = OpenAlex did not accept the API key. Check it in Zotero's settings, under Citation Graph.
# The card a graph shows once after an update, listing what changed since the
# version last run (lib/whatsNew.js). { $version } is the version now running,
# such as 0.81.1. The list itself is in lib/whatsNew.js, with its translations.
zotero-citation-graph-news-title = Citation Graph was updated to { $version }
zotero-citation-graph-news-full = Full release notes
zotero-citation-graph-news-full-hint = Opens the release notes on GitHub in your browser
zotero-citation-graph-news-dismiss = Got it


## Adding an outside reference to the library.

zotero-citation-graph-add-tag-label = Tag
zotero-citation-graph-add-collection-label = Collection
zotero-citation-graph-add-new-collection = New Collection…
zotero-citation-graph-add-cancel = Cancel
zotero-citation-graph-add-confirm = Add
zotero-citation-graph-add-confirm-held = Add to Collection
zotero-citation-graph-add-held-note = Already in your library. The item you have is filed here; nothing is added twice.
zotero-citation-graph-add-bad-doi = Not a usable DOI: { $doi }
# A group library the user may read and not write: there is nowhere in it to file a work.
zotero-citation-graph-add-read-only = This library is read-only, so nothing can be added to it.
zotero-citation-graph-add-adding = Adding { $doi }…
zotero-citation-graph-add-failed = Could not add { $doi }: { $message }
zotero-citation-graph-add-no-metadata = No metadata found for { $doi }
zotero-citation-graph-add-done = Added "{ $title }"
zotero-citation-graph-add-filed = Filed "{ $title }" — it was already in your library.
zotero-citation-graph-add-elsewhere = Added "{ $title }" to another collection — this graph is unchanged.
zotero-citation-graph-add-rebuilding = Added "{ $title }" — rebuilding…


## The tab.
#
# Three forms, and the collection comes first in every one of them: the tab
# strip truncates from the right, so the half that distinguishes one graph tab
# from another has to be the half that survives. A selection carries its count,
# because two selection tabs are otherwise told apart by nothing at all.

zotero-citation-graph-tab-title = { $collection } — Citation Graph
zotero-citation-graph-tab-title-selection = { $count ->
        [one] { $count } item
       *[other] { $count } items
    } — Citation Graph
zotero-citation-graph-tab-title-selection-in = { $collection } · { $count ->
        [one] { $count } item
       *[other] { $count } items
    } — Citation Graph

## The gap list: works the graph's papers cite and the library does not hold.

zotero-citation-graph-menu-gaps = What's missing?
zotero-citation-graph-menu-gaps-hide = Hide what's missing
zotero-citation-graph-menu-gaps-hint = works your papers cite that this library does not hold
zotero-citation-graph-gaps-title = What's missing?
zotero-citation-graph-gaps-close = Close
# The notice above the list while some works in it have no title yet.
# Its button is scope-enrich.
zotero-citation-graph-gaps-notice = Some of these works are known only by their DOI. Query to resolve titles.
zotero-citation-graph-gaps-notice-never = Don't show this again
zotero-citation-graph-gaps-notice-dismiss = Dismiss
zotero-citation-graph-gaps-caption = The number is how many of your items cite the work.
zotero-citation-graph-gaps-empty = Nothing is cited by two of your papers and missing.
zotero-citation-graph-gaps-building = Still reading the items…
zotero-citation-graph-gaps-row-hint = { $count ->
        [one] { $count } of your papers cites this
       *[other] { $count } of your papers cite this
    } — click to light it, double-click to isolate, { $mod } to add
zotero-citation-graph-gaps-off-screen = That work is not on the graph — a filter is hiding it.
zotero-citation-graph-gaps-add = Add to Zotero
zotero-citation-graph-gaps-add-no-doi = No DOI to add this by
zotero-citation-graph-gaps-mixed = across { $count } subfields
zotero-citation-graph-gaps-more = +{ $count } more below the cut
zotero-citation-graph-gaps-lookup-hint = Query metadata to rank these by how specific each one is to your library rather than by count alone.

## Export: the canvas menu's two entries, the file picker they open, and the
## status line after it.
#
# export-default-name is the file name offered for a graph with no collection
# behind it. export-legend-edges heads the edge colours in an exported figure's
# legend; the node colours are headed by the Colour menu's own option.

zotero-citation-graph-menu-export-svg = Export as SVG…
zotero-citation-graph-menu-export-svg-hint = save the graph as drawn, with its legend, as a figure — names stay editable text
zotero-citation-graph-menu-export-graphml = Export as GraphML…
zotero-citation-graph-menu-export-graphml-hint = save the nodes, edges and layout for yEd, Gephi or a script
zotero-citation-graph-export-title = Export Citation Graph
zotero-citation-graph-export-default-name = citation graph
zotero-citation-graph-export-filter-svg = SVG image
zotero-citation-graph-export-filter-graphml = GraphML graph
zotero-citation-graph-export-legend-edges = Edges, by strongest evidence
zotero-citation-graph-export-saved = Saved { $file }
zotero-citation-graph-export-failed = The graph could not be exported.

## When something the user asked for fails.
#
# lib/report.js says each failure once, where the user is looking. Before there
# is a graph page -- the context menu entries, New Collection in the add dialog,
# the Advanced Search pane -- it is a small notice in the corner of Zotero's
# window, headed by notice-title. In a graph tab it is the status line, and in
# the item pane beside the graph a line in the pane. { $message } is the error's
# own text, which comes from Zotero or from the code that failed and is usually
# English whatever the locale.

zotero-citation-graph-notice-title = Citation Graph
zotero-citation-graph-failed-open = Could not open the graph: { $message }
zotero-citation-graph-failed-page = Could not load the graph: { $message }
zotero-citation-graph-failed-action = That did not work: { $message }
zotero-citation-graph-failed-new-collection = Could not create the collection: { $message }
zotero-citation-graph-failed-search = Could not search: { $message }
zotero-citation-graph-failed-item = Could not show this item: { $message }

## The plugin's page in Zotero's Settings window.
#
# The title is the pane's name in the Settings sidebar and its heading. The
# rest is resolved by Zotero's own Fluent through the pane's linkset, except the
# status line beside the button, which lib/prefsPane.js fills in.

zotero-citation-graph-prefs-title = Citation Graph
zotero-citation-graph-prefs-cache-heading = Cache
zotero-citation-graph-prefs-cache-description = Links read out of your PDFs and details looked up online for cited works are kept, so that a graph opens without redoing that work. Clearing is safe: the next graph reads and looks everything up again, which takes longer.
zotero-citation-graph-prefs-clear-cache =
    .label = Clear Cache
zotero-citation-graph-prefs-cache-size = The cache holds { $size }.
zotero-citation-graph-prefs-cache-empty = The cache is empty.
zotero-citation-graph-prefs-cache-cleared = Cleared { $size }.
zotero-citation-graph-prefs-cache-failed = Could not clear the cache: { $message }

zotero-citation-graph-prefs-openalex-heading = OpenAlex
zotero-citation-graph-prefs-openalex-description = "Query metadata" and "OpenAlex references" ask OpenAlex about the works in a graph. That works without a key, at about a tenth of the free daily allowance. A free key from openalex.org/settings/api lifts it to the full allowance.
zotero-citation-graph-prefs-openalex-key = API key
