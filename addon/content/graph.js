/* global ForceGraph, ZGScale, ZGLinks, ZGFilters, ZGCluster, ZGGaps, ZGL10n, ZGIcons, ZGExport */

/**
 * Content-side renderer. Runs with an ordinary content principal inside a
 * <browser type="content">, so it has no Zotero/XPCOM access -- everything
 * arrives as a JSON string through window.zgSetData / window.zgSetStatus and
 * goes back out as a JSON string on a 'zg-event' CustomEvent.
 *
 * Two classes of control:
 *   - Scope (subcollections, outside refs) change what gets DERIVED, so they
 *     send a rebuild back to chrome and cost a full pass.
 *   - Everything else filters an already-built graph and is instant, no matter
 *     how expensive that graph was to compute.
 */

(function () {
	'use strict';

	// Confidence at which an edge counts as publisher-asserted (a DOI the
	// typesetter embedded) rather than inferred from a title match.
	const ASSERTED = 0.9;

	// Works we do not hold. Deliberately one flat colour: they carry no metadata
	// to colour BY -- offline, a reference outside the collection is a DOI and
	// nothing else. Zotero's tag gray.
	const GHOST_COLOR = '#999999';

	// Held items with nothing to colour BY: no date, when colouring by year.
	// Zotero's annotation gray, a step lighter than the ghosts.
	const NO_KEY_COLOR = '#aaaaaa';

	// How far the graph outside the isolated neighbourhood is faded. Faded and
	// not hidden: the whole point of isolating is to read one node's citations
	// against the shape of the graph they sit in.
	const DIM_NODE_ALPHA = 0.1;
	const DIM_LINK_FACTOR = 0.15;

	// How far a picked node's own edges are lifted out of the picture.
	// Lifted, where isolation dims: a pick answers "which lines touch this
	// one", and that only reads against the lines it is being picked out from.
	// The two are meant to be legible at the same time, so they must not both
	// work by taking colour away.
	const HL_LINK_ALPHA = 1;
	const HL_LINK_WIDTH = 2;

	/**
	 * The sidebar's sections, in the order they are written in graph.html.
	 *
	 * One name each, and every id is derived from it: #sec-<name> is the
	 * section, #sec-<name>-toggle its header, #sec-<name>-body what folds. The
	 * markup is the source of the order and of the titles; this list is only
	 * what has to be wired, so a fifth section costs a name here.
	 */
	// Every collapsible section, nested or not: the machinery below is the same
	// for both -- a header that toggles a body, remembered by name -- and
	// Graph Physics holding two of them changes nothing about any of it.
	const SECTIONS = ['items', 'display', 'strategies', 'physics', 'forces', 'energy'];

	// The keys below are what a NEW graph tab opens with: the last value the
	// user gave each control, in whichever tab they gave it. Nothing reads them
	// after that. Each tab keeps its own copy of every setting in its session
	// data and gets it back through zgSetView() -- see "the tab's own view"
	// further down -- so a tab restored after a restart is the tab it was, not
	// the one most recently touched.
	//
	// Whether a section was left collapsed, remembered across openings, one
	// answer per section: putting the forces away is not putting the strategies
	// away, and a single flag for the lot could not say so.
	function sectionKey(name) {
		return 'zg.section.' + name + '.collapsed';
	}

	/** Layout comfort, not a view of the data: how hard the user likes their
	 *  edges to pull. Worth remembering across windows for the same reason the
	 *  collapsed panel is -- it is a setting about this screen, not this graph. */
	const PULL_KEY = 'zg.link.pull';
	/** And for which layout they like, even or classic. */
	const LAYOUT_KEY = 'zg.layout';
	/** And for how hard the middle of the canvas holds on. */
	const CENTER_KEY = 'zg.center.pull';
	/** And for how hard an anchor pulls what it names. It was the anchor's own
	 *  once, which meant it could not be remembered at all: anchors are planted
	 *  per graph and thrown away with it, so the answer had to be given again
	 *  every time one was. */
	const GROUP_PULL_KEY = 'zg.group.pull';
	/** And for how far a pin reaches past the node it is on. */
	const PIN_PULL_KEY = 'zg.pin.pull';
	/** And for how hard a drag stirs the graph. */
	const DRAG_ALPHA_KEY = 'zg.drag.alpha';
	/** And for when the layout is allowed to stop. */
	const SETTLE_KEY = 'zg.settle';
	/** And for the energy it is held at when it is not allowed to. */
	const HOLD_KEY = 'zg.hold';
	/** Same again, for how far an isolation reaches: someone who reads their
	 *  graph two steps out reads every graph two steps out. */
	const DEPTH_KEY = 'zg.isolate.depth';
	/** And whether this screen is one that needs the graph drawn cheaply. Kept
	 *  beside the other comfort settings rather than in a pref, for the same
	 *  reason they are: it is a statement about this machine and this window,
	 *  not about the collection or the library. */
	const PERF_KEY = 'zg.perf.mode';
	/** And whether a control that costs a build is allowed to spend one by
	 *  itself. Kept here rather than in a pref for the same reason the rest
	 *  are: it is a statement about how this person works -- how long their
	 *  builds run, how many options they change at once -- and not about any
	 *  one collection. */
	const AUTOBUILD_KEY = 'zg.autobuild';
	/** Whether papers nothing in the collection cites are drawn at all. It used
	 *  to be decided for the user -- ticked by the first payload that carried
	 *  edges, and ticked again by every rebuild that had not been argued with in
	 *  that tab -- which is a graph quietly leaving papers out and a checkbox
	 *  somewhere below the fold saying so. It is the user's, and it is worth
	 *  remembering for the same reason isolation depth is. */
	const HIDE_ISOLATED_KEY = 'zg.hide.isolated';
	/** And whether outside references have their names left off. Remembered
	 *  here rather than in a pref for the same reason as the rest: it is how one
	 *  person reads a graph, not something about the collection. Off by default,
	 *  like the others, so only a stored yes hides the names -- an unreadable
	 *  store has to leave them on the graph.
	 *
	 *  GHOST_NAMES_KEY is the switch this replaced, which asked the opposite
	 *  question ("draw outside names") and so stored a NO to hide them. It is
	 *  read once at startup, so a profile that had switched the names off keeps
	 *  them off, and dropped the first time the new switch is touched. */
	const HIDE_GHOST_NAMES_KEY = 'zg.ghost.names.hide';
	const GHOST_NAMES_KEY = 'zg.ghost.names';
	/** And whether edges wear their strategy's colour. On by default, so only a
	 *  stored no turns it off -- an unreadable store leaves the colours on. */
	const COLOR_EDGES_KEY = 'zg.edges.color';
	/** And whether an edge says what found it when the pointer rests on it. On
	 *  by default, like the colours, so only a stored no takes the tooltips
	 *  away -- an unreadable store leaves the graph answering questions. */
	const EDGE_TIPS_KEY = 'zg.edges.tips';
	/** And what a node's size and colour say. Not remembered at all until each
	 *  tab kept its own settings; now a new tab opens with the last ones used,
	 *  like everything above. */
	const SIZE_BY_KEY = 'zg.size.by';
	const COLOR_BY_KEY = 'zg.color.by';
	/** Whether the sidebar is showing, and how wide it was left. Both are facts
	 *  about this screen rather than about this collection, which is why they
	 *  live here beside the rest and not in a Zotero pref. */
	const SIDE_KEY = 'zg.side.open';
	const SIDE_WIDTH_KEY = 'zg.side.width';

	/** What the drag handle will let the sidebar be. The floor is core's own
	 *  #zotero-collections-pane minimum; the ceiling is the point past which a
	 *  pane of settings is wider than the graph it is settings for. */
	const SIDE_MIN = 200;
	const SIDE_MAX = 420;

	// Published by nodeScale.js, labelLayout.js, nodeLinks.js, nodeFilters.js,
	// graphCluster.js and graphGaps.js, which graph.html loads first.
	const Scale = ZGScale;
	const LabelLayout = ZGLabels;
	const Links = ZGLinks;
	const Filters = ZGFilters;
	const Cluster = ZGCluster;
	const Gaps = ZGGaps;
	const Icons = ZGIcons;
	const Export = ZGExport;

	/**
	 * One string, from the .ftl chrome hands the page. Until that lands t()
	 * gives back the id it was asked for -- see l10n.js -- so nothing below has
	 * to check whether the strings have arrived before it can draw.
	 */
	const t = (id, args) => ZGL10n.t(id, args);

	/** A word this file paints into the page, rather than one it hands to a
	 *  tooltip. Before the strings land t() answers with the id it was asked
	 *  for -- fine for a label nobody is reading yet, and wrong on screen -- so
	 *  the English the markup already carries stands in until they do. Both
	 *  callers are repainted by the onReady block at the foot of this file. */
	const word = (id, english) => (ZGL10n.loaded() ? t(id) : english);

	// nodeFilters.js is pure and stays that way: it is handed the translator
	// rather than reaching for one, so the same file still runs under Node with
	// its own English labels.
	Filters.setTranslator(t);
	// And what a value is called on screen where that is not the value: an item
	// type is `conferencePaper` to Zotero and "Conference Paper" to its reader.
	// See typeName().
	Filters.setNamer((field, value) => (field === 'type' ? typeName(value) : value));

	let fg = null;
	let raw = null;
	let nodeCache = new Map(); // id -> node object, so x/y survive a re-render
	// The same for links, keyed by both ends -- and for a reason nodeCache does
	// not have to state. See linkFor().
	let linkCache = new Map();
	let linkCacheRaw = null;   // the payload linkCache was last pruned against
	let linkRender = 0;        // stamps the links handed out by one render
	// The node an incoming payload wants placed without disturbing the rest.
	// Consumed by render(); see holdStill().
	let anchorNext = null;
	let disabledVia = new Set();
	let viaGen = 0;            // bumped whenever disabledVia changes; see believedSig()
	let yearRange = null;
	// Whether the cited-by threshold has already been fitted to the size of this
	// graph. See applyScope(): it is a one-time correction, not a policy.
	let citesClamped = false;
	// Pins a restored tab came back with, for nodes not drawn yet: node id ->
	// { x, y }. A pin is taken out of here by newNode() the first time its node
	// appears, which may be several build phases in -- outside references only
	// arrive with the OpenAlex pass.
	let pendingPins = new Map();
	// Whether chrome has said which settings this tab has. Until it has, the
	// page reports none back: a page that spoke first would hand the tab the
	// last-used settings it opened with, over the ones it was saved with. See
	// zgSetView().
	let viewKnown = false;
	let viewTimer = null;
	// Last-used values waiting to be written, and the timer that writes them:
	// as long a wait as the view's own save, for the same reason. See
	// remember().
	const REMEMBER_MS = 300;
	let remembered = new Map();
	let rememberTimer = null;
	// The sidebar's width in px, or null while it is the stylesheet's own.
	let sideWidth = null;
	// The citation count that maps to the largest node: the 95th percentile of
	// what is on screen, not the maximum. Recomputed every render, because
	// filtering the graph should rescale it.
	let globalRef = 1;

	// --- performance mode -------------------------------------------------

	/**
	 * What the picture gives up in order to go faster, one switch at a time.
	 *
	 * A collection of a few hundred papers draws comfortably inside a 60 Hz
	 * frame and none of this is wanted. Several thousand does not, and then the
	 * useful question is not "which micro-optimisation is left" but "which part
	 * of the drawing is worth its cost on THIS graph". That is a judgement
	 * about what is in front of the user, so it is switches rather than a
	 * heuristic -- and named switches rather than one opaque "fast" flag,
	 * because each is a different trade and each has to be measurable on its
	 * own. tools/bench drives exactly these names; docs/performance.md is what
	 * they cost.
	 *
	 * Every switch is TRUE in the default build, so the flags say what is ON
	 * and a missing one can never silently degrade the picture. PERF_MODE names
	 * the subset the panel's single checkbox turns off -- the subset that
	 * earned its place by measuring.
	 *
	 * Read live from inside the accessors and the draw functions rather than
	 * baked in when set. force-graph re-initialises its whole engine for some
	 * props, so re-installing the accessor chain to change a colour would
	 * reheat the layout by itself (see the note above fg.nodeId): the accessors
	 * are closures over live state precisely so that flipping a switch costs a
	 * repaint and nothing else.
	 */
	const PERF = {
		physics: true,   // the engine keeps running; off, the layout is struck once
		collide: true,   // hard-sphere collision, so two circles never overlap
		arrows: true,    // an arrow head filled at the end of every edge
		curves: true,    // edges bowed, so a mutual pair reads as two lines
		tint: true,      // edge colour by strategy, width and alpha by confidence
		labels: true,    // names on the canvas, and the pass that places them
		halo: true,      // the background stroke that lifts a name off the graph
		fade: true,      // names ease in and out instead of switching
		// The odd one out, and deliberately so: this costs the picture NOTHING.
		// It is a switch only because an optimisation nobody can turn off is an
		// optimisation nobody can measure, and this one is worth keeping honest
		// -- see colorGen. It is never in PERF_MODE; the benchmark turns it off
		// to ask what it is worth, and nothing else ever should.
		memo: true,      // node and edge colours worked out once, not per frame
		// A switch only so the benchmark can say what the page's own edge pass
		// is worth. Unlike memo it is NOT free of the picture: off, force-graph
		// strokes the lines and fills its own heads over the ends of them, and
		// the overlay this pass exists to be rid of comes back with them. See
		// drawEdge(). Never in PERF_MODE.
		batch: true,     // edges drawn whole by the page, not stroked by force-graph
	};

	/**
	 * What the panel's one checkbox turns off.
	 *
	 * Not every switch above, and the ones missing are missing for a measured
	 * reason. A performance mode that costs the picture something and buys
	 * nothing back is worse than no performance mode at all, so this list is
	 * exactly the switches the benchmark could resolve a win from -- and it is
	 * expected to change when the renderer does, which is why the matrix asks
	 * the page what the mode is rather than restating it.
	 *
	 * At 1500 items and 2699 edges (docs/performance.md):
	 *
	 *   tint     -31%  the biggest single win in the renderer. Its cost is a
	 *                  colour per link per frame and, worse, a stroke batch per
	 *                  distinct colour -- flat edges are one path for all of them.
	 *   arrows   -10%  a head filled per link per frame, when a head WAS a fill
	 *                  of its own. It was -27% while force-graph drew them,
	 *                  working out a Bezier length for each one; the head is
	 *                  now three more points on the edge's own outline, and
	 *                  what the switch takes off is those points -- see
	 *                  drawEdge(), and remeasure.
	 *   curves     ~   under the noise at rest and -9% on zoom: a control point
	 *                  per link per frame, and quadraticCurveTo where a straight
	 *                  line would be lineTo. It was -23% until the arrow heads
	 *                  stopped walking every bow as a Bezier -- most of what it
	 *                  cost was theirs.
	 *   physics    ~   nothing measurable per frame -- and 6.7s to 1.0s before
	 *                  the graph stops moving. It is in for the SECOND number.
	 *
	 * Left out, each for its own reason:
	 *
	 *   labels   -12%  real (-22% on zoom), and refused anyway. A graph whose
	 *                  papers have no names is a cloud of dots: you cannot find
	 *                  the one you came for, and the mode would have taken away
	 *                  the reason to open the tab. The other four give -43% to
	 *                  -49% without it.
	 *   halo       ~   under the noise floor at rest, -10% on zoom alone. It is
	 *                  what makes a name readable over dense edges, so giving
	 *                  it up costs legibility for next to nothing.
	 *   fade       ~   likewise, and it is what stops a label near a placement
	 *                  boundary from strobing.
	 *   collide   -9%  on the layout scenarios only, and nothing on a settled
	 *                  graph. It buys overlapping circles, and with the engine
	 *                  off -- which this mode does -- it barely runs anyway.
	 */
	const PERF_MODE = ['physics', 'arrows', 'curves', 'tint'];

	/**
	 * Ticks run without painting when the engine is off and a graph arrives.
	 *
	 * A static layout still has to BE a layout. force-graph's warmupTicks does
	 * the anneal up front in one blocking burst and paints the result once,
	 * which is the whole trade: fifteen seconds of watching the graph fly into
	 * place become a fraction of a second of nothing, and what appears is
	 * already readable. The count is paired with an alpha decay that actually
	 * converges within it -- d3 cools by (1 - decay) per tick, so a count
	 * without a matching decay anneals halfway and stops there, which looks
	 * exactly like a layout bug.
	 */
	const PERF_WARMUP = 150;
	const PERF_WARMUP_DECAY = 1 - Math.pow(0.001, 1 / PERF_WARMUP);

	/**
	 * The alpha below which a layout counts as cooled, and the engine stops.
	 *
	 * d3's own figure, and the one SPENT_ALPHA's shed is aimed under. force-graph
	 * ships 0 -- no such stop at all -- so the only thing that ever ended a
	 * layout was cooldownTime: fifteen seconds of frames whether the graph had
	 * come to rest in five or not, the tail of it moving nothing anyone could
	 * see and keeping the canvas redrawing all the same. cooldownTime stays as
	 * the ceiling; this is the floor it was missing.
	 *
	 * Held at 0 while the collision force is still pulling circles apart -- see
	 * holdForCollide(). That force is not scaled by alpha, so a cooled layout
	 * can still have overlaps to resolve, and stopping on alpha alone would
	 * leave them there.
	 *
	 * The panel's default rather than the only answer: "Stop at energy" moves
	 * the floor, and this is where its slider starts. See stopAlpha().
	 */
	const ALPHA_MIN = 0.001;

	/** force-graph's own ceiling on a layout's length, kept for every floor
	 *  but 0 -- a layout told never to stop has to be told about both. */
	const COOLDOWN_MS = 15000;

	/**
	 * Keep the layout working at a constant energy, hands off.
	 *
	 * Dragging a node is the only gesture in the page that holds alpha above
	 * zero -- force-graph pins the alpha TARGET at 0.3 for as long as the button
	 * is down -- which is why a graph goes on arranging itself while a node is
	 * held and stops being rearranged when it is let go. Someone who wants that
	 * without the mouse is not asking for a threshold: a threshold decides when
	 * motion ENDS, and the thing keeping it going is a tap. This is the tap.
	 *
	 * The target is out of reach, but the tick that reads it is not:
	 *
	 *     alpha += (alphaTarget - alpha) * alphaDecay
	 *
	 * at a decay of 0 that whole term is 0, whatever the target -- so alpha
	 * stops moving and stays exactly where it stands. Bring it to the level
	 * asked for, pin the decay at 0, and the layout simmers there until
	 * something turns it off. d3AlphaDecay is one force-graph does re-export.
	 *
	 * Which leaves reading alpha, since holding it needs to know where it is.
	 * d3 hands the live alpha to every registered force on every tick, and this
	 * page registers three of its own -- so the centre pull notes it on the way
	 * past and holdEnergy() reads it one tick later. Nothing is sampled or
	 * estimated: it is the number the engine just used.
	 *
	 * This is what the slider asks for. Whether it can be granted is the next
	 * function's answer.
	 */
	function holdValue() {
		let v = Number(elHold.value);
		return Number.isFinite(v) && v > 0 ? v : 0;
	}

	/**
	 * The hold actually in force, which is what the slider asks for only while
	 * there is an engine to keep going.
	 *
	 * Performance mode strikes the layout once and stops it, and "keep it
	 * simmering" is not a thing a stopped engine can be asked for: what it
	 * would mean in practice is the two props that make the layout static --
	 * cooldownTicks and the alpha floor -- being lifted again behind the mode's
	 * back, so the next drag would leave the graph ticking for ever and every
	 * node the user had placed would crawl away from where it was dropped.
	 *
	 * So the answer out here is no, and every caller gets the same no:
	 * holdForCollide() keeps the floor the mode asked for, applySettle() stops
	 * deferring to a hold that is not happening, and holdEnergy() was already
	 * refusing on its own. The slider is disabled in the panel for the same
	 * reason -- see syncEnergyEnabled() -- and its value is kept, not reset, so
	 * turning the mode back off gives the hold back exactly as it was.
	 */
	function holdLevel() {
		return PERF.physics ? holdValue() : 0;
	}

	/** The alpha d3 last ran the forces at. See holdLevel(). */
	let lastAlpha = null;

	/** How near the level counts as being at it. A hold that re-aimed on every
	 *  tick would set d3AlphaDecay sixty times a second to no visible end. */
	const HOLD_SLOP = 0.02;

	/**
	 * One tick of the hold, from the engine's own tick hook.
	 *
	 * Three cases, and only one of them is the usual one. Above the level, the
	 * decay that lands on it next tick is 1 - level/alpha, so a graph reheated
	 * by a slider comes back down to the simmer in a single tick instead of
	 * riding alpha 1 for the rest of the session. At the level, the decay is 0
	 * and nothing moves it. Below it -- a graph that had already cooled when the
	 * hold was switched on -- alpha cannot be raised from out here at all, so
	 * this borrows the shed: freeze the picture, reheat behind it, and spend
	 * back down to the level over a few invisible ticks. See shedTo().
	 *
	 * While a node is carried the decay is pinned at 0 and nothing else is done.
	 * force-graph is pushing the target to 0.3 on every drag event, and with the
	 * decay at 0 that push is worth nothing -- so a held graph drags at the
	 * energy it is held at, which is the point of holding it.
	 */
	function holdEnergy() {
		if (!fg || !PERF.physics) return;
		let level = holdLevel();
		if (!level) return;
		// A shed is a cooling schedule of its own, and a short one. Let it land.
		if (shedLeft) return;
		if (dragNode) {
			fg.d3AlphaDecay(0);
			return;
		}
		let a = lastAlpha;
		if (a == null) return;
		if (a > level * (1 + HOLD_SLOP)) fg.d3AlphaDecay(1 - level / a);
		else if (a < level * (1 - HOLD_SLOP)) shedTo(level);
		else fg.d3AlphaDecay(0);
	}

	/**
	 * Switching the hold on or off.
	 *
	 * On: the engine has to be allowed to run forever -- no floor to stop under
	 * and no clock to run out -- and then the tick hook does the rest. It needs
	 * a tick to do it in, so a graph that has already stopped is started here.
	 *
	 * Off: the cooling schedule the engine came with, and the floor and the
	 * clock the settle slider asks for. A decay left at 0 would be a layout that
	 * never cools again, which is the one way this could outlive being turned
	 * off.
	 */
	function applyHold() {
		// The slider's own value, not holdLevel(): the readout says what the
		// control is set to, and performance mode greys the control out rather
		// than moving it.
		let level = holdValue();
		elHoldValue.textContent = level ? level.toFixed(2) : word('hold-off', 'off');
		if (!fg) return;
		// With the engine off the cooling schedule is perfEngine()'s, whole --
		// writing a hold's half of it here is what left a static graph ticking
		// after every drag. perfEngine() calls this back when physics returns,
		// so nothing is lost by staying out of the way now. See holdLevel().
		if (!PERF.physics) return;
		if (level) {
			fg.cooldownTime(Infinity).cooldownTicks(Infinity);
			holdForCollide();
			// Only when there is nothing to keep going: reheating a graph that
			// is already moving would throw it around for no reason.
			if (lastAlpha == null || lastAlpha < level * (1 - HOLD_SLOP)) shedTo(level);
		}
		else {
			// A shed in flight runs on a decay of its own and puts back the one
			// it found when it began -- which, begun under a hold, is the hold's:
			// 0. thaw() would restore that a few ticks AFTER this had set the
			// engine's own, and with the hold off nothing would ever move it
			// again: the very layout that never cools, with the control that
			// says so switched off. So the shed is told what to hand back, and
			// left to finish -- cut short, it would let go of the graph at
			// whatever alpha it had got down to.
			if (baseDecay !== null) {
				if (settleDecay !== null) settleDecay = baseDecay;
				else fg.d3AlphaDecay(baseDecay);
			}
			holdForCollide();
			applySettle();
		}
	}

	/**
	 * The floor the panel asks for.
	 *
	 * Logarithmic, because alpha is: it falls by a fixed fraction per tick, so
	 * each step along the slider is a fixed number of ticks sooner or later
	 * rather than a fixed amount of energy -- which is what makes the left half
	 * of a linear slider all "never" and the right half all "at once". Position
	 * p is 10^(p - 4), so 1 is ALPHA_MIN and 3 is 0.1: under a second from a
	 * drop, the far end of stopping early. 0 is the other end, no floor at all.
	 */
	function stopAlpha() {
		let p = Number(elSettle.value);
		if (!Number.isFinite(p)) return ALPHA_MIN;
		return p <= 0 ? 0 : Math.pow(10, p - 4);
	}

	/** What d3AlphaMin was last set to, so a tick only tells force-graph when
	 *  the answer changes. */
	let alphaMinNow = null;

	/** The engine's own cooling schedule, kept so that switching physics back
	 *  on restores it rather than leaving the graph on the warmup's. */
	let baseDecay = null;

	/**
	 * Which generation of "how this graph is coloured" the colours cached on
	 * the nodes and links belong to.
	 *
	 * nodeColor and linkColor are called once per node and once per link, every
	 * frame. Each one used to read a <select>'s value out of the DOM, scan or
	 * hash a key, and build a colour string -- for a graph that has not changed
	 * colour since the last frame and will not change colour until something
	 * asks it to. On a few thousand of each that is thousands of DOM reads and
	 * thousands of strings per frame, thrown away sixty times a second. It is
	 * also why the edges cost what they do: force-graph GROUPS links by the
	 * string it gets back, so the accessor is on the hot path twice over.
	 *
	 * So a colour is worked out once and kept on the object it belongs to,
	 * stamped with the generation it was worked out in. Everything that can
	 * change what colour something is bumps the generation, and every stamp
	 * goes stale at once -- which is the cheap way to invalidate a cache spread
	 * over ten thousand objects.
	 *
	 * What a colour depends on, and therefore what has to bump this:
	 *
	 *   a node   the colour mode, the year range, the clusters, ghostliness,
	 *            and whether isolation has dimmed it
	 *   a link   its via list and confidence -- both fixed on the object -- and
	 *            whether it is picked, or dimmed
	 *
	 * which is render(), setIsolated(), applyIsolateDepth() and setPicked(),
	 * the same four places litCache is emptied and for the same reason: both
	 * are answers about the whole picture that only a change to the whole
	 * picture can falsify. See recoloured().
	 */
	let colorGen = 1;

	/** The two <select> values, read once per render rather than once per node
	 *  per frame. Same reason as colorGen, one level up: a form control is
	 *  chrome, and reading chrome is not free. */
	let sizeMode = 'here';
	let colorMode = 'year';
	/** The "Colour edges by strategy" box, kept here for the same reason. */
	let colorEdges = true;
	/** And the "Edge details on hover" box, read by linkLabel -- which force-graph
	 *  calls on every hover -- and by edgeHitArea(). Hot enough to want the
	 *  answer in a variable rather than out of a checkbox. */
	let edgeTips = true;

	/** Everything that decides a colour may have changed. Paired with litCache
	 *  because the dim state is one of those things. */
	function recoloured() {
		litCache = null;
		colorGen++;
	}

	/** Flat edge colours, built once. The point of switching the tint off is to
	 *  stop building a colour string per link per frame -- doing it lazily and
	 *  keeping it would be the same work in a different place. */
	const PERF_EDGE = '#aaaaaa';
	const PERF_EDGE_DIM = withAlpha(PERF_EDGE, DIM_LINK_FACTOR);

	/** Set some switches. Anything not named is left alone, so chrome, the
	 *  panel and the benchmark can each speak only about the part they know. */
	function perfSet(patch) {
		let engine = false;
		for (let k of Object.keys(patch)) {
			if (!(k in PERF)) continue;
			let on = !!patch[k];
			if (PERF[k] === on) continue;
			PERF[k] = on;
			if (k === 'physics' || k === 'collide') engine = true;
			// tint decides a colour and a width, and memo decides whether the
			// cached ones are believed -- so either flipping makes every stamp
			// on the graph an answer to the wrong question.
			if (k === 'tint' || k === 'memo') colorGen++;
		}
		// The panel says what the mode is, so it has to be told when something
		// else turns a switch -- chrome, or the benchmark. A partial set is
		// reported honestly as not the mode, because it is not.
		if (elPerf) elPerf.checked = perfModeOn();
		// And the sliders that only mean something while the engine runs follow
		// the engine, whoever turned it. See syncEnergyEnabled().
		syncEnergyEnabled();
		if (!fg) return;
		if (engine) perfEngine();
		// Everything else is read by an accessor or a draw function on the next
		// frame, so all that is missing is a next frame.
		else repaint();
	}

	/**
	 * Push the two switches the engine itself has to be told about.
	 *
	 * cooldownTicks(0) stops the simulation on the tick after any reheat, which
	 * is what makes the layout static -- and it leaves dragging intact, because
	 * force-graph's drag handler writes x/y onto the node directly rather than
	 * asking the simulation to carry it there. Nodes stay movable; they simply
	 * stop moving each other.
	 */
	function perfEngine() {
		if (!fg) return;
		if (baseDecay === null) baseDecay = fg.d3AlphaDecay();
		// A shed in flight is holding half the graph fixed and an alpha decay
		// to put back, and both belong to a cooling schedule the graph is about
		// to leave. Let go of them before the new one is set, not after.
		thaw();
		fg.warmupTicks(PERF.physics ? 0 : PERF_WARMUP)
			.cooldownTicks(PERF.physics ? Infinity : 0)
			.d3AlphaDecay(PERF.physics ? baseDecay : PERF_WARMUP_DECAY)
			.d3AlphaMin(stopAlpha())
			.cooldownTime(stopAlpha() ? COOLDOWN_MS : Infinity);
		alphaMinNow = stopAlpha();
		// Everything above is the cooling schedule a hold replaces, and this is
		// one of the two paths that write it. Put the hold back over the top.
		if (PERF.physics) applyHold();
		fg.d3Force('collide', PERF.collide ? collide() : null);
		// A graph handed the engine back has to be told to use it; one that has
		// just lost it needs the frame that paints the halt.
		if (PERF.physics) fg.d3ReheatSimulation();
		else repaint();
	}

	/**
	 * The benchmark's way in, and chrome's.
	 *
	 * A JSON string for the reason every other bridge on this page takes one:
	 * the page runs with a content principal, and objects do not cross that
	 * boundary -- only strings do. A bare `true` is the panel's question, which
	 * is the whole mode at once; an object names switches.
	 */
	window.zgPerf = function (json) {
		let patch;
		try {
			patch = JSON.parse(json);
		}
		catch (e) {
			// Not a patch, so nothing to set -- but the state is still a fair
			// thing to have asked for. zgPerf() with no argument is the query.
			return JSON.stringify(PERF);
		}
		if (typeof patch === 'boolean') {
			let all = {};
			for (let k of PERF_MODE) all[k] = !patch;
			perfSet(all);
		}
		else if (patch && typeof patch === 'object') perfSet(patch);
		// What the switches ended up as, so that a caller which asked for "the
		// mode" can find out what the mode WAS rather than restating it. The
		// benchmark's matrix reads this: a table that named the mode's switches
		// itself would drift from PERF_MODE the moment either changed, and did
		// -- it measured four of the six and reported the answer as the mode's.
		return JSON.stringify(PERF);
	};

	/** Whether the panel's checkbox should read as on: every switch the mode
	 *  covers is off. */
	function perfModeOn() {
		return PERF_MODE.every(k => !PERF[k]);
	}

	/**
	 * Ask the layout to rearrange itself, whichever way it currently can.
	 *
	 * With the engine running this is d3's own reheat: alpha back to 1, and the
	 * graph flies to its new arrangement over the next few seconds. With the
	 * engine off there are no ticks to fly over -- so the same rearrangement
	 * happens in one blocking burst and is painted once, which is what static
	 * means everywhere else in this mode too.
	 *
	 * That matters far more than it sounds. Every layout slider on the panel
	 * works by nudging a force and reheating; without this, switching the
	 * engine off would leave four sliders that visibly do nothing, and a
	 * control that does nothing reads as a broken control rather than as a
	 * mode. Handing force-graph its OWN arrays back is what triggers the
	 * burst: graphData is the one prop it re-anneals for, it sets alpha to 1
	 * itself, and the warmup ticks run inside that update.
	 *
	 * Asked for, not done on the spot -- see strikeSoon().
	 */
	function reheat() {
		if (!fg) return;
		if (PERF.physics) {
			fg.d3ReheatSimulation();
			return;
		}
		strikeSoon();
	}

	/**
	 * The static layout's burst, once the asking has stopped.
	 *
	 * A burst is PERF_WARMUP ticks run back to back with nothing painted, and
	 * its cost is the graph's: measured on 1,500 papers, 1.4 to 2.6 seconds of
	 * a main thread that answers nothing. A slider fires `input` for every step
	 * its thumb crosses, each step came through reheat(), and each one struck
	 * -- so dragging "edge pull" across its travel froze the window for the
	 * length of a burst per step, a dozen times over, to show a dozen layouts
	 * of which only the last was ever asked for. Dragging a group's flag did
	 * the same per mouse move.
	 *
	 * So the burst waits until nothing has asked for one for STRIKE_WAIT_MS.
	 * Not once a frame: a frame is far shorter than a burst, so that would only
	 * queue the same dozen behind one another. The forces themselves are set at
	 * once by whoever called -- the wait is only on the anneal that answers
	 * them -- and while the thumb is moving the readout beside it still follows.
	 *
	 * With the engine running none of this applies: a reheat there is one
	 * assignment, and the layout answering as the thumb moves is the point.
	 */
	const STRIKE_WAIT_MS = 120;
	let strikeTimer = null;

	function strikeSoon() {
		window.clearTimeout(strikeTimer);
		strikeTimer = window.setTimeout(strike, STRIKE_WAIT_MS);
	}

	/** A burst that is about to happen anyway, or has no static layout left to
	 *  happen to, is not owed any more. */
	function strikeSpent() {
		window.clearTimeout(strikeTimer);
		strikeTimer = null;
	}

	function strike() {
		strikeTimer = null;
		// The engine came back while this waited: perfEngine() reheated on the
		// way, and there are ticks to answer with again.
		if (!fg || PERF.physics) return;
		let d = fg.graphData();
		if (d) fg.graphData({ nodes: d.nodes, links: d.links });
	}

	// What force-graph is currently holding on screen. Handing it new graphData
	// restarts its simulation, so render() compares against these to work out
	// whether it has to -- see updateGraph().
	let drawnStructure = null;    // node ids + every drawn edge property
	let drawnRadii = null;        // the radii the collision force was sized from
	let drawnNodes = [];          // the node array those two describe

	// View state for isolation. None of this filters the graph or reaches
	// chrome -- see setIsolated() for why it must not.
	//
	// A set rather than one id: isolating answers "what is around this paper",
	// and the question is often asked of two or three papers at once -- whether
	// their neighbourhoods overlap is exactly what you are looking at the graph
	// to find out.
	let isolated = new Set();     // focused node ids; empty means no isolation
	let isolateDepth = 1;         // how many edges out from a focus stays lit
	let litCache = null;          // see lit(); invalidated, never mutated
	let adjacency = new Map();    // node id -> Set of ids one edge away
	let hoverNode = null;         // whatever force-graph's hit test is over

	// View state for the pick, kept apart from isolation because they are
	// different questions asked with different gestures. A set, in click order,
	// because a pick is a SELECTION: one node is the common case and the one
	// every ring and every full-strength edge is drawn for, and Ctrl-click
	// builds it up the way every list on the desktop does -- see setPicked().
	let picked = new Set();       // node ids picked out; empty means none
	// What the pane is told alongside the selection, and only chrome reads it:
	// "27 items in this view" is a fact about what is drawn, which is a fact
	// only this side has. Ghosts are not items and are not counted.
	let heldOnScreen = 0;
	// Whether anything has asked for the pane yet -- a click on a node, or the
	// bar's own toggle. Until something has there is no pane, and a count pushed
	// into one that does not exist would build a panel nobody asked for -- see
	// render() and lib/itemPane.js.
	let paneEngaged = false;
	// The Advanced Search: whether chrome has its pane open, folded or shut,
	// and the item IDs it found -- null while nothing is being searched.
	let advState = 'closed';
	let advMatch = null;
	// Whether the panel is asking for a build it has not been given. Only ever
	// set with Autobuild off, and worked out from the payload rather than
	// remembered across one -- see syncPending().
	let pending = false;
	// The failure the status line is showing, while it is -- see statusLine().
	let failure = null;

	let el = id => document.getElementById(id);
	let elGraph = el('graph');
	let elStats = el('stats');
	let elStatus = el('status');
	let elMinConf = el('min-conf');
	let elConfValue = el('conf-value');
	let elStrategies = el('strategies');
	let elColorEdges = el('color-edges');
	let elEdgeTips = el('edge-tips');
	let elHideIsolated = el('hide-isolated');
	let elRecursive = el('recursive');
	let elRecursiveLabel = el('recursive-label');
	let elIncludeExternal = el('include-external');
	let elHideGhostNames = el('hide-ghost-names');
	let elMinCites = el('min-cites');
	let elEnrich = el('enrich');
	let elEnrichAgain = el('enrich-again');
	// Whether this tab has asked OpenAlex about its nodes. Ahead of the graph
	// on screen while the answer is on its way: see queried().
	let enrich = false;
	// A query is out. Until chrome takes the progress bar down, which is how
	// every pass ends, whether answered, failed or stopped.
	let querying = false;
	// Sizing by global citations was chosen with Autobuild off, and the query
	// for its counts waits for Rebuild. See syncPending().
	let countsDue = false;
	let elOpenAlexRefs = el('openalex-refs');
	let elOpenAlexCount = el('openalex-refs-count');
	let elRefStrings = el('ref-strings');
	let elColorBy = el('color-by');
	let elSizeBy = el('size-by');
	let elLayout = el('layout');
	let elLinkPull = el('link-pull');
	let elPullValue = el('pull-value');
	let elCenterPull = el('center-pull');
	let elCenterValue = el('center-value');
	let elGroupPull = el('group-pull');
	let elGroupPullValue = el('group-pull-value');
	let elPinPull = el('pin-pull');
	let elPinPullValue = el('pin-pull-value');
	let elDragAlpha = el('drag-alpha');
	let elDragAlphaValue = el('drag-alpha-value');
	let elSettle = el('settle');
	let elSettleValue = el('settle-value');
	let elHold = el('hold');
	let elHoldValue = el('hold-value');
	let elAction = el('action');
	let elMenu = el('menu');
	let elIsolateDepth = el('isolate-depth');
	let elAutobuild = el('autobuild');
	let elRebuild = el('rebuild');
	let elPerf = el('perf');
	let elReframe = el('reframe');
	let elFrame = el('frame');
	let elSide = el('side');
	let elSideToggle = el('side-toggle');
	let elSideGrip = el('side-grip');
	let elSearch = el('search');
	let elSearchBox = el('search-box');
	let elSearchMode = el('search-mode');
	let elSearchAdvanced = el('search-advanced');
	let elAdvIndicator = el('adv-indicator');
	let elAdvCollapse = el('adv-collapse');
	let elAdvClose = el('adv-close');
	let elSearchClear = el('search-clear');
	let elSearchSuggest = el('search-suggest');
	let elPaneToggle = el('pane-toggle');
	let elSideBody = el('side-body');
	let elLegend = el('legend');
	let elLegendBody = el('legend-body');
	let elEmpty = el('empty');
	let elEmptyTitle = el('empty-title');
	let elEmptyBody = el('empty-body');
	let elEmptySub = el('empty-sub');
	let elEmptyRecursive = el('empty-recursive');
	let elEmptyClear = el('empty-clear');
	let elGapsToggle = el('gaps-toggle');
	let elExportMenu = el('export-menu');
	let elIsoChip = el('iso-chip');
	let elIsoChipText = el('iso-chip-text');
	let elIsoChipClear = el('iso-chip-clear');
	let elProgress = el('progress');
	let elProgressText = el('progress-text');
	let elProgressCount = el('progress-count');
	// Room for the widest label and the widest count -- see holdProgressSize().
	let elProgressRoom = el('progress-room');
	let elProgressCountRoom = el('progress-count-room');
	let elProgressStop = el('progress-stop');
	let elProgressBar = el('progress-bar');
	let elProgressFill = el('progress-fill');
	let elQuota = el('quota');
	let elQuotaBody = el('quota-body');
	let elQuotaGet = el('quota-get');
	let elQuotaKey = el('quota-key');
	let elQuotaContinue = el('quota-continue');
	let elQuotaDismiss = el('quota-dismiss');
	let elNews = el('news');
	let elNewsTitle = el('news-title');
	let elNewsBody = el('news-body');
	let elNewsFull = el('news-full');
	let elNewsDismiss = el('news-dismiss');
	// The scenes a build is watched by, and the line that goes with each --
	// see playScenes().
	let elScenes = Array.from(elProgress.querySelectorAll('#progress-stage > .scene'));
	let elSceneLines = Array.from(elProgress.querySelectorAll('#progress-lines > span'));
	let elFilterChips = el('filter-chips');
	let elFilterInput = el('filter-input');
	let elSuggest = el('filter-suggest');
	let elGroup = el('group');
	let elGroupInput = el('group-input');
	let elGroupChips = el('group-chips');
	let elGroupSub = el('group-sub');
	let elGroupTitle = el('group-title');

	/**
	 * Put the node a just-added paper will be drawn as where the ghost it
	 * replaces already stood.
	 *
	 * Chrome does not re-derive the graph for an add -- see adoptAdded() in
	 * lib/graphTab.js -- but the work does change key, and to force-graph a new
	 * id is a node with no coordinates. Left to the engine it lands near the
	 * origin and the layout has to fetch it, which is the whole re-anneal this
	 * exists to avoid.
	 *
	 * The ghost's own position is the first answer and the right one. With
	 * outside refs switched off there is no ghost on screen, so the second is the
	 * middle of the papers that cite it -- roughly where the layout would have
	 * taken it anyway.
	 *
	 * @returns {Boolean} whether it starts life somewhere meant, and so whether
	 *                    the layout can be held still around it
	 */
	function placeAdopted(adopted, edges) {
		let was = nodeCache.get(adopted.was);
		nodeCache.delete(adopted.was);
		if (nodeCache.has(adopted.now)) return false;

		let at = was && was.x != null ? was : citedFrom(edges, adopted.now);
		if (!at) return false;
		let n = { id: adopted.now, x: at.x, y: at.y, vx: 0, vy: 0 };
		// A pinned ghost becomes a pinned item: the pin was a statement about
		// where that work belongs, not about the key it wore.
		//
		// Pinned, which is not the same as fixed. A ghost held under its open
		// menu, or frozen for the two frames a settle sheds its energy in, has
		// fx and fy as well -- and those are taken back off THAT node when the
		// menu closes or the shed ends. Copied here they were nobody's to take
		// off: the new paper stood nailed to the canvas with a pin's ring on
		// it, and was saved with the tab as a pin nobody had made.
		if (was && isPinned(was)) {
			if (was.fx != null) n.fx = was.fx;
			if (was.fy != null) n.fy = was.fy;
		}
		nodeCache.set(adopted.now, n);
		// The tab's saved pins name the ghost's key, which no longer exists.
		if (isPinned(n)) viewChanged();
		return true;
	}

	/** The middle of the nodes the incoming edges join `id` to, over the ones
	 *  already on screen. Null when none of them are. */
	function citedFrom(edges, id) {
		let x = 0;
		let y = 0;
		let seen = 0;
		for (let e of edges) {
			let other = e.from === id ? e.to : (e.to === id ? e.from : null);
			if (!other) continue;
			let n = nodeCache.get(other);
			if (!n || n.x == null) continue;
			x += n.x;
			y += n.y;
			seen++;
		}
		return seen ? { x: x / seen, y: y / seen } : null;
	}

	// What the page tells chrome on its own -- settings saved, the selection
	// restated on a slider tick, a box resized, a log line. None of them is the
	// user doing something next, so none of them takes a failure off the line.
	const PASSIVE_MESSAGES = new Set(['view', 'trace', 'item-pane-show', 'advanced-search-rect', 'gaps-lit', 'node-menu-close', 'search-mode']);

	function emit(msg) {
		// The user's next action: the failure before it is not news any more,
		// and if this one fails too it is said afresh.
		if (failure && !PASSIVE_MESSAGES.has(msg.type)) endFailure();
		window.dispatchEvent(new CustomEvent('zg-event', { detail: JSON.stringify(msg) }));
	}

	// TEMPORARY. One line into lib/trace.js's log, which is the only way to see
	// what this page did: it is content, its console goes nowhere anyone reads,
	// and the question is about the order two chrome messages arrive in. Comes
	// out with the bug it was added for.
	function trace(text) {
		emit({ type: 'trace', text: String(text) });
	}

	// --- chrome -> content ------------------------------------------------

	window.zgSetData = function (json) {
		let next;
		try {
			next = JSON.parse(json);
		}
		catch (e) {
			statusLine(t('bad-payload', { message: e.message }), true);
			return;
		}
		let adopted = next.meta && next.meta.adopted;
		anchorNext = adopted && placeAdopted(adopted, next.edges) ? adopted.now : null;
		if (adopted) rekeyFocus(adopted.was, adopted.now);
		raw = next;
		raw.external = raw.external || [];
		// The names are a payload's: see names().
		nodeNames = null;
		// Chrome owns the scope options; reflect what it actually used, which
		// matters after a rebuild that was still in flight.
		//
		// Except while the panel is deliberately ahead of the graph. With
		// Autobuild off the controls are an order for the NEXT build, and
		// payloads still arrive without one -- a lookup, or a paper adopted
		// into the graph -- each carrying the options this build was made
		// with. Copying those back would quietly untick what the user had just
		// asked for. See syncPending().
		if (raw.options) enrich = !!raw.options.enrich;
		if (queried()) countsDue = false;
		if (raw.options && !pending) {
			elRecursive.checked = !!raw.options.recursive;
			elIncludeExternal.checked = !!raw.options.includeExternal;
			elOpenAlexRefs.checked = !!raw.options.openalexRefs;
			elRefStrings.checked = !!raw.options.refStrings;
		}
		applyScope();
		yearRange = null;
		// The ghost the popover describes may not exist in this payload -- after
		// an add it is a real item, and after a rebuild it may be filtered out.
		hideAction();
		hideMenu();
		renderStrategyToggles();
		syncEnabled();
		// The build that just landed may be the one the panel was waiting for.
		syncPending();
		render();
		// After render(), which is what the list's candidates are read from.
		keepSuggest();
		// After render(), which is what decides whether the node is still drawn.
		keepHover();
		// A finished graph on a layout that is at rest and staying there: the
		// engine will not stop again to say so. See firstFit().
		if (!engineLive && !engineDue) firstFit();
		offerHint();
	};

	/**
	 * A node changed key -- a ghost became a paper -- and what was said about
	 * the ghost is said about the paper.
	 *
	 * The pick and the isolation are sets of ids, and render() drops from both
	 * any id that is no longer drawn. To it the adopted ghost was simply gone:
	 * a work added from under its own ring lost the ring, the item pane went
	 * back to "27 items in this view" at the moment it had a paper to show,
	 * and an isolation built around the ghost let the whole graph back in.
	 * Renamed in place, so that click order -- which is the pick's order --
	 * is kept, and silently: render() runs straight after and tells the pane
	 * what the pick now holds.
	 */
	function rekeyFocus(was, now) {
		for (let ids of [picked, isolated]) {
			if (!ids.has(was)) continue;
			let kept = [...ids].map(id => (id === was ? now : id));
			ids.clear();
			for (let id of kept) ids.add(id);
		}
	}

	/**
	 * The completion list, carried across a payload.
	 *
	 * A payload used to close it, as it closes the menus -- but those are about
	 * a node that may be gone, and this is about what the reader is typing. A
	 * build lands a payload per phase and a lookup one more, so on a large
	 * library the list shut under the cursor every few seconds for minutes.
	 * Rebuilt instead, since the values on offer are the payload's, with the
	 * highlighted row kept where it is still on the list.
	 */
	function keepSuggest() {
		if (elSuggest.hidden || !suggestBox) return;
		let on = suggestIndex >= 0 ? suggestions[suggestIndex] : null;
		refreshSuggest(suggestBox);
		if (!on) return;
		let at = suggestions.findIndex(s => s.kind === on.kind && s.field === on.field
			&& s.term === on.term && s.insert === on.insert && s.label === on.label);
		if (at < 0) return;
		suggestIndex = at;
		if (elSuggest.children[at]) elSuggest.children[at].classList.add('active');
	}

	/**
	 * What the pointer is over, carried across a payload.
	 *
	 * A payload used to clear it outright, on the grounds that the node might
	 * not exist any more. But force-graph only reports a hover when the object
	 * under the pointer CHANGES, and nodeCache hands the same objects back on
	 * every render -- so for a pointer resting on a node that survived, nothing
	 * ever said so again. Until the pointer left the node and came back, a
	 * double click on it found no node to isolate, never armed the swallow, and
	 * let the second click undo the first: the paper was picked and unpicked
	 * and the graph stayed as it was. Its name lost the hover's claim on a
	 * place, too. Build phases land for minutes on a large library, so this was
	 * most of the time a reader spends looking at one.
	 *
	 * So only a node that is really gone is forgotten. One that was replaced
	 * under the same id -- a ghost adopted and back again -- is a different
	 * object, and force-graph will report whichever it finds there next frame.
	 */
	function keepHover() {
		if (hoverNode && !drawnNodes.includes(hoverNode)) hoverNode = null;
	}

	/**
	 * What the graph is OF, applied to the controls that depend on it.
	 *
	 * Two things, and the second is the one that matters. A selection has no
	 * subtree, so the Subcollections switch is not merely irrelevant but
	 * unanswerable, and it goes.
	 *
	 * And the cited-by threshold has to be clamped, once, on the first payload
	 * that says how many papers are held. It counts how many papers HERE cite an
	 * outside work, so it cannot exceed the number of papers here at all: at a
	 * graph of one the default of 2 hides every ghost there could ever be, which
	 * is exactly the case a one-item selection turns outside refs ON for. The
	 * result would be one dot and a control that looks like it does nothing.
	 * Clamped rather than defaulted low across the board, because on a real
	 * collection the 2 is doing the work it was added for -- 3,172 of the sample
	 * library's outside works are cited exactly once.
	 *
	 * Once, and only upward-bounded: someone who has since moved the number is
	 * answering for themselves and must not be overruled by the next push.
	 */
	function applyScope() {
		let kind = (raw.scope && raw.scope.kind) || 'collection';
		elRecursiveLabel.hidden = kind === 'selection';
		if (citesClamped) return;
		let held = (raw.items || []).length;
		if (!held) return;
		citesClamped = true;
		let cap = Math.max(1, Math.min(2, held));
		if (Number(elMinCites.value) > cap) {
			elMinCites.value = String(cap);
			// Saved like any other change to the view. The tab's settings are
			// first saved 300ms after it opens, which is usually before the
			// payload that says how many papers there are -- so what was kept
			// was the 2, and a restored tab takes a saved number for the
			// reader's own and never fits it again.
			viewChanged();
		}
	}

	window.zgSetStatus = function (text) {
		// The hint, while there is one, is what the line says when nothing else
		// has anything to say -- see offerHint().
		failure = null;
		elStatus.classList.remove('failed');
		elStatus.textContent = text || hint || '';
	};

	/**
	 * Something the user asked for in this tab has failed -- chrome says what,
	 * through lib/report.js. The same line as every other status, so it is
	 * where the reader is already looking and is read out the same way (it is
	 * role=status); `failed` is only how it looks, since the words already say
	 * it failed. It stays until something else is said on the line, or the
	 * user's next action -- see emit().
	 *
	 * Answers whether anyone can see it. While a build's bar stands in for the
	 * line (showProgress()) the line is hidden, and chrome puts the failure up
	 * as a notice over the window instead. It is still written here: a build
	 * that failed is said while its bar is still up, and the line it leaves
	 * behind when the bar comes down is that failure.
	 *
	 * @returns {Boolean}
	 */
	window.zgSetError = function (text) {
		return sayFailure(text);
	};

	function sayFailure(text) {
		statusLine(text, true);
		return !elStatus.hidden;
	}

	/** The status line, said from this page. `failed` for this page's own
	 *  failures, which look like chrome's; anything else clears that look. */
	function statusLine(text, failed) {
		failure = failed && text ? text : null;
		elStatus.classList.toggle('failed', !!failure);
		elStatus.textContent = text || '';
	}

	/**
	 * Take a failure off the line once the user has moved on. A red "That did
	 * not work" left up beside an action that then worked says the wrong thing
	 * about it. What replaces it is what an empty line shows: the hint, if one
	 * is waiting.
	 */
	function endFailure() {
		if (!failure) return;
		if (elStatus.textContent === failure) elStatus.textContent = hint || '';
		elStatus.classList.remove('failed');
		failure = null;
	}

	/**
	 * A build in flight, as a place on a bar: which phase of how many, how far
	 * through it, and a button that stops it.
	 *
	 * A build on a large library runs for minutes, and all it had was the
	 * status line -- "Scanning PDFs for DOI links… 37/160" -- with the counts
	 * printed and nothing drawn from them, and no way to stop it short of
	 * closing the tab. Chrome sends the same news in a shape a bar can be drawn
	 * from, right after each status and a bare `null` when the build is over
	 * however it ended; see progressFor() in lib/graphTab.js for the fields.
	 *
	 * The bar takes the status line's place rather than sitting beside it: the
	 * two say the same thing. The line is still written underneath -- by chrome,
	 * and by this page's own notes -- so when the build ends it is there again
	 * with whatever was last said on it, the gesture hint included.
	 */
	window.zgSetProgress = function (json) {
		let p;
		try {
			p = JSON.parse(json);
		}
		catch (e) {
			return;
		}
		if (!p) queryEnded();
		showProgress(p);
	};

	/**
	 * The card is one size for the whole of a build: sized at its first
	 * report, and held there.
	 *
	 * It was as wide as what it said, and what it says changes -- a phase with
	 * a longer name, a count where there was none, a count gone from two
	 * digits to four -- so it grew and shrank about its middle as a build went
	 * on, and Stop, on its far end, moved under the pointer.
	 *
	 * The first report cannot be measured for that: it is the shortest thing a
	 * build says, a label with no count. So chrome sends the label of every
	 * phase the build has (`labels`, see progressFor() in lib/graphTab.js), and
	 * they go, one to a line, into a box that takes up room in the label's cell
	 * and is not seen; the longest count there is room for goes into another,
	 * in the count's cell. The card laid out round those is as wide as its
	 * widest step will need. That width is then read and set, in pixels, which
	 * is what holds it: a count of six digits, or a label nobody announced,
	 * has the label give way and not the card.
	 *
	 * Once a build, which is when the card comes up -- and again if the phases
	 * change under a card that is still up, which is a second build begun
	 * before the first had let go. A report with no `labels` is measured for
	 * the one label it has. And a card that is not laid out, in a tab behind
	 * another, has no width to read: that one is tried again at each report
	 * until it has.
	 */
	const COUNT_ROOM = 88888;
	// The phases the card is held for, and null while it is not held.
	let progressHeld = null;

	function holdProgressSize(p, first) {
		let labels = Array.isArray(p.labels) && p.labels.length ? p.labels.map(String) : null;
		let phases = labels ? labels.join('\n') : '';
		if (first) progressHeld = null;
		if (progressHeld != null && (!labels || phases === progressHeld)) return;

		let steps = Number(p.steps);
		elProgressRoom.textContent = (labels || [String(p.text == null ? '' : p.text)])
			.map((text, i) => (steps > 1 ? t('progress-step', { step: i + 1, steps, text }) : text))
			.join('\n');
		// Numbers, not strings: progress-count groups them with NUMBER(), in
		// the strings' own locale.
		elProgressCountRoom.textContent = t('progress-count', { done: COUNT_ROOM, total: COUNT_ROOM });

		// Its own width first, or what is read is the last build's.
		elProgress.style.width = '';
		let width = elProgress.getBoundingClientRect().width;
		if (!(width > 0)) return;
		elProgress.style.width = Math.ceil(width) + 'px';
		progressHeld = phases;
	}

	function showProgress(p) {
		let on = !!p && typeof p === 'object';
		let first = on && elProgress.hidden;
		elProgress.hidden = !on;
		elStatus.hidden = on;
		playScenes(on);
		// A press on Stop has been answered by now, one way or the other: with
		// the `null` that ends the bar, or by a build that is still reporting --
		// which is one that did not stop, and has to be stoppable again.
		elProgressStop.disabled = false;
		if (!on) return;

		// Both, and both numbers: a phase's first report carries neither, and a
		// phase that cannot count never does. That is a bar with no place on it,
		// not an empty one.
		let counted = p.done != null && p.total != null
			&& Number.isFinite(Number(p.done)) && Number.isFinite(Number(p.total)) && Number(p.total) > 0;
		let text = String(p.text == null ? '' : p.text);
		// The label ends in an ellipsis because the status line's does, where it
		// is all there is to say work is going on. Beside a count it is noise.
		if (counted) text = text.replace(/\s*(?:…|\.{3})\s*$/, '');
		let label = Number(p.steps) > 1
			? t('progress-step', { step: p.step, steps: p.steps, text })
			: text;
		// Only when it changes: this is the one live part of the bar, and
		// writing the same words again would have them read out again.
		if (elProgressText.textContent !== label) elProgressText.textContent = label;
		// After the label, which is part of what the card is measured round.
		holdProgressSize(p, first);

		elProgressBar.classList.toggle('indeterminate', !counted);
		if (!counted) {
			elProgressCount.textContent = '';
			elProgressFill.style.width = '';
			elProgressBar.removeAttribute('aria-valuenow');
			elProgressBar.removeAttribute('aria-valuetext');
			return;
		}
		let done = Math.max(0, Math.min(Number(p.done), Number(p.total)));
		let count = t('progress-count', { done, total: Number(p.total) });
		let percent = Math.round(100 * done / Number(p.total));
		elProgressCount.textContent = count;
		elProgressFill.style.width = percent + '%';
		elProgressBar.setAttribute('aria-valuenow', String(percent));
		elProgressBar.setAttribute('aria-valuetext', count);
	}

	// The generation moves on in chrome and the work in flight finds itself no
	// longer wanted at its next look, which can be a paper away: so the button
	// goes dead on the press rather than inviting a second one, and
	// showProgress() gives it back.
	elProgressStop.addEventListener('click', () => {
		elProgressStop.disabled = true;
		emit({ type: 'stop-build' });
	});

	/**
	 * OpenAlex has stopped answering for the day and there was no key: the
	 * card that says so, and offers the way on.
	 *
	 * Requests without a key draw on a small daily allowance shared by
	 * everyone on the same network, so it can be gone before this graph asked
	 * for anything. A free key has an allowance of its own. Chrome sends
	 * { hours } -- how long until OpenAlex answers again without one -- when a
	 * pass ends that way, and a bare `null` when the card has nothing left to
	 * ask: a new pass has started. See endLine() in lib/graphTab.js.
	 *
	 * The three ways off the card each tell chrome, which owns what happens
	 * next: the link is opened there because this page cannot open a browser,
	 * the key is kept there because this page has no prefs, and "Not now" is
	 * said so that a key entered in Settings later does not start a build in
	 * a tab that declined one.
	 */
	const QUOTA_KEY_URL = 'https://openalex.org/settings/api';

	window.zgSetQuota = function (json) {
		let q;
		try {
			q = JSON.parse(json);
		}
		catch (e) {
			return;
		}
		showQuota(q);
	};

	function showQuota(q) {
		let on = !!q && typeof q === 'object';
		elQuota.hidden = !on;
		// An empty field either way: a card that comes back is a new question,
		// and one that is put away must not keep a key in the page.
		elQuotaKey.value = '';
		elQuotaContinue.disabled = true;
		if (!on) return;
		let hours = Number(q.hours);
		elQuotaBody.textContent = t('quota-body', { hours: hours >= 1 ? Math.round(hours) : 1 });
	}

	function submitQuotaKey() {
		let key = elQuotaKey.value.trim();
		if (!key) return;
		// Pressed, and waiting on chrome: its answer is the `null` that takes
		// the card down as the pass starts again.
		elQuotaContinue.disabled = true;
		emit({ type: 'openalex-key', key });
	}

	function dismissQuota() {
		showQuota(null);
		emit({ type: 'openalex-quota-dismiss' });
	}

	elQuotaGet.addEventListener('click', () => {
		emit({ type: 'open-url', url: QUOTA_KEY_URL });
		// Where the key goes when the reader comes back with it.
		elQuotaKey.focus();
	});
	elQuotaKey.addEventListener('input', () => {
		elQuotaContinue.disabled = !elQuotaKey.value.trim();
	});
	elQuotaContinue.addEventListener('click', submitQuotaKey);
	elQuotaDismiss.addEventListener('click', dismissQuota);
	// Enter in the field is Continue, and Escape anywhere on the card is "Not
	// now" -- kept from the window's own Escape, which would take an isolation
	// or a pick off the graph behind the card instead.
	elQuota.addEventListener('keydown', (e) => {
		if (e.key === 'Enter' && e.target === elQuotaKey) {
			e.preventDefault();
			submitQuotaKey();
		}
		else if (e.key === 'Escape') {
			e.stopPropagation();
			dismissQuota();
		}
	});

	/**
	 * What changed since the version this profile last ran -- see
	 * lib/whatsNew.js. Chrome sends { version, url, versions: [{ version,
	 * items }] } when a page loads after an update, and a bare `null` once the
	 * card is dismissed in any tab. Dismissing is chrome's to keep, since this
	 * page has no prefs; the link is chrome's to open, since it cannot open a
	 * browser.
	 */
	let newsURL = null;

	window.zgSetNews = function (json) {
		let news;
		try {
			news = JSON.parse(json);
		}
		catch (e) {
			return;
		}
		let on = !!news && Array.isArray(news.versions);
		elNews.hidden = !on;
		if (!on) return;
		newsURL = news.url;
		elNewsTitle.textContent = t('news-title', { version: news.version });
		elNewsBody.textContent = '';
		for (let v of news.versions) {
			if (news.versions.length > 1) {
				let h = document.createElement('h3');
				h.textContent = v.version;
				elNewsBody.append(h);
			}
			let ul = document.createElement('ul');
			for (let item of v.items) {
				let li = document.createElement('li');
				li.textContent = item;
				ul.append(li);
			}
			elNewsBody.append(ul);
		}
	};

	function dismissNews() {
		elNews.hidden = true;
		emit({ type: 'news-dismiss' });
	}

	elNewsFull.addEventListener('click', () => {
		emit({ type: 'open-url', url: newsURL });
		dismissNews();
	});
	elNewsDismiss.addEventListener('click', dismissNews);
	elNews.addEventListener('keydown', (e) => {
		if (e.key === 'Escape') {
			e.stopPropagation();
			dismissNews();
		}
	});

	/**
	 * Something to watch while a build runs: a small scene beside the phase,
	 * and a line under it -- "DOIng laundry…" beside a washing machine.
	 *
	 * The bar says where a build is and was the only thing on it that moved,
	 * for minutes on a large library. This says nothing about the build, and
	 * is kept apart from what does: the phase, the count and the bar are
	 * exactly as they were, and the scene and its line are both hidden from
	 * the accessibility tree.
	 *
	 * The scenes and the lines are markup (#progress-stage, #progress-lines in
	 * graph.html, the n-th of one with the n-th of the other) and everything
	 * that moves inside a scene is graph.css's. What is decided here is only
	 * whose turn it is: one scene every SCENE_MS for as long as the bar is up,
	 * every scene once before any comes round again, in an order shuffled for
	 * each round. The turn carries over from one build to the next, so two
	 * short builds in a row do not both open on the same joke.
	 */
	const SCENE_MS = 5000;
	let sceneTimer = null;
	let sceneQueue = [];
	let sceneOn = -1;

	/** A round: every scene once, shuffled, and not opening on `last`, which
	 *  is the one already on show. */
	function sceneOrder(count, last, random) {
		let order = [];
		for (let i = 0; i < count; i++) order.push(i);
		for (let i = count - 1; i > 0; i--) {
			let j = Math.floor(random() * (i + 1));
			let held = order[i];
			order[i] = order[j];
			order[j] = held;
		}
		if (count > 1 && order[0] === last) order.push(order.shift());
		return order;
	}

	function nextScene() {
		if (!sceneQueue.length) sceneQueue = sceneOrder(elScenes.length, sceneOn, Math.random);
		if (!sceneQueue.length) return;
		sceneOn = sceneQueue.shift();
		for (let i = 0; i < elScenes.length; i++) {
			elScenes[i].classList.toggle('on', i === sceneOn);
			if (elSceneLines[i]) elSceneLines[i].classList.toggle('on', i === sceneOn);
		}
	}

	/**
	 * Start the turns, or stop them. Called on every report -- five a second
	 * -- so a build already being played is left alone: the timer is what says
	 * whether one is. Stopping leaves the last scene marked, behind a hidden
	 * bar, which is what nextScene() reads to open the next build on another.
	 */
	function playScenes(on) {
		if (on === (sceneTimer != null)) return;
		if (on) {
			nextScene();
			sceneTimer = window.setInterval(nextScene, SCENE_MS);
		}
		else {
			window.clearInterval(sceneTimer);
			sceneTimer = null;
		}
	}

	/**
	 * What a click, a double click and a right click do on a paper, said once.
	 *
	 * It was the second half of every node's tooltip: the same sentence on
	 * every hover, for as long as the plugin is installed, taking the room the
	 * paper's own details wanted. The gestures are worth saying to someone who
	 * has never opened a graph and to nobody else, so they are said to that
	 * person: on the status line, the first time a profile sees a finished
	 * graph, for HINT_MS or until a paper is clicked.
	 *
	 * Under whatever else the line has to say, not instead of it. Chrome clears
	 * the line when a build ends -- zgSetStatus('') -- which is exactly when
	 * this is offered, so the hint is kept beside the line and shown whenever
	 * the line is otherwise empty; a status that arrives covers it, and
	 * uncovers it again on leaving.
	 *
	 * Once per profile is localStorage's to keep, and a resource:// page can be
	 * denied it. Then it is once per tab, which is the most that can be kept.
	 */
	const HINT_SEEN_KEY = 'zg.hint.gestures';
	const HINT_MS = 15000;
	let hint = '';
	let hintOffered = false;
	let hintTimer = null;

	function offerHint() {
		if (hintOffered || !raw) return;
		// A finished graph with something on it: there is nothing to click on
		// an empty one, and a build still landing has the line to itself.
		let meta = raw.meta || {};
		if ((meta.phase && meta.phase !== 'done') || meta.failed || !drawnNodes.length) return;
		hintOffered = true;
		try {
			if (window.localStorage.getItem(HINT_SEEN_KEY) === '1') return;
			window.localStorage.setItem(HINT_SEEN_KEY, '1');
		}
		catch (e) { /* no storage: once per tab */ }
		hint = t('hint-gestures');
		if (!elStatus.textContent) elStatus.textContent = hint;
		hintTimer = window.setTimeout(endHint, HINT_MS);
	}

	function endHint() {
		window.clearTimeout(hintTimer);
		hintTimer = null;
		if (!hint) return;
		if (elStatus.textContent === hint) elStatus.textContent = '';
		hint = '';
	}

	/**
	 * Whether the item pane is open.
	 *
	 * Chrome's fact, and one that cannot be worked out here: the pane is a XUL
	 * element in the main window, and it is opened and put away by four
	 * different gestures -- a click on a node, "what's missing?", core's own
	 * Toggle Item Pane in the pane's sidenav, and the button below. Pushed after
	 * every one of them (lib/graphTab.js), so the bar shows the button exactly
	 * when the sidenav that would otherwise carry it is not on screen.
	 */
	window.zgSetPane = function (json) {
		let state;
		try {
			state = JSON.parse(json);
		}
		catch (e) {
			return;
		}
		setPaneOpen(!!state.open);
	};

	// An add that ended without a rebuild. The gap list disables a row's "+"
	// the moment it is pressed and gets it back from the rebuild that normally
	// follows; with no rebuild coming, this is what gives it back.
	window.zgAddSettled = function () {
		renderGaps();
	};

	/**
	 * The native node menu has gone away, whatever took it away. This is the
	 * hold's one way out on that path -- Escape, a click elsewhere, the window
	 * losing focus and picking an entry all end here -- so it is where the node
	 * carried into the menu is given back to the layout.
	 */
	window.zgMenuClosed = function () {
		trace('zgMenuClosed  held=' + (heldNode ? heldNode.id : 'none'));
		nativeOpen = false;
		release();
	};

	/**
	 * One of this plugin's own entries was picked out of the native menu.
	 *
	 * Sent after zgMenuClosed, never before: "Pin node here" fixes the node
	 * where the hold is keeping it, and a release arriving afterwards would
	 * undo the pin it had just asked for. That is the same order this page's
	 * own menu rows run in.
	 */
	window.zgMenuPicked = function (id) {
		let run = nativeRuns.get(id);
		trace('zgMenuPicked  id=' + id + '  known=' + !!run + '  held=' + (heldNode ? heldNode.id : 'none'));
		// The hold ends HERE, whether or not the close has already ended it.
		// Which of the two arrives first is chrome's business and depends on how
		// Gecko sequences a menu's teardown against the command of the row that
		// took it down -- but a release landing AFTER a pin deletes the
		// coordinates the pin just wrote, and the node goes back to the layout
		// as if the row had never been picked. Doing it first costs nothing when
		// the close got there already: release() on a spent hold is a no-op, and
		// pin() reads x/y, which the hold has been keeping still all along.
		release();
		if (run) run();
	};

	// --- item helpers -----------------------------------------------------

	/**
	 * The year of a held item, out of the date Zotero has for it.
	 *
	 * Any four-digit year from 1000 on. It read 1800 to 2099, which is the
	 * right guard for a number found in the running text of a bibliography and
	 * the wrong one for a date field: the Principia is from 1687, and a library
	 * of early modern sources had no years at all -- one colour under "colour
	 * by year", no decade in a name, and nothing for `year:` to match.
	 */
	function year(item) {
		let m = String(item.date || '').match(/\b([12]\d{3})\b/);
		return m ? Number(m[1]) : null;
	}

	/** Everything that is not part of a word, in any script: letters, the marks
	 *  that ride on them, and digits are. \W is ASCII's idea of one -- it took
	 *  the É off "Étude" and every letter off a title in Greek. */
	const NOT_WORD = /[^\p{L}\p{M}\p{N}]/gu;

	/**
	 * The always-visible node label, in the usual citekey form: first author's
	 * surname followed by the year, e.g. "Kucsko2013". Falls back through the
	 * title's first meaningful word, because a node with no label at all is
	 * worse than an approximate one.
	 */
	function shortLabel(item, y) {
		let author = (item.creators || [])[0];
		if (!author) {
			let word = String(item.title || '').split(/\s+/)
				.find(w => w.replace(NOT_WORD, '').length > 3);
			author = word ? word.replace(NOT_WORD, '') : '';
		}
		author = author.replace(/\s+/g, '');
		if (!author && !y) return '?';
		return author + (y || '');
	}

	/**
	 * Ghost labels. After "query metadata", an enriched ghost gets the same
	 * Surname+Year citekey as a real node, so the two read alike and the graph
	 * becomes legible without opening a tooltip.
	 *
	 * Unenriched -- which is the default, and also every ghost past the lookup
	 * cap -- falls back to the DOI suffix. The registrant prefix is the same for
	 * every paper from one publisher and carries no information.
	 */
	function ghostLabel(x) {
		if (ghostNamed(x)) {
			return shortLabel({ creators: x.creators, title: x.title }, x.year);
		}
		let s = String(x.id || '');
		let slash = s.indexOf('/');
		let tail = slash >= 0 ? s.slice(slash + 1) : s;
		return tail.length > 20 ? tail.slice(0, 19) + '…' : tail;
	}

	/** Whether an outside reference has a name to be called by, or only its
	 *  identifier. */
	function ghostNamed(x) {
		return !!(x.title || (x.creators && x.creators.length));
	}

	/**
	 * The name every node of a payload is drawn under, by key -- with a letter
	 * on the ones that would otherwise share one.
	 *
	 * Smith wrote two papers in 2019 and both were "Smith2019": two nodes with
	 * one name, on the canvas, in the search list, and as two rows with the
	 * same `label` in an exported GraphML. They are Smith2019a and Smith2019b
	 * now, the way a bibliography tells them apart.
	 *
	 * Which is which has to stay put. A name is how a node is found again, so
	 * it must not depend on what else is on screen: the letters are dealt over
	 * the whole payload, held items and outside references alike, whatever the
	 * masks, the confidence slider or "Cited by" are hiding at the moment.
	 * Hide Smith2019a and the other is still Smith2019b. That also means a
	 * paper can wear a letter with its namesake out of sight -- which says,
	 * truly, that this graph has another.
	 *
	 * And in an order that belongs to the papers. Held items first, oldest in
	 * the library first (the item id only ever grows), so adding a third
	 * Smith2019 names it "c" and leaves the two there alone; then the outside
	 * references by key. Held before outside, because a lookup landing gives
	 * outside references their names a phase after the held items had theirs,
	 * and must not reshuffle those.
	 *
	 * Only names in the citekey form are lettered. An outside reference with
	 * nothing but an identifier is drawn as the tail of it, cut to length, and
	 * a letter after that would read as part of the DOI; "?" is a paper with
	 * nothing to call it by, and "?a" would be no better.
	 */
	function nameNodes(items, external) {
		let out = new Map();
		let sharing = new Map();
		let take = (key, label, lettered) => {
			out.set(key, label);
			if (!lettered || label === '?') return;
			let keys = sharing.get(label);
			if (keys) keys.push(key);
			else sharing.set(label, [key]);
		};
		let byKey = (a, b) => (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0));
		let held = items.slice().sort((a, b) => (Number(a.itemID) || 0) - (Number(b.itemID) || 0) || byKey(a, b));
		for (let it of held) take(it.key, shortLabel(it, year(it)), true);
		for (let x of external.slice().sort(byKey)) take(x.key, ghostLabel(x), ghostNamed(x));
		for (let [label, keys] of sharing) {
			if (keys.length < 2) continue;
			// After a year the letter needs nothing before it. After a name
			// alone it would read as part of the name -- Kucskoa -- so it is
			// set off.
			let join = /\p{N}$/u.test(label) ? '' : '-';
			keys.forEach((key, i) => out.set(key, label + join + suffixLetters(i)));
		}
		return out;
	}

	/** a, b, ... z, aa, ab: the 0-based nth suffix. */
	function suffixLetters(n) {
		let s = '';
		for (let i = n + 1; i > 0; i = Math.floor((i - 1) / 26)) {
			s = String.fromCharCode(97 + ((i - 1) % 26)) + s;
		}
		return s;
	}

	/**
	 * The names of the payload on screen, worked out once for it: render()
	 * runs on every step of a slider, and nothing it is given there can change
	 * what a paper is called. zgSetData() throws them away with the payload.
	 */
	let nodeNames = null;

	function names() {
		if (!nodeNames) nodeNames = nameNodes(raw.items || [], raw.external || []);
		return nodeNames;
	}

	/**
	 * A node's tooltip, as three lines of a card: what it is, who wrote it when
	 * and where, and how much it is cited. Any line with nothing to say is left
	 * out, and a paper with only a title is only a title.
	 *
	 * It was one line of everything, ending in the same sentence about clicking
	 * on every hover -- see offerHint() for where that went -- and it had no
	 * author and no venue, though the payload carries both and they are what a
	 * reader hovers a citekey to find out.
	 *
	 * Markup, because force-graph sets a tooltip as innerHTML: every word that
	 * came from a library or off the network is escaped on its way in, and the
	 * only tags are the ones written here. graph.css draws the card
	 * (.float-tooltip-kap) and these three classes.
	 */
	function tipCard(title, meta, counts) {
		let html = '<div class="tip-title">' + escapeHtml(title) + '</div>';
		if (meta.length) html += '<div class="tip-meta">' + meta.join(' · ') + '</div>';
		if (counts.length) html += '<div class="tip-counts">' + counts.join(' · ') + '</div>';
		return html;
	}

	/**
	 * A count in a sentence the locale owns, with the number set apart.
	 *
	 * The sentence is formatted with the number itself, which is what picks its
	 * plural, and the message groups its digits with NUMBER() in the strings'
	 * own locale. The number is then found in it as it was printed there --
	 * grouped that way, or as written by a translation that did not ask for
	 * NUMBER() -- and set in bold. A sentence with no number in it -- "no paper
	 * here cites it" -- is returned as it is.
	 *
	 * Handed the sentence rather than its id, so that the t() that asks for it
	 * is written out where npm test's scan for unused messages can see it.
	 */
	function tipCount(sentence, n) {
		let text = escapeHtml(sentence);
		for (let shown of [Number(n).toLocaleString(ZGL10n.locale() || undefined), String(n)]) {
			let mark = escapeHtml(shown);
			let at = text.indexOf(mark);
			if (at >= 0) return text.slice(0, at) + '<b>' + mark + '</b>' + text.slice(at + mark.length);
		}
		return text;
	}

	/**
	 * The two counts, and both are named: `here` is citers inside this graph,
	 * `global` is the whole literature. Conflating them would undo the reason
	 * ghosts are computed at all -- see docs/external-references.md part 4.
	 *
	 * A paper nothing here cites says so only beside a worldwide count, where
	 * the contrast is the point; alone it would be a line on most hovers of a
	 * young collection saying nothing has happened.
	 */
	function tipCounts(n, global) {
		let out = [];
		let here = n.inDeg || 0;
		if (here || global != null) out.push(tipCount(t('tooltip-cited-here', { count: here }), here));
		if (global != null) out.push(tipCount(t('tooltip-cited-global', { count: global }), global));
		if (isPinned(n)) out.push(escapeHtml(t('tooltip-pinned')));
		return out;
	}

	/** Tooltip for a ghost: the same card, and first on its second line that it
	 *  is not a paper of this graph -- the grey of its circle, in words. */
	function ghostTooltip(n) {
		let x = n.meta || {};
		let meta = ['<span class="tip-tag">' + escapeHtml(t('tooltip-not-in-collection')) + '</span>'];
		if (x.creators && x.creators.length) meta.push(escapeHtml(creatorList(x.creators)));
		// Escaped although every source today hands over a number: part of what
		// a ghost says comes off the network.
		if (x.year) meta.push(escapeHtml(x.year));
		if (x.venue) meta.push(escapeHtml(x.venue));
		return tipCard(x.title || n.name, meta, tipCounts(n, x.citedByGlobal));
	}

	/** The first few names, with the rest folded into an "et al." the locale
	 *  owns -- some languages abbreviate it differently, or not at all. */
	function creatorList(creators) {
		let head = creators.slice(0, 3).join(', ');
		return creators.length > 3 ? t('tooltip-et-al', { names: head }) : head;
	}

	/** An edge: the strategies it is drawn by, named as their rows in the panel
	 *  name them, and the DOI the citation was read as. */
	function edgeTooltip(l) {
		return escapeHtml(l.via.map(viaName).join(', '))
			+ (l.doi ? ' — ' + escapeHtml(l.doi) : '');
	}

	/** Held items. Same two counts, same wording, so they read side by side. */
	function itemTooltip(n) {
		let meta = [];
		if (n.creators && n.creators.length) meta.push(escapeHtml(creatorList(n.creators)));
		if (n.year) meta.push(escapeHtml(n.year));
		if (n.publication) meta.push(escapeHtml(n.publication));
		return tipCard(n.name, meta, tipCounts(n, n.citedByGlobal));
	}


	// --- colour -----------------------------------------------------------

	function colorKey(n) {
		switch (colorMode) {
			case 'collection': return colorKeys(n)[0];
			// A paper sharing no reference with any other cannot be placed in a
			// subfield, and inventing one for it would be the one thing this
			// mode must not do.
			case 'cluster': return clusters().of.get(n.id) || t('color-no-cluster');
			case 'author': return (n.creators || [])[0] || t('color-no-author');
			case 'publication': return n.publication || t('color-no-publication');
			case 'type': return n.itemType || t('color-unknown-type');
			default: return n.year == null ? null : String(n.year);
		}
	}

	/**
	 * Every key a node is coloured by. One for every mode but collection, where
	 * a paper can sit on several shelves at once and picking one of them -- as
	 * this used to, whichever Zotero happened to list first -- hid the rest.
	 *
	 * Sorted, so the same paper is cut into the same wedges in the same order
	 * however the collections were walked to find it.
	 */
	function colorKeys(n) {
		if (colorMode !== 'collection') return [colorKey(n)];
		let names = n.collections || [];
		if (!names.length) return [t('color-no-collection')];
		if (names.length === 1) return names;
		return names.slice().sort((a, b) => a.localeCompare(b));
	}

	function nodeColor(n) {
		if (PERF.memo && n._colorGen === colorGen) return n._color;
		let c = baseColor(n);
		n._colorGen = colorGen;
		n._slices = sliceColors(n);
		return (n._color = dimmed(n) ? fade(c, DIM_NODE_ALPHA) : c);
	}

	/** The wedges a node in several collections is cut into, first one
	 *  included, already faded if the node is; null for a node of one colour.
	 *  Worked out with the fill and kept beside it, since drawNode asks for
	 *  them every frame. */
	function sliceColors(n) {
		if (colorMode !== 'collection' || n.ghost || !n.collections || n.collections.length < 2) return null;
		let dim = dimmed(n);
		return colorKeys(n).map(key => (dim ? fade(keyColor(key), DIM_NODE_ALPHA) : keyColor(key)));
	}

	function nodeSlices(n) {
		if (!PERF.memo || n._colorGen !== colorGen) nodeColor(n);
		return n._slices;
	}

	function baseColor(n) {
		if (n.ghost) return GHOST_COLOR;
		let key = colorKey(n);
		if (key === null) return NO_KEY_COLOR;
		// Year is ordinal, so a ramp says something a hash cannot: old papers
		// read blue, recent ones orange.
		if (colorMode === 'year' && yearRange) {
			let [lo, hi] = yearRange;
			return yearColor(hi > lo ? (n.year - lo) / (hi - lo) : 1);
		}
		return keyColor(key);
	}

	/**
	 * The colours a category can wear, Zotero's own first.
	 *
	 * ZOTERO_COLORS is the tag colour picker (elements/colorPicker.js) without
	 * its gray, which is already taken by outside references, plus the two
	 * hues only the annotation palette (xpcom/annotations.js) has, yellow and
	 * magenta. A reader who has coloured tags or highlights in Zotero sees the
	 * same ten here. EXTRA_COLORS is what a graph with more categories than
	 * that falls back on: three of Zotero's accent tokens that stand apart
	 * from the ten, then the tag colours again a shade darker -- the same hues
	 * one step down, so the overflow reads as part of the set rather than as a
	 * second palette bolted on.
	 */
	const ZOTERO_COLORS = [
		'#ff6666', '#ff8c19', '#5fb236', '#009980', '#2ea8e5',
		'#576dd9', '#a28ae5', '#a6507b', '#ffd400', '#e56eee',
	];
	const EXTRA_COLORS = [
		'#db2c3a', '#cc9200', '#cc7a52',
		...['#ff6666', '#ff8c19', '#5fb236', '#009980', '#2ea8e5', '#576dd9', '#a28ae5', '#a6507b']
			.map(c => mix(c, '#000000', 0.3)),
	];

	/** Old to new along Zotero's own hues: blue, through teal and green, to
	 *  orange -- so old papers still read blue and recent ones orange. */
	const YEAR_STOPS = ['#576dd9', '#2ea8e5', '#009980', '#5fb236', '#cc9200', '#ff8c19'];

	/** Both palettes as functions of the thing being coloured, so the legend
	 *  paints its swatches from the same source the nodes take their colour
	 *  from and the two cannot drift apart. */
	function yearColor(t) {
		let x = Math.min(1, Math.max(0, t)) * (YEAR_STOPS.length - 1);
		let i = Math.min(YEAR_STOPS.length - 2, Math.floor(x));
		return mix(YEAR_STOPS[i], YEAR_STOPS[i + 1], x - i);
	}

	function keyColor(key) {
		let c = keySlots().get(key);
		if (c) return c;
		// A key the table was not built over -- nothing produces one today, but
		// a colour for it is still better than none.
		return ZOTERO_COLORS[hashIndex(key, ZOTERO_COLORS.length)];
	}

	/**
	 * Which colour each key of the current mode wears.
	 *
	 * A hash alone would be stable, but ten colours hashed over four
	 * collections collide about half the time, and a hash over the whole hue
	 * circle -- what this used to do -- is not Zotero's colours at all. So each
	 * key takes the Zotero colour its hash points at, or the next one free,
	 * and only once all ten are taken does anything wear an extra.
	 *
	 * Built over the whole payload rather than what the filters left, so
	 * narrowing the graph never repaints what is still on it, and commonest
	 * first, so the Zotero colours go to the keys covering most of the screen.
	 * Rebuilt only when the payload, the mode or the clusters change.
	 */
	let slotMemo = { raw: null, mode: null, clusters: null, map: new Map() };

	function keySlots() {
		let clusterResult = colorMode === 'cluster' ? clusters() : null;
		if (slotMemo.raw === raw && slotMemo.mode === colorMode && slotMemo.clusters === clusterResult) {
			return slotMemo.map;
		}
		let counts = new Map();
		for (let it of (raw ? raw.items : [])) {
			let keys = colorKeys({
				id: it.key,
				collections: it.collections,
				creators: it.creators,
				publication: it.publication,
				itemType: it.itemType,
			});
			for (let key of keys) counts.set(key, (counts.get(key) || 0) + 1);
		}
		let keys = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a)
			|| (a < b ? -1 : a > b ? 1 : 0));
		let map = new Map();
		let taken = new Set();
		for (let key of keys) map.set(key, freeSlot(key, ZOTERO_COLORS, taken)
			|| freeSlot(key, EXTRA_COLORS, taken)
			|| ZOTERO_COLORS[hashIndex(key, ZOTERO_COLORS.length)]);
		slotMemo = { raw, mode: colorMode, clusters: clusterResult, map };
		return map;
	}

	/** The colour of `palette` the key hashes to, or the next one not yet
	 *  taken; null once every one of them is. */
	function freeSlot(key, palette, taken) {
		let start = hashIndex(key, palette.length);
		for (let i = 0; i < palette.length; i++) {
			let c = palette[(start + i) % palette.length];
			if (taken.has(c)) continue;
			taken.add(c);
			return c;
		}
		return null;
	}

	/** Stable per-string index: the same collection starts from the same slot
	 *  on every render, which force-graph's own nodeAutoColorBy does not
	 *  guarantee. */
	function hashIndex(s, n) {
		let h = 0;
		for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
		return ((h % n) + n) % n;
	}

	/** Two hex colours mixed, `t` of the way from a to b, as a hex colour --
	 *  the one form withAlpha() can fade. */
	function mix(a, b, t) {
		let x = parseInt(a.slice(1), 16);
		let y = parseInt(b.slice(1), 16);
		let out = 0;
		for (let shift of [16, 8, 0]) {
			let p = (x >> shift) & 255;
			let q = (y >> shift) & 255;
			out |= Math.round(p + (q - p) * t) << shift;
		}
		return '#' + out.toString(16).padStart(6, '0');
	}

	/**
	 * What Zotero calls an item type, for everywhere this page shows one.
	 *
	 * A paper carries its type twice: `itemType` is core's own id
	 * (`conferencePaper`, `bookSection`), which is what a filter is keyed on,
	 * what a colour hangs on and what a saved tab remembers, and `itemTypeName`
	 * is that type in the user's language, as the library's own Item Type column
	 * says it. The id was all this page had, so the legend, the completion list
	 * and the chips showed a programmer's word in every locale.
	 *
	 * Read off the payload rather than asked of chrome per type: every type on
	 * the graph is on some item of it. A payload without the names -- the
	 * benchmark's, or one from a build before they were sent -- leaves the id
	 * standing, which is what was shown before.
	 */
	let typeMemo = { raw: null, names: new Map() };

	function typeName(id) {
		if (typeMemo.raw !== raw) {
			let names = new Map();
			for (let it of (raw ? raw.items : [])) {
				if (it.itemType && it.itemTypeName) names.set(it.itemType, String(it.itemTypeName));
			}
			typeMemo = { raw, names };
		}
		return typeMemo.names.get(id) || id;
	}

	// --- legend -----------------------------------------------------------

	/**
	 * What the node colours mean right now, in the sidebar under the settings.
	 * "Which collection is the blue one" is a question you ask while reading
	 * the graph rather than while changing it, so it sits below the controls
	 * rather than among them -- but in the same column, because both are
	 * questions about the picture and neither is worth covering the picture up
	 * for.
	 *
	 * Rebuilt on every render, because every input to it moves: the colour
	 * mode, the year range, and which nodes survived the filters.
	 */
	// Author and collection have long tails: a legend with two hundred rows is
	// a wall, and each row past this one explains a single node.
	const LEGEND_MAX = 12;

	function renderLegend(nodes) {
		let model = legendModel(nodes);
		// No title: the legend sits directly under the colour menu, which already
		// says what it is a legend for. What the title's tooltip used to carry
		// for the subfields is kept on the legend itself -- how good the split
		// actually is. Modularity under about 0.3 means the partition is mostly
		// the algorithm's invention rather than the library's structure, and a
		// reader colouring by it deserves to be able to find that out. A row's
		// own tooltip wins over it, so it shows between the rows and on the ramp.
		elLegend.title = model.mode === 'cluster' && clusters().count
			? t('legend-cluster-quality', {
				count: clusters().count,
				q: clusters().modularity.toFixed(2),
			})
			: '';
		if (model.shared) elLegend.title = t('legend-collection-shared', { count: model.shared });
		elLegendBody.textContent = '';

		// Year is a continuum, so its legend is the ramp itself with the ends
		// labelled -- one swatch per year would be fifty rows saying nothing.
		if (model.ramp) {
			let ramp = document.createElement('div');
			ramp.className = 'legend-ramp';
			ramp.style.background = 'linear-gradient(to right, ' + model.ramp.stops.join(', ') + ')';
			elLegendBody.appendChild(ramp);

			let ends = document.createElement('div');
			ends.className = 'legend-ends';
			let lo = document.createElement('span');
			lo.textContent = model.ramp.lo;
			let hi = document.createElement('span');
			hi.textContent = model.ramp.hi;
			ends.appendChild(lo);
			ends.appendChild(hi);
			elLegendBody.appendChild(ends);
		}
		for (let r of model.rows) elLegendBody.appendChild(legendRow(r.color, r.label, r.count));
		if (model.more) {
			let more = document.createElement('div');
			more.className = 'legend-more';
			more.textContent = model.more;
			elLegendBody.appendChild(more);
		}
		for (let r of model.tail) elLegendBody.appendChild(legendRow(r.color, r.label, r.count));

		elLegend.hidden = !elLegendBody.firstChild;
	}

	/**
	 * What the legend says, as data: the sidebar draws it as rows and the SVG
	 * export draws it into the figure, and both must say the same thing.
	 *
	 *   ramp   { stops, lo, hi } in year mode with any dated paper, else null
	 *   rows   [{ color, label, count }], commonest first
	 *   more   the "and N more" line, or null
	 *   tail   the rows after it -- outside references, in every mode
	 *   shared how many papers are cut into several collection wedges
	 */
	function legendModel(nodes) {
		// The cached mode, not the <select>: the rows are keyed by colorKey(),
		// which reads colorMode, and anything read from elsewhere can disagree
		// with the rows it sits beside.
		let mode = colorMode;
		let model = { mode, ramp: null, rows: [], more: null, tail: [], shared: 0 };

		let held = [];
		let ghosts = 0;
		for (let n of nodes) {
			if (n.ghost) ghosts++;
			else held.push(n);
		}

		if (mode === 'year') yearLegend(held, model);
		else keyLegend(held, model);

		// Outside references are the one population coloured by what they are
		// rather than by any metadata they carry, so they get an entry of their
		// own in every mode.
		if (ghosts) model.tail.push({ color: GHOST_COLOR, label: t('legend-outside'), count: ghosts });
		return model;
	}

	function yearLegend(nodes, model) {
		let undated = 0;
		for (let n of nodes) if (n.year == null) undated++;

		if (yearRange) {
			let stops = [];
			for (let i = 0; i <= 8; i++) stops.push(yearColor(i / 8));
			model.ramp = { stops, lo: yearRange[0], hi: yearRange[1] };
		}

		if (undated) model.rows.push({ color: NO_KEY_COLOR, label: t('legend-no-date'), count: undated });
	}

	/** The hashed modes: one swatch per key, commonest first, so the colours
	 *  covering most of the screen are the ones explained first. A paper in
	 *  three collections is counted under all three, which is what its three
	 *  wedges say -- so the counts can add up to more than the nodes. */
	function keyLegend(nodes, model) {
		let counts = new Map();
		for (let n of nodes) {
			let keys = colorKeys(n);
			if (keys.length > 1) model.shared++;
			for (let key of keys) counts.set(key, (counts.get(key) || 0) + 1);
		}
		let keys = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a)
			|| (a < b ? -1 : a > b ? 1 : 0));
		for (let key of keys.slice(0, LEGEND_MAX)) {
			// The key is what the colour hangs on and stays the type's id, so a
			// panel in another language paints the same picture; the row reads
			// as Zotero names the type.
			let label = model.mode === 'type' ? typeName(key) : key;
			model.rows.push({ color: keyColor(key), label, count: counts.get(key) });
		}
		let rest = keys.length - LEGEND_MAX;
		if (rest > 0) model.more = t('legend-more', { count: rest });
	}

	function legendRow(color, label, count) {
		let row = document.createElement('div');
		row.className = 'legend-row';
		// The name is clipped to the panel width, so the whole of it has to be
		// reachable somewhere.
		row.title = t('legend-row-hint', { label, count });
		let dot = document.createElement('span');
		dot.className = 'dot';
		dot.style.background = color;
		let name = document.createElement('span');
		name.className = 'legend-name';
		name.textContent = label;
		let n = document.createElement('span');
		n.className = 'legend-count';
		n.textContent = count;
		row.appendChild(dot);
		row.appendChild(name);
		row.appendChild(n);
		return row;
	}

	// --- the gap list -----------------------------------------------------

	/**
	 * The works the collection keeps citing and does not hold, ranked.
	 *
	 * The graph draws these already, as ghosts sized by how many of your papers
	 * cite them. What it cannot do is answer the question in one look: on the
	 * canvas the interesting ones sit somewhere in a cloud of several thousand,
	 * and filtering the cloud down far enough to read leaves you reading a
	 * graph where a list is what the question wants. So the same data, ranked,
	 * as a list.
	 *
	 * The ranking is not the raw count -- see graphGaps.js for why fame is
	 * divided out of it -- and the subfield attribution comes from the same
	 * partition the graph colours by, which is what lets a row say that seven
	 * papers of one subfield lean on something the library does not have.
	 *
	 * The LIST is chrome's, in the right-hand pane beside the item pane. The
	 * RANKING stays here, and that split is the only sensible one: ranking
	 * reads the believed edges, the external works, the cluster partition and
	 * whether it has been queried, none of which chrome has, while drawing needs a XUL
	 * deck that this page cannot reach. So the page ranks and pushes rows, and
	 * chrome draws them and pushes the clicks back.
	 */
	/**
	 * Whether the list is the page currently showing in the pane.
	 *
	 * Set optimistically on the way out and then corrected by chrome, which is
	 * the side that actually knows: the deck is turned away from the list by a
	 * click on a node as readily as by the list's own close button, and neither
	 * of those starts here. The canvas menu reads this to decide whether it is
	 * offering to open the list or to put it away, and an answer that drifted
	 * would cost a click every time.
	 */
	let gapsOpen = false;

	/**
	 * The rows last pushed, kept so that the pick can be marked against them.
	 * Not a second copy of the ranking -- it IS the one that was sent, and it is
	 * only ever read to answer "which of these rows is lit".
	 */
	let gapRows = [];

	window.zgGapsShowing = function (json) {
		let was = gapsOpen;
		try {
			gapsOpen = !!JSON.parse(json).showing;
		}
		catch (e) { /* leave it as it was */ }
		syncGapsButton();
		// Back on screen by a way that is not openGaps() -- the panel it is in
		// was put away and has been brought back. No rows were drawn while it
		// was, so these are the first it has had since.
		if (gapsOpen && !was) renderGaps();
	};

	/**
	 * "What's missing?", as an entry: what it is called just now, the icon
	 * that goes with that, and what it does.
	 *
	 * One of these for the two places that offer it -- the canvas menu, and the
	 * bar's button -- because it is a switch, and two copies of a switch come
	 * to disagree about which way it is thrown.
	 */
	function gapsEntry() {
		return {
			// Not a node gesture: what is missing is a question about the
			// collection, so it is asked of the canvas rather than of any one
			// paper on it.
			icon: gapsOpen ? 'hide' : 'gaps',
			label: t(gapsOpen ? 'menu-gaps-hide' : 'menu-gaps'),
			hint: t('menu-gaps-hint'),
			run: toggleGaps,
		};
	}

	function toggleGaps() {
		if (gapsOpen) closeGaps();
		else openGaps();
	}

	/**
	 * The bar's button, made to say what the entry says.
	 *
	 * The list is opened and shut from four places -- here, the menu, Escape,
	 * and chrome's own close button on the list, which is told to this page
	 * through zgGapsShowing -- so each of them ends by calling this.
	 *
	 * Its name turns over, as the menu's row does and as the sidebar's toggle
	 * at the head of this bar does. Its icon does not: a row in a menu is read
	 * afresh each time the menu opens, but a button is found again by what it
	 * looks like, and one that became a struck-out eye would be a button that
	 * had gone. Nor is it drawn "pressed", for the reason no other button in
	 * this bar is -- what says the list is open is the list.
	 */
	function syncGapsButton() {
		// Before the strings land t() answers with the id it was asked for; the
		// markup's English stays until then, and the onReady block calls again.
		if (!ZGL10n.loaded()) return;
		let label = gapsEntry().label;
		elGapsToggle.title = label;
		elGapsToggle.setAttribute('aria-label', label);
	}

	elGapsToggle.addEventListener('click', toggleGaps);

	function openGaps() {
		gapsOpen = true;
		// The list is built from the outside references, and the build only
		// derives those when they are asked for. Opening the list IS that
		// request -- the same bargain "size by global citations" strikes with
		// the lookup -- so it switches them on and rebuilds, rather than
		// opening an empty card next to a checkbox the user is left to find.
		// Through rebuildNow() rather than requestRebuild(), so Autobuild does
		// not apply: that switch is about controls that STATE something --
		// a checkbox, a menu -- spending a build on their own. This is a
		// button, and a button is someone asking for the thing now. Gating it
		// would open an empty card beside a lit Rebuild, which is the feature
		// not working rather than the feature waiting.
		//
		// Decided by what the graph was built with, not by the box, because
		// with Autobuild off the two part company. A box already ticked for a
		// build that has not run is exactly that empty card beside a lit
		// Rebuild, so it builds; a box unticked for the next build leaves this
		// one's outside references where they are, and there is a list to show
		// without spending anything. A box ticked with nothing pending is a
		// build already on its way, and is not asked for twice.
		if (!builtWith('includeExternal', elIncludeExternal) && (!elIncludeExternal.checked || pending)) {
			elIncludeExternal.checked = true;
			rebuildNow();
		}
		emit({ type: 'gaps-open' });
		renderGaps();
		syncGapsButton();
	}

	function closeGaps() {
		if (!gapsOpen) return;
		gapsOpen = false;
		emit({ type: 'gaps-close' });
		syncGapsButton();
	}

	/**
	 * Which rows of the list are picked, worked out here because the pick is
	 * here.
	 *
	 * A row IS its node -- the ghost the library does not hold -- so this is
	 * the pick itself, read through the rows that happen to be listed. Which
	 * makes the marks work in both directions for free: a row clicked lights
	 * its ghost on the canvas, and a ghost clicked ON the canvas lights its row
	 * in the list, because there is one selection and both are drawn from it.
	 *
	 * Chrome models none of it. A second copy of the pick over there is a thing
	 * that would come to disagree with this one -- a filter that takes a ghost
	 * off screen drops it from the pick with no click made at all.
	 */
	function markGaps() {
		if (!gapsOpen) return;
		let keys = [];
		// Nothing off screen is ever in the pick: render() drops what a filter
		// took away. So the pick alone answers this.
		for (let row of gapRows) if (picked.has(row.key)) keys.push(row.key);
		emit({ type: 'gaps-lit', keys: keys });
	}

	/**
	 * Rank, and push what came out.
	 *
	 * Pushed on every render, because every one of the ranking's inputs is
	 * something a render can have changed. Chrome drops the payload when its
	 * page is not showing, which is the same deal the item pane already has:
	 * the side that knows whether anything needs drawing is the side holding
	 * the pane.
	 */
	function renderGaps() {
		if (!gapsOpen) return;

		let ranked = raw
			? Gaps.rank(believedEdges(), raw.external, { clusterOf: clusters().of })
			: { rows: [], total: 0 };
		gapRows = ranked.rows;

		emit({
			type: 'gaps-rows',
			rows: ranked.rows,
			total: ranked.total,
			// A build still running has not read most of the PDFs yet, and
			// "nothing is missing" would be a lie until it has.
			//
			// So would it be of a graph built without its outside references,
			// which is what the list is made of. Opening the list over one asks
			// for the build that has them -- see openGaps() -- and until that
			// build's first payload landed, this one was still a finished graph
			// with no gaps in it: the list opened on "nothing is missing" and
			// only then went away to find out.
			building: !raw || !!(raw.meta && raw.meta.phase && raw.meta.phase !== 'done')
				|| !builtWith('includeExternal', elIncludeExternal),
			// Without the counts every gap is ranked at face value, which is
			// the plain "most cited here" order. Worth saying, since the
			// ranking is the reason to read this list rather than the graph.
			lookup: queried(),
		});
		// The rows have just been replaced, so which of them is lit is a fresh
		// question -- and the render that got here can have moved a citer off
		// screen without the pick changing at all.
		markGaps();
	}

	/**
	 * The card that stands in for a graph when the collection produced no node.
	 *
	 * Driven by meta.empty rather than by items.length, so it only ever appears
	 * for a build that FINISHED empty -- a first payload on the way to a real
	 * graph carries no nodes either, and painting this over it would be a lie
	 * that lasts a second and reads as a bug.
	 *
	 * And the card for a graph the FILTERS emptied. There are papers, `passing`
	 * of them survive the masks, and that is none: the canvas was simply blank,
	 * with "0 / 160 items" in the sidebar's footer the only word on why. So the
	 * card says which masks did it -- each chip as it reads in the panel, and
	 * the Advanced Search if one is narrowing -- and carries the way out. It
	 * does not wait for a finished build: the papers arrive with the first payload,
	 * and a mask that matches none of them is as true then as later.
	 *
	 * Only the masks. "Hide unconnected" over a graph with no edge left blanks
	 * the canvas too, but that is the switch doing what it says to papers that
	 * did pass, and nothing here is a filter to clear.
	 */
	function renderEmpty(passing) {
		let info = raw.meta && raw.meta.empty;
		let masks = !info && raw.items.length && !passing ? maskNames() : [];
		elEmpty.hidden = !info && !masks.length;
		elEmptyClear.hidden = !masks.length;
		if (masks.length) {
			// Nothing left on the canvas for the gesture hint to be about.
			endHint();
			elEmptyTitle.textContent = t('empty-filter-title');
			elEmptyBody.textContent = t('empty-filter-body', {
				count: raw.items.length,
				filters: masks.length,
				names: masks.map(name => t('empty-filter-name', { name })).join(', '),
			});
			elEmptySub.hidden = true;
			elEmptyRecursive.hidden = true;
			return;
		}
		if (!info) return;
		elEmptyTitle.textContent = t('empty-title');
		// A selection that came to nothing did so for a reason a collection
		// never has: every row picked was a note, an attachment, or a record
		// with no title. Saying "this collection has no regular items" over a
		// pick of five papers-that-were-not would be answering a question
		// nobody asked, so the body changes -- and the subcollection offer,
		// which has nothing to widen, does not appear at all.
		elEmptyBody.textContent = info.selection
			? t('empty-body-selection', { count: info.picked || 0 })
			: t('empty-body');
		// Worth offering only what is not already on: with subcollections
		// included, or with none to include, this button would change nothing.
		let offer = info.subcollections > 0 && !info.recursive;
		elEmptySub.hidden = !offer;
		elEmptyRecursive.hidden = !offer;
		if (offer) elEmptySub.textContent = t('empty-sub', { count: info.subcollections });
	}

	/** What is masking the graph, by the names the panel gives it: each chip as
	 *  it reads there, and the Advanced Search if one is narrowing. */
	function maskNames() {
		let names = panelBox.filters().map(f => Filters.describe(f));
		if (advMatch) names.push(t('search-advanced'));
		return names;
	}

	/**
	 * Lift every mask at once -- the way out the card above offers.
	 *
	 * Through the box's own load(), not by pressing each chip's ✕ for it: a ✕
	 * takes the focus out of the box and ends an edit, which are things a
	 * reader's press means and this does not. An Advanced Search is a mask
	 * written in core's editor, and closing that editor is how it is lifted;
	 * chrome answers with the matches gone, which is a render of its own.
	 */
	function clearFilters() {
		panelBox.load([]);
		if (advMatch) advanced('close');
		render();
		viewChanged();
	}

	elEmptyClear.addEventListener('click', clearFilters);

	/**
	 * A row of the gap list, clicked.
	 *
	 * A row is one node -- the ghost standing for the work the library does not
	 * hold -- so the four gestures are the canvas's four, called on that node,
	 * and they are literally the same four functions. Click picks it out,
	 * double click isolates it, and Ctrl (Cmd on a Mac) on either adds to what
	 * is already picked or already lit rather than starting again.
	 *
	 * The row does NOT light the papers that cite it. Those are the ghost's own
	 * neighbours, and isolating a node is already the gesture that lights a
	 * neighbourhood -- at whatever depth the reader set, which a list reaching
	 * past the node to grab its citers would silently overrule. So the double
	 * click on a row and the double click on the ghost do the same thing,
	 * because they ARE the same thing, and the single click keeps its own
	 * meaning: this one node, and the lines out of it.
	 *
	 * A ghost a filter has taken off screen cannot be picked -- there is
	 * nothing to ring, and isolating it would dim the graph around nothing --
	 * so the row says so on the status line rather than doing nothing quietly.
	 */
	window.zgGapsFocus = function (json) {
		let msg;
		try {
			msg = JSON.parse(json);
		}
		catch (e) {
			return;
		}
		if (!msg.key) return;
		if (!(drawnNodes || []).some(n => n.id === msg.key)) {
			statusLine(t('gaps-off-screen'));
			return;
		}
		paneEngaged = true;
		if (msg.isolate) {
			if (msg.add) addToIsolate(msg.key);
			else toggleIsolate(msg.key);
		}
		else if (msg.add) togglePick(msg.key);
		else pickOnly(msg.key);
	};


	// --- strategy toggles -------------------------------------------------

	// null rather than '' so that a graph with no strategy to list still goes
	// through once, which is what gives OpenAlex's switch its count.
	let renderedVias = null;
	// Each strategy's count on its row, by id -- see renderStrategyCounts().
	let viaCounts = new Map();

	/**
	 * The strategies to list a row for, in order.
	 *
	 * The ones the payload's edges name -- and, while a build is still
	 * running, the ones already listed. A rebuild opens with a payload that
	 * has no edges at all and goes on with one that has the text strategies'
	 * and not yet the PDF scan's, so a list drawn from each payload alone was
	 * emptied and refilled a row at a time through every rebuild: the boxes
	 * went away from under the pointer for as long as the text phase took. A
	 * row is only taken off by a build that has finished without it.
	 *
	 * @param {Object[]} edges   the payload's
	 * @param {string[]} listed  the strategies with a row now
	 * @param {boolean} running  whether the payload is a build's that is not done
	 */
	function listedVias(edges, listed, running) {
		let seen = new Set(running ? listed : []);
		for (let e of edges) for (let v of e.via) seen.add(v);
		// OpenAlex has its own switch above this list, and that one decides
		// whether it runs at all. A second box that only hid its edges would be
		// two answers to one question.
		seen.delete('openalex');
		// Strongest evidence first, the order an edge takes its colour in and
		// the order an exported figure's key lists them. They were sorted by
		// id, which was at least alphabetical while the rows showed the ids;
		// by name it is no order at all. A strategy the ranking has not heard
		// of goes after the ones it has, by id.
		let rank = v => (VIA_RANK.indexOf(v) + 1) || VIA_RANK.length + 1;
		return [...seen].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
	}

	function renderStrategyToggles() {
		let running = !!(raw.meta && raw.meta.phase && raw.meta.phase !== 'done');
		let vias = listedVias(raw.edges, renderedVias ? renderedVias.split(',') : [], running);
		let sig = vias.join(',');
		if (sig === renderedVias) return;
		renderedVias = sig;

		elStrategies.textContent = '';
		// OpenAlex's count is written on its own switch, which is in the markup.
		viaCounts = new Map([['openalex', elOpenAlexCount]]);
		for (let via of vias) {
			let label = document.createElement('label');
			label.className = 'via-toggle';
			label.title = viaHint(via);
			let cb = document.createElement('input');
			cb.type = 'checkbox';
			cb.checked = !disabledVia.has(via);
			cb.addEventListener('change', () => {
				if (cb.checked) disabledVia.delete(via);
				else disabledVia.add(via);
				viaGen++;
				render();
				viewChanged();
			});
			let dot = document.createElement('span');
			dot.className = 'dot';
			dot.style.background = viaColor(via);
			// The strategy's name, not its id: `pdf-links` is what the payload
			// calls it, and four of these rows used to say so.
			let name = document.createElement('span');
			name.className = 'via-name';
			name.textContent = viaName(via);
			let count = document.createElement('span');
			count.className = 'via-count';
			viaCounts.set(via, count);
			label.appendChild(cb);
			label.appendChild(dot);
			label.appendChild(name);
			label.appendChild(count);
			elStrategies.appendChild(label);
		}
	}

	/**
	 * How many of the edges on screen each strategy found, on its row.
	 *
	 * Of what is DRAWN, so the numbers answer to the same filters the stats line
	 * does and move with them. An edge two strategies found counts on both
	 * rows, which is why they can add up to more than the edges there are. And
	 * a strategy that is unticked still counts the edges it shares with one
	 * that is not -- those are still on screen -- so the drop on unticking it is
	 * exactly the edges only it had found, which is what its tooltip says goes.
	 *
	 * Called by render() with the links it has just made.
	 */
	function renderStrategyCounts(links) {
		let counts = strategyCounts(links);
		for (let [via, count] of viaCounts) {
			if (!count) continue;
			let n = counts.get(via) || 0;
			// A row in the list says 0: the strategy ran, and nothing of its is
			// on screen. OpenAlex's switch says nothing until it has found some.
			count.textContent = n || via !== 'openalex' ? n.toLocaleString() : '';
		}
	}

	/** Strategy id -> how many of `links` it found. A link's `via` is the
	 *  strategies still switched on; `found` is every one that found the edge. */
	function strategyCounts(links) {
		let counts = new Map();
		for (let l of links) {
			for (let v of (l.found || l.via)) counts.set(v, (counts.get(v) || 0) + 1);
		}
		return counts;
	}

	/**
	 * What a strategy is called, wherever the page names one: its row in the
	 * panel, an edge's tooltip, the key in an exported figure. One message per
	 * strategy the build ships, written out for the reason viaHint()'s are. One
	 * the page has never heard of keeps its id, which is at least what the
	 * payload calls it.
	 */
	function viaName(via) {
		switch (via) {
			case 'pdf-links': return t('strategy-name-pdf-links');
			case 'text-doi': return t('strategy-name-text-doi');
			case 'title-match': return t('strategy-name-title-match');
			case 'locator-match': return t('strategy-name-locator-match');
			case 'openalex': return t('strategy-name-openalex');
			case 'ref-strings': return t('strategy-name-ref-strings');
			default: return via;
		}
	}

	/** What a strategy's switch is about, for its tooltip. One message per
	 *  strategy the build ships, because the page only ever sees their ids. */
	function viaHint(via) {
		switch (via) {
			case 'pdf-links': return t('strategy-pdf-links-hint');
			case 'text-doi': return t('strategy-text-doi-hint');
			case 'title-match': return t('strategy-title-match-hint');
			case 'locator-match': return t('strategy-locator-match-hint');
			case 'openalex': return t('strategy-openalex-hint');
			case 'ref-strings': return t('strategy-ref-strings-hint');
			default: return t('strategy-other-hint');
		}
	}

	/** Zotero's tag colours, one per strategy. title-match, the weakest
	 *  evidence, keeps the gray. */
	function viaColor(via) {
		switch (via) {
			case 'pdf-links': return '#2ea8e5';
			case 'text-doi': return '#5fb236';
			case 'title-match': return '#999999';
			case 'locator-match': return '#a6507b';
			case 'openalex': return '#a28ae5';
			case 'ref-strings': return '#ff8c19';
			default: return '#576dd9';
		}
	}

	// Most-asserted first: an edge several strategies found is drawn in the
	// colour of the strongest evidence behind it. ref-strings sits above
	// title-match because it matched a title inside ONE reference entry with the
	// author beside it, where title-match matched anywhere in the section.
	const VIA_RANK = ['pdf-links', 'text-doi', 'openalex', 'locator-match', 'ref-strings', 'title-match'];

	function bestVia(via) {
		for (let v of VIA_RANK) if (via.includes(v)) return v;
		return via[0];
	}

	// --- subfields --------------------------------------------------------

	/**
	 * Which subfield each held item belongs to, by bibliographic coupling.
	 *
	 * Two decisions worth stating, because both would be defensible the other
	 * way round and neither is visible in the output:
	 *
	 * It is computed over the WHOLE collection, not over what the masks have
	 * left on screen. A subfield is a property of a paper's place in the
	 * library, so filtering down to one author must not re-partition and
	 * recolour what survives -- and "cluster:" is itself a mask, which would
	 * otherwise be asking the partition to describe the partition.
	 *
	 * It does honour the confidence slider and the strategy toggles, because
	 * those change which edges are believed at all, and a partition drawn from
	 * edges the user has switched off would describe a graph nobody is looking
	 * at.
	 *
	 * Memoised on exactly those inputs: itemFacets() can run this per item per
	 * keystroke in the filter box, and Louvain over a few hundred nodes is not
	 * something to redo between two characters. And only asked for when
	 * something reads a subfield -- see itemFacets() for what that saves.
	 */
	let clusterMemo = { raw: null, sig: null, result: null };
	const NO_CLUSTERS = { of: new Map(), sizes: new Map(), count: 0, unassigned: 0, modularity: 0 };

	function clusters() {
		if (!raw) return NO_CLUSTERS;
		let sig = believedSig();
		if (clusterMemo.raw === raw && clusterMemo.sig === sig) return clusterMemo.result;
		let result = Cluster.cluster(believedEdges(), raw.items, {
			fallbackLabel: i => t('color-cluster-n', { n: i + 1 }),
		});
		clusterMemo = { raw, sig, result };
		return result;
	}

	/**
	 * The edges the user currently believes: everything the build derived, less
	 * what the confidence slider and the strategy toggles disown.
	 *
	 * Shared by the two analyses that read the whole collection rather than
	 * what the masks left on screen -- the subfields above and the gap list
	 * below -- and memoised on the same signature they are, because both are
	 * asked for it repeatedly per render.
	 */
	let believedMemo = { raw: null, sig: null, edges: null };

	/** Kept, because it is asked once per item whenever the subfield facet is
	 *  read, and building it is a sort and a join. Rebuilt when the slider or
	 *  the strategy switches move -- see viaGen. */
	let sigMemo = { conf: null, via: -1, sig: '' };

	function believedSig() {
		let conf = elMinConf.value;
		if (conf !== sigMemo.conf || viaGen !== sigMemo.via) {
			sigMemo = { conf, via: viaGen, sig: conf + '|' + [...disabledVia].sort().join(',') };
		}
		return sigMemo.sig;
	}

	function believedEdges() {
		if (!raw) return [];
		let sig = believedSig();
		if (believedMemo.raw === raw && believedMemo.sig === sig) return believedMemo.edges;
		let minConf = Number(elMinConf.value);
		let edges = raw.edges.filter(e => e.confidence >= minConf
			&& e.via.some(v => !disabledVia.has(v)));
		believedMemo = { raw, sig, edges };
		return edges;
	}

	// --- filter masks -----------------------------------------------------

	/** A raw item in the shape nodeFilters.js matches against. */
	function itemFacets(it) {
		let f = Filters.facets({
			creators: it.creators,
			tags: it.tags,
			year: year(it),
			itemType: it.itemType,
			publication: it.publication,
			collections: it.collections,
			title: it.title,
		});
		// The subfield is worked out only if something reads it -- a mask that
		// names it, a bare term (which is asked of every facet), the completion
		// list. Asked for up front, it put the whole partition on every render:
		// the memo above is keyed on the confidence slider, so each step of it
		// re-ran the coupling and Louvain over the collection -- 17.5ms of a
		// 21.9ms render on the benchmark's 1500 papers -- for a graph with no
		// mask on it and not coloured by subfield, which is nearly every graph.
		// Kept once read: a facet set lives no longer than the render it came
		// from, and nothing a partition reads changes without a render.
		Object.defineProperty(f, 'cluster', {
			configurable: true,
			enumerable: true,
			get() {
				let c = clusters().of.get(it.key);
				let value = c ? [c] : [];
				Object.defineProperty(this, 'cluster', {
					configurable: true, enumerable: true, writable: true, value,
				});
				return value;
			},
		});
		return f;
	}

	/** The chip is clipped to the panel width, so the long form -- every value,
	 *  and which of them are exact -- has to be reachable on hover. */
	function chipHint(f) {
		let what = f.field ? Filters.fieldLabel(f.field) : t('field-any');
		let bits = f.terms.map((term) => {
			if (term.op === 'range') {
				if (term.lo != null && term.hi != null) {
					return term.lo === term.hi
						? t('chip-is', { value: term.lo })
						: t('chip-between', { lo: term.lo, hi: term.hi });
				}
				return term.lo != null
					? t('chip-or-later', { year: term.lo })
					: t('chip-or-earlier', { year: term.hi });
			}
			if (term.op !== 'is') return t('chip-contains', { value: term.value });
			return t('chip-is-exactly', { value: Filters.valueLabel(f.field, term.value) });
		});
		// "or", because terms widen. It is the chips between them that narrow.
		return what + ' ' + bits.join(t('chip-or-join')) + '\n' + t('chip-click-to-edit');
	}

	/**
	 * A stack of masks: the box that authors them, the chips that show them,
	 * and the completion list they share.
	 *
	 * Two of these exist, and they differ in one thing only -- what the masks
	 * are FOR. The panel's stack decides what is DRAWN; a group's decides what
	 * that group's anchor PULLS. Every gesture in between is the same in both
	 * places: commit the box into a chip, widen that chip with the next pick,
	 * click a chip to edit it back into the box, backspace to lift the last
	 * one. Which is why this is a factory rather than a second copy of it.
	 *
	 * An owner supplies its two elements, what to do when the stack changes,
	 * and `candidates(skip)` -- the facets completions are drawn from, with one
	 * mask left out because that is the one about to be widened.
	 */
	function filterBox({ input, chips, candidates, onChange }) {
		/**
		 * The masks currently laid down, oldest first. AND commutes, so the
		 * order carries no meaning -- it is kept only so a chip does not jump
		 * around when another one is removed.
		 */
		let filters = [];

		/**
		 * Which chip the box is currently authoring, or -1 for none.
		 *
		 * A mask holds several values that OR, so building one is not a single
		 * gesture: pick "Nature", then "Science", then "APL". Rather than make
		 * the user finish the list before seeing anything, the chip is
		 * committed on the first pick and then rewritten in place on every one
		 * after -- what the masks control widens under the pointer as the list
		 * grows. This index is what says "rewrite" instead of "add a second
		 * chip".
		 */
		let editing = -1;

		let box = {
			input,
			filters: () => filters,
			candidates: () => candidates(editing),
			commit,
			/** Take a stack this box did not author -- reopening a group's. */
			load(fs) {
				filters = fs.slice();
				endEdit();
				renderChips();
			},
		};

		/**
		 * Whatever is in the box becomes a mask: a new chip, or the one being
		 * edited rewritten in place.
		 */
		function commit() {
			let f = Filters.parse(input.value);
			if (!f) return;
			if (editing >= 0) {
				filters[editing] = f;
			}
			else {
				let k = Filters.key(f);
				// Laying down a mask that is already down would look like the box
				// swallowed the input. Edit the one that exists instead.
				let same = filters.findIndex(x => Filters.key(x) === k);
				editing = same >= 0 ? same : filters.push(f) - 1;
			}
			renderChips();
			onChange();
		}

		/** The box is done with whatever it was authoring. The chip keeps every
		 *  term that was committed; a half-typed one was never part of it. */
		function endEdit() {
			editing = -1;
			input.value = '';
		}

		function removeFilter(i) {
			filters.splice(i, 1);
			if (editing === i) endEdit();
			else if (editing > i) editing--;
			renderChips();
			onChange();
		}

		/**
		 * Put a chip back in the box with a trailing comma, ready for more
		 * values. This is the only way to reach a value that the chip's own
		 * width has clipped, and the only way to drop one value out of several.
		 */
		function editChip(i) {
			editing = i;
			input.value = Filters.toInput(filters[i]) + ', ';
			input.focus();
			refreshSuggest(box);
		}

		function renderChips() {
			chips.textContent = '';
			filters.forEach((f, i) => {
				let chip = document.createElement('span');
				chip.className = 'chip';
				if (i === editing) chip.classList.add('editing');
				// A press on a chip must not take the focus out of the box. While
				// the box is authoring -- which it is from the first value picked
				// off the list -- its blur ends the edit and rebuilds these chips,
				// between the press and the release: the button under the pointer
				// was replaced, no click was raised, and the first press on a
				// chip's ✕ did nothing at all.
				chip.addEventListener('mousedown', e => e.preventDefault());
				let text = document.createElement('button');
				text.type = 'button';
				text.className = 'chip-text';
				text.title = chipHint(f);
				text.textContent = Filters.describe(f);
				text.addEventListener('click', () => editChip(i));
				let x = document.createElement('button');
				x.type = 'button';
				x.className = 'chip-x';
				x.textContent = '✕';
				x.title = t('chip-remove');
				x.addEventListener('click', () => {
					removeFilter(i);
					// The press no longer takes the focus out of the box, so the
					// box is left here instead, as that press always left it: the
					// list it had open was completing a mask that has just gone.
					input.blur();
				});
				chip.appendChild(text);
				chip.appendChild(x);
				chips.appendChild(chip);
			});
			chips.hidden = !filters.length;
		}

		input.addEventListener('input', () => refreshSuggest(box));
		// On focus too, and with an empty box: with nothing typed the list is the
		// only thing that says which fields exist at all.
		input.addEventListener('focus', () => refreshSuggest(box));
		// After the row's own mousedown, which fires first and may have accepted.
		// Leaving the box ends the edit: everything committed is on the chip
		// already, so there is nothing in the text worth keeping.
		input.addEventListener('blur', () => window.setTimeout(() => {
			// The list is shared, and by now it may be another box's: going from
			// the panel's box to a group's opens the list there on focus, and
			// this timer then closed it.
			if (suggestBox === box) hideSuggest();
			if (editing >= 0) {
				endEdit();
				renderChips();
			}
		}, 0));

		input.addEventListener('keydown', (e) => {
			if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
				e.preventDefault();
				if (elSuggest.hidden) refreshSuggest(box);
				moveSuggest(e.key === 'ArrowDown' ? 1 : -1);
				return;
			}
			if (e.key === 'Enter') {
				e.preventDefault();
				// On a highlighted row, take it and stay on this mask -- the next
				// Enter can add another value. On typed text, commit and be done.
				if (suggestIndex >= 0) {
					accept(suggestIndex);
					return;
				}
				commit();
				endEdit();
				hideSuggest();
				renderChips();
				return;
			}
			if (e.key === 'Escape') {
				// Inside a box, Escape belongs to the list first and then to the
				// box, and must not reach the window handler past either. Once
				// there is nothing left in here for it to close it is let
				// through, so a card holding one of these can still be shut
				// with the key that shuts everything else.
				if (!elSuggest.hidden) {
					e.stopPropagation();
					hideSuggest();
				}
				else if (editing >= 0) {
					e.stopPropagation();
					endEdit();
					renderChips();
				}
				else if (input.value) {
					e.stopPropagation();
					input.value = '';
				}
				return;
			}
			// Backspace on an empty box lifts the last mask -- the gesture everyone
			// already has from every other chips-in-front-of-an-input there is.
			if (e.key === 'Backspace' && !input.value && filters.length) {
				removeFilter(filters.length - 1);
			}
		});

		renderChips();
		return box;
	}

	// --- the completion list ----------------------------------------------

	// A list taller than this is a wall, not a menu.
	const SUGGEST_MAX_PX = 240;

	// One list, shared by every box there is: only one of them can hold the
	// focus, and the list belongs to whichever that is.
	let suggestBox = null;
	let suggestions = [];
	// -1 means nothing is highlighted, which is a state in its own right:
	// Enter then commits whatever was typed rather than a row.
	let suggestIndex = -1;

	/**
	 * Rebuild the list under a box.
	 *
	 * The candidates come from what that box's owner says is available, never
	 * from the whole collection -- for the panel, the items that survive its
	 * other masks. That is what makes the list narrow as chips stack, and it
	 * means anything offered there is guaranteed to leave something on screen
	 * rather than emptying the graph.
	 */
	function refreshSuggest(box) {
		if (!raw) return;
		suggestBox = box;
		suggestions = Filters.suggest(box.input.value, box.candidates());
		suggestIndex = -1;
		elSuggest.textContent = '';
		for (let i = 0; i < suggestions.length; i++) {
			elSuggest.appendChild(suggestRow(suggestions[i], i));
		}
		let open = suggestions.length > 0;
		elSuggest.hidden = !open;
		box.input.setAttribute('aria-expanded', open ? 'true' : 'false');
		// Only once it is visible: placing it needs its height.
		if (open) placeSuggest();
	}

	/**
	 * Put the list against the box it completes.
	 *
	 * It lives outside #panel, which clips, so nothing positions it for free --
	 * see the comment on it in graph.html. It opens downward, flips above the
	 * box when the room below is worse, and is capped to whichever side it took
	 * so it can never run off the window.
	 */
	function placeSuggest() {
		let r = suggestBox.input.getBoundingClientRect();
		let below = window.innerHeight - r.bottom - 8;
		let above = r.top - 8;
		let down = below >= above;
		elSuggest.style.maxHeight = Math.max(80, Math.min(SUGGEST_MAX_PX, down ? below : above)) + 'px';
		elSuggest.style.left = r.left + 'px';
		elSuggest.style.width = r.width + 'px';
		elSuggest.style.top = (down ? r.bottom + 2 : Math.max(4, r.top - elSuggest.offsetHeight - 2)) + 'px';
	}

	function hideSuggest() {
		elSuggest.hidden = true;
		suggestIndex = -1;
		if (suggestBox) suggestBox.input.setAttribute('aria-expanded', 'false');
	}

	function suggestRow(s, i) {
		let b = document.createElement('button');
		b.type = 'button';
		b.className = 'suggest-item';
		b.setAttribute('role', 'option');
		if (s.hint) b.title = s.hint;
		let label = document.createElement('span');
		label.className = 'suggest-label';
		label.textContent = s.label;
		b.appendChild(label);
		// Which facet a value came from: a bare search spans all of them, and
		// Nature the journal is not Nature the collection. Past "author:" every
		// row is an author, so the chip is left off.
		if (s.kind === 'value' && s.facet) {
			let f = document.createElement('span');
			f.className = 'suggest-field';
			f.textContent = s.facet;
			b.appendChild(f);
		}
		if (s.count != null) {
			let c = document.createElement('span');
			c.className = 'suggest-count';
			c.textContent = s.count;
			b.appendChild(c);
		}
		// mousedown rather than click: the input's own blur fires first and
		// would have torn the list down before a click could land on it.
		b.addEventListener('mousedown', (e) => {
			e.preventDefault();
			accept(i);
		});
		return b;
	}

	/**
	 * Take a completion. A value is spliced into the box and committed at once,
	 * so the chip and whatever it controls both move on the first pick -- and
	 * the box is left with a trailing comma and the list still open, so the
	 * pick after it widens the same mask instead of starting a new one.
	 */
	function accept(i) {
		let s = suggestions[i];
		if (!s || !suggestBox) return;
		let box = suggestBox;
		// A field name is only half a filter. Put it in the box and let the
		// list come straight back with that field's values.
		if (s.insert) {
			box.input.value = s.insert;
			refreshSuggest(box);
			return;
		}
		box.input.value = Filters.spliceTerm(box.input.value, s.field, s.term);
		box.commit();
		refreshSuggest(box);
	}

	function moveSuggest(d) {
		let n = suggestions.length;
		if (!n) return;
		suggestIndex = suggestIndex < 0
			? (d > 0 ? 0 : n - 1)
			: (suggestIndex + d + n) % n;
		let rows = elSuggest.children;
		for (let i = 0; i < rows.length; i++) rows[i].classList.toggle('active', i === suggestIndex);
		if (rows[suggestIndex]) rows[suggestIndex].scrollIntoView({ block: 'nearest' });
	}

	// The list is positioned against the box, and the sidebar it sits in scrolls
	// independently of it -- so a scroll would leave it stranded. Dismiss rather
	// than chase: it is one keystroke away from coming back.
	elSideBody.addEventListener('scroll', hideSuggest);

	// --- the panel's masks ------------------------------------------------

	/**
	 * The held items surviving every mask, with their facets alongside -- the
	 * graph needs the items and the completion list needs the facets, and
	 * deriving them separately would mean two rules for what is visible.
	 *
	 * `skip` leaves one mask out. The completion list passes the chip being
	 * edited, because that chip is about to be widened: constraining the
	 * candidates by a mask whose terms OR would hide exactly the values the
	 * user is reaching for. The graph itself skips nothing.
	 *
	 * Outside references are deliberately NOT masked here. A ghost is a DOI
	 * and, with lookup on, a title; masking it on author or publication would
	 * delete every one of them the moment any filter existed. Instead it keeps
	 * the treatment it already had -- a ghost is drawn when a held item that
	 * survived still cites it -- which makes "author:Kucsko" read as "his
	 * papers, and what they cite".
	 */
	function masked(skip) {
		let items = [];
		let facets = [];
		let filters = panelBox.filters();
		for (let it of raw.items) {
			// An Advanced Search narrows first. It is a mask like the chips,
			// written in core's editor instead: see zgSetAdvanced.
			if (advMatch && !advMatch.has(it.itemID)) continue;
			let f = itemFacets(it);
			let ok = true;
			for (let i = 0; i < filters.length && ok; i++) {
				if (i !== skip && !Filters.matches(filters[i], f)) ok = false;
			}
			if (!ok) continue;
			items.push(it);
			facets.push(f);
		}
		return { items, facets };
	}

	let panelBox = filterBox({
		input: elFilterInput,
		chips: elFilterChips,
		candidates: skip => masked(skip).facets,
		// These masks decide what is on screen at all, so a change to them is a
		// change to the graph itself.
		onChange: () => {
			render();
			viewChanged();
		},
	});

	// --- rendering --------------------------------------------------------

	/**
	 * A node seen for the first time, put in the cache. If the tab came back
	 * with a pin for it, it starts out pinned in place instead of near the
	 * origin. The layout then forms around the pins the way it did when they
	 * were set.
	 */
	function newNode(id) {
		let n = { id };
		let at = pendingPins.get(id);
		if (at) {
			pendingPins.delete(id);
			n.x = n.fx = at.x;
			n.y = n.fy = at.y;
		}
		nodeCache.set(id, n);
		return n;
	}

	/**
	 * The threshold the "Cited by ≥" box is asking for: a whole number from 1
	 * to the most the box offers. Whatever else is in it -- nothing yet, a
	 * zero, a minus sign on its way to being a number -- is 1.
	 */
	function minCitesAsked() {
		let n = Math.round(Number(elMinCites.value));
		if (!Number.isFinite(n) || n < 1) return 1;
		let max = Number(elMinCites.max);
		return max >= 1 && n > max ? max : n;
	}

	function render() {
		if (!raw) return;
		let minConf = Number(elMinConf.value);
		elConfValue.textContent = minConf.toFixed(2);
		let minCites = minCitesAsked();
		// What this graph was built with, not what the box says -- see builtWith().
		let showGhosts = builtWith('includeExternal', elIncludeExternal) && raw.external.length > 0;

		// Identity, not visibility: this is what tells a held item apart from an
		// outside reference, and a masked-out paper must not turn into a ghost of
		// itself. `shown` is the visibility half.
		let inCollection = new Set(raw.items.map(i => i.key));
		let { items: held, facets: heldFacets } = masked(-1);
		let shown = new Set(held.map(i => i.key));

		// 1. Edges surviving the confidence, strategy and mask filters. An edge
		//    with a masked-out end is gone in both directions: it can neither
		//    keep a ghost alive nor draw itself to a node nobody can see.
		let candidates = [];
		for (let e of raw.edges) {
			if (e.confidence < minConf) continue;
			if (!shown.has(e.from)) continue;
			if (inCollection.has(e.to) && !shown.has(e.to)) continue;
			// An edge survives if any strategy that produced it is still enabled.
			let via = e.via.filter(v => !disabledVia.has(v));
			if (via.length) candidates.push({ e, via });
		}

		// 2. Ghost citation counts, recomputed over the FILTERED edges -- a count
		//    taken before filtering would contradict what is on screen.
		let ghostCites = Object.create(null);
		for (let { e } of candidates) {
			if (!inCollection.has(e.to)) ghostCites[e.to] = (ghostCites[e.to] || 0) + 1;
		}

		let visibleGhosts = new Map();
		if (showGhosts) {
			for (let x of raw.external) {
				let n = ghostCites[x.key] || 0;
				if (n >= minCites) visibleGhosts.set(x.key, { x, cites: n });
			}
		}

		// 3. Links, dropped when their target ghost is filtered out.
		let inDegree = Object.create(null);
		let outDegree = Object.create(null);
		let links = [];
		adjacency = new Map();
		pruneLinks();
		linkRender++;
		for (let { e, via } of candidates) {
			if (!inCollection.has(e.to) && !visibleGhosts.has(e.to)) continue;
			links.push(linkFor(e, via));
			inDegree[e.to] = (inDegree[e.to] || 0) + 1;
			outDegree[e.from] = (outDegree[e.from] || 0) + 1;
			relate(e.from, e.to);
		}

		// 4. Nodes. Reuse the objects so force-graph keeps the simulated
		//    position: later build phases then add edges to a settled layout
		//    instead of restarting it from scratch.
		let years = [];
		for (let it of held) {
			let y = year(it);
			if (y) years.push(y);
		}
		yearRange = years.length ? [Math.min(...years), Math.max(...years)] : null;

		let nodes = [];
		// Facets for the nodes that end up drawn, kept for the groups: an
		// anchor is re-matched whenever it moves or its masks change, which is
		// far more often than the graph is rebuilt, and rebuilding a facet set
		// per keystroke to answer it would be absurd.
		facetCache = new Map();
		for (let i = 0; i < held.length; i++) {
			let it = held[i];
			let deg = (inDegree[it.key] || 0) + (outDegree[it.key] || 0);
			if (elHideIsolated.checked && !deg) continue;
			facetCache.set(it.key, heldFacets[i]);
			let n = nodeCache.get(it.key) || newNode(it.key);
			n.ghost = false;
			n.name = it.title;
			n.itemID = it.itemID;
			n.itemType = it.itemType;
			n.doi = it.doi || null;
			n.url = it.url || null;
			n.creators = it.creators || [];
			n.collections = it.collections || [];
			n.publication = it.publication || null;
			n.year = year(it);
			n.deg = deg;
			n.inDeg = inDegree[it.key] || 0;
			n.citedByGlobal = it.citedByGlobal != null ? it.citedByGlobal : null;
			n.label = names().get(it.key);
			nodes.push(n);
		}
		for (let [key, { x, cites }] of visibleGhosts) {
			let n = nodeCache.get(key) || newNode(key);
			n.ghost = true;
			n.name = x.id;
			n.itemID = null;
			n.deg = cites;
			n.inDeg = cites;
			// Node size stays on local in-degree; citedByGlobal is tooltip-only.
			// A famous paper you do not hold is not a gap in your library.
			n.meta = x;
			n.citedByGlobal = x.citedByGlobal != null ? x.citedByGlobal : null;
			n.label = names().get(key);
			nodes.push(n);
		}

		// After both populations are in: the scale spans held items and ghosts
		// alike, so the two are directly comparable at a glance.
		let counts = [];
		for (let n of nodes) if (n.citedByGlobal != null) counts.push(n.citedByGlobal);
		globalRef = Scale.referenceCount(counts);

		// A filter change or a rebuild can take a focused or picked node off
		// screen. A focus on a node that is not drawn would dim the graph
		// around nothing, and a pick on one would leave a handful of edges lit
		// with nothing at the end of them -- and would go on answering "what is
		// selected" with a paper nobody can see.
		let dropped = false;
		if (isolated.size || picked.size) {
			let onScreen = new Set(nodes.map(n => n.id));
			let focus = isolated.size;
			for (let id of isolated) if (!onScreen.has(id)) isolated.delete(id);
			// The one change to the focus that does not come through
			// setIsolated(), and the bar's chip counts it.
			if (isolated.size !== focus) syncIsoChip();
			for (let id of picked) {
				if (onScreen.has(id)) continue;
				picked.delete(id);
				dropped = true;
			}
		}

		// The other half of what the pane is told, and it moves under a filter
		// with the selection untouched: pulling the confidence slider changes
		// "27 items in this view" and nothing else. Told after the count is
		// taken, and only once anything has asked for the pane at all -- until
		// something has there is no pane, and building one to write a count into
		// would put a panel on screen nobody asked for.
		let was = heldOnScreen;
		heldOnScreen = 0;
		for (let n of nodes) if (!n.ghost) heldOnScreen++;
		if (paneEngaged && (dropped || heldOnScreen !== was)) sendSelection();
		// The two colouring controls, read here rather than per node per frame.
		// See colorGen -- the recoloured() below is what makes the new values take.
		// Global citations waits for the first count to arrive: without one every
		// node is the same unknown dot, so the sizes stay as they are.
		if (elSizeBy.value !== 'global' || counts.length) sizeMode = elSizeBy.value;
		colorMode = elColorBy.value;
		// The adjacency lit() walks has just been rebuilt out of these edges,
		// and every colour on the graph was decided by what render() just read.
		recoloured();
		// Which nodes each anchor pulls, against the set that is now on screen.
		assignGroups();
		syncGroupNote();

		if (!fg) {
			fg = ForceGraph()(elGraph);
			// One click asks what this paper is: it picks the node and its own
			// edges out of the picture AND describes the item in the pane
			// beside the graph. Both halves answer the same question, one about
			// what it is connected to and one about what it is, so they are one
			// gesture. It is the cheap half of the pair on purpose -- nothing
			// else on screen changes, so a stray click while panning costs a
			// ring rather than a graph you have to undim. Isolating, which does
			// change the whole picture, is the double click.
			//
			// Ctrl (Cmd on a Mac) adds to the pick instead of replacing it,
			// which is the gesture every list on the desktop makes, Zotero's
			// own item tree included -- and the pane answers a pick of several
			// exactly as the library does, with a count and an offer to edit
			// them together. Both modifiers are read: Ctrl is the paradigm
			// everywhere, and a Mac raises a context menu from Ctrl-click, so
			// Cmd is the one that can actually be pressed there.
			fg.onNodeClick(nodeClicked);
			// Held for as long as the menu is up, exactly as the drag path
			// below holds a node it dropped: the menu offers to pin this node
			// HERE, and a node still being carried by the layout while the
			// question is on screen would be pinned wherever it had got to by
			// the time it was answered. Menu first, hold second, for the reason
			// given there -- the entry has to read "Pin node here".
			fg.onNodeRightClick((n, event) => {
				showMenu(n, event);
				if (!isPinned(n)) hold(n);
			});
			fg.onNodeHover((n) => {
				let was = hoverNode;
				hoverNode = n;
				// Hover used to change nothing on the canvas -- it fed the
				// tooltip and the gestures and no more. It does now: the node
				// under the pointer keeps its name whatever the crowding says,
				// which is only true if a settled graph redraws to say so.
				if (was !== n) repaint();
			});
			// Which node the pointer is carrying, for the guard below. Both
			// fire on the same condition -- force-graph raises neither until
			// the pointer has moved 5px -- so the flag cannot be left set by a
			// drag that never really started.
			fg.onNodeDrag((n) => {
				dragNode = n;
				// Both on every drag event, because force-graph sets what they
				// answer on every drag event. See dragEnergy().
				fg.d3VelocityDecay(dragDecay());
				// Before the next frame, not on the next tick: a layout that has
				// come to rest has no next tick. See holdForCollide().
				holdForCollide();
			});
			fg.onNodeDragEnd((n) => {
				dragNode = null;
				// With it, as pressNode's own note says. The left button's release
				// has usually cleared both already; a drag the RIGHT button ended
				// has no such release yet, and one let go over the native menu
				// never reaches this page at all -- which left the node "carried"
				// through the "Pin node here" that menu exists to offer.
				pressNode = null;
				undamp();
				// Dragging a pinned node moves its pin. Told for every drop
				// rather than worked out here: the snapshot is taken after the
				// drop has settled, and an unpinned drop changes nothing in it.
				viewChanged();
				// A drop that ends in the menu is not a drop: the node is held
				// where it was put for as long as the menu is up, and settling
				// the graph under it would move the thing being asked about.
				if (!menuOnDrop) {
					settle();
					return;
				}
				let event = menuOnDrop;
				menuOnDrop = null;
				// Built first, while the node is merely dropped: the entry has
				// to read "Pin node here", and it would say "Unpin" if the hold
				// below were already on. Nothing ticks in between -- both run
				// inside the mouseup -- so the node cannot move between them.
				showMenu(n, event);
				if (!isPinned(n)) hold(n);
				// The left button is still down -- the press that began the
				// drag outlives the gesture it started. See spentPress().
				menuPress = !!(event.buttons & 1);
			});
			// Clicking empty canvas dismisses, the way a popover should, and
			// gives the whole graph back.
			fg.onBackgroundClick(() => {
				if (spentPress()) return;
				hideAction();
				hideMenu();
				clearPicked();
				clearIsolated();
			});
			fg.onBackgroundRightClick(showCanvasMenu);
			// A settle sheds its alpha tick by tick and ends when the engine
			// stops -- see settle(). And the two hooks are the only word there
			// is on whether the layout is moving: see engineTicked().
			fg.onEngineTick(engineTicked);
			fg.onEngineStop(engineStopped);

			// Every accessor below is a closure over live state and re-read on
			// each redraw, so these are set once and never touched again. That
			// is not merely tidiness: nodeId is one of the handful of props
			// force-graph re-initialises its whole engine for, so re-setting
			// the chain per render reheated the layout all by itself.
			fg.nodeId('id')
				.nodeLabel(n => (n.ghost ? ghostTooltip(n) : itemTooltip(n)))
				.nodeRelSize(NODE_REL_SIZE)
				.nodeVal(nodeVal)
				.nodeColor(nodeColor)
				.nodeCanvasObjectMode(nodeMode)
				.nodeCanvasObject(drawNode)
				// Both read PERF live. An arrow of length 0 is skipped before any
				// trigonometry, and a curvature of 0 leaves the link with no control
				// points at all -- so force-graph draws it with lineTo instead of
				// working one out per link per frame and running quadraticCurveTo.
				// With batch on, a translucent edge is force-graph's to skip: one
				// carrier link draws every one of them, head and all -- see
				// drawEdge(). An opaque edge is handed back, line and head, since
				// there is no second coat to show -- see handedBack().
				.linkDirectionalArrowLength(l => (PERF.arrows && (!PERF.batch || handedBack(l)) ? arrowLen(arrowScale) : 0))
				.linkDirectionalArrowRelPos(1)
				.linkCurvature(() => (PERF.curves ? LINK_CURVE : 0))
				.linkCanvasObjectMode(l => (PERF.batch && !handedBack(l) ? 'replace' : undefined))
				.linkCanvasObject(drawEdge)
				// A closure over the switch rather than a re-set accessor, for the
				// reason the whole chain is: force-graph re-initialises on some
				// props, and a tooltip must not cost a layout. Empty is how the
				// tooltip is asked not to appear -- it hides itself on falsy
				// content -- and edgeHitArea() takes the edges off the hit-test
				// canvas at the same time, so there is nothing to hover.
				.linkLabel(l => (edgeTips ? edgeTooltip(l) : ''))
				.linkPointerAreaPaint(edgeHitArea())
				// Colour by the strongest strategy backing the edge, so a
				// publisher's own DOI link reads differently from an inferred
				// title match. A picked node's own edges give up the
				// alpha that says how well attested they are and go to full
				// strength: what is being asked of them is which lines touch
				// this node, and the hue still answers the other question.
				.linkColor(linkColor)
				.linkWidth(linkWidth)
				// Before the graph, because which names fit is a question about
				// the whole picture and drawNode is asked it one node at a
				// time. See reserveLabels().
				.onRenderFramePre(reserveLabels)
				// After the graph: the names so no circle can bury one, then
				// the flags so no name can bury those. See drawLabels().
				.onRenderFramePost(drawOver)
				// A drag of the canvas is the reader's own hand on the camera;
				// every other zoom event is force-graph's or this page's. See
				// cameraTaken().
				.onZoom(() => { if (canvasHeld) cameraTaken(); })

				.d3VelocityDecay(layoutDecay());

			// d3 re-initialises every registered force whenever the node array
			// is replaced, so these pick up new nodes and new radii on their
			// own and only ever need registering once.
			fg.d3Force('centerPull', centerPull());
			fg.d3Force('groupPull', groupPull());
			// After every force it limits, and before collision, which
			// perfEngine() registers: that one resolves the positions the
			// limited speeds lead to.
			fg.d3Force('speedLimit', speedLimit());
			// Collision and the cooling schedule both come from PERF, which
			// chrome may have set before there was an engine to set them on --
			// so they are pushed here rather than assumed to be defaults.
			perfEngine();
			// force-graph registers 'link' and 'charge' itself, so this reaches
			// in and reprices them rather than replacing them -- the arrows,
			// curvature and endpoint resolution all belong to the link force.
			fg.d3Force('link').strength(linkStrength).distance(linkDistance);
			fg.d3Force('charge').strength(charge());
		}

		// The pane can be resized without a window resize event -- a Zotero
		// layout change, or the tab coming back into view.
		remeasure();

		updateGraph(nodes, links);
		// After updateGraph, which is what handed force-graph the changed node
		// set and so what set the layout alight.
		if (anchorNext) {
			holdStill(anchorNext);
			anchorNext = null;
		}
		renderLegend(nodes);
		renderStrategyCounts(links);
		// Rebuilt with the graph rather than only when opened: a build phase
		// landing, a strategy switched off or a paper added all change what is
		// missing, and a stale list would be a list of the wrong papers.
		renderGaps();
		renderEmpty(held.length);

		let phase = raw.meta && raw.meta.phase;
		let ghostCount = visibleGhosts.size;
		let named = 0;
		for (let [, { x }] of visibleGhosts) if (x.title) named++;
		// Fragments joined with a separator rather than one sentence: three of
		// the four are conditional, and a message with three holes that are
		// usually empty is not a thing anyone can translate.
		let stats = [t('stats-items', { shown: nodes.length - ghostCount, total: raw.items.length })];
		// Only a selection can lose rows on the way in, and it loses them
		// silently: a note, an attachment whose paper is already here, a record
		// with no title. Said once, beside the count it qualifies, and only when
		// the two numbers actually differ -- "10 of 10 selected" is noise.
		// Not called `picked`: that is the page's own pick set, and render()
		// reads it further up -- a `let` of the same name here would shadow it
		// for the whole function and turn those reads into a TDZ throw.
		let pickedRows = raw.scope && raw.scope.picked;
		if (pickedRows && pickedRows !== raw.items.length) {
			stats.push(t('stats-of-picked', { shown: raw.items.length, picked: pickedRows }));
		}
		if (ghostCount) {
			stats.push(t('stats-outside', { count: ghostCount })
				+ (named ? ' ' + t('stats-named', { count: named }) : ''));
		}
		stats.push(t('stats-edges', { count: links.length }));
		if (phase && phase !== 'done') stats.push(t('stats-building'));
		// A build the reader stopped: finished as far as the page is concerned,
		// and not the whole graph. Said where "Building…" was said a moment ago,
		// because nothing else on screen tells this graph from a complete one.
		else if (raw.meta && raw.meta.stopped) stats.push(t('stats-stopped'));
		elStats.textContent = stats.join(' · ');
		describeCanvas(elStats.textContent);
	}

	/**
	 * What the canvas is, for a reader who cannot see it.
	 *
	 * A <canvas> is a hole in the page to anything that reads one out: no
	 * role, no name, nothing inside. It cannot be made to say what the graph
	 * shows -- that is the item pane's job, and the search field's -- but it
	 * can say that it is a picture and of how much: the stats line, which is
	 * already the one-sentence account of what is drawn, kept in step with it.
	 *
	 * On the canvas force-graph made, so not before there is one; and only
	 * written when it changes, since render() comes through here on every
	 * step of a slider.
	 */
	function describeCanvas(stats) {
		let canvas = elGraph.querySelector('canvas');
		if (!canvas) return;
		let label = t('canvas-label', { stats });
		if (canvas.getAttribute('aria-label') === label) return;
		canvas.setAttribute('role', 'img');
		canvas.setAttribute('aria-label', label);
	}

	/**
	 * Give force-graph the part of the new graph that actually changed.
	 *
	 * graphData is the one prop it re-initialises its engine for: setting it
	 * runs `forceLayout.stop().alpha(1)`, which re-anneals the whole layout
	 * from full temperature. Reusing the node objects (see nodeCache) carries
	 * their coordinates across, but a re-annealed layout drifts off them within
	 * a second anyway -- so recolouring the graph, or writing looked-up names
	 * onto it, used to move every node on screen to report a change that had
	 * touched neither a position nor an edge.
	 *
	 * Three tiers, cheapest first:
	 *
	 *  nothing structural   Repaint in place. Node objects are mutated by
	 *                       render(), so new names and new tooltips are already
	 *                       on them; all that is missing is a redraw.
	 *  radii changed        Hand the link force its distances again and
	 *                       re-register the collision force, both of which
	 *                       cache the radii they were built with, and reheat.
	 *                       Sizing by global citations is the case that
	 *                       matters: the counts arrive with the looked-up
	 *                       names and every circle changes size, so the
	 *                       layout genuinely has to resolve overlaps that did
	 *                       not exist before.
	 *  nodes or edges       The real thing.
	 */
	function updateGraph(nodes, links) {
		let structure = structureSig(nodes, links);
		let radii = radiiSig(nodes);
		let movedStructure = structure !== drawnStructure;
		let movedRadii = radii !== drawnRadii;
		drawnStructure = structure;
		drawnRadii = radii;
		drawnNodes = nodes;
		// The ranking labels are offered in reads the node set and the radii,
		// so a render is every moment it can have changed -- and a render is
		// rare, which is the cost the fixed order exists to avoid paying per
		// frame. Keyed on the array rather than on the two signatures above:
		// those compare ids, and the ranking holds the node OBJECTS. An
		// adoption swaps one out for a fresh object under the same id, and a
		// ranking still pointing at the old one would silently rank a node that
		// is no longer drawn.
		if (nodes !== labelRankedFrom) rankLabels(nodes);

		// A settle fixes the graph for a frame or two; a reheat landing inside
		// that window has to lift the freeze first, or it would lay the graph
		// out around a hundred nodes nailed to their old positions.
		if (movedStructure || movedRadii) thaw();

		// Either of the two below sets the layout going, and it will say when it
		// has stopped. Until its first tick nothing else knows it is about to
		// move -- see firstFit(), which must not frame a graph on its way out.
		if (movedStructure || movedRadii) engineDue = true;

		if (movedStructure) {
			// With the engine off this IS the burst, run against the forces as
			// they now stand -- so one still waiting has been answered.
			strikeSpent();
			fg.graphData({ nodes, links });
			return;
		}
		// Skipping graphData leaves force-graph holding the previous link
		// array. That is safe because it holds the same OBJECTS: linkFor()
		// hands out one per edge and rewrites its fields in place, so what is
		// drawn off them -- confidence, strategies, DOI -- is already current,
		// and the ends are already resolved. See structureSig() for the one
		// kind of link that is not the same object twice.
		if (movedRadii) {
			// Two forces cache radii: the link force in its distances, and the
			// collision force, when it is on.
			fg.d3Force('link').distance(linkDistance);
			if (PERF.collide) fg.d3Force('collide', collide());
			reheat();
			return;
		}
		repaint();
	}

	// A separator no key, DOI or strategy name can contain.
	const SIG_SEP = String.fromCharCode(1);

	/**
	 * Everything a new graphData would tell force-graph that it does not
	 * already know, which is what the LAYOUT is made of: which nodes are on
	 * screen, and which of them each edge joins.
	 *
	 * Not what is drawn on an edge. This used to sign confidence, strategies
	 * and DOI as well, on the reasoning that force-graph would otherwise go on
	 * holding links that said something stale -- but a link is the same object
	 * every render and linkFor() has already rewritten those fields on it, and
	 * nothing the layout prices reads any of them: linkStrength() goes by
	 * degree and pins. So a build phase that found a second strategy for edges
	 * already drawn, or a strategy switched off that every one of its edges
	 * survived, re-annealed the whole graph to change a colour -- and in the
	 * static mode that is a blocking burst each time.
	 *
	 * The exception is a pair the payload lists twice. Only the first of the
	 * two is the cache's object; the second is made afresh each render, so
	 * force-graph would be left holding last render's. Those still carry what
	 * is drawn on them into the signature, and a change to it still goes
	 * through graphData.
	 */
	function structureSig(nodes, links) {
		let out = [];
		for (let node of nodes) out.push(node.id);
		out.push('|');
		for (let l of links) {
			// Through endId(): a link handed back out of linkCache has already
			// had its ends resolved to node objects, and an object stringifies
			// to the same thing whichever node it is.
			let from = endId(l.source);
			let to = endId(l.target);
			let sig = from + '>' + to;
			if (linkCache.get(from + SIG_SEP + to) !== l) {
				sig += ':' + l.confidence + ':' + l.via.join('+') + ':' + (l.doi || '');
			}
			out.push(sig);
		}
		return out.join(SIG_SEP);
	}

	/**
	 * The link object for one edge, the same one every render hands out.
	 *
	 * Not for the coordinates, which is nodeCache's reason: for the hit test.
	 * force-graph tells what the pointer is over by painting every node and link
	 * in a colour of its own on a hidden canvas, and it draws those colours from
	 * a fixed pool of 2^18 that it only empties when a graphData() arrives with
	 * NOTHING in it already coloured. The nodes always are -- nodeCache hands the
	 * same ones back -- so the pool never empties, and a fresh link object per
	 * render took a fresh colour per render. Measured on the benchmark's 1500
	 * papers, the pool ran dry after about 130 moves of the confidence slider:
	 * every edge lost its tooltip, and anything new -- a paper just added, an
	 * outside reference just shown -- could not be hovered, clicked or dragged.
	 * The pool also held every link object ever made, so it leaked as it went.
	 *
	 * Reused, a link keeps its colour, and the pool grows only by edges it has
	 * never seen. Its fields are rewritten each time because what is drawn can
	 * change under one id pair -- a strategy switched off shortens `via` -- and
	 * being rewritten on the object force-graph already holds is what lets
	 * updateGraph() skip graphData for a change that is only drawn.
	 */
	function linkFor(e, via) {
		let key = e.from + SIG_SEP + e.to;
		let l = linkCache.get(key);
		// A payload with the same pair twice would otherwise hand force-graph one
		// object twice, which d3 would count as two edges of one link.
		if (!l || l._render === linkRender) {
			l = { source: e.from, target: e.to };
			if (!linkCache.has(key)) linkCache.set(key, l);
		}
		else {
			// d3 resolved the ends to node objects the last time this link was
			// drawn. One of those can have been replaced since -- a ghost that was
			// adopted, then came back -- and d3 keeps an end that is already an
			// object, so a stale one would tie this edge to a node nobody draws.
			// Handing back the id lets it look the node up again. Never the case
			// for a link force-graph is holding right now: replacing a node
			// changes the structure, and that path calls graphData.
			if (endStale(l.source, e.from)) l.source = e.from;
			if (endStale(l.target, e.to)) l.target = e.to;
		}
		l._render = linkRender;
		l.confidence = e.confidence;
		l.via = via;
		// Every strategy that found it, switched on or not: `via` above is what
		// the edge is drawn by, this is what its strategies' rows count.
		l.found = e.via;
		l.doi = e.doi;
		return l;
	}

	function endStale(end, id) {
		return typeof end === 'object' && end !== null && nodeCache.get(id) !== end;
	}

	/** Forget links whose edge is not in the payload any more. A link hidden
	 *  by a filter is kept -- showing it again must not cost another colour. */
	function pruneLinks() {
		if (linkCacheRaw === raw) return;
		linkCacheRaw = raw;
		let keep = new Set();
		for (let e of raw.edges) keep.add(e.from + SIG_SEP + e.to);
		for (let key of linkCache.keys()) if (!keep.has(key)) linkCache.delete(key);
	}

	/** The other thing the layout is built from. Rounded, because a radius that
	 *  differs in the fourth decimal moves nothing anyone can see. */
	function radiiSig(nodes) {
		let out = [];
		for (let node of nodes) out.push(nodeRadius(node).toFixed(2));
		return out.join(',');
	}

	/**
	 * Labels are drawn in 'after' mode, so force-graph still paints the node
	 * circle and still owns hit-testing -- except the circle of a paper cut
	 * into collection wedges, which drawSlices() fills itself. Dividing by globalScale keeps the text
	 * a constant size on screen at any zoom.
	 */
	const NODE_REL_SIZE = Scale.NODE_REL_SIZE;

	/**
	 * Node area. Two metrics, chosen in the panel, and both apply to outside
	 * references as well as held items.
	 *
	 *  cited here      in-degree: how many papers in THIS collection cite it.
	 *                  The default, and the reason the graph is directed at all.
	 *  global citations how often the whole literature cites it. Switches "look
	 *                  up names" on when picked, because that is where the
	 *                  counts come from. Area is proportional to the count up
	 *                  to the 95th percentile of what is on screen, then
	 *                  logarithmic above it, so one landmark paper cannot
	 *                  flatten the rest.
	 *
	 * The curve itself lives in nodeScale.js, which is pure and unit-tested --
	 * the first version of this drew a 4,000-citation paper the same size as a
	 * 100-citation one, and nothing but an eye caught it.
	 */
	function nodeVal(n) {
		if (sizeMode === 'global') return Scale.globalVal(n.citedByGlobal, globalRef);
		return 1 + n.inDeg * 2;
	}

	/** force-graph draws a node as a circle of sqrt(val) * nodeRelSize, in graph
	 *  coordinates. The label has to clear that, so it uses the same formula. */
	function nodeRadius(n) {
		return Math.sqrt(nodeVal(n)) * NODE_REL_SIZE;
	}

	/**
	 * An edge's colour: which strategy backs it, and how well attested it is.
	 *
	 * A publisher's own DOI link reads differently from an inferred title
	 * match, and that is the hue. A picked node's own edges give up the alpha
	 * that says how well attested they are and go to full strength -- what is
	 * being asked of them there is which lines touch this node, and the hue
	 * still answers the other question.
	 *
	 * This is the single most-called function in a frame: force-graph asks it
	 * once per link, every frame, and then GROUPS the links by the string it
	 * returns so that each distinct colour can be stroked as one path. So the
	 * cost is not only the scan and the string build -- it is also how many
	 * buckets come out, since each bucket is a beginPath and a stroke of its
	 * own. With the tint off there is one colour, one width, and the whole
	 * edge set is stroked in a single path.
	 */
	function linkColor(l) {
		if (PERF.memo && l._colorGen === colorGen) return l._color;
		l._colorGen = colorGen;
		return (l._color = linkTint(l));
	}

	function linkTint(l) {
		// The panel's switch draws the same flat edges the tint switch does.
		// Confidence goes with the hue: a gray whose alpha still followed it
		// left title-match lighter than the rest, which read as a colour that
		// had not come off. Arrows and curves are the tint switch's neighbours,
		// not its business, so they stay.
		if (!PERF.tint || !colorEdges) {
			// Pick and dim survive: they are not decoration, they are the
			// answer to a question the user just asked the graph.
			if (pickedLink(l)) return themeColors().accent;
			return dimmedLink(l) ? PERF_EDGE_DIM : PERF_EDGE;
		}
		return withAlpha(viaColor(bestVia(l.via)),
			(pickedLink(l)
				? HL_LINK_ALPHA
				: l.confidence >= ASSERTED ? 0.85 : 0.45)
			* (dimmedLink(l) ? DIM_LINK_FACTOR : 1));
	}

	/** The other half of the bucket key, and the other thing confidence says.
	 *  Cached alongside the colour and on the same generation: it is the same
	 *  question about the same link, asked once per frame by the same caller. */
	function linkWidth(l) {
		if (PERF.memo && l._widthGen === colorGen) return l._width;
		l._widthGen = colorGen;
		return (l._width = !PERF.tint || !colorEdges
			? (pickedLink(l) ? HL_LINK_WIDTH : 1)
			: (l.confidence >= ASSERTED ? 1.4 : 0.8)
				* (pickedLink(l) ? HL_LINK_WIDTH : 1));
	}

	// --- layout forces ----------------------------------------------------

	/**
	 * Pull every node toward the origin. force-graph's built-in centring force
	 * only translates the whole cloud so its centroid sits at 0,0 -- it exerts
	 * nothing on an individual node. A node with no edges therefore feels only
	 * charge repulsion, which is purely outward, and drifts away forever.
	 *
	 * The same spring on every node, linked or not. Against a 1/r repulsion a
	 * linear pull to one point settles into a disc of even density -- the
	 * Obsidian look, every paper about as far from its nearest neighbour as any
	 * other. It used to be a light pull on linked papers and a firm one on
	 * orphans, meant to park them in a ring at the rim; on a few hundred
	 * papers that ring sat so far out that fitting it to the window shrank the
	 * linked graph to a blob in the middle.
	 *
	 * Stiff, with CHARGE to match, because a weak pair never gets there: the
	 * layout cools before the forces have evened anything out. Spacing goes by
	 * their ratio -- about 47 graph units here -- and evenness by their size.
	 * Stiffer than this buys no more evenness and lets the links lose: papers
	 * stop sitting near the ones they cite, and the layout takes longer.
	 * Measured on 60 to 1000 papers; see CHARGE.
	 */
	const PULL = 2;

	/** d3's many-body strength, force-graph's -30 left as it was until 0.79.0.
	 *  Paired with PULL, which explains both. */
	const CHARGE = -1200;

	/**
	 * How long a link wants to be: the even spacing PULL and CHARGE settle at,
	 * clear of both circles, so a cited paper's edges are about as long as the
	 * gap between any two neighbours and a big node does not swallow its
	 * leaves. d3 caches it per link when the force initialises, so a change of
	 * radii has to hand it back -- see updateGraph().
	 */
	const LINK_GAP = 47;

	/**
	 * The layout before 0.79.0, kept in the panel's Layout menu: a light pull
	 * on linked papers, a firm one on orphans, force-graph's own charge and
	 * link length, grouped papers left to their anchor alone, and an anchor
	 * pull not scaled by PULL.
	 */
	const CLASSIC = { pull: 0.02, orphan: 0.15, charge: -30, distance: 30 };

	function classic() {
		return elLayout.value === 'classic';
	}

	function charge() {
		return classic() ? CLASSIC.charge : CHARGE;
	}

	function linkDistance(l) {
		if (classic()) return CLASSIC.distance;
		return LINK_GAP + nodeRadius(l.source) + nodeRadius(l.target);
	}

	/** The panel's multiplier over PULL. Read live rather than cached: unlike a
	 *  link strength, nothing downstream holds a copy of this. */
	function centerScale() {
		let v = Number(elCenterPull.value);
		return Number.isFinite(v) ? v : 1;
	}

	function centerPull() {
		let nodes = [];
		function force(alpha) {
			// The one place on the page where d3's live alpha is readable: it is
			// handed to every force on every tick, and force-graph re-exports no
			// getter for it. Noted before the early return below, because the
			// hold needs it whether or not this force has anything to do.
			lastAlpha = alpha;
			// Once per tick, not once per node: it cannot change mid-tick, and at
			// zero there is nothing for the loop to add.
			let scale = centerScale();
			if (!scale) return;
			// Grouped nodes too. Inside the disc this pull is what cancels the
			// outward push of everyone else's charge, so a node it skipped was
			// shoved out past its flag unless the anchor out-pulled the centre;
			// kept, the anchor alone says where the node goes.
			let old = classic();
			for (let n of nodes) {
				let k = PULL;
				if (old) {
					if (groupOf.has(n.id)) continue;
					k = n.deg ? CLASSIC.pull : CLASSIC.orphan;
				}
				k *= scale * alpha;
				n.vx -= n.x * k;
				n.vy -= n.y * k;
			}
		}
		force.initialize = ns => {
			nodes = ns;
		};
		return force;
	}

	/**
	 * How far a node may travel in one tick of the even layout, per square root
	 * of the node count. The disc's radius grows with that same root (about 26
	 * units of it), so a graph of any size crosses itself in the same twenty-odd
	 * ticks and a big one is not left half unfolded.
	 *
	 * CHARGE is a 1/r force: two papers a few units apart -- a new one lands
	 * wherever d3 first puts it, on top of others -- threw each other hundreds
	 * of units in one tick, and the whole graph after them. A limit takes the
	 * throw out and leaves where the layout settles alone, since nothing near
	 * rest moves this fast.
	 */
	const MAX_STEP = 1.2;

	function speedLimit() {
		let nodes = [];
		function force() {
			if (classic()) return;
			// d3 damps a velocity before it adds it to the position.
			let max = MAX_STEP * Math.sqrt(nodes.length) / (1 - layoutDecay());
			for (let n of nodes) {
				let v = Math.hypot(n.vx, n.vy);
				if (v <= max) continue;
				n.vx *= max / v;
				n.vy *= max / v;
			}
		}
		force.initialize = ns => {
			nodes = ns;
		};
		return force;
	}

	/**
	 * Pull every grouped node to the point its group was planted at.
	 *
	 * Measured in PULLs, so the slider keeps its meaning against the stiff
	 * forces the even layout runs on: at 1 an anchor holds its papers as hard
	 * as the centre holds everything else. Firm by default, because this is
	 * not a tendency but an instruction: the user said these papers belong
	 * here. It still competes with the links, which is the whole interest of it
	 * -- a group that drags a paper away from its citations stretches the edges
	 * between them, and how far they stretch is the picture being asked for. A
	 * firm setting states where these papers go; a slack one asks how far they
	 * are willing to travel and lets their citations answer.
	 *
	 * One strength for every anchor, set in the panel beside the other two
	 * layout sliders. It was each anchor's own once, kept on its card -- which
	 * sounded like the finer control and read as the coarser one: "how hard
	 * does a group pull" is a question about how you want to look at the graph,
	 * and a graph with four flags had four answers to it, none of them where
	 * the edge pull and the centre pull were.
	 *
	 * Pinned nodes are unaffected, since d3 stops integrating a node with fixed
	 * coordinates at all. That is the right precedence: a pin is a position the
	 * user placed by hand, and a mask should not overrule it.
	 */
	const GROUP_PULL = 0.4;

	/** The panel's strength for every anchor. Read from the slider rather than
	 *  cached, exactly as the centre pull is -- but where that force re-reads it
	 *  per tick, this one is read by assignGroups(), which is what recomputes
	 *  the targets when it changes. */
	function groupScale() {
		let v = Number(elGroupPull.value);
		return Number.isFinite(v) ? v : GROUP_PULL;
	}

	/**
	 * The ceiling on the pull one node can feel from every anchor holding it.
	 *
	 * In slider units, so a node feels at most PULL -- no more than the centre
	 * pull every other node is settling under. A spring on its own, at the
	 * classic layout's velocity decay of 0.3, diverges past about 4.9 per tick
	 * instead of ringing down onto the flag; this keeps well short of that.
	 * Capped on the sum rather than on the slider, because it is the sum a node
	 * caught by several anchors feels.
	 */
	const GROUP_PULL_MAX = 1;

	function groupPull() {
		let nodes = [];
		function force(alpha) {
			if (!groupOf.size) return;
			let m = (classic() ? 1 : PULL) * alpha;
			for (let n of nodes) {
				let at = groupOf.get(n.id);
				if (!at) continue;
				n.vx += (at.x - n.x) * at.k * m;
				n.vy += (at.y - n.y) * at.k * m;
			}
		}
		force.initialize = ns => {
			nodes = ns;
		};
		return force;
	}

	/**
	 * How much harder a pinned node's own citation links pull.
	 *
	 * A pin holds the one node it is on: the paper stops moving and everything
	 * else carries on around it. That is the honest minimum, and it is what
	 * this slider at 0 still means -- but it leaves the gesture weaker than it
	 * looks. Drag a landmark paper to the edge, pin it, and the papers that
	 * cite it stay wherever the rest of the layout had already put them, since
	 * their links to it pull no harder than any other.
	 *
	 * So the pin's reach is expressed as edge attraction, not as a pull of its
	 * own: the links that touch a pinned node are strengthened, and since the
	 * node at one end cannot move, the papers at the other come to it. Nothing
	 * that is not cited by or citing the pin is touched at all -- which is the
	 * whole point, and is what makes it a way of saying "gather this paper's
	 * literature here" rather than "collect the graph at this spot".
	 *
	 * This lives in linkStrength() rather than in a force of its own, and it
	 * replaced one that was a force of its own -- an attraction towards the
	 * nearest pin. That gathered every node in the graph onto the pins whether
	 * it had anything to do with them or not, and then the hard-sphere collision
	 * had to resolve the pile it made, which threw the graph apart. Edge
	 * attraction has no such failure mode: it asks more of a spring that was
	 * already there.
	 */
	function pinScale() {
		let v = Number(elPinPull.value);
		return Number.isFinite(v) ? v : 0;
	}

	/** What the slider buys at the top of its travel: a link touching a pin
	 *  pulls five times as hard as the same link would elsewhere. */
	const PIN_BOOST = 4;

	/**
	 * Pinned as the user means it, which is what both the price of a link and
	 * the badge on a node go by.
	 *
	 * isPinned() answers "is this node fixed", and force-graph fixes a node as
	 * soon as a press lands on it -- d3's drag start, well before the 5px after
	 * which it reports a drag -- so from the moment the button goes down, fx/fy
	 * can no longer tell a pin from a carry. It does not matter
	 * to the entry in the menu, which is only ever built after a drag has
	 * ended, but it matters to these two: it would flash a pin on every node
	 * anyone drags, and a re-render landing mid-drag would bake a boost into
	 * that node's links that nothing afterwards takes back off.
	 *
	 * What tells them apart is the press the drag began from, since that is the
	 * last moment fx/fy still meant what they say. It has to be the press and
	 * not dragNode: between the two, a node merely pressed on wore a pin badge
	 * until it had been moved far enough to count as dragged. A node already pinned then
	 * stays pinned all the way through -- dragging a pinned node MOVES its pin,
	 * so the badge has to ride along and the links have to stay priced up.
	 */
	function pinnedByUser(n) {
		let carried = n === dragNode || n === pressNode;
		return (!carried || n === pressPinned) && isPinned(n);
	}

	/**
	 * Hard-sphere collision, sized per node. Charge repulsion falls off with
	 * distance and is balanced against link attraction, so it happily lets two
	 * circles overlap -- and ours differ in radius several-fold, because a
	 * much-cited paper is drawn much bigger. This is the same resolution rule
	 * d3's forceCollide uses: if two circles interpenetrate at their projected
	 * next position, push them apart along the line of centres and split the
	 * correction by area, so the big node barely moves and the small one gives
	 * way. Run at full strength over two passes -- overlap is a hard constraint
	 * here, not a preference.
	 *
	 * Candidate pairs come from a uniform grid sized for the ordinary node, so
	 * two of those can only touch from neighbouring cells and the 3x3 around
	 * each is the whole search. The few nodes too big for that are kept out of
	 * the grid and search it themselves, over every cell their own reach
	 * covers, and test each other directly.
	 *
	 * It used to be one grid sized for the BIGGEST node, which is correct and,
	 * with one landmark paper on screen, quadratic. Sized by local citations a
	 * radius has no ceiling -- a paper cited by 400 here is drawn 28 times the
	 * area of one cited by none -- and a cell that wide holds a whole
	 * neighbourhood of ordinary papers, every one tested against every other:
	 * on the benchmark's 1500 papers, one such hub took a tick from 4.8ms to
	 * 69ms. The search is the same set of pairs either way, and each is still
	 * resolved once.
	 *
	 * The grid is kept from tick to tick and keyed by a number, not rebuilt
	 * as a Map of "x,y" strings. That string was built once per node and nine
	 * more times per node for the lookups, twice a tick -- thirty-odd thousand
	 * strings a tick at 1500 nodes, handed straight to the collector. Buckets
	 * carry the pass that filled them, so a stale one reads as empty and
	 * nothing is cleared between passes: the trick labelLayout.js's Pass plays,
	 * for the same reason.
	 */
	const COLLIDE_PAD = 3; // graph units of clear space left between circles
	const COLLIDE_PASSES = 2;
	// Which node the grid's cell is sized for, as a quantile of the radii. The
	// tenth of the graph above it searches more cells, and pays for it with a
	// cell small enough to hold a handful of everyone else.
	const COLLIDE_GRID_QUANTILE = 0.9;

	// A cell's key: its column and row, each offset to be non-negative, packed
	// into one integer well inside 2^53. Two cells over a million apart would
	// share a key -- which is harmless, since a bucket is only a list of pairs
	// to TEST, and the distance check turns a far one away.
	const CELL_OFF = 1 << 20;
	const CELL_SPAN = 1 << 21;

	// Depth, in graph units, past which an overlap still counts as work to do.
	// Under a pixel at any zoom a paper is read at, and well inside COLLIDE_PAD:
	// two circles this close still have clear space between them.
	const COLLIDE_SLOP = 0.5;

	/** Whether the last tick of the collision force pushed any pair apart by
	 *  more than COLLIDE_SLOP. Read by holdForCollide(). */
	let collideBusy = false;

	function cellKey(gx, gy) {
		return (gx + CELL_OFF) * CELL_SPAN + (gy + CELL_OFF);
	}

	function collide() {
		let nodes = [];
		let radii = [];
		let small = [];        // indices of the nodes the grid holds
		let big = [];          // indices of the nodes too large for a cell
		let rGrid = 0;         // the largest radius the grid holds
		let rMax = 0;          // the largest radius there is
		let sweepX = null;     // projected x of each big node, for the sweep
		let cell = 1;
		let grid = new Map();  // cell key -> { gen, items }
		let gen = 0;           // which pass the live buckets were filled in

		/** Push one pair apart if their circles meet, by area: the heavier
		 *  circle stays put. Symmetric, so which end is `i` does not matter. */
		function resolve(i, j) {
			let a = nodes[i];
			let b = nodes[j];
			let ri = radii[i];
			let rj = radii[j];
			let r = ri + rj + COLLIDE_PAD;
			let dx = (b.x + b.vx) - (a.x + a.vx);
			let dy = (b.y + b.vy) - (a.y + a.vy);
			let l2 = dx * dx + dy * dy;
			if (l2 >= r * r) return;
			// Exactly coincident: no line of centres to push along, so pick an
			// arbitrary one.
			if (l2 < 1e-12) {
				dx = (Math.random() - 0.5) * 1e-4;
				dy = (Math.random() - 0.5) * 1e-4;
				l2 = dx * dx + dy * dy;
			}
			let l = Math.sqrt(l2);
			// Not when neither can give way. Two pins set inside each other's
			// pad overlap for as long as they are pinned -- the simulation puts
			// a fixed node back where it is fixed every tick -- so this pair
			// reported work to do on every one of them, and the layout it holds
			// awake for collisions never came to rest: a fan that would not
			// stop over a graph in which nothing moved.
			if (r - l > COLLIDE_SLOP && !(a.fx != null && a.fy != null && b.fx != null && b.fy != null)) {
				collideBusy = true;
			}
			let push = (r - l) / l;
			dx *= push;
			dy *= push;
			// Share of the correction taken by b, weighted by a's area.
			let wb = (ri * ri) / (ri * ri + rj * rj);
			b.vx += dx * wb;
			b.vy += dy * wb;
			a.vx -= dx * (1 - wb);
			a.vy -= dy * (1 - wb);
		}

		/** Every pair between node i and the grid within `reach` cells of it.
		 *  `after` skips the grid's nodes at or below i, so a pair the grid
		 *  holds both ends of is resolved once, from its lower index. */
		function search(i, reach, after) {
			let a = nodes[i];
			let cx = Math.floor((a.x + a.vx) / cell);
			let cy = Math.floor((a.y + a.vy) / cell);
			for (let gx = cx - reach; gx <= cx + reach; gx++) {
				for (let gy = cy - reach; gy <= cy + reach; gy++) {
					let b = grid.get(cellKey(gx, gy));
					if (!b || b.gen !== gen) continue;
					let bucket = b.items;
					for (let k = 0; k < bucket.length; k++) {
						let j = bucket[k];
						if (after && j <= i) continue;
						resolve(i, j);
					}
				}
			}
		}

		function force() {
			collideBusy = false;
			if (nodes.length < 2) return;
			// Cells the layout has moved out of would otherwise pile up for the
			// life of the tab. Cheap to drop, and rare: a settled graph keeps to
			// the cells it already has.
			if (grid.size > 4 * nodes.length) grid = new Map();
			for (let pass = 0; pass < COLLIDE_PASSES; pass++) {
				gen++;
				for (let s = 0; s < small.length; s++) {
					let i = small[s];
					let n = nodes[i];
					let key = cellKey(Math.floor((n.x + n.vx) / cell), Math.floor((n.y + n.vy) / cell));
					let b = grid.get(key);
					if (!b) grid.set(key, { gen, items: [i] });
					else if (b.gen !== gen) {
						b.gen = gen;
						b.items.length = 0;
						b.items.push(i);
					}
					else b.items.push(i);
				}
				// A big node reaches its own radius past the cell, and the grid
				// holds none of the others -- so it searches out as far as that
				// takes. Before the grid's own pairs rather than after: a big
				// node shoves the small ones it meets into their neighbours, and
				// resolved last that left fresh overlaps behind every tick -- the
				// layout read as still busy and ran a second longer before it
				// stopped. See holdForCollide().
				for (let p = 0; p < big.length; p++) {
					let i = big[p];
					search(i, Math.ceil((radii[i] + rGrid + COLLIDE_PAD) / cell), false);
				}
				// And meets the other big nodes in a sweep along x: sorted by
				// where they are headed, a pair further apart in x than the two
				// biggest radii allow ends the scan. Not every pair against every
				// other -- a tenth of a large graph is still a large number.
				if (big.length > 1) {
					for (let p = 0; p < big.length; p++) {
						let i = big[p];
						sweepX[i] = nodes[i].x + nodes[i].vx;
					}
					big.sort((p, q) => sweepX[p] - sweepX[q]);
					for (let p = 0; p < big.length; p++) {
						let i = big[p];
						let limit = sweepX[i] + radii[i] + rMax + COLLIDE_PAD;
						for (let q = p + 1; q < big.length && sweepX[big[q]] < limit; q++) resolve(i, big[q]);
					}
				}
				// Two grid nodes touch at under 2 * rGrid + COLLIDE_PAD, which is
				// one cell: the 3x3 around either one holds the other.
				for (let s = 0; s < small.length; s++) search(small[s], 1, true);
			}
		}

		force.initialize = ns => {
			nodes = ns;
			collideBusy = false;
			radii = nodes.map(nodeRadius);
			let sorted = radii.slice().sort((a, b) => a - b);
			rGrid = sorted.length ? sorted[Math.floor(COLLIDE_GRID_QUANTILE * (sorted.length - 1))] : 0;
			rMax = sorted.length ? sorted[sorted.length - 1] : 0;
			small = [];
			big = [];
			for (let i = 0; i < radii.length; i++) (radii[i] > rGrid ? big : small).push(i);
			sweepX = new Float64Array(nodes.length);
			cell = 2 * rGrid + COLLIDE_PAD;
		};
		return force;
	}

	/**
	 * Edge attraction, as a multiplier over d3's own per-link strength.
	 *
	 * d3 gives a link 1 / min(deg a, deg b), so a hub is not torn apart by the
	 * many edges hanging off it. That default is tuned for sparse graphs: a
	 * densely cited collection packs into tight balls, because every edge pulls
	 * at full strength while charge repulsion falls off with distance. Scaling
	 * the whole set trades cohesion for room -- at 0 the links hold nothing and
	 * the layout is left to repulsion and the centre pull, which is what an
	 * over-packed graph needs before it can be read.
	 *
	 * Degrees are counted from the link array d3 hands in, not from n.deg:
	 * n.deg describes the item, and would misprice a node whose edges the
	 * filters have mostly taken away.
	 */
	let pullLinks = null;         // link array the degrees below were counted from
	let pullDeg = new Map();      // node object -> its degree within that array

	function linkStrength(link, i, links) {
		if (links !== pullLinks) {
			pullLinks = links;
			pullDeg = new Map();
			for (let l of links) {
				pullDeg.set(l.source, (pullDeg.get(l.source) || 0) + 1);
				pullDeg.set(l.target, (pullDeg.get(l.target) || 0) + 1);
			}
		}
		let deg = Math.min(pullDeg.get(link.source) || 1, pullDeg.get(link.target) || 1);
		let s = Number(elLinkPull.value) / deg;
		let pin = pinScale();
		if (!pin) return s;
		// Sound even mid-settle: a settle skips any node that already carries
		// fx/fy, so a pinned one is never in `frozen` and never reads as merely
		// held still.
		if (!pinnedByUser(link.source) && !pinnedByUser(link.target)) return s;
		// d3 solves a link as a position correction scaled by its strength, so
		// past 1 the correction overshoots what it was meant to fix and the pair
		// rings instead of settling. The boost is capped there -- and never
		// below what the link would have pulled at anyway, since a link already
		// past the cap is one the edge pull has taken there on purpose.
		return Math.max(s, Math.min(1, s * (1 + PIN_BOOST * pin)));
	}

	/**
	 * Reinstalling the function is what makes a new value take: d3 evaluates
	 * link strengths once, when the force is initialised, and caches them. Both
	 * sliders that price a link go through here, and so does pinning, which
	 * changes which links are the pinned ones.
	 */
	function reinstallLinkStrength() {
		if (!fg) return;
		let link = fg.d3Force('link');
		if (link) link.strength(linkStrength);
	}

	function applyLinkPull() {
		elPullValue.textContent = Number(elLinkPull.value).toFixed(2);
		if (!fg) return;
		reinstallLinkStrength();
		reheat();
	}

	/**
	 * The centre pull needs no such reinstalling -- the force reads the slider
	 * on every tick. All a change needs is for the layout to be moving when it
	 * does, which a cooled graph is not.
	 */
	function applyCenterPull() {
		elCenterValue.textContent = centerScale().toFixed(2);
		if (!fg) return;
		// How stiff the layout is, and so how much damping it needs.
		undamp();
		reheat();
	}

	/** The pulls read the menu every tick; charge and link length are cached
	 *  by d3, so those are handed over again. */
	function applyLayout() {
		if (!fg) return;
		fg.d3Force('charge').strength(charge());
		fg.d3Force('link').distance(linkDistance);
		undamp();
		reheat();
	}

	/**
	 * Not a force, so no reheat: nothing about where the nodes are going has
	 * changed, only how long they get to go there. A running layout meets the
	 * new floor on its next tick, and a stopped one on the next thing that
	 * moves it -- restarting it here would spend a layout's worth of motion on
	 * a question about when motion ends.
	 */
	function applySettle() {
		let a = stopAlpha();
		elSettleValue.textContent = a ? String(Number(a.toPrecision(2))) : word('settle-never', 'never');
		if (!fg) return;
		// A hold has already lifted the clock, and saying when to stop is not
		// this slider's to answer while the layout is being kept going.
		if (!holdLevel()) fg.cooldownTime(a ? COOLDOWN_MS : Infinity);
		holdForCollide();
	}

	/**
	 * Read live, off the element, by the drag that is happening now -- so a
	 * slider moved mid-drag is answered on the next drag event, and one moved
	 * between drags needs nothing pushed anywhere. Like the centre pull, and for
	 * the same reason: nothing downstream holds a copy of it.
	 */
	function applyDragAlpha() {
		elDragAlphaValue.textContent = dragEnergy().toFixed(2);
	}

	/** Give the layout its own velocity decay back. Idempotent, and called from
	 *  both ways a drag can end -- a damping left on would hold the graph still
	 *  for every gesture after it. */
	function undamp() {
		if (fg) fg.d3VelocityDecay(layoutDecay());
	}

	/** The pin pull prices links, so it takes the same route the edge pull
	 *  does rather than the centre pull's live read. */
	function applyPinPull() {
		elPinPullValue.textContent = pinScale().toFixed(2);
		if (!fg) return;
		reinstallLinkStrength();
		reheat();
	}

	/**
	 * The group pull is the one that needs more than a reheat. Its force reads
	 * a target per node, computed when the anchors or the graph change rather
	 * than per tick -- so the strength has to be pushed through that, which is
	 * what groupsChanged() does, reheat included.
	 *
	 * Committed as the slider is dragged, the way an anchor's masks are
	 * committed as they are picked: what a group should pull at is something
	 * you find by watching the graph answer, and a value that only took effect
	 * on release would make that a guessing game.
	 */
	function applyGroupPull() {
		elGroupPullValue.textContent = groupScale().toFixed(2);
		groupsChanged();
		// An open card says what its anchor is doing, and at zero that is no
		// longer pulling -- so the slider has to retitle it.
		syncGroupNote();
	}

	/**
	 * Label sizing. The name is painted ON the node, not under it, so a circle
	 * and its name read as one object: with captions hanging below, a dense
	 * graph becomes a field of text whose ownership you have to guess.
	 *
	 * The size follows the node's radius on screen, so a much-cited paper says
	 * its name loudly -- clamped at both ends, because below the floor a label
	 * is not worth drawing and above the ceiling one landmark shouts over the
	 * whole graph. A label wider than its own circle is then shrunk to fit, but
	 * never below the floor; past that it simply overhangs, which is what the
	 * halo is for.
	 *
	 * The curve itself lives in labelLayout.js, because the frame's placement
	 * pass has to compute exactly the same numbers this does -- a box reserved
	 * at one size and painted at another is a box that means nothing.
	 */
	const LABEL_MIN_PX = 13;
	const LABEL_MAX_PX = 28;
	const LABEL_PER_RADIUS = 0.85; // screen px of type per px of node radius
	const LABEL_FIT = 1.9;         // how far past its diameter a label may run
	const LABEL_SIZING = {
		min: LABEL_MIN_PX, max: LABEL_MAX_PX,
		perRadius: LABEL_PER_RADIUS, fit: LABEL_FIT,
	};

	/**
	 * Screen px of label width per px of type, measured once per name.
	 *
	 * Canvas advance widths are linear in font size for a fixed family, so one
	 * measurement at a reference size answers every size that name is ever
	 * drawn at. This is the whole reason the placement pass is affordable: a
	 * measureText per node per frame is the only expensive thing in it, and the
	 * cache turns that into a string compare and a multiply.
	 *
	 * Keyed on the label text rather than invalidated by hand -- render()
	 * rewrites n.label whenever a looked-up name lands, and a cache that had to
	 * be told about that is a cache that will one day not be.
	 */
	const LABEL_REF_PX = 100;

	function labelWidthPer(node, ctx) {
		if (node._labelMeasured !== node.label) {
			ctx.font = LABEL_REF_PX + 'px sans-serif';
			node._labelPer = ctx.measureText(node.label).width / LABEL_REF_PX;
			node._labelMeasured = node.label;
		}
		return node._labelPer;
	}

	/** Type size and width for one node's name, both in screen px. Shared by
	 *  the placement pass and the draw, which must agree exactly. */
	const _labelSize = { px: 0, w: 0 };

	function labelMetrics(node, ctx, globalScale) {
		let r = nodeRadius(node) * globalScale;
		return LabelLayout.size(r, labelWidthPer(node, ctx), LABEL_SIZING, _labelSize);
	}

	// --- which names fit --------------------------------------------------

	/**
	 * A big graph drawn one label at a time is a field of overlapping text: at
	 * the zoom where you want to read the names, no name is readable. So the
	 * frame decides for the whole picture at once -- see labelLayout.js for the
	 * rule, which is greedy occlusion in a fixed order of importance.
	 *
	 * The ranking is how often a paper is cited BY THIS COLLECTION, and only
	 * then how big it is drawn. Local citations rather than the node's size,
	 * because size answers whatever the panel is currently sizing by -- and
	 * with that set to global citations, ranking by size would hand the names
	 * to whatever the literature at large cites most, over the papers this
	 * library is actually built around. In the default mode the two agree, so
	 * this changes nothing there; it is the global mode it exists for.
	 *
	 * What is fixed about that order is the point. It is a property of the node,
	 * never of where the node happens to be sitting, so the visible names drop
	 * out from the bottom of the ranking upward as you pull back rather than
	 * churning -- and the paper you are most likely to be looking for keeps its
	 * name the longest.
	 *
	 * Above that ranking sit the names the user has asked for by hand: the node
	 * under the pointer, the pick, the pins. Those are not ranked at all, they
	 * are placed first and unconditionally. Hiding the name of the thing
	 * someone just clicked to answer a question about crowding is the one
	 * outcome this whole feature must not produce.
	 */
	/**
	 * What a name reserves is the name, and nothing else.
	 *
	 * It reserved the node's circle too, on the reasoning that a name lying
	 * across a neighbour hides the colour the legend explains. That hid far too
	 * much: a big circle is drawn twenty-odd pixels across at any zoom, so one
	 * well-cited paper silently suppressed every name near it -- names were
	 * disappearing over proximity rather than over collision, which is not what
	 * the crowding problem was. Names now yield to names alone; a name over a
	 * circle is legible, and drawing every name above every circle is what
	 * makes it so. See drawLabels().
	 *
	 * The box is the glyphs rather than the em: a font's em box carries
	 * ascender and descender room that a citekey never fills, and reserving it
	 * kept two names apart that had a clear gap between them.
	 */
	const LABEL_PAD = 3;        // screen px of air between two names
	const LABEL_INK = 0.72;     // glyph height as a fraction of the type size
	const LABEL_STICKY = 0.85;  // a shown label's box while the layout moves; see labelSlack()
	const LABEL_FADE_MS = 140;  // in and out, so a verdict flip is not a blink

	/**
	 * Whether the engine is ticking: true from its first tick to its stop.
	 *
	 * force-graph does not say, so the two hooks it does have keep this -- see
	 * engineTicked() and engineStopped(). It is what the name pass asks before
	 * it cuts a shown name any slack.
	 */
	let engineLive = false;

	/**
	 * How much of its box a name already on screen is tested at.
	 *
	 * LABEL_STICKY while the layout is moving: nodes jitter by a pixel a frame
	 * as it settles, a name on the edge of another's box would win and lose its
	 * place on alternate frames, and a strobing name is worse than none. So a
	 * shown name has to be clearly overlapped to go, not merely brushed.
	 *
	 * And the whole box once the layout has stopped. The slack was applied
	 * there too, and at rest nothing jitters -- so all it did was keep whatever
	 * pairs had drifted into each other on the way: a graph that came to rest
	 * with names lying 15% across their neighbours, for good, since a stopped
	 * graph is not judged again until something moves. The frame the engine
	 * stops on is judged with the slack, so engineStopped() asks for one more,
	 * and that one is strict.
	 */
	function labelSlack() {
		return engineLive ? LABEL_STICKY : 1;
	}

	let labelOrder = [];        // drawnNodes, ranked; see rankLabels()
	let labelRankedFrom = null; // the node array labelOrder was built from
	let labelDraw = [];         // this frame's winners, for drawLabels()
	let labelPass = LabelLayout.pass();
	let labelFading = false;    // any node mid-fade, so the canvas stays dirty
	let labelClock = 0;         // timestamp the current frame's fade steps from
	// Read off the page once a frame by reserveLabels(), for placeLabel() to use
	// per node. Both are DOM reads, and per node they were three thousand a
	// frame at 1500 papers -- each a call into layout, and the first of them a
	// reflow whenever anything earlier in the frame had touched the page.
	let labelViewW = 0;
	let labelViewH = 0;
	let labelHideGhosts = false;
	// And labelSlack(), asked once a frame for the same reason.
	let labelSticky = 1;

	/**
	 * Rank the nodes once, not once per frame. Called from updateGraph, which
	 * already knows when the node set or the radii moved -- and those are the
	 * only two things this order reads.
	 */
	function rankLabels(nodes) {
		labelRankedFrom = nodes;
		labelOrder = LabelLayout.order(nodes, n => [n.inDeg || 0, nodeRadius(n)]);
	}

	/** The names placed before any ranking is consulted. Small and volatile, so
	 *  it is gathered per frame rather than folded into the sort. */
	function labelForced(n) {
		return n === hoverNode || isPicked(n) || pinnedByUser(n);
	}

	/**
	 * The top-left of the viewport, in screen pixels of graph.
	 *
	 * With it a node's position becomes its position on the canvas with a
	 * multiply and a subtract, rather than a call per node into force-graph's
	 * own converter. Filled into a scratch object for the reason the label
	 * metrics are: every pass that works in screen pixels asks for it, every
	 * frame, and none of them keeps it.
	 */
	const _origin = { ox: 0, oy: 0 };

	function screenOrigin(globalScale) {
		let tl = fg.screen2GraphCoords(0, 0);
		_origin.ox = tl.x * globalScale;
		_origin.oy = tl.y * globalScale;
		return _origin;
	}

	/**
	 * Take the graph's own transform off the canvas. The caller restores.
	 *
	 * Text is the whole reason. Everything about a name is decided in screen
	 * pixels -- the size it is clamped to, the width measured once per name,
	 * the box the placement pass reserves -- and painting it inside the graph's
	 * transform meant handing the canvas every one of those divided by the
	 * zoom. A font size is not a number the canvas carries faithfully at that
	 * scale: Gecko keeps one as a whole count of app units, a sixtieth of a
	 * pixel, so a 28px name zoomed far enough in is first rounded to the wrong
	 * size and then, past a threshold, to nothing at all. Circles and edges are
	 * paths and never notice, which is what made this look like the name pass
	 * hiding things: the names go out together, at a zoom that has nothing to
	 * do with crowding, and no amount of hovering brings one back.
	 *
	 * So text is painted in the space it was measured in. The matrix at this
	 * point is the device-pixel scale with the zoom laid over it -- take the
	 * zoom back out and what is left is CSS pixels, which is the space the
	 * placement pass already put every box in.
	 */
	function enterScreenSpace(ctx, globalScale) {
		let dpr = window.devicePixelRatio || 1;
		// Read back off the matrix where the canvas will say, rather than
		// asking the window a second time: it is force-graph that put that
		// scale there, and what it actually used cannot disagree with itself.
		if (ctx.getTransform && globalScale > 0) {
			let m = ctx.getTransform();
			if (m && m.a) dpr = m.a / globalScale;
		}
		ctx.save();
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
	}

	/**
	 * The frame's placement pass, run before force-graph paints anything.
	 *
	 * Everything here is in SCREEN pixels: boxes from two different zoom levels
	 * are never compared, and screen space is the space the crowding actually
	 * happens in. drawLabel then reads the verdict off the node.
	 */
	function reserveLabels(ctx, globalScale) {
		if (!fg) return;
		// Before anything is drawn: force-graph's own arrow pass is handed a
		// length in graph units and has no zoom to divide it by, and with
		// PERF.batch off the page's pass never runs to catch one.
		arrowScale = globalScale;
		pickCarrier();
		// Names off: no pass, and nothing left over from the last one. The list
		// has to be emptied rather than merely skipped, or drawLabels would go
		// on painting whatever the frame before the switch decided.
		if (!PERF.labels) {
			labelDraw.length = 0;
			return;
		}
		let w = labelViewW = elGraph.clientWidth;
		let h = labelViewH = elGraph.clientHeight;
		labelHideGhosts = elHideGhostNames.checked;
		labelSticky = labelSlack();
		// Screen origin in graph coordinates, so a node's position can be put
		// into screen space with a multiply and an add rather than a call per
		// node into force-graph's own converter.
		let o = screenOrigin(globalScale);
		let ox = o.ox;
		let oy = o.oy;
		labelPass.begin(
			Math.max(24, 5 * LABEL_MIN_PX),
			LabelLayout.capacity(w, h, 2 * LABEL_MIN_PX, LABEL_MIN_PX + LABEL_PAD),
			0, 0);
		labelClock = now();
		labelFading = false;

		// The group flags first: they are furniture rather than data, they are
		// drawn over everything by drawGroups, and a name that goes under one is
		// a name that was never really shown. See FLAG_MAST and friends.
		for (let g of groups) {
			let x = g.x * globalScale - ox;
			let y = g.y * globalScale - oy;
			labelPass.claim(x - FLAG_DOT, y - FLAG_MAST - FLAG_LABEL_PX,
				x + FLAG_FLY + 4 + flagLabelWidth(g, ctx), y + FLAG_DOT);
		}

		// Two walks over the same ranking rather than a sort that folds the
		// forced names in: which nodes are forced changes on every hover, and
		// re-sorting a whole graph to move three names to the front would be
		// the one expensive thing in a pass built to avoid exactly that.
		for (let n of labelOrder) {
			if (labelForced(n)) placeLabel(n, ctx, globalScale, ox, oy, true);
		}
		labelDraw.length = 0;
		for (let n of labelOrder) {
			if (!labelForced(n)) placeLabel(n, ctx, globalScale, ox, oy, false);
			// Off screen there is no verdict, so there is nothing to ease toward
			// and nothing to paint -- see placeLabel(). The clock is still stamped,
			// for the reason fadeLabel() stamps it on every frame.
			if (n._labelOff) {
				n._labelAt = labelClock;
				continue;
			}
			fadeLabel(n);
			// Gathered here rather than walked for again at paint time: this
			// loop is over the whole graph, and the list it builds is the few
			// hundred names a viewport can hold.
			if (n._labelLit > 0) labelDraw.push(n);
		}
		// force-graph stops redrawing once the simulation has cooled, and a
		// fade started on the last frame of a settle would freeze halfway
		// through. Self-limiting: it asks for frames only while something is
		// actually moving, which is at most LABEL_FADE_MS of them.
		if (labelFading) repaint();
	}

	/**
	 * Offer one node's name the room it needs, and record whether it got it.
	 *
	 * The node's own circle is reserved along with the text. A label is painted
	 * ON its node, so a long name lies across whatever circles are behind it --
	 * and those circles are carrying the colour the legend explains. Letting a
	 * name cover them would trade one kind of legibility for another.
	 *
	 * A name shown last frame is tested at LABEL_STICKY of its width while the
	 * layout is moving, so it has to be clearly overlapped to lose its place
	 * rather than merely brushed. Without that hysteresis a label on a boundary
	 * strobes as the layout jitters, and a strobing label is worse than no
	 * label. At rest it is tested whole -- see labelSlack().
	 */
	function placeLabel(node, ctx, globalScale, ox, oy, force) {
		node._labelWant = 0;
		node._labelOff = false;
		if (!node.label) return;
		// Outside references, when the panel says to hide their names.
		// Here rather than by clearing n.label in render(): the label is what the
		// search box matches on and what its rows are headed with, and a ghost
		// nobody can find by name is a worse trade than a canvas with names on
		// it. Held items are never in question -- the citekey is the graph.
		//
		// It holds for a hovered or picked ghost too, which are otherwise forced.
		// A setting that says don't draw these names has to mean it, and a ghost
		// under the pointer is already answering with its tooltip.
		if (node.ghost && labelHideGhosts) return;
		// Dimmed nodes lose their label entirely rather than fading it -- see
		// drawLabel -- so they must not take up room either.
		if (dimmed(node)) return;
		let m = labelMetrics(node, ctx, globalScale);
		let x = node.x * globalScale - ox;
		let y = node.y * globalScale - oy;
		let box = m.w / 2 + LABEL_PAD;
		let boxY = m.px * LABEL_INK / 2 + LABEL_PAD;
		// Off screen: no verdict at all. Not "hidden" -- a node scrolled back
		// into view must not have to earn its name a second time by fading in.
		// Flagged rather than left at want 0, which is what it used to be: the
		// fade read that as "hide", so a pan faded every name it carried off the
		// edge and faded them all back in on the way home -- painting the
		// off-screen ones for the length of the fade, too.
		if (x + box < 0 || x - box > labelViewW || y + boxY < 0 || y - boxY > labelViewH) {
			node._labelOff = true;
			return;
		}
		if (force) {
			labelPass.claim(x - box, y - boxY, x + box, y + boxY);
			node._labelWant = 1;
			return;
		}
		// Once the viewport holds every name it could, the rest of the ranking
		// cannot change the answer -- and on a graph of tens of thousands it is
		// the rest of the ranking that costs. Below the cap this never fires:
		// the packing runs out of room long before the count does.
		if (labelPass.full()) return;
		let k = node._labelLit > 0 ? labelSticky : 1;
		if (labelPass.hits(x - box * k, y - boxY * k, x + box * k, y + boxY * k)) return;
		labelPass.claim(x - box, y - boxY, x + box, y + boxY);
		node._labelWant = 1;
	}

	/**
	 * Ease a node toward its verdict instead of switching.
	 *
	 * The pass is binary and the layout underneath it is still moving, so a
	 * label near a boundary can flip on a single frame. Faded over
	 * LABEL_FADE_MS that reads as the picture breathing; switched, it reads as
	 * a bug. It is also what makes the honest caveat of greedy placement
	 * bearable: a name CAN come back when whatever was blocking it drifts away,
	 * and arriving gently is the difference between that being motion and being
	 * a flash.
	 */
	function fadeLabel(node) {
		let want = node._labelWant || 0;
		// Switched rather than eased. The easing is what keeps a label near a
		// placement boundary from strobing, so this is a real loss -- it is
		// here because it is also the only thing in the frame that ASKS FOR
		// FRAMES: a fade in flight marks the canvas dirty every tick, so a
		// settled graph that would otherwise be drawing nothing keeps drawing.
		if (!PERF.fade) {
			node._labelLit = want;
			node._labelAt = labelClock;
			return;
		}
		let lit = node._labelLit;
		if (lit === undefined) lit = node._labelLit = want;
		// Stamped on every frame, settled or not. Stamping only while a fade is
		// running leaves the mark at whenever the last one ended, so the first
		// step of the next fade would be measured from seconds ago and land at
		// full strength -- a fade that exists but never runs.
		let last = node._labelAt || labelClock;
		node._labelAt = labelClock;
		if (lit === want) return;
		let step = Math.max(0, labelClock - last) / LABEL_FADE_MS;
		lit += want > lit ? step : -step;
		node._labelLit = Math.max(0, Math.min(1, lit));
		if (node._labelLit !== want) labelFading = true;
	}

	function now() {
		return (window.performance && window.performance.now)
			? window.performance.now() : Date.now();
	}

	// --- arrow heads ------------------------------------------------------

	/**
	 * Every edge in the frame, each drawn as a single outline: down one side of
	 * the line, out around the point of its head, back down the other.
	 *
	 * The reason is alpha. An edge is translucent -- that is how confidence is
	 * drawn -- so anything laid ON an edge shows what is under it and counts
	 * its alpha twice. force-graph strokes the line from centre to centre and
	 * then fills a head over the end of it, which is two coats on the same
	 * pixels: the line reads as running THROUGH the head, darker for the length
	 * of it, and its own edges stand out past the sides of a head that tapers
	 * where the line does not. Widening the head does not fix it. Flattening
	 * the head's colour does not fix it. Cutting the line out from under the
	 * head fixes it and takes the arrow with it. An outline has no under.
	 *
	 * It is also less work than what it replaces: force-graph stroked a path
	 * per colour-and-width and then filled a head per link, where this fills
	 * one path per colour with the heads already in it. Width stops being half
	 * of the bucket key and becomes geometry, so there are fewer buckets too.
	 *
	 * Drawn from the linkCanvasObject of one link, the carrier. In 'replace'
	 * mode force-graph strokes nothing itself and hands the page the whole link
	 * layer, which it still runs before the node pass. The carrier is the first
	 * link of the array being drawn, picked afresh every frame by
	 * pickCarrier().
	 *
	 * Translucent edges only. An opaque one has no alpha to count twice, and
	 * force-graph draws it faster than this does -- see handedBack().
	 *
	 * PERF.batch off hands every edge back to force-graph, for the benchmark:
	 * its own stroke, its own arrow pass, and the overlay that comes with them.
	 */
	/**
	 * How big a head is, in three numbers: a size in the graph, and a floor and
	 * a ceiling in screen pixels that it is held between.
	 *
	 * The size is the middle one. ARROW_GU is graph units, so between the two
	 * bounds a head belongs to the graph and zooms with it -- it grows as you
	 * go in, like the circles and the gaps do, which is the whole reason to
	 * zoom in on an arrow at all.
	 *
	 * The floor is what an edge does NOT do. force-graph strokes a line at a
	 * width in screen pixels, so a line holds its size however far you go out
	 * while anything in graph units shrinks away under it: a head that kept
	 * shrinking would sink into its own line and read as a bulge in it rather
	 * than a head on it. Eight pixels is where it stops, which is a head
	 * against a line of one to three.
	 *
	 * The ceiling is the other end of the same thought. A head in graph units
	 * has nothing to stop it, and zoomed right in on two papers it would be a
	 * wedge the size of the circle it points at. Twenty-eight pixels is where
	 * it stops growing, and the graph can carry on getting bigger around it.
	 *
	 * So: physical between roughly 130% and 470%, and pinned outside that.
	 */
	const ARROW_GU = 6;         // graph units, the size it is when nothing binds
	const ARROW_MIN_PX = 8;     // never smaller on screen than this
	const ARROW_MAX_PX = 28;    // never larger on screen than this
	const LINK_CURVE = 0.08;    // bow of an edge, as a fraction of its length

	/** A head's length in graph units at this zoom, which is the size above put
	 *  back into the units the geometry is worked out in. Once a frame for the
	 *  page's own pass; per link only for force-graph's, which is the
	 *  benchmark's. */
	function arrowLen(scale) {
		let px = ARROW_GU * scale;
		if (px < ARROW_MIN_PX) px = ARROW_MIN_PX;
		else if (px > ARROW_MAX_PX) px = ARROW_MAX_PX;
		return px / scale;
	}

	let edgeCarrier = null;     // the link whose canvas object draws the frame
	let arrowScale = 1;         // the zoom, for the pass that is not handed it

	const edgeRuns = new Map();  // colour -> the links wearing it, kept between frames
	let runCtx = null;           // what fillRun draws into, since forEach hands it nothing
	let runScale = 1;

	/**
	 * What the hit-test canvas draws for an edge: force-graph's own stroke in
	 * the edge's id colour, or -- with the tooltips off -- nothing at all.
	 *
	 * That canvas is how force-graph finds what the pointer is over, and it is
	 * a separate graph of its own: linkCanvasObject never reaches it, which is
	 * why the page's old attempt at this, a branch at the top of drawEdge(),
	 * never once ran. linkPointerAreaPaint is the one prop that does. Nothing in
	 * the page asks which edge is under the pointer except the tooltip, so with
	 * that off the edges are a stroke per link, redrawn every 800ms while the
	 * graph moves, for an answer nobody reads. A painter that paints nothing,
	 * in force-graph's default 'replace' mode, is how they are left out.
	 */
	function edgeHitArea() {
		return edgeTips ? null : noEdgeHit;
	}

	function noEdgeHit() {}

	function drawEdge(link, ctx, globalScale) {
		// One link does the frame, and the rest of the calls cost a comparison.
		if (link !== edgeCarrier) return;
		let links = fg.graphData().links;
		// Into runs of a colour. The arrays are kept and emptied rather than
		// built, so a frame allocates nothing but the odd push.
		edgeRuns.forEach(emptyRun);
		for (let i = 0; i < links.length; i++) {
			let l = links[i];
			let color = linkColor(l) || 'rgba(0,0,0,0.28)';
			// force-graph strokes this one itself, after this pass.
			if (opaqueColor(color)) continue;
			let run = edgeRuns.get(color);
			if (!run) edgeRuns.set(color, run = []);
			run.push(l);
		}
		runCtx = ctx;
		runScale = globalScale;
		edgeRuns.forEach(fillRun);
	}

	function emptyRun(run) {
		run.length = 0;
	}

	/** One path, one fill, every edge of a colour in it -- heads and all. */
	function fillRun(run, color) {
		if (!run.length) return;
		let ctx = runCtx;
		ctx.beginPath();
		for (let i = 0; i < run.length; i++) traceEdge(ctx, run[i], runScale);
		ctx.fillStyle = color;
		ctx.fill();
	}

	/**
	 * Whether force-graph draws this edge itself: whenever its colour is opaque.
	 *
	 * The outline above exists for alpha, and an opaque edge has none -- a head
	 * laid over its own line shows nothing under it. What the outline costs
	 * instead is the single fill: all edges of a colour are one path, and with
	 * the tint off (perf mode, or edges uncoloured) that is every edge in the
	 * graph in one path of a few thousand outlines. A software rasteriser
	 * fills that far slower than it strokes the same edges as lines -- at
	 * 1,500 papers a zoom frame took 54ms with the tint off against 31ms with
	 * it on, which made the mode that is meant to be cheaper the dearer one.
	 * force-graph's stroke and its own head pass, at the same width and the
	 * same head, drew the same frame in 15ms.
	 *
	 * Asked per link, per frame, by three callers, so it rides on linkColor's
	 * memo and a cache of the answer per colour string.
	 */
	function handedBack(l) {
		return opaqueColor(linkColor(l));
	}

	const opaqueSeen = new Map();   // colour string -> whether it is opaque

	function opaqueColor(c) {
		let o = opaqueSeen.get(c);
		if (o === undefined) {
			o = isOpaque(c);
			opaqueSeen.set(c, o);
		}
		return o;
	}

	/** Opaque by its own syntax. Anything it cannot read is taken as
	 *  translucent, which costs speed and never a doubled coat. */
	function isOpaque(c) {
		if (typeof c !== 'string') return false;
		c = c.trim().toLowerCase();
		if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/.test(c)) return true;
		if (/^#[0-9a-f]{8}$/.test(c)) return c.slice(7) === 'ff';
		if (/^#[0-9a-f]{4}$/.test(c)) return c.slice(4) === 'f';
		let m = /^(?:rgb|hsl)a?\(([^)]*)\)$/.exec(c);
		if (!m) return false;
		let parts = m[1].split(/[\s,/]+/).filter(Boolean);
		if (parts.length < 4) return true;
		let a = parts[3];
		return a.charAt(a.length - 1) === '%' ? parseFloat(a) >= 100 : parseFloat(a) >= 1;
	}

	/**
	 * One edge added to the open path: down one side of the line, out around
	 * the point of the head, back down the other side.
	 *
	 * The line's width is in the geometry here, not in a stroke, so it has to
	 * be put into graph units by hand -- force-graph divided linkWidth by the
	 * zoom for the same reason, and a width in screen pixels is what an edge
	 * has always been.
	 *
	 * The two sides are the piece of the curve between tail and base, offset by
	 * a normal to the chord it spans rather than by a true offset curve. A bow
	 * is LINK_CURVE of the edge's length and a line is a pixel or two wide, so
	 * the difference between the two is a good deal less than the pixel it
	 * would have to show up in.
	 */
	function traceEdge(ctx, l, scale) {
		let a = l.source;
		let b = l.target;
		if (!a || !b || !a.hasOwnProperty('x') || !b.hasOwnProperty('x')) return;
		// Radii exactly as force-graph works them out, including its floor of 1
		// for a node with no value -- not nodeRadius(), which has none.
		let ra = Math.sqrt(Math.max(0, nodeVal(a) || 1)) * NODE_REL_SIZE;
		let rb = Math.sqrt(Math.max(0, nodeVal(b) || 1)) * NODE_REL_SIZE;
		let cp = l.__controlPoints;
		let m = cp ? curveLength(a, cp, b) : Math.sqrt((b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y));
		if (!(m > 0)) return;
		// Two circles already touching leave nothing to draw: whatever this
		// would add is inside one of them, and they are painted over it.
		let gap = m - ra - rb;
		if (!(gap > 0)) return;
		let hw = linkWidth(l) / 2 / scale;
		// The head takes its length off the end of the line, and at most half
		// of what is on show. A head narrower than its own line would fold the
		// outline back through itself, so below that there is simply no head.
		let u = PERF.arrows ? arrowLen(scale) : 0;
		if (2 * u > gap) u = gap / 2;
		let half = u / 3.2;
		if (half <= hw) u = 0;
		// A hair inside the source's circle, so no seam shows where they meet.
		let t0 = Math.max(0, ra - 1 / scale) / m;
		let t1 = (m - rb - u) / m;
		curveAt(a, cp, b, t0, TAIL);
		curveAt(a, cp, b, t1, BASE);
		let dx = BASE.x - TAIL.x;
		let dy = BASE.y - TAIL.y;
		let d = Math.sqrt(dx * dx + dy * dy);
		if (!(d > 0)) return;
		let nx = -dy / d * hw;
		let ny = dx / d * hw;
		// The control point of the piece between tail and base, so a side bows
		// the way the edge does: de Casteljau, for the ordinary two-number bow.
		// The four-number loop force-graph draws between two coincident nodes
		// is left straight, which is all it is on screen anyway.
		let bow = !!cp && cp.length === 2;
		if (bow) {
			let s0 = 1 - t0;
			let s1 = 1 - t1;
			CTRL.x = s0 * s1 * a.x + (s0 * t1 + s1 * t0) * cp[0] + t0 * t1 * b.x;
			CTRL.y = s0 * s1 * a.y + (s0 * t1 + s1 * t0) * cp[1] + t0 * t1 * b.y;
		}
		ctx.moveTo(TAIL.x + nx, TAIL.y + ny);
		if (bow) ctx.quadraticCurveTo(CTRL.x + nx, CTRL.y + ny, BASE.x + nx, BASE.y + ny);
		else ctx.lineTo(BASE.x + nx, BASE.y + ny);
		if (u > 0) {
			curveAt(a, cp, b, (m - rb) / m, TIP);
			let hx = TIP.x - BASE.x;
			let hy = TIP.y - BASE.y;
			let hd = Math.sqrt(hx * hx + hy * hy);
			if (hd > 0) {
				let px = -hy / hd * half;
				let py = hx / hd * half;
				ctx.lineTo(BASE.x + px, BASE.y + py);
				ctx.lineTo(TIP.x, TIP.y);
				ctx.lineTo(BASE.x - px, BASE.y - py);
			}
		}
		ctx.lineTo(BASE.x - nx, BASE.y - ny);
		if (bow) ctx.quadraticCurveTo(CTRL.x - nx, CTRL.y - ny, TAIL.x - nx, TAIL.y - ny);
		else ctx.lineTo(TAIL.x - nx, TAIL.y - ny);
		ctx.closePath();
	}

	// Scratch points, written into rather than allocated: four per link per
	// frame would be the allocation this whole pass exists to avoid.
	const TAIL = { x: 0, y: 0 };
	const BASE = { x: 0, y: 0 };
	const TIP = { x: 0, y: 0 };
	const CTRL = { x: 0, y: 0 };

	/** A point on the edge from a to b at parameter t. The control points are
	 *  force-graph's own: none for a straight edge, two numbers for the
	 *  ordinary bow, four for the loop it draws between two coincident nodes. */
	function curveAt(a, cp, b, t, out) {
		if (!cp) {
			// force-graph's own straight-line point, down to its guard against
			// a parameter that is not a number.
			out.x = a.x + (b.x - a.x) * t || 0;
			out.y = a.y + (b.y - a.y) * t || 0;
			return;
		}
		let s = 1 - t;
		if (cp.length === 2) {
			out.x = s * s * a.x + 2 * s * t * cp[0] + t * t * b.x;
			out.y = s * s * a.y + 2 * s * t * cp[1] + t * t * b.y;
			return;
		}
		out.x = s * s * s * a.x + 3 * s * s * t * cp[0] + 3 * s * t * t * cp[2] + t * t * t * b.x;
		out.y = s * s * s * a.y + 3 * s * s * t * cp[1] + 3 * s * t * t * cp[3] + t * t * t * b.y;
	}

	/**
	 * Arc length of the edge. A quadratic Bezier's has a closed form, which is
	 * what makes this cheap -- force-graph integrated it numerically, per link
	 * per frame. The four-number loop is rare enough (two nodes at exactly one
	 * point) that a fixed polyline is plenty for it.
	 */
	function curveLength(a, cp, b) {
		if (cp.length === 2) {
			let ax = a.x - 2 * cp[0] + b.x;
			let ay = a.y - 2 * cp[1] + b.y;
			let bx = 2 * (cp[0] - a.x);
			let by = 2 * (cp[1] - a.y);
			let A = 4 * (ax * ax + ay * ay);
			let B = 4 * (ax * bx + ay * by);
			let C = bx * bx + by * by;
			// No bow to speak of: the curve is its chord.
			if (A < 1e-12) return Math.sqrt((b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y));
			let sabc = 2 * Math.sqrt(A + B + C);
			let a2 = Math.sqrt(A);
			let a32 = 2 * A * a2;
			let c2 = 2 * Math.sqrt(C);
			let ba = B / a2;
			return (a32 * sabc + a2 * B * (sabc - c2)
				+ (4 * C * A - B * B) * Math.log((2 * a2 + ba + sabc) / (ba + c2))) / (4 * a32);
		}
		let len = 0;
		let px = a.x;
		let py = a.y;
		for (let k = 1; k <= 32; k++) {
			curveAt(a, cp, b, k / 32, TIP);
			len += Math.sqrt((TIP.x - px) * (TIP.x - px) + (TIP.y - py) * (TIP.y - py));
			px = TIP.x;
			py = TIP.y;
		}
		return len;
	}

	/** The carrier is the first link of whatever array force-graph is drawing
	 *  this frame. Taken afresh each frame, because a render that keeps the old
	 *  links hands force-graph the same array, and one that replaces them does
	 *  not. */
	function pickCarrier() {
		let links = fg.graphData().links;
		// The first link force-graph will still hand the page: one it draws
		// itself never reaches drawEdge(), and a carrier that never arrives
		// leaves every translucent edge undrawn.
		edgeCarrier = null;
		for (let i = 0; i < links.length; i++) {
			if (!handedBack(links[i])) {
				edgeCarrier = links[i];
				return;
			}
		}
	}

	function drawNode(node, ctx, globalScale) {
		drawSlices(node, ctx);
		drawPick(node, ctx, globalScale);
		drawPin(node, ctx);
	}

	/**
	 * A paper in several collections, cut into one equal wedge per collection,
	 * clockwise from twelve o'clock in the order colorKeys() sorts them.
	 *
	 * Wedges rather than stripes: a wedge is the same share of the circle
	 * wherever it falls, where the middle one of three parallel bands covers
	 * more than the two either side of it and reads as the paper's main home.
	 *
	 * Such a node is drawn in 'replace' mode, so the circle is this function's
	 * to fill -- see nodeMode(). Butting every wedge against its neighbour
	 * leaves an antialiased seam of background along each cut, so an opaque
	 * node is filled whole in the first colour and the rest laid over it,
	 * which makes the seam the fill. A dimmed one cannot be: its colours are
	 * translucent, the first would show through every other wedge, and on a
	 * node faded that far a hairline seam is nothing anyone will see.
	 *
	 * Only on the visible canvas -- the hit-test one paints the whole circle in
	 * its id colour and never calls this.
	 */
	function nodeMode(node) {
		return nodeSlices(node) ? 'replace' : 'after';
	}

	function drawSlices(node, ctx) {
		let slices = nodeSlices(node);
		if (!slices) return;
		// The radius exactly as force-graph works it out for a circle of its own.
		let r = Math.sqrt(Math.max(0, nodeVal(node) || 1)) * NODE_REL_SIZE;
		let step = 2 * Math.PI / slices.length;
		let first = 0;
		if (!dimmed(node)) {
			ctx.beginPath();
			ctx.arc(node.x, node.y, r, 0, 2 * Math.PI);
			ctx.fillStyle = slices[0];
			ctx.fill();
			first = 1;
		}
		for (let i = first; i < slices.length; i++) {
			let from = -Math.PI / 2 + i * step;
			ctx.beginPath();
			ctx.moveTo(node.x, node.y);
			ctx.arc(node.x, node.y, r, from, from + step);
			ctx.closePath();
			ctx.fillStyle = slices[i];
			ctx.fill();
		}
	}

	/**
	 * A picked node wears a ring in the accent colour, outside where a pin's
	 * ring goes so that a node which is both still reads as both. Every node in
	 * the pick wears one, which is what a Ctrl-click looks like: the selection
	 * is on the canvas, and the pane beside it counts the same rings.
	 *
	 * A ring rather than a recoloured fill, for the reason the pin's is: the
	 * fill already means whatever the panel is colouring by, and picking must
	 * not take that hue away from the one node you are looking hardest at.
	 *
	 * Faded with the rest when isolation has dimmed it, exactly as drawPin is.
	 * Picking a node outside the isolated neighbourhood is a fair thing to do
	 * -- it is how you check whether something over there connects in -- and a
	 * ring at full strength on a node that is otherwise a ghost would read as
	 * the isolation having lost track of itself.
	 */
	const HL_RING_GAP = 5.5;   // screen px between the node edge and the ring
	const HL_RING_WIDTH = 2;   // screen px

	function drawPick(node, ctx, globalScale) {
		if (!isPicked(node)) return;
		let theme = themeColors();
		ctx.beginPath();
		ctx.arc(node.x, node.y, nodeRadius(node) + HL_RING_GAP / globalScale,
			0, 2 * Math.PI);
		ctx.lineWidth = HL_RING_WIDTH / globalScale;
		ctx.strokeStyle = dimmed(node) ? fade(theme.accent, DIM_NODE_ALPHA) : theme.accent;
		ctx.stroke();
	}

	/**
	 * A pinned node wears the pin itself, over its upper-right shoulder.
	 *
	 * It was a grey ring just outside the circle, which was legible and mute.
	 * A ring says "something about this node" and leaves you to remember which
	 * something -- and it was the third ring in the drawing, inside the pick's
	 * and beside isolation's fade, so two grey circles around one node was a
	 * thing you had to have been told. The pin is the same shape as the menu
	 * entry that put it there, so the gesture and its result are one picture and
	 * nothing has to be remembered at all.
	 *
	 * Sized from the node's own radius, in graph coordinates -- so it zooms with
	 * the graph and keeps one proportion to the circle it marks. A constant
	 * SCREEN size, which is what the label and the two rings use, is the wrong
	 * rule here: zoomed out far enough to see a whole collection the nodes are
	 * specks and a fixed 12px pin is four times the paper it belongs to, which
	 * reads as a badge that grows every time you pull back.
	 *
	 * Haloed in the page background for the reason the label is: it lies over
	 * the node's own fill, over whatever neighbours crowd that shoulder and over
	 * the edges crossing it, and none of those is a surface a small glyph reads
	 * off.
	 *
	 * Not drawn on an unpinned node being carried -- see pinnedByUser(). A drag
	 * says what it is doing while it is doing it: the node is under the pointer,
	 * moving with it, and a mark for that would be a mark for something obvious.
	 * A node that WAS pinned keeps its badge through the drag, since the gesture
	 * moves its pin rather than taking it off.
	 */
	const PIN_REL = 0.6;   // the icon's box, as a multiple of the node's radius
	const PIN_HALO = 0.16; // background stroked behind it, as a fraction of that

	/**
	 * The pin, as canvas paths. Parsed once and kept: the shape never changes,
	 * and a Path2D per pinned node per frame is work for nothing.
	 *
	 * False rather than null for "there is no pin to draw", so a docshell
	 * without Path2D is asked once instead of on every repaint. The icon table
	 * is the menu's, which is the point -- one shape, drawn twice.
	 */
	let _pinPaths = null;

	function pinPaths() {
		if (_pinPaths === null) {
			let spec = window.Path2D ? ZGIcons.paths('pin') : null;
			_pinPaths = spec ? { box: spec.size, d: spec.d.map(d => new Path2D(d)) } : false;
		}
		return _pinPaths;
	}

	function drawPin(node, ctx) {
		if (!pinnedByUser(node)) return;
		let pin = pinPaths();
		if (!pin) return;
		let theme = themeColors();
		let r = nodeRadius(node);
		let size = r * PIN_REL;
		// The icon is drawn with its head in the top right of its own box and
		// its needle running to the bottom left, so centring that box on the
		// node's upper-right shoulder stands the pin outside the circle with the
		// point going back into it.
		let off = r * Math.SQRT1_2 - size / 2;
		let k = size / pin.box;
		ctx.save();
		ctx.translate(node.x + off, node.y - off - size);
		ctx.scale(k, k);
		// In the icon's own units from here: the transform above is what turns
		// them into graph coordinates.
		ctx.lineWidth = PIN_HALO * pin.box;
		ctx.lineJoin = 'round';
		ctx.strokeStyle = theme.halo;
		// Faded with the rest when isolation has dimmed it, exactly as drawPick
		// is: a pin at full strength on a node that is otherwise a ghost would
		// read as the isolation having lost track of itself.
		ctx.fillStyle = dimmed(node) ? fade(theme.fg, DIM_NODE_ALPHA) : theme.fg;
		// Halo under the whole glyph before any of it is filled -- stroking and
		// filling one subpath at a time would lay the second one's halo over the
		// first one's ink. Even-odd because that is the rule the SVG carries,
		// and the pin's head is a hole.
		for (let d of pin.d) ctx.stroke(d);
		for (let d of pin.d) ctx.fill(d, 'evenodd');
		ctx.restore();
	}

	/**
	 * Every name this frame kept, painted after every circle and every edge.
	 *
	 * Labels used to be drawn inside force-graph's per-node callback, which
	 * paints one node completely before starting the next -- so a name was
	 * buried under whatever circle happened to be drawn after it. That was
	 * survivable only while a name also RESERVED the circles around it; now
	 * that names yield to names alone (see LABEL_PAD), a name lying over a
	 * neighbour is the ordinary case, and it has to be the thing on top.
	 *
	 * Before drawGroups, which keeps the flags above the names for the reason
	 * they are above the graph: they are furniture, and you navigate by them.
	 *
	 * The whole batch is painted with the graph's transform taken off, in the
	 * screen pixels the pass placed every one of these names in -- see
	 * enterScreenSpace(), which is also why a name survives a deep zoom.
	 */
	function drawLabels(ctx, globalScale) {
		if (!PERF.labels || !labelDraw.length) return;
		let o = screenOrigin(globalScale);
		let ox = o.ox;
		let oy = o.oy;
		enterScreenSpace(ctx, globalScale);
		for (let n of labelDraw) drawLabel(n, ctx, globalScale, ox, oy);
		ctx.restore();
	}

	/** Everything that goes over the graph rather than in it, in the order it
	 *  has to go on. force-graph takes one post-frame hook, not a list. */
	function drawOver(ctx, globalScale) {
		drawLabels(ctx, globalScale);
		drawGroups(ctx, globalScale);
	}

	function drawLabel(node, ctx, globalScale, ox, oy) {
		if (!node.label) return;
		// Dimmed nodes lose their label entirely rather than fading it. A halo
		// stroke is what makes a label readable over dense edges, and a faded
		// halo over a faded label is just a smudge.
		if (dimmed(node)) return;
		// What the frame's placement pass decided there was room for, eased
		// rather than switched -- see reserveLabels() and fadeLabel(). Both the
		// halo and the ink take it, so a label on its way out thins evenly
		// instead of the text outrunning its own backing.
		let lit = node._labelLit;
		if (!lit) return;
		let theme = themeColors();
		// Screen pixels, painted as screen pixels: the caller has taken the
		// graph's transform off the canvas, so the size the placement pass
		// reserved is the size this paints at, with nothing left for the zoom
		// to round away. See enterScreenSpace().
		let px = labelMetrics(node, ctx, globalScale).px;
		let x = node.x * globalScale - ox;
		let y = node.y * globalScale - oy;
		ctx.font = px + 'px sans-serif';
		// save/restore rather than putting the alpha back to 1 by hand: 1 is
		// what the canvas happens to be on today, not something this function
		// is entitled to assert. Paid only during a fade, which is at most
		// LABEL_FADE_MS worth of frames.
		if (lit < 1) {
			ctx.save();
			ctx.globalAlpha = lit;
		}
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		// Halo first: the label sits over its own node and over whatever edges
		// cross it, and neither is a surface you can read type off. Painted in
		// the page background colour so it works in Zotero's dark theme too,
		// and joined round so the stroke does not spike off the glyphs.
		if (PERF.halo) {
			ctx.lineJoin = 'round';
			ctx.lineWidth = px * 0.3;
			ctx.strokeStyle = theme.halo;
			ctx.strokeText(node.label, x, y);
		}
		ctx.fillStyle = node.ghost ? theme.muted : theme.fg;
		ctx.fillText(node.label, x, y);
		if (lit < 1) ctx.restore();
	}

	/** Read from the stylesheet rather than hardcoded, so light/dark both work. */
	let _theme = null;
	function themeColors() {
		if (!_theme) {
			let cs = getComputedStyle(document.documentElement);
			let get = (v, fallback) => (cs.getPropertyValue(v) || '').trim() || fallback;
			_theme = {
				fg: get('--fg', '#1a1a1a'),
				muted: get('--muted', '#6b6b6b'),
				halo: get('--bg', '#ffffff'),
				accent: get('--accent', '#0a67c2'),
			};
		}
		return _theme;
	}
	if (window.matchMedia) {
		window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
			_theme = null;
			// A picked edge is drawn in the accent colour, which is read off the
			// stylesheet -- so a cached one is the old theme's accent until
			// something else recolours. See colorGen.
			colorGen++;
			repaint();
		});
	}

	function withAlpha(hex, a) {
		let n = parseInt(hex.slice(1), 16);
		return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
	}

	/** Lower a colour's alpha: a hex literal, which is every colour the
	 *  palettes produce, or an hsl() string. */
	function fade(color, a) {
		if (color.charAt(0) === '#') return withAlpha(color, a);
		// rgb() and hsl(), with or without an alpha of their own, in either
		// spelling: "0, 0, 0, 0.8" and "0 0 0 / 80%". It knew hsl() alone, and
		// what it made of anything else was the same string with one more
		// number in the brackets -- "rgba(0, 0, 0, 0.8, 0.3)", which a canvas
		// ignores, leaving whatever colour was set before it. The window's own
		// text colour is an rgba() in more than one theme. The alpha a colour
		// arrives with is kept: fading multiplies it.
		let m = /^\s*(rgb|hsl)a?\(([^)]*)\)\s*$/i.exec(color);
		if (!m) return color;
		let parts = m[2].split(/[\s,/]+/).filter(Boolean);
		if (parts.length < 3) return color;
		let own = 1;
		if (parts.length > 3) {
			own = parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
			if (!Number.isFinite(own)) own = 1;
		}
		return m[1].toLowerCase() + 'a(' + parts.slice(0, 3).join(', ') + ', ' + (own === 1 ? a : own * a) + ')';
	}

	// force-graph renders labels as HTML in its tooltip.
	function escapeHtml(s) {
		return String(s == null ? '' : s).replace(/[&<>"]/g,
			c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
	}

	// --- export -----------------------------------------------------------

	/**
	 * The graph on screen, saved as a file. Two formats, for two different
	 * next steps:
	 *
	 *   svg      a figure: the picture as it is drawn, at the zoom it is drawn
	 *            at, with its legend beside it. Paths for the circles and the
	 *            edges, <text> for the names.
	 *   graphml  the data: every node and edge on screen with what the page
	 *            knows about it, and the layout, for yEd, Gephi or a script.
	 *
	 * Both are of the graph AS FILTERED -- masks, minimum confidence, strategies
	 * switched off, outside references hidden or shown -- because that is what
	 * the user has spent their time arranging, and an export that quietly put
	 * back what they took out would be a different graph from the one they
	 * asked for. They are taken from what force-graph is drawing, which is
	 * exactly that.
	 *
	 * The page writes the text and chrome writes the file: a content page has
	 * no file picker and no file system. See 'export' in lib/graphTab.js.
	 */
	function exportGraph(format) {
		if (!fg || !raw) return;
		let text;
		try {
			text = format === 'svg' ? exportSvg() : exportGraphml();
		}
		catch (e) {
			trace('export failed: ' + (e && e.message));
			statusLine(t('export-failed'), true);
			return;
		}
		emit({ type: 'export', format, name: exportName(), text });
	}

	/** What the file is called before the user says otherwise: what the graph
	 *  is of. Chrome makes it a valid file name. */
	function exportName() {
		let name = (raw.scope && raw.scope.name) || (raw.collection && raw.collection.name) || '';
		return name || t('export-default-name');
	}

	/**
	 * A theme colour as the computed style resolves it. The stylesheet's
	 * variables are references to Zotero's own -- `var(--fill-primary)` and so
	 * on -- and what that comes to is only known once something is painted
	 * with it, which is what a probe element is for. The canvas never needed
	 * this, because it takes any CSS colour a fillStyle takes; a file does not.
	 */
	function resolvedTheme() {
		let theme = themeColors();
		let probe = document.createElement('span');
		probe.style.display = 'none';
		document.body.appendChild(probe);
		let resolve = (c) => {
			probe.style.color = '';
			probe.style.color = c;
			return getComputedStyle(probe).color || c;
		};
		let out = {
			fg: resolve(theme.fg),
			muted: resolve(theme.muted),
			bg: resolve(theme.halo),
			accent: resolve(theme.accent),
		};
		probe.remove();
		return out;
	}

	let _measureCtx = null;

	function measureCtx() {
		if (!_measureCtx) _measureCtx = document.createElement('canvas').getContext('2d');
		return _measureCtx;
	}

	/**
	 * The figure. Everything is in graph units, as the canvas has it before
	 * force-graph's transform, and drawn the way the canvas draws it AT THE
	 * CURRENT ZOOM: an edge's width, an arrow head and a name's type size are
	 * all screen sizes on the canvas, so a figure has to pick one zoom to turn
	 * them back into graph units at. The one the user is looking at is the
	 * only choice that makes the file look like the screen.
	 *
	 * The names are the frame's own rule, run over the whole graph instead of
	 * the viewport: the same ranking, the same sizes and the same greedy pass,
	 * so a figure carries every name that would have room at this zoom if the
	 * window were big enough to hold all of it. Zoom in before exporting for
	 * more names, out for fewer.
	 *
	 * What is left out is what is not the graph: the pin badges and the group
	 * flags, which are furniture for laying it out, and the hover. A pick and
	 * an isolation stay -- those are how a figure says "these papers", and
	 * someone who wants them gone can clear them first.
	 */
	function exportSvg() {
		let { nodes, links } = fg.graphData();
		let scale = fg.zoom() || 1;
		let theme = resolvedTheme();
		let ctx = measureCtx();

		let rec = Export.recorder();
		let edges = [];
		for (let l of links) {
			// The canvas's own outline, traced into path data instead of a
			// fill. See traceEdge().
			traceEdge(rec, l, scale);
			let d = rec.take();
			if (d) edges.push({ d, fill: linkColor(l) || 'rgba(0,0,0,0.28)' });
		}

		let out = [];
		for (let n of nodes) {
			if (n.x == null || n.y == null) continue;
			let dim = dimmed(n);
			out.push({
				x: n.x,
				y: n.y,
				// force-graph's radius, floor and all -- the circle it paints.
				r: Math.sqrt(Math.max(0, nodeVal(n) || 1)) * NODE_REL_SIZE,
				fill: nodeColor(n),
				slices: nodeSlices(n),
				solid: !dim,
				ring: isPicked(n) ? {
					r: nodeRadius(n) + HL_RING_GAP / scale,
					width: HL_RING_WIDTH / scale,
					color: dim ? fade(theme.accent, DIM_NODE_ALPHA) : theme.accent,
				} : null,
				title: n.ghost ? ((n.meta && n.meta.title) || n.name) : n.name,
			});
		}

		let model = legendModel(nodes);
		let opt = elColorBy.selectedOptions && elColorBy.selectedOptions[0];
		let legend = {
			title: opt ? opt.textContent.trim() : '',
			ramp: model.ramp,
			rows: model.rows.concat(model.tail),
			more: model.more,
			edges: null,
		};
		if (PERF.tint && colorEdges) {
			let seen = new Set();
			for (let l of links) seen.add(bestVia(l.via));
			let rows = VIA_RANK.filter(v => seen.has(v));
			for (let v of seen) if (!rows.includes(v)) rows.push(v);
			legend.edges = {
				title: t('export-legend-edges'),
				rows: rows.map(v => ({ color: viaColor(v), label: viaName(v) })),
			};
		}

		return Export.svg({
			scale,
			theme,
			edges,
			nodes: out,
			labels: exportLabels(nodes, scale, ctx, theme),
			legend,
			title: exportName(),
		}, (text, px) => {
			ctx.font = px + 'px sans-serif';
			return ctx.measureText(String(text)).width;
		});
	}

	/** Which names the figure carries, and at what size: reserveLabels() and
	 *  placeLabel(), over the whole graph rather than the viewport. */
	function exportLabels(nodes, scale, ctx, theme) {
		if (!PERF.labels) return [];
		let hideGhosts = elHideGhostNames.checked;
		let onGraph = new Set(nodes);
		// Cells indexed from the top-left of the whole graph, for the reason
		// the frame indexes them from the viewport's. See Pass.begin().
		let ox = Infinity;
		let oy = Infinity;
		for (let n of nodes) {
			if (n.x == null) continue;
			ox = Math.min(ox, n.x * scale);
			oy = Math.min(oy, n.y * scale);
		}
		let pass = LabelLayout.pass();
		pass.begin(Math.max(24, 5 * LABEL_MIN_PX), Infinity, ox - 1000, oy - 1000);
		let out = [];
		let offer = (n, force) => {
			if (!onGraph.has(n) || !n.label || n.x == null) return;
			if (n.ghost && hideGhosts) return;
			if (dimmed(n)) return;
			let m = labelMetrics(n, ctx, scale);
			let px = m.px;
			let w = m.w;
			let x = n.x * scale;
			let y = n.y * scale;
			let box = w / 2 + LABEL_PAD;
			let boxY = px * LABEL_INK / 2 + LABEL_PAD;
			if (!force && pass.hits(x - box, y - boxY, x + box, y + boxY)) return;
			pass.claim(x - box, y - boxY, x + box, y + boxY);
			out.push({
				x: n.x,
				y: n.y,
				px: px / scale,
				w: w / scale,
				text: n.label,
				fill: n.ghost ? theme.muted : theme.fg,
				halo: PERF.halo,
			});
		};
		// The hand-picked names first, unconditionally, as on screen -- minus
		// the hover, which is where the pointer happened to be on the way to
		// the menu.
		let forced = n => isPicked(n) || pinnedByUser(n);
		for (let n of labelOrder) if (forced(n)) offer(n, true);
		for (let n of labelOrder) if (!forced(n)) offer(n, false);
		return out;
	}

	/**
	 * The data. Colours are the hue a node is coloured by, without the fade
	 * isolation lays over it: dimming is a view of the graph, and a file for
	 * another tool should carry the graph. Positions are the layout as it
	 * stands, in the canvas's own orientation -- y grows downward, as it does
	 * in yEd.
	 */
	function exportGraphml() {
		let { nodes, links } = fg.graphData();
		let subfield = clusters().of;
		let out = [];
		for (let n of nodes) {
			if (n.x == null || n.y == null) continue;
			let x = n.ghost ? (n.meta || {}) : null;
			let creators = (x ? x.creators : n.creators) || [];
			out.push({
				id: n.id,
				label: n.label,
				title: x ? (x.title || null) : n.name,
				firstAuthor: creators[0] || null,
				creators,
				year: x ? (x.year != null ? x.year : null) : n.year,
				collections: x ? [] : n.collections,
				subfield: x ? null : (subfield.get(n.id) || null),
				itemType: x ? null : n.itemType,
				publication: x ? (x.venue || null) : n.publication,
				doi: x ? (x.ns === 'doi' ? x.id : null) : n.doi,
				held: !n.ghost,
				citedHere: n.inDeg || 0,
				citedGlobal: n.citedByGlobal,
				color: baseColor(n),
				x: n.x,
				y: n.y,
				r: Math.sqrt(Math.max(0, nodeVal(n) || 1)) * NODE_REL_SIZE,
			});
		}
		let edges = [];
		for (let l of links) {
			let from = endId(l.source);
			let to = endId(l.target);
			if (from == null || to == null) continue;
			edges.push({
				source: from,
				target: to,
				strategies: l.via,
				confidence: l.confidence,
				doi: l.doi || null,
				color: viaColor(bestVia(l.via)),
			});
		}
		return Export.graphml({ description: exportName(), nodes: out, edges });
	}

	// --- the pick, which is the selection ---------------------------------

	/**
	 * Pick nodes and the edges out of them out of the picture: each gets a
	 * ring, its own edges are drawn at full strength, and nothing else on
	 * screen changes at all.
	 *
	 * That last part is the whole design. This is the gesture a single click
	 * makes, so it is made constantly and half of those are made by accident
	 * while panning a dense graph -- which means it has to be free to undo and
	 * free to ignore. Isolation, which repaints the entire graph into a wash,
	 * is behind the double click for the same reason.
	 *
	 * Like isolation, it touches nothing but the repaint: no filtering, no
	 * graphData, so the layout never resettles and the node stays where your
	 * eye left it.
	 *
	 * It is also the tab's SELECTION, and the only one there is. Everything
	 * core asks a graph tab about what the user has chosen -- Locate, the item
	 * menu, "add to collection" -- is answered out of this set, and so is the
	 * pane beside the graph. So every change to it is told to chrome, which is
	 * what sendSelection() below is for; going through this one function is
	 * what stops the two sides from ever disagreeing about it.
	 */
	function setPicked(next) {
		if (same(picked, next)) return;
		picked = next;
		// A pick lifts its own edges out of the picture, which is a colour and a
		// width -- so the cached ones are answers to the previous question.
		recoloured();
		repaint();
		sendSelection();
		// The gap list marks the rows whose stars are in the pick, and this is
		// the only place the pick changes. See markGaps().
		markGaps();
	}

	function same(a, b) {
		if (a.size !== b.size) return false;
		for (let id of a) if (!b.has(id)) return false;
		return true;
	}

	function clearPicked() {
		if (picked.size) setPicked(new Set());
	}

	/** Start over on one node: the click every list on the desktop answers this
	 *  way, and clicking the picked node again puts it back -- which is the
	 *  only way out of a pick that does not involve clicking the canvas. */
	function pickOnly(id) {
		if (picked.size === 1 && picked.has(id)) clearPicked();
		else setPicked(new Set([id]));
	}

	/**
	 * Ctrl-click: add this node to the pick, or take it out again, leaving the
	 * rest of it alone. The paradigm every file manager and every item tree
	 * uses, including Zotero's own -- and the reason the pane below can be
	 * handed more than one paper at a time.
	 *
	 * Insertion order is click order, and the set is iterated in it: the pane
	 * describes the first node picked and edits the rest alongside it, which
	 * makes the paper you started from the one you go on reading.
	 */
	function togglePick(id) {
		let next = new Set(picked);
		if (!next.delete(id)) next.add(id);
		setPicked(next);
	}

	function isPicked(n) {
		return picked.has(n.id);
	}

	/**
	 * Only the edges incident to a picked node, and not the ones among its
	 * neighbours. "This node and its edges" is a question about one node;
	 * lighting the rungs between its neighbours would answer a question about
	 * its neighbourhood, which is what isolation is for.
	 */
	function pickedLink(l) {
		if (!picked.size) return false;
		return picked.has(endId(l.source)) || picked.has(endId(l.target));
	}

	/**
	 * Tell chrome what is selected, so that the pane beside the graph can say
	 * it -- one paper's own sections, several papers to edit together, or the
	 * count of what is on screen when nothing is picked at all. See
	 * lib/itemPane.js, which is Zotero's own item pane answering exactly as it
	 * does for the collection view's list.
	 *
	 * Ghosts carry no item and so contribute nothing to the list. A pick made
	 * only of them is an empty selection, which is honest: there is no item to
	 * describe, and the ghost's own card, on its context menu, is what answers
	 * that one.
	 *
	 * `inView` travels with every one of these because it is the other half of
	 * the "nothing selected" message and it changes under a filter without the
	 * selection changing at all.
	 */
	function sendSelection() {
		emit({ type: 'item-pane-show', itemIDs: pickedItemIDs(), inView: heldOnScreen });
	}

	/** The pick as Zotero item ids, in click order, ghosts left out. */
	function pickedItemIDs() {
		let itemIDs = [];
		for (let id of picked) {
			let n = nodeCache.get(id);
			if (n && !n.ghost && n.itemID) itemIDs.push(n.itemID);
		}
		return itemIDs;
	}

	// --- isolation --------------------------------------------------------

	/**
	 * Focus a set of nodes: they and everything within `isolateDepth` edges of
	 * one of them keep their colour, and the rest of the graph fades to a wash.
	 *
	 * Dimming, not filtering, and the difference is load-bearing. Filtering
	 * would drop the other nodes from the simulation, the layout would resettle,
	 * and the neighbourhood you were trying to look at would end up somewhere
	 * else on screen -- destroying exactly the spatial memory you were reading
	 * the graph with. Nothing here touches graphData -- it repaints, and the
	 * colour accessors read `isolated` on the way past -- so every node stays
	 * exactly where it was.
	 */
	function setIsolated(ids) {
		isolated = ids;
		recoloured();
		repaint();
		syncIsoChip();
	}

	/**
	 * What the bar says of an isolation: how many papers it is OF -- the ones
	 * isolated, not the neighbourhood lit around them -- and how many edges out
	 * from them stays lit. Empty when nothing is isolated.
	 */
	function isoChip() {
		if (!isolated.size) return '';
		return t('isolation-chip', { count: isolated.size, depth: isolateDepth });
	}

	/**
	 * The chip in the bar, there for as long as something is isolated.
	 *
	 * An isolation washes out the whole graph and had nothing on screen to say
	 * what it was or how to leave it: the ways out are Escape and a click on
	 * empty canvas, and neither can be seen. The chip names it and carries a
	 * button that is clearIsolated() and nothing more.
	 */
	function syncIsoChip() {
		let text = isoChip();
		elIsoChip.hidden = !text;
		if (elIsoChipText.textContent === text) return;
		elIsoChipText.textContent = text;
		// The whole of it, for a bar too narrow to show the whole of it.
		elIsoChipText.title = text;
	}

	elIsoChipClear.addEventListener('click', clearIsolated);

	function clearIsolated() {
		if (isolated.size) setIsolated(new Set());
	}

	/** Start over on one node: the whole focus becomes this and nothing else. */
	function isolateOnly(id) {
		if (isolated.size === 1 && isolated.has(id)) return;
		setIsolated(new Set([id]));
	}

	/** Light a second neighbourhood without losing the first. */
	function addIsolated(id) {
		if (isolated.has(id)) return;
		let next = new Set(isolated);
		next.add(id);
		setIsolated(next);
	}

	function dropIsolated(id) {
		if (!isolated.has(id)) return;
		let next = new Set(isolated);
		next.delete(id);
		setIsolated(next);
	}

	/**
	 * A plain double click keeps its meaning whatever the focus set holds: it
	 * isolates the node clicked and nothing else, and double-clicking that same
	 * node when it is the only thing isolated gives the whole graph back. So
	 * there is always one gesture back to a single neighbourhood.
	 *
	 * The pick is set here rather than left to the two clicks underneath. Those
	 * run pickOnly() twice on the same node, which picks it and puts it back
	 * -- fine while a pick was only a ring, and wrong now that it is also what
	 * the pane describes, because asking to see a paper's neighbourhood is the
	 * last moment to stop showing the paper.
	 */
	function toggleIsolate(id) {
		hideAction();
		hideMenu();
		paneEngaged = true;
		setPicked(new Set([id]));
		if (isolated.size === 1 && isolated.has(id)) clearIsolated();
		else isolateOnly(id);
	}

	/**
	 * Ctrl (Cmd on a Mac) held: light this neighbourhood beside the ones
	 * already lit, or put it out again, leaving the rest of the focus alone.
	 *
	 * The same modifier the single click reads, meaning the same thing one
	 * level up -- add to what is there rather than start again -- so the two
	 * gestures are one rule applied to the two things a click builds: the pick
	 * and the focus. It answers "do these two papers share anything" without
	 * going to the menu for it, and the menu's own Add to / Remove from
	 * isolation are the same two calls, still there for a pointer that would
	 * rather not double-click.
	 *
	 * The pick follows the focus rather than the clicks underneath, which is
	 * toggleIsolate()'s reason as well: a Ctrl-double-click runs togglePick()
	 * twice, which cancels out and leaves the ringed set saying nothing about
	 * the gesture just made. Following it keeps the rings and the lit
	 * neighbourhoods describing the same set of papers, which is what the plain
	 * double click already does with one.
	 */
	function addToIsolate(id) {
		hideAction();
		hideMenu();
		paneEngaged = true;
		// Read before either set is touched: both branches below turn on it.
		let on = isolated.has(id);
		let pick = new Set(picked);
		if (on) pick.delete(id);
		else pick.add(id);
		setPicked(pick);
		if (on) dropIsolated(id);
		else addIsolated(id);
	}

	/**
	 * Every node within `isolateDepth` edges of a focus node, mapped to the
	 * distance it was reached at. The distance is not bookkeeping: it is what
	 * tells a link whether it is one of the edges walked to get here, or a rung
	 * past the fringe between two nodes that both happen to be lit.
	 *
	 * Cached because it is read once per node and once per link on every frame,
	 * and thrown away whenever the focus, the depth or the graph changes.
	 */
	function lit() {
		if (litCache) return litCache;
		let seen = new Map();
		let frontier = [];
		for (let id of isolated) {
			seen.set(id, 0);
			frontier.push(id);
		}
		for (let d = 1; d <= isolateDepth && frontier.length; d++) {
			let next = [];
			for (let id of frontier) {
				let near = adjacency.get(id);
				if (!near) continue;
				for (let other of near) {
					if (seen.has(other)) continue;
					seen.set(other, d);
					next.push(other);
				}
			}
			frontier = next;
		}
		return (litCache = seen);
	}

	/**
	 * Adjacency is undirected on purpose. Isolating a paper should show what it
	 * cites AND what cites it -- the neighbourhood is the interesting object,
	 * and half of it would be a strange thing to show.
	 */
	function relate(a, b) {
		let sa = adjacency.get(a);
		if (!sa) adjacency.set(a, sa = new Set());
		sa.add(b);
		let sb = adjacency.get(b);
		if (!sb) adjacency.set(b, sb = new Set());
		sb.add(a);
	}

	function dimmed(n) {
		if (!isolated.size) return false;
		return !lit().has(n.id);
	}

	/** force-graph rewrites a link's endpoints into node references once the
	 *  data is loaded, so the same field is a plain id before the first tick. */
	function endId(x) {
		return x && typeof x === 'object' ? x.id : x;
	}

	/**
	 * An edge stays lit only if it is one of the edges the neighbourhood was
	 * walked along -- both ends lit, and at least one of them reached before the
	 * last step out. Without that second half, raising the depth would light
	 * every edge among the fringe nodes as well, and a two-step isolation of a
	 * dense cluster would come back looking like the whole graph again.
	 */
	function dimmedLink(l) {
		if (!isolated.size) return false;
		let seen = lit();
		let a = seen.get(endId(l.source));
		let b = seen.get(endId(l.target));
		if (a == null || b == null) return true;
		// At depth 0 there is no step out to be the last one, and the rule
		// would dim an edge with both ends in the focus -- a link wholly
		// inside what you asked to see. Below one step, both ends lit is the
		// whole test.
		return Math.min(a, b) >= Math.max(1, isolateDepth);
	}

	window.addEventListener('pointerdown', (e) => {
		menuShut = null;
		if (elMenu.hidden || elMenu.contains(e.target)) return;
		// On the button the menu hangs from, this press is the one that closes
		// it -- and the click it ends in must not open it again. Noted here
		// because by the time that click arrives the menu is simply shut.
		if (menuFor && menuFor.contains(e.target)) menuShut = menuFor;
		hideMenu();
	}, true);

	/**
	 * force-graph has no double-click event, but it does unbind d3-zoom's
	 * dblclick-to-zoom, which leaves the DOM one free for us. The node is
	 * whatever the pointer is over -- force-graph's own hit test already knows,
	 * and asking it is more reliable than timing two clicks ourselves.
	 *
	 * Only the FIRST of the two clicks underneath is allowed to run. It rings
	 * the node, which is what a double click was going to leave ringed anyway:
	 * both functions below set the pick themselves, because the pick is the
	 * tab's selection now and a paper whose neighbourhood you just asked for is
	 * not one you meant to deselect. The second click is swallowed -- left to
	 * run it would call pickOnly() (or togglePick()) a second time on the node
	 * the first one just picked, taking the ring straight back off again, and a
	 * double click would flash a ring on its way to the same place. See
	 * spentDouble() for why the swallow can be armed from here.
	 *
	 * Ctrl (Cmd on a Mac) reads here exactly as it does on the single click:
	 * add to what is there rather than start again. See addToIsolate().
	 */
	elGraph.addEventListener('dblclick', (e) => {
		if (!hoverNode) return;
		armDouble();
		if (e.ctrlKey || e.metaKey) addToIsolate(hoverNode.id);
		else toggleIsolate(hoverNode.id);
	});

	/**
	 * The second click's turn at onNodeClick, swallowed.
	 *
	 * Arming this from a dblclick handler looks like it is racing the click it
	 * means to eat, and is not: force-graph raises its clicks from a
	 * requestAnimationFrame scheduled in its pointerup handler, and pointerup,
	 * mouseup, click and dblclick are all dispatched in the one task. So the
	 * second click's frame cannot have run yet when this is armed, and the
	 * disarm below -- scheduled a frame later, and therefore behind the one
	 * force-graph scheduled first -- runs after it either way. A double click
	 * force-graph raises no second click for (the pointer moved, so it counted
	 * the gesture as a drag) disarms on that same frame rather than leaving the
	 * next real click to be eaten.
	 */
	let doubleClick = false;

	function armDouble() {
		doubleClick = true;
		requestAnimationFrame(() => {
			doubleClick = false;
		});
	}

	function spentDouble() {
		if (!doubleClick) return false;
		doubleClick = false;
		return true;
	}

	// --- defending a drag in progress -------------------------------------

	/**
	 * Right-clicking a node you are still carrying is the gesture the pin was
	 * built for: drag it where it belongs, ask for the menu, pin it there.
	 * Getting there takes some care, because d3-drag ends a gesture on ANY
	 * mouseup that reaches the window -- its handler is registered on the view,
	 * not the canvas, and never looks at which button came up.
	 *
	 * Left alone, that drops the node and the layout immediately pulls it off
	 * the spot being aimed at, which is the one thing this gesture must not do.
	 * So the drag is allowed to end -- a node the pointer is no longer carrying
	 * cannot be dragged across the canvas on the way to the menu, which is the
	 * other half of the problem -- and the node is HELD where it was dropped
	 * for as long as the menu is open. Pin makes the hold permanent; dismissing
	 * the menu any other way gives the node back to the layout.
	 *
	 * Everything else about the press is swallowed: the whole point is that the
	 * right button decides when the drag ends, not the browser's idea of what a
	 * second button means.
	 *
	 * Capture on window, and registered at load, which is what puts these ahead
	 * of d3's: d3 re-registers its window listeners on every mousedown, and a
	 * later registration on the same target and phase runs later.
	 */
	let dragNode = null;      // node the pointer is carrying, or null
	let menuOnDrop = null;    // the right-click that asked for a menu, if any
	let menuPress = false;    // left button still down from the drag it ended

	/**
	 * Spend the tail of the press the menu was opened from.
	 *
	 * The right button ends the drag, but the left one is still held: the press
	 * that began the drag outlives the gesture. force-graph stopped counting
	 * that gesture as a drag the moment the right button ended it, so it reads
	 * the left button coming up as an ordinary click on whatever is under the
	 * pointer -- which dismisses the menu it just opened, isolates the node
	 * underneath, and hands the held node back to the layout. Unless the
	 * pointer is moved onto the menu first, so that the release lands on the
	 * menu rather than the canvas; that is what made the gesture feel like it
	 * demanded a steady hand.
	 *
	 * Ignored here rather than swallowed on the way in. force-graph raises its
	 * clicks from its own pointerup handler, which is also where it forgets
	 * that a button was down -- stop that event and the flag sticks on, and the
	 * next real click is eaten instead. So the click is allowed to happen and
	 * comes to nothing.
	 *
	 * The flag is dropped by whichever comes first: the click it is waiting
	 * for, or the next press, for a release that lands on the menu and so
	 * raises no click at all.
	 */
	function spentPress() {
		if (!menuPress) return false;
		menuPress = false;
		return true;
	}

	function guardDrag(e) {
		// Button 0 is the drag's own, and has to get through: it is what ends
		// the gesture normally.
		if (!dragNode || e.button === 0) return;
		// The right button's mouseup is the one event that IS allowed past, so
		// that d3 sees it and ends the drag. Noted on the way, because
		// force-graph will not raise its own right-click for it -- it suppresses
		// clicks that end a drag, which is otherwise exactly the right rule.
		if (e.type === 'mouseup' && e.button === 2) {
			menuOnDrop = e;
			return;
		}
		e.preventDefault();
		e.stopImmediatePropagation();
	}

	for (let type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'contextmenu']) {
		window.addEventListener(type, guardDrag, true);
	}

	// onNodeDragEnd is the normal way out, but a flag that stuck here would
	// swallow every right-click for the rest of the session -- far worse than
	// the bug above. Two ways back, then: the left button coming up ends every
	// drag there is, and a mouse that moves without it down was never dragging.
	// The second catches the case the first cannot -- a button released outside
	// the window, whose mouseup never arrives.
	function endDrag() {
		// Before dragNode is cleared, so a release this is the only witness to
		// -- a button let go outside the window -- still hands the damping back.
		undamp();
		dragNode = null;
		pressNode = null;
		menuOnDrop = null;
	}

	/** The node a press landed on, if it was pinned at the time -- read by
	 *  pinnedByUser() for as long as that press is held. Only consulted for
	 *  the node the press is on, so a value left over from an earlier press is
	 *  never read; the next press overwrites it in any case. */
	let pressPinned = null;
	/** The node the held press landed on, pinned or not: the one force-graph
	 *  has fixed in place since the button went down, whether or not it has
	 *  moved far enough yet to be called a drag. Cleared with dragNode. */
	let pressNode = null;

	// A new press means the last one is spent, whatever became of its release.
	// Capture on window, so this runs ahead of d3's own drag start -- which
	// fixes the node's coordinates on this very press, not 5px later.
	//
	// Only the primary button carries a node: d3's drag ignores every other
	// one, so a right press fixes nothing and has no release that clears it --
	// the mouseup below is the left button's. Recorded all the same, it stayed
	// set for as long as the native menu it opened kept the pointer off the
	// page, and "Pin node" picked from that menu pinned a node pinnedByUser()
	// still took for carried: no badge, and its links priced without the boost.
	function notePress(e) {
		menuPress = false;
		let n = hoverNode || null;
		let carries = e.button === 0;
		pressNode = carries ? n : null;
		pressPinned = carries && n && isPinned(n) ? n : null;
		// A press that lands while a settle has the graph frozen would otherwise
		// pin the node for good. force-graph's drag start records the fx/fy it
		// finds as where the node "was" fixed, and on release puts back only an
		// fx that was undefined -- so it took the freeze for a pin. thaw() then
		// dropped the node from `frozen`, leaving nothing to say it was ever
		// anything else: the node stayed nailed where it was let go, badge and
		// boosted links included. Measured: grabbing a second node straight
		// after dropping the first did this every time. The pressed node leaves
		// the freeze here, before d3 can read it; the rest of the settle runs on.
		// Whatever the button: a right press is followed by a hold, and thaw()
		// would take a hold on a node still in `frozen` off with the freeze.
		if (n && frozen.delete(n)) {
			delete n.fx;
			delete n.fy;
		}
	}

	window.addEventListener('pointerdown', notePress, true);

	window.addEventListener('mouseup', (e) => {
		if (e.button === 0) endDrag();
	}, true);

	window.addEventListener('mousemove', (e) => {
		if ((dragNode || pressNode) && !(e.buttons & 1)) endDrag();
	}, true);

	// --- pinning ----------------------------------------------------------

	/**
	 * Holding a node where the user put it. d3 reads fx/fy as "this coordinate
	 * is fixed" and stops integrating the node, while every force the node
	 * exerts on its neighbours keeps acting -- so pinning one paper anchors the
	 * cluster around it rather than freezing it.
	 *
	 * The pin lives on the node object, and nodeCache hands the same objects
	 * back on every re-render, so a pin survives a filter change and a late
	 * build phase landing -- exactly the moments when a layout arranged by hand
	 * would otherwise be lost.
	 *
	 * force-graph's drag handler restores fx/fy to whatever they were before
	 * the drag, which gives the two gestures the right shapes for free:
	 * dragging a pinned node MOVES its pin, dragging an unpinned one still
	 * releases it on drop.
	 */
	function isPinned(n) {
		return (n.fx != null || n.fy != null) && n !== heldNode && !frozen.has(n);
	}

	/**
	 * A hold is a pin the user has not agreed to yet: the same fixed
	 * coordinates, worn only while the menu that offers to make it permanent is
	 * open. Without it, a node dropped by the right button would drift away
	 * underneath the menu asking whether to pin it -- and it would be pinned to
	 * wherever it had got to by the time the answer came.
	 *
	 * Deliberately not drawn: a ring means "this node is staying", and a hold
	 * lasts only as long as an open menu.
	 */
	let heldNode = null;

	function hold(n) {
		// Whatever was held before goes back to the layout first. A menu opened
		// over a second node takes the first one's menu down through hideMenu(),
		// which leaves the release to the close chrome answers with -- and that
		// answer never comes for a menu another one replaced. Overwriting the
		// held node instead of releasing it would leave the first fixed for
		// good: a pin with no ring, and no entry anywhere that takes it off.
		release();
		heldNode = n;
		n.fx = n.x;
		n.fy = n.y;
	}

	function release() {
		if (!heldNode) return;
		let n = heldNode;
		heldNode = null;
		delete n.fx;
		delete n.fy;
		// No repaint: a hold draws nothing, so there is nothing to un-draw.
	}

	function pin(n) {
		pinAll([n]);
	}

	/** Several at once, as the P key pins a pick: the repaint and the re-price
	 *  of the links are paid once for the lot rather than once a node. */
	function pinAll(ns) {
		for (let n of ns) {
			// A node pinned during someone else's settle is pinned by the user,
			// and must not be freed when that settle lifts its freeze.
			frozen.delete(n);
			n.fx = n.x;
			n.fy = n.y;
		}
		viewChanged();
		repaint();
		// With the pin pull turned up this node's links have just become the
		// strengthened ones, and d3 has the old prices cached. At 0 nothing
		// about the layout changed, and a settled graph should stay settled.
		if (pinScale()) {
			reinstallLinkStrength();
			reheat();
		}
		for (let n of ns) trace('pin  node=' + n.id + '  fx=' + n.fx + '  held=' + (heldNode ? heldNode.id : 'none') + '  isPinned=' + isPinned(n));
	}

	function unpin(n) {
		unpinAll([n]);
	}

	function unpinAll(ns) {
		for (let n of ns) {
			delete n.fx;
			delete n.fy;
		}
		viewChanged();
		repaint();
		// Before the settle, not after: a settle fixes every free node in place
		// for a couple of ticks, and re-pricing the links while it holds would
		// read the frozen ones as pinned. The reheat this needs is the settle's.
		if (pinScale()) reinstallLinkStrength();
		settle();
	}

	/**
	 * Let go of a node the way a drag lets go of one.
	 *
	 * An unpinned node used to keep the coordinates it was pinned at until
	 * something else stirred the simulation, so "Unpin node" looked like it had
	 * done nothing at all: the ring came off and the graph stood still.
	 *
	 * What it should do instead is settled by what a pin IS. A pinned node was
	 * dragged to where it sits, with the simulation running and the whole
	 * neighbourhood moving to accommodate it, exactly as for any other drag --
	 * the pin only keeps it there afterwards. So at the moment the pin comes off
	 * the graph is in the same state a drop leaves behind, and there is nothing
	 * to invent: unpinning IS the drop, and the right behaviour is the one the
	 * user already knows from dropping a node.
	 *
	 * That means the whole graph relaxes, not just the released node. It is
	 * tempting to fix everything else in place first -- taking one pin out is a
	 * small thing to reshuffle a layout for -- but a freeze is what makes the
	 * two gestures look different rather than alike. A drop shares the strain:
	 * the node moves part of the way and its neighbours move to meet it, which
	 * is why a drop is a small settling motion rather than one node travelling.
	 * Freeze them and the same force has one body to move instead of a dozen,
	 * against anchors that never give ground -- so the node goes further, faster,
	 * and the neighbours it displaced never answer at all.
	 *
	 * All this needs, then, is a drop's energy. force-graph drags at an alpha
	 * TARGET of 0.3, so a dropped node is released into an alpha of about that.
	 * The only way into the engine from out here is d3ReheatSimulation(), which
	 * sets alpha to 1 -- and alpha scales the link, charge and centre-pull
	 * forces, so reheating outright throws the graph around with three times a
	 * drop's push. There is no alpha setter on the public API, so the settle
	 * sheds the difference instead: the graph is fixed where it stands for the
	 * couple of ticks it takes alphaDecay, turned right up, to halve alpha down
	 * to a drop's, and then let go all at once. Nothing moves during the shed --
	 * every node is fixed, including the one being released -- so those two
	 * frames are invisible, and what follows is an ordinary drop.
	 */

	/**
	 * How much of the graph a drag is allowed to set moving, as a fraction of
	 * what force-graph does by itself.
	 *
	 * force-graph drags by holding the layout's alpha TARGET at 0.3 -- a third
	 * of a cold start -- for the whole gesture. Alpha converges on a target and
	 * stays there, so it is not a push the layout spends and recovers from: it
	 * is a tap left running. Every force acts on every node on every tick for as
	 * long as the pointer is down, which is why dragging one paper across a
	 * settled graph churns the entire picture, and why no stopping threshold can
	 * answer it -- a threshold says when motion ends, and this is what keeps
	 * refilling it.
	 *
	 * The tap itself is out of reach: force-graph re-exports d3AlphaMin, decay
	 * and velocity decay from the simulation, but not the alpha target, and the
	 * drag sets it from inside. What IS in reach is the other half of how far a
	 * force moves a node -- the velocity decay, which is how much of its
	 * accumulated velocity a node keeps from one tick to the next. Damping that
	 * for the length of the gesture leaves the forces where they are and takes
	 * the travel out of them, and it is honest about what is being asked: not
	 * "cool the layout down" but "hold the rest of the graph still while I move
	 * this one".
	 *
	 * The carried node is unaffected, which is what makes this work at all: the
	 * drag writes its coordinates directly rather than pushing it with a force.
	 *
	 * So: 1 is force-graph's own behaviour, and 0 holds everything but the node
	 * in your hand. The drop is scaled by the same number -- see dropAlpha() --
	 * because a drag that stirs nothing should not let go like one that does.
	 */
	function dragEnergy() {
		let v = Number(elDragAlpha.value);
		return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : DRAG_ENERGY_DEFAULT;
	}

	/** Calm by default. force-graph's 0.3 is tuned for a graph of dozens, where
	 *  every node moving IS the answer to a drag; on a collection of thousands
	 *  it reads as the picture coming apart in your hand. */
	const DRAG_ENERGY_DEFAULT = 0.2;

	/** force-graph's own velocity decay, which the classic layout runs at. */
	const VELOCITY_DECAY = 0.3;

	/**
	 * The even layout's. PULL and CHARGE are forty times stiffer than what 0.3
	 * was picked for: at 0.3 a node overshot its place and came back every four
	 * or five ticks, neighbours fed each other's swings, and any reheat blew a
	 * settled graph apart before it cooled. The forces are the same, so they
	 * balance in the same places. More than this and the links run out of
	 * ticks to gather their papers in.
	 */
	const EVEN_DECAY = 0.7;

	/**
	 * The velocity decay the layout on screen runs at. Turned up, the centre
	 * pull packs the disc tighter and every force in it gets stiffer by the
	 * same factor, so what a node keeps of its velocity is divided by it.
	 */
	function layoutDecay() {
		if (classic()) return VELOCITY_DECAY;
		return 1 - (1 - EVEN_DECAY) / Math.max(1, centerScale());
	}

	/**
	 * The velocity decay a drag runs at. A node keeps (1 - d) of its velocity
	 * per tick, so under a sustained force it settles at a speed of (1 - d) / d
	 * -- which is why the far end is 1 and not something short of it: at 1 the
	 * velocity is spent every tick and nothing but the carried node travels.
	 * Never looser than the layout itself, or a drag would set it ringing.
	 */
	function dragDecay() {
		return Math.max(layoutDecay(), VELOCITY_DECAY + (1 - VELOCITY_DECAY) * (1 - dragEnergy()));
	}

	/** force-graph's own alpha target while a node is dragged, and so the alpha
	 *  a dropped node would be released into if nothing scaled it. */
	const DROP_ALPHA_FULL = 0.3;

	/** What a drop is worth at this energy. */
	function dropAlpha() {
		return DROP_ALPHA_FULL * dragEnergy();
	}

	// Alpha is multiplied by (1 - decay) per tick, so this sheds it in halves:
	// two ticks take 1 down to 0.25.
	const SHED_DECAY = 0.5;

	// The other end a shed can be aimed at: far enough below d3's own alphaMin
	// that the ticks after the release move nothing anyone can see. Ten ticks of
	// halving, a sixth of a second -- and that is the whole life of the freeze,
	// which is what keeps a freeze out of the way of whatever the user does next.
	const SPENT_ALPHA = 0.001;

	/** Ticks of halving it takes to bring alpha from 1 down to `target`. */
	function shedTicks(target) {
		return Math.ceil(Math.log(target) / Math.log(1 - SHED_DECAY));
	}

	// Fixed for the length of the shed, and not by the user. isPinned() has to
	// see through this, or every node would wear a pin ring for those two frames.
	let frozen = new Set();

	// Ticks of shed left to run, and the alpha decay the graph runs at when it
	// is not shedding.
	let shedLeft = 0;
	let settleDecay = null;

	/**
	 * Fix the graph where it stands, spend alpha down to `target` over the few
	 * ticks that takes, and let go of everything at once. `freeID` names the one
	 * node left free to move while the rest are held.
	 *
	 * A shed always ENDS, and quickly -- ten ticks at the outside. That is not
	 * only about how the release looks: a frozen node carries fx/fy, and a drag
	 * begun while the graph is frozen drags one node against a picture nailed to
	 * the canvas. A freeze that outlived its shed would take the answer out of
	 * every gesture the user made next.
	 */
	function shedTo(target, freeID = null) {
		if (!fg) return;
		// A static layout has no motion to spend down. Freezing it would fix
		// every node with fx/fy and then rely on an engine stop to let go
		// again -- a whole mechanism standing in for the nothing that would
		// otherwise happen. See perfEngine().
		if (!PERF.physics) return;
		thaw();
		for (let n of drawnNodes) {
			if (n.id === freeID) continue;
			if (n.fx != null || n.fy != null) continue;
			n.fx = n.x;
			n.fy = n.y;
			frozen.add(n);
		}
		if (!frozen.size) return;
		shedLeft = shedTicks(target);
		settleDecay = fg.d3AlphaDecay();
		fg.d3AlphaDecay(SHED_DECAY).d3ReheatSimulation();
	}

	/**
	 * A drop's energy is the drag's, whatever the panel has made that -- the
	 * whole point of this one is to let go of a node the way a drag lets go of
	 * one. Floored at SPENT_ALPHA because a shed has to have an end to count
	 * down to: at 0 there is no motion to spend, and shedTicks() would ask for
	 * an infinite number of ticks to spend it over.
	 */
	function settle() {
		shedTo(Math.max(dropAlpha(), SPENT_ALPHA));
	}

	/**
	 * Take a just-added paper into the layout without moving the layout.
	 *
	 * Adding turns a ghost into a held item, which is a different id -- so
	 * force-graph is handed a changed node set and sets alpha to 1, which would
	 * re-anneal the whole picture. Nothing about the derivation changed, though:
	 * the same papers cite the same work. placeAdopted() has already put the new
	 * node where the ghost stood, so there is nothing left to arrange -- this
	 * spends that alpha against a frozen graph instead of letting it be paid out
	 * in motion, and leaves the new node itself free for those few ticks so the
	 * collide force can nudge it off anything it landed on.
	 */
	function holdStill(freeID) {
		shedTo(SPENT_ALPHA, freeID);
	}

	/**
	 * One tick of the shed, counted rather than watched, because alpha cannot be
	 * read back from out here -- which comes to the same thing, since the decay
	 * is fixed and the starting alpha is always 1. When the count runs out the
	 * graph is handed back, and from there this is a drop: alpha decaying from
	 * 0.3-ish to nothing over the engine's ordinary cooldown, every node free.
	 */
	function shed() {
		holdForCollide();
		holdEnergy();
		if (!shedLeft || --shedLeft > 0) return;
		thaw();
	}

	/**
	 * Keep the engine running while circles are still being pulled apart, and
	 * while a node is being carried.
	 *
	 * The drag is the one that needs saying. force-graph drags by raising the
	 * alpha TARGET to 0.3 and restarting its countdown -- but alpha itself only
	 * climbs toward a target one tick at a time, and force-graph asks whether
	 * alpha is under d3AlphaMin BEFORE it ticks. A layout that stopped because
	 * it came to rest is still under it, so the engine was stopped again on the
	 * very frame the drag restarted it: the node followed the pointer and not
	 * one neighbour answered. So a carried node lifts the floor to 0 for as
	 * long as it is carried, set from onNodeDrag itself because a stopped
	 * engine has no tick to set it from; the first tick after the drop puts
	 * it back, and the drop's alpha decays under it as any other layout's does.
	 *
	 * The collision half gives way to the panel. Asked to stop sooner than
	 * ALPHA_MIN, the layout stops, overlaps and all: that is what asking for an
	 * early stop means, and holding on for them is what kept a dropped node's
	 * neighbours shuffling for the whole of cooldownTime on a dense graph.
	 *
	 * Per tick, from the engine's own tick hook, and cheap: d3AlphaMin is one
	 * of the props force-graph reads live without re-running anything, and it
	 * is only set when the answer changes. A graph whose overlaps never quite
	 * resolve runs to cooldownTime exactly as every graph did before ALPHA_MIN,
	 * so this can make a layout stop later than alpha alone would say, and
	 * never later than it used to.
	 */
	function holdForCollide() {
		if (!fg) return;
		// A hold is a layout that does not stop, so there is no floor to stop
		// under. Same for a carried node, and for circles still being pushed
		// apart -- see the note above.
		let floor = holdLevel() ? 0 : stopAlpha();
		let want = dragNode || (PERF.collide && collideBusy && floor <= ALPHA_MIN) ? 0 : floor;
		if (want === alphaMinNow) return;
		alphaMinNow = want;
		fg.d3AlphaMin(want);
	}

	/** Give the graph its freedom back, and its cooling schedule. Idempotent,
	 *  and the engine's stop handler too, so a settle cannot outlive the run it
	 *  was started for. */
	function thaw() {
		if (fg && settleDecay !== null) fg.d3AlphaDecay(settleDecay);
		shedLeft = 0;
		settleDecay = null;
		if (!frozen.size) return;
		for (let n of frozen) {
			delete n.fx;
			delete n.fy;
		}
		frozen.clear();
	}

	/**
	 * One tick of the engine. shed() is what a tick has always run; the flag is
	 * what the name pass and the first fit read.
	 */
	function engineTicked() {
		engineLive = true;
		engineDue = false;
		shed();
	}

	/**
	 * The layout has come to rest -- cooled, timed out, or, in the static mode,
	 * struck: a burst is run inside the update and "stops" on the frame after,
	 * with no tick in between, so this is told of it all the same.
	 *
	 * thaw() first, as the stop always did: the safety net for a settle whose
	 * shed never finished. Then the frame the names are owed -- see labelSlack()
	 * -- because force-graph draws nothing more once the engine has stopped and
	 * the last frame it drew was judged as a moving one. And the first time a
	 * finished graph comes to rest, it is put in view: see firstFit().
	 */
	function engineStopped() {
		thaw();
		engineLive = false;
		engineDue = false;
		repaint();
		firstFit();
	}

	/** force-graph stops redrawing once the simulation has cooled, so a change
	 *  that is purely visual has to announce itself. Re-setting a visual
	 *  accessor is what marks the canvas dirty. */
	function repaint() {
		if (fg) fg.nodeCanvasObject(drawNode);
	}

	// --- groups -----------------------------------------------------------

	/**
	 * An anchor planted on the canvas that pulls in whatever a mask picks out.
	 *
	 * The layout arranges papers by citation, which is the point of it -- but
	 * that leaves "where do this author's papers actually sit" answered by
	 * scattering them across the picture. A group answers it instead: plant a
	 * flag, say what belongs there, and they come.
	 *
	 * The masks are the panel's masks, down to the completion list -- but where
	 * the panel's decide what is DRAWN, a group's decide only what is PULLED.
	 * Nothing enters or leaves the graph for a group: the papers it names are
	 * the same papers, standing somewhere else. So the two stacks compose the
	 * way you would want -- a group naming something the panel has already
	 * filtered away simply pulls nothing, because a node that is not there has
	 * no position to change.
	 *
	 * Held items only, for the same reason the panel's masks are held-item
	 * only: an outside reference is a DOI and, with lookup on, a title. It has
	 * no author or year to be grouped by, and it follows the papers that cite
	 * it in any case.
	 */
	let groups = [];             // { id, x, y, filters }; x/y in GRAPH coords
	let groupSeq = 0;
	let groupOf = new Map();     // node id -> { x, y, k }: where it is pulled, how hard
	let facetCache = new Map();  // node id -> facets, for the nodes on screen

	/**
	 * Which point each node is being pulled to. Recomputed whenever the anchors
	 * or the nodes on screen change, and never per tick: a mask match is a
	 * string comparison per facet per filter, and the force runs sixty times a
	 * second over every node in the graph.
	 *
	 * A node caught by two groups is pulled to the point midway between them,
	 * as hard as the two of them together. That is both what the arithmetic
	 * falls out as (two springs on one body are one spring at their weighted
	 * centre) and the honest picture: it belongs to both, so it sits between
	 * them rather than picking a side. The weighting is kept even though every
	 * anchor now pulls at the same strength -- it is what the sum below already
	 * means, and it is the line that would have to be right again the moment an
	 * anchor gets a weight of its own back.
	 *
	 * With the slider at nothing every anchor is skipped outright rather than
	 * recorded with a strength of zero: a group that pulls nothing leaves
	 * nothing behind.
	 */
	function assignGroups() {
		let next = new Map();
		let pull = groupScale();
		for (let g of groups) {
			if (!g.filters.length || !pull) continue;
			for (let [id, f] of facetCache) {
				if (!Filters.matchesAll(g.filters, f)) continue;
				let at = next.get(id);
				if (at) {
					at.x += g.x * pull;
					at.y += g.y * pull;
					at.k += pull;
				}
				else next.set(id, { x: g.x * pull, y: g.y * pull, k: pull });
			}
		}
		for (let at of next.values()) {
			at.x /= at.k;
			at.y /= at.k;
			if (at.k > GROUP_PULL_MAX) at.k = GROUP_PULL_MAX;
		}
		groupOf = next;
	}

	/** How many nodes on screen an anchor is actually pulling -- which is what
	 *  its card reports, because a mask that matches nothing looks identical to
	 *  one that has not been typed yet. */
	function groupSize(g) {
		if (!g.filters.length) return 0;
		let n = 0;
		for (let f of facetCache.values()) if (Filters.matchesAll(g.filters, f)) n++;
		return n;
	}

	/**
	 * Planting an anchor, moving one or changing what it names is a request to
	 * REARRANGE: nodes have to travel, sometimes the width of the graph. So
	 * this reheats outright rather than shedding down to a drop's alpha the way
	 * unpinning does -- a drop asks the layout to absorb one node's new
	 * position, and this asks it to answer a force that was not there before.
	 */
	function groupsChanged() {
		// Every change to an anchor the tab would save comes through here --
		// named, re-masked, moved, removed, or pulled harder -- so this is
		// where the tab is told. A flag just planted names nothing yet, and is
		// not saved until it does.
		viewChanged();
		let before = groupOf;
		assignGroups();
		if (!fg) return;
		repaint();
		// Nothing is being pulled anywhere new: an anchor planted and thrown
		// away before it named anything, or one removed that never matched a
		// paper. The flag has to be un-drawn, but shaking a settled layout to
		// say so would be a strange thing to do.
		if (sameTargets(before, groupOf)) return;
		// A settle in flight has half the graph fixed in place; it would sit
		// out exactly the rearrangement being asked for.
		thaw();
		reheat();
	}

	function sameTargets(a, b) {
		if (a.size !== b.size) return false;
		for (let [id, at] of a) {
			let bt = b.get(id);
			if (!bt || bt.x !== at.x || bt.y !== at.y || bt.k !== at.k) return false;
		}
		return true;
	}

	/**
	 * The flag itself: a mast planted at the anchor with a pennant at the top,
	 * and what it pulls written beside it. Sized in screen pixels like the node
	 * labels are, so it stays a flag at any zoom instead of swelling into a
	 * banner. Drawn even while the graph is dimmed by an isolation -- it is
	 * furniture rather than data, and a flag you cannot see is one you cannot
	 * find your way back to.
	 */
	const FLAG_MAST = 16;      // screen px from the anchor to the top of the mast
	const FLAG_FLY = 9;        // screen px along the pennant
	const FLAG_DROP = 6;       // screen px the pennant hangs down the mast
	const FLAG_DOT = 2.5;      // screen px, the anchor point itself
	const FLAG_LABEL_PX = 11;

	/**
	 * Drawn in screen pixels, with the graph's transform off the canvas -- see
	 * enterScreenSpace(). Every number in a flag was already a screen pixel
	 * divided back into graph units at the last moment, so this is the space it
	 * was always written in; and the caption went out at a deep zoom before the
	 * node names did, being the smaller type of the two.
	 */
	function drawGroups(ctx, globalScale) {
		if (!groups.length) return;
		let theme = themeColors();
		let o = screenOrigin(globalScale);
		enterScreenSpace(ctx, globalScale);
		for (let g of groups) {
			let gx = g.x * globalScale - o.ox;
			let gy = g.y * globalScale - o.oy;
			let top = gy - FLAG_MAST;
			ctx.beginPath();
			ctx.arc(gx, gy, FLAG_DOT, 0, 2 * Math.PI);
			ctx.fillStyle = theme.fg;
			ctx.fill();
			ctx.beginPath();
			ctx.moveTo(gx, gy);
			ctx.lineTo(gx, top);
			ctx.lineWidth = 1.5;
			ctx.strokeStyle = theme.fg;
			ctx.stroke();
			ctx.beginPath();
			ctx.moveTo(gx, top);
			ctx.lineTo(gx + FLAG_FLY, top + FLAG_DROP / 2);
			ctx.lineTo(gx, top + FLAG_DROP);
			ctx.closePath();
			ctx.fillStyle = theme.fg;
			ctx.fill();

			let label = groupLabel(g);
			ctx.font = FLAG_LABEL_PX + 'px sans-serif';
			ctx.textAlign = 'left';
			ctx.textBaseline = 'middle';
			let x = gx + FLAG_FLY + 4;
			let y = top + FLAG_DROP / 2;
			// Halo first, for the same reason the node labels have one: this
			// text lands over whatever the anchor gathered.
			ctx.lineJoin = 'round';
			ctx.lineWidth = FLAG_LABEL_PX * 0.3;
			ctx.strokeStyle = theme.halo;
			ctx.strokeText(label, x, y);
			ctx.fillStyle = g.filters.length ? theme.fg : theme.muted;
			ctx.fillText(label, x, y);
		}
		ctx.restore();
	}

	/** How much room a flag's own text takes, in screen px, for the placement
	 *  pass to reserve. Measured through the same per-name cache the node
	 *  labels use -- a group's text changes only when its masks do. */
	function flagLabelWidth(g, ctx) {
		let text = groupLabel(g);
		if (g._labelMeasured !== text) {
			ctx.font = LABEL_REF_PX + 'px sans-serif';
			g._labelPer = ctx.measureText(text).width / LABEL_REF_PX;
			g._labelMeasured = text;
		}
		return FLAG_LABEL_PX * g._labelPer;
	}

	/** What the flag says: the masks it pulls by, or the invitation to say. */
	function groupLabel(g) {
		if (!g.filters.length) return t('group-flag-empty');
		return g.filters.map(Filters.describe).join(' + ');
	}

	/**
	 * The flag under the pointer, if any.
	 *
	 * Measured against the middle of the mast rather than the anchor: the
	 * graphic stands above the point it marks, and aiming at a flag means
	 * aiming at the flag. Generous, because it is small -- but not so generous
	 * that a right-click meaning "group here" lands on a neighbour instead.
	 */
	const FLAG_HIT_PX = 18;

	function groupAt(event) {
		if (!fg || !groups.length) return null;
		let r = elGraph.getBoundingClientRect();
		let px = event.clientX - r.left;
		let py = event.clientY - r.top;
		let best = null;
		let bestD = FLAG_HIT_PX * FLAG_HIT_PX;
		for (let g of groups) {
			let p = fg.graph2ScreenCoords(g.x, g.y);
			let dx = p.x - px;
			let dy = (p.y - FLAG_MAST / 2) - py;
			let d = dx * dx + dy * dy;
			if (d > bestD) continue;
			bestD = d;
			best = g;
		}
		return best;
	}

	/** Where an event points, in graph coordinates. */
	function graphAt(event) {
		let r = elGraph.getBoundingClientRect();
		return fg.screen2GraphCoords(event.clientX - r.left, event.clientY - r.top);
	}

	/**
	 * Picking a flag up, and clicking one.
	 *
	 * An anchor is a position, so moving it should be the gesture that moves
	 * anything: pick it up, put it down. And a flag was the one thing on the
	 * canvas the left button had nothing to say about -- the click that lands
	 * on the empty canvas beside it gives the whole graph back, which is the
	 * opposite of what someone aiming at a flag meant. So the press decides
	 * between the two on the way up: it travelled, and it was a drag; it did
	 * not, and it was a click asking the flag what can be done with it.
	 *
	 * Both are intercepted on the container in the capture phase, because the
	 * two layers underneath both want this press: d3-zoom reads a left drag on
	 * the canvas as a pan, and force-graph's own pointer bookkeeping would
	 * raise a background click on the way up and clear the isolation. The
	 * canvas is a child of the container, so capture reaches it first -- but
	 * force-graph's listeners are on the container ITSELF, registered when the
	 * graph is built and therefore after these, which is why swallowing has to
	 * be immediate rather than merely stopping the propagation.
	 *
	 * The mouse events are a second door onto the same press. Preventing a
	 * pointerdown's default is supposed to suppress them and d3-zoom listens
	 * for mousedown rather than pointerdown, so a browser that disagreed would
	 * pan the canvas out from under the flag being dragged. Swallowing them
	 * while a drag is live costs one comparison and closes the question.
	 */
	const FLAG_DRAG_PX = 4;   // screen px of travel before a press is a drag
	let flagDrag = null;      // { g, id, dx, dy, x, y, moved }

	function flagDown(e) {
		if (flagDrag || e.button !== 0 || !fg) return;
		let g = groupAt(e);
		if (!g) return;
		let at = graphAt(e);
		// Carried by the offset it was grabbed at, so a flag taken by its
		// pennant is not snatched down to the pointer: the hit box stands a
		// mast's height above the anchor, and what is being moved is the
		// graphic the user is looking at.
		flagDrag = {
			g, id: e.pointerId,
			dx: g.x - at.x, dy: g.y - at.y,
			x: e.clientX, y: e.clientY,
			moved: false,
		};
		// So the drag survives the pointer leaving the pane -- and so the moves
		// and the release come back to this element, ahead of force-graph's
		// listeners on it.
		elGraph.setPointerCapture(e.pointerId);
		swallow(e);
	}

	function flagMove(e) {
		if (!flagDrag || e.pointerId !== flagDrag.id) return;
		swallow(e);
		// A press that has not travelled is still a click: the threshold is
		// what keeps a hand that shifts on the button from nudging the anchor a
		// pixel sideways instead of opening the menu.
		if (!flagDrag.moved
			&& Math.abs(e.clientX - flagDrag.x) < FLAG_DRAG_PX
			&& Math.abs(e.clientY - flagDrag.y) < FLAG_DRAG_PX) return;
		flagDrag.moved = true;
		let at = graphAt(e);
		flagDrag.g.x = at.x + flagDrag.dx;
		flagDrag.g.y = at.y + flagDrag.dy;
		// The flag follows the pointer and the papers wait for the drop.
		// Dragging them along would mean reheating the layout on every frame of
		// the gesture, and what is being aimed at is where the flag ends up,
		// not the cloud chasing it there.
		repaint();
	}

	function flagUp(e) {
		if (!flagDrag || e.pointerId !== flagDrag.id) return;
		let { g, moved } = flagDrag;
		flagDrag = null;
		swallow(e);
		// Somewhere new is a rearrangement, and groupsChanged() is what asks
		// the layout for one. Nowhere new is a click, answered with the flag's
		// own menu -- the entries the right button already offers over it,
		// which is everything there is to do to an anchor.
		if (moved) groupsChanged();
		else openMenu(groupEntries(g, e), e);
	}

	// A capture lost mid-gesture -- a pen leaving the tablet, the pane going
	// away underneath the pointer -- never sends the release. The flag keeps
	// wherever it had got to, because that is where the user last saw it.
	function flagCancel(e) {
		if (!flagDrag || e.pointerId !== flagDrag.id) return;
		let moved = flagDrag.moved;
		flagDrag = null;
		if (moved) groupsChanged();
	}

	function flagGuard(e) {
		if (flagDrag) swallow(e);
	}

	function swallow(e) {
		e.preventDefault();
		e.stopImmediatePropagation();
	}

	elGraph.addEventListener('pointerdown', flagDown, true);
	elGraph.addEventListener('pointermove', flagMove, true);
	elGraph.addEventListener('pointerup', flagUp, true);
	elGraph.addEventListener('pointercancel', flagCancel, true);
	for (let type of ['mousedown', 'mousemove', 'mouseup']) {
		elGraph.addEventListener(type, flagGuard, true);
	}

	/**
	 * A click that wobbles is still a click.
	 *
	 * force-graph calls a mouse press a drag the moment the pointer moves at
	 * all while a button is down -- one pixel is enough -- and a press it has
	 * called a drag raises no click on the way up. So a hand that shifts on
	 * the button while clicking a paper picks nothing. The node itself is more
	 * forgiving: d3-drag does not report it carried until it has travelled
	 * 5px. This lends the click the same allowance, by keeping the pointer
	 * moves that stay inside it from reaching force-graph at all.
	 *
	 * Only force-graph's pointermove is held back. d3-drag and d3-zoom listen
	 * for mousemove, so the node still follows the hand and a pan still pans;
	 * and force-graph's hover keeps the spot the press landed on, which is the
	 * node the click should go to anyway. Once the pointer has left the
	 * allowance it is a drag for the rest of the press, whatever it does next.
	 *
	 * Registered after the flag's listeners, which swallow their own press
	 * before it gets here.
	 */
	const CLICK_SLOP_PX = 5;  // screen px a press may travel and still click
	let clickPress = null;    // { id, x, y }, until the pointer leaves the slop

	elGraph.addEventListener('pointerdown', (e) => {
		clickPress = { id: e.pointerId, x: e.clientX, y: e.clientY };
	}, true);

	elGraph.addEventListener('pointermove', (e) => {
		if (!clickPress || e.pointerId !== clickPress.id) return;
		if (Math.hypot(e.clientX - clickPress.x, e.clientY - clickPress.y) > CLICK_SLOP_PX) {
			clickPress = null;
			return;
		}
		e.stopImmediatePropagation();
	}, true);

	// On window, so a release outside the pane still ends the press.
	for (let type of ['pointerup', 'pointercancel']) {
		window.addEventListener(type, (e) => {
			if (clickPress && e.pointerId === clickPress.id) clickPress = null;
		}, true);
	}

	/**
	 * A flag's own two entries: what it names, and whether it stays. Offered
	 * both by a left click on the flag and by the canvas menu when the right
	 * click landed on one, because they are the same question asked twice.
	 */
	function groupEntries(g, event) {
		return [{
			icon: 'edit',
			label: t('menu-edit-group'),
			hint: t('menu-edit-group-hint'),
			run: () => openGroup(g, event),
		}, {
			// Not the trash: removing an anchor throws away a way of reading the
			// graph, never a paper.
			icon: 'minus-circle',
			label: t('menu-remove-group'),
			hint: t('menu-remove-group-hint'),
			run: () => removeGroup(g),
		}];
	}

	// --- a group's card ---------------------------------------------------

	/**
	 * The anchor being edited, and the only thing the card below describes. A
	 * group is planted and named in one gesture, so "Group here" opens this on
	 * a flag that names nothing yet -- and closing it without naming anything
	 * throws that flag away, because a half-made gesture should leave nothing
	 * behind.
	 */
	let editingGroup = null;

	function addGroup(event) {
		if (!fg) return;
		let at = graphAt(event);
		let g = { id: ++groupSeq, x: at.x, y: at.y, filters: [] };
		groups.push(g);
		openGroup(g, event);
		repaint();
	}

	function openGroup(g, event) {
		hideAction();
		editingGroup = g;
		// "here" is only true of the flag being planted; on one already stood
		// up the card is about the group, not about the click that opened it.
		elGroupTitle.textContent = t(g.filters.length ? 'group-existing' : 'group-here');
		groupBox.load(g.filters);
		syncGroupNote();
		elGroup.hidden = false;
		positionAt(elGroup, event);
		elGroupInput.focus();
	}

	function closeGroup() {
		if (!editingGroup) return;
		let g = editingGroup;
		editingGroup = null;
		elGroup.hidden = true;
		hideSuggest();
		// A flag that names nothing pulls nothing and says nothing. It is the
		// gesture half-made, not a group, so the card takes it with it.
		if (!g.filters.length) removeGroup(g);
	}

	function removeGroup(g) {
		let i = groups.indexOf(g);
		if (i < 0) return;
		groups.splice(i, 1);
		if (editingGroup === g) {
			editingGroup = null;
			elGroup.hidden = true;
			hideSuggest();
		}
		groupsChanged();
	}

	function syncGroupNote() {
		if (!editingGroup) return;
		let n = groupSize(editingGroup);
		// Read out here rather than inside the t() call: the .ftl coverage check
		// in tools/test-cjs-shim.js scans a message call as far as its first
		// close paren, so a call nested in the arguments hides the two ids after
		// it and they read as strings nothing asks for.
		let pulls = groupScale() > 0;
		// Three things it can be saying: nothing has been named yet, these papers
		// are being gathered, or these papers are named and left where they are.
		elGroupSub.textContent = !editingGroup.filters.length
			? t('group-empty')
			: t(pulls ? 'group-pulls' : 'group-names', { count: n });
	}

	/**
	 * A group's own mask stack. Its candidates come from what is on screen,
	 * narrowed by this group's other masks: an anchor can only pull nodes that
	 * exist, so a value the panel has already filtered away would be a
	 * completion for a mask that pulls nothing.
	 */
	let groupBox = filterBox({
		input: elGroupInput,
		chips: elGroupChips,
		candidates: groupCandidates,
		onChange: () => {
			if (!editingGroup) return;
			editingGroup.filters = groupBox.filters().slice();
			groupsChanged();
			syncGroupNote();
		},
	});

	function groupCandidates(skip) {
		let filters = groupBox.filters();
		let out = [];
		for (let f of facetCache.values()) {
			let ok = true;
			for (let i = 0; i < filters.length && ok; i++) {
				if (i !== skip && !Filters.matches(filters[i], f)) ok = false;
			}
			if (ok) out.push(f);
		}
		return out;
	}

	/**
	 * The card is dragged by its title.
	 *
	 * It opens at the pointer, which is exactly where the flag it describes was
	 * just planted -- so the one thing it is certain to cover is the thing you
	 * are looking at while you decide what belongs there. Every other floating
	 * thing in this page can be dismissed and re-opened somewhere better; this
	 * one is being typed into, and dismissing it is not free.
	 *
	 * Pointer capture, so a fast drag that outruns the title bar keeps the
	 * card rather than dropping it under the cursor.
	 */
	let cardDrag = null;

	elGroupTitle.addEventListener('pointerdown', (e) => {
		if (e.button !== 0) return;
		let r = elGroup.getBoundingClientRect();
		cardDrag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
		try {
			elGroupTitle.setPointerCapture(e.pointerId);
		}
		catch (err) { /* no capture, just a draggier drag */ }
		// Otherwise the gesture selects the title text instead of moving it.
		e.preventDefault();
	});

	elGroupTitle.addEventListener('pointermove', (e) => {
		if (!cardDrag) return;
		// Clamped the way positionAt() clamps: a card dragged off the edge
		// would take the handle it is dragged by with it.
		let w = elGroup.offsetWidth;
		let h = elGroup.offsetHeight;
		elGroup.style.left = Math.max(4,
			Math.min(e.clientX - cardDrag.dx, window.innerWidth - w - 8)) + 'px';
		elGroup.style.top = Math.max(4,
			Math.min(e.clientY - cardDrag.dy, window.innerHeight - h - 8)) + 'px';
	});

	for (let type of ['pointerup', 'pointercancel']) {
		elGroupTitle.addEventListener(type, () => {
			cardDrag = null;
		});
	}

	el('group-close').addEventListener('click', closeGroup);
	el('group-remove').addEventListener('click', () => {
		if (editingGroup) removeGroup(editingGroup);
	});

	// Clicking away is the other way out, and it means the same as Done: the
	// masks are committed as they are picked, so there is nothing in the card
	// left to save. The completion list is a sibling of the card rather than a
	// child of it, so a click on a row has to be spared explicitly.
	window.addEventListener('pointerdown', (e) => {
		if (elGroup.hidden) return;
		if (elGroup.contains(e.target) || elSuggest.contains(e.target)) return;
		closeGroup();
	}, true);

	// --- the node context menu --------------------------------------------

	/**
	 * Which of the two menus a node gets, and it turns on what the node IS.
	 *
	 * A held node is a Zotero item, and the menu for a Zotero item already
	 * exists: the one the library window opens over a row. Everything this page
	 * used to offer a held item was a thinner copy of an entry in that menu --
	 * select it, open its file, open its URL -- and a thinner copy is the worst
	 * kind, because it drifts. So a held node asks chrome for the real thing;
	 * see openNativeMenu() and lib/nodeMenu.js.
	 *
	 * An outside reference is not an item and has no such menu to ask for. It
	 * keeps this page's own, which is where its two entries live: resolving the
	 * identifier, and adding the paper the library does not hold.
	 *
	 * Both end with the same questions about the picture rather than the paper
	 * -- what this node is next to, and where it sits -- because a reference
	 * outside the collection has both as much as a held item does.
	 */
	function showMenu(n, event) {
		if (!n.ghost) {
			openNativeMenu(n, event);
			return;
		}
		let entries = ghostMenu(n);
		for (let entry of isolateEntries(n)) entries.push(entry);
		entries.push(pinEntry(n));
		openMenu(entries, event);
	}

	/**
	 * Zotero's own item context menu, opened over the graph.
	 *
	 * It has to be built and opened in chrome: it is a XUL <menupopup> in the
	 * main window, and this page is content. So the entries this plugin adds to
	 * the bottom of it cross the bridge as data -- an icon name, a label, a
	 * hint -- and what each one DOES stays here, in a run() kept against the id
	 * chrome hands back when that entry is picked.
	 *
	 * Screen coordinates rather than client ones: the popup is placed by a
	 * window that knows nothing of this document's offset inside it, and
	 * screenX/screenY is what core's own reader hands across for the same
	 * reason.
	 */
	let nativeRuns = new Map();
	let nativeOpen = false;

	function openNativeMenu(n, event) {
		// Dismisses whatever was open -- this page's own menu, or a native one
		// still up -- and with it the hold that menu was carrying.
		hideMenu();
		hideAction();
		nativeRuns.clear();
		// A right click inside the pick acts on the whole pick; one outside it
		// takes the pick with it first. That is what every item tree does,
		// Zotero's included, and it is the only reading that makes "Add to
		// Collection" over four ringed nodes mean the four of them.
		if (!isPicked(n)) {
			paneEngaged = true;
			setPicked(new Set([n.id]));
		}
		let entries = isolateEntries(n);
		entries.push(pinEntry(n));
		let wire = entries.map((entry, i) => {
			let id = 'e' + i;
			nativeRuns.set(id, entry.run);
			return { id, icon: entry.icon, label: entry.label, hint: entry.hint || null };
		});
		nativeOpen = true;
		trace('openNativeMenu  node=' + n.id + '  entries=' + wire.length + '  pinnedNow=' + isPinned(n));
		emit({
			type: 'node-menu',
			// The pick, which the line above has just made sure this node is
			// part of -- so a menu over one of four ringed nodes is a menu
			// about all four, exactly as it is in the library.
			itemIDs: pickedItemIDs(),
			x: event ? event.screenX : 0,
			y: event ? event.screenY : 0,
			entries: wire,
		});
	}

	/**
	 * The menu the canvas itself gets, where there is no node under the
	 * pointer. Both of its entries are about the picture as a whole: how it is
	 * framed, and where things belong in it.
	 *
	 * Over a flag it offers that flag's own two entries instead of a second
	 * "Group here". Planting one anchor on top of another makes two flags that
	 * cannot be told apart on screen, and the click that would do it is far
	 * more likely to have meant the one already there.
	 */
	function showCanvasMenu(event) {
		let entries = [{
			icon: 'zoom-to-fit',
			label: t('menu-zoom-to-fit'),
			hint: t('menu-zoom-to-fit-hint'),
			run: reframeAsked,
		}, gapsEntry()];
		let g = groupAt(event);
		if (g) {
			for (let entry of groupEntries(g, event)) entries.push(entry);
		}
		else {
			entries.push({
				icon: 'group-here',
				label: t('menu-group-here'),
				hint: t('menu-group-here-hint'),
				run: () => addGroup(event),
			});
		}
		// Last, being about the whole picture rather than any spot on it.
		for (let entry of exportEntries()) entries.push(entry);
		openMenu(entries, event);
	}

	/**
	 * The two exports, as entries -- for the canvas menu, and for the menu the
	 * bar's Export button opens, which is these two and nothing else. Off on an
	 * empty canvas, where there is no picture to save.
	 */
	function exportEntries() {
		let empty = !fg || !fg.graphData().nodes.length;
		return [{
			icon: 'export',
			label: t('menu-export-svg'),
			hint: t('menu-export-svg-hint'),
			disabled: empty,
			run: () => exportGraph('svg'),
		}, {
			icon: 'export',
			label: t('menu-export-graphml'),
			hint: t('menu-export-graphml-hint'),
			disabled: empty,
			run: () => exportGraph('graphml'),
		}];
	}

	/**
	 * The page's own menu, opened at the pointer -- or, given the button it
	 * was asked for from, hung under that button.
	 */
	function openMenu(entries, event, opener) {
		hideAction();
		// A menu replaced rather than dismissed still owes the previous node
		// its freedom.
		release();
		menuFrom(opener || null);
		elMenu.textContent = '';
		for (let entry of entries) {
			elMenu.appendChild(menuItem(entry));
		}
		elMenu.hidden = false;
		if (opener) positionUnder(elMenu, opener);
		else positionAt(elMenu, event);
		// A menu asked for from a button may have been asked for with Enter,
		// and then the arrows have to have somewhere to start from. One raised
		// at the pointer leaves the focus where it was.
		if (opener) focusMenuItem(0);
	}

	/**
	 * Move the focus among the menu's entries that can be picked: `to` is 0
	 * for the first, -1 for the last, and `step` goes on from wherever the
	 * focus is, round the ends.
	 */
	function focusMenuItem(to, step) {
		let items = Array.from(elMenu.querySelectorAll('.menu-item:not([disabled])'));
		if (!items.length) return;
		let at = to < 0 ? items.length + to : to;
		if (step) {
			let from = items.indexOf(document.activeElement);
			at = from < 0 ? (step > 0 ? 0 : items.length - 1) : (from + step + items.length) % items.length;
		}
		items[at].focus();
	}

	// The keys a menu is worked with once the focus is in it. Enter and Space
	// are the entry's own -- each is a button -- and Escape is the window's,
	// which closes the menu before anything else; hideMenu() hands the focus
	// back. Tab leaves, and a menu left behind open would be one more thing to
	// close: it goes, and the focus moves on from the button it hung from.
	elMenu.addEventListener('keydown', (e) => {
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			focusMenuItem(0, e.key === 'ArrowDown' ? 1 : -1);
		}
		else if (e.key === 'Home' || e.key === 'End') {
			e.preventDefault();
			focusMenuItem(e.key === 'Home' ? 0 : -1);
		}
		else if (e.key === 'Tab') hideMenu();
	});

	/**
	 * Which button the menu is hanging from, if it is hanging from one.
	 *
	 * A menu raised by a right click belongs to the spot it was raised at and
	 * to nothing on the page. One opened from a button is that button's: the
	 * button says it has a menu open (aria-expanded), and a second press on it
	 * closes the menu rather than opening it again -- see `menuShut`.
	 */
	let menuFor = null;
	let menuShut = null;

	function menuFrom(button) {
		if (menuFor === button) return;
		if (menuFor) menuFor.setAttribute('aria-expanded', 'false');
		menuFor = button;
		if (menuFor) menuFor.setAttribute('aria-expanded', 'true');
	}

	elExportMenu.addEventListener('click', (e) => {
		// The press this click belongs to found the menu open and closed it,
		// which is the whole of what a second press on a menu button means.
		// `detail` is 0 for Enter and Space, which press nothing.
		if (e.detail && menuShut === elExportMenu) {
			menuShut = null;
			return;
		}
		openMenu(exportEntries(), null, elExportMenu);
	});

	function hideMenu() {
		// Read before the menu goes: a menu worked from the keyboard has the
		// focus inside it, and hiding the focused element drops the focus on
		// the document, a Tab away from the top of the page. It goes back to
		// the button the menu hung from.
		let back = menuFor && elMenu.contains(document.activeElement) ? menuFor : null;
		elMenu.hidden = true;
		menuFrom(null);
		if (back) back.focus();
		// A native menu is chrome's to take down, and chrome answers by saying
		// so -- see zgMenuClosed, which is where the hold is given up in that
		// case. Releasing here as well would hand the node back to the layout
		// while the popup asking whether to pin it was still on screen.
		if (nativeOpen) {
			nativeOpen = false;
			emit({ type: 'node-menu-close' });
			return;
		}
		// Every way out of this page's own menu comes through here -- Escape, a
		// click on the canvas, picking an entry, a rebuild landing -- so this is
		// the one place the hold has to be given up. Picking "Pin node here"
		// releases and then re-fixes the node at coordinates nothing has had a
		// chance to change, which is the same spot.
		release();
	}

	/**
	 * One row: Zotero's own icon for the gesture, then what it is called.
	 *
	 * Every entry carries an icon, and a name icons.js does not know still draws
	 * an empty box of the same width -- a column where some labels are indented
	 * past an icon and others start at the edge reads as two lists, not one.
	 */
	function menuItem({ icon, label, hint, disabled, run }) {
		let b = document.createElement('button');
		b.type = 'button';
		b.className = 'menu-item';
		// What #menu's own role promises its children are.
		b.setAttribute('role', 'menuitem');
		b.appendChild(Icons.svg(icon));
		let text = document.createElement('span');
		text.className = 'menu-label';
		text.textContent = label;
		b.appendChild(text);
		if (hint) b.title = hint;
		if (disabled) {
			b.disabled = true;
		}
		else {
			// The click is handed on because an entry may put something at the
			// pointer -- "Show details" opens the ghost card -- and that
			// belongs where the row was picked, not where the menu was asked
			// for.
			b.addEventListener('click', (event) => {
				hideMenu();
				run(event);
			});
		}
		return b;
	}

	/**
	 * Isolation, offered to both populations for the same reason pinning is:
	 * the neighbourhood of an outside reference is as much a question about
	 * this picture as the neighbourhood of a held item.
	 *
	 * Two entries, not one, because there are two different things to ask.
	 * "Isolate" starts over on this node -- the same thing a double click does.
	 * "Add to isolation" keeps what is already lit and lights the neighbourhood
	 * around this node beside it, which is how you see whether two papers share
	 * one. It only appears once something is isolated: with an empty focus it
	 * would be a second, longer name for the entry above it.
	 */
	function isolateEntries(n) {
		let on = isolated.has(n.id);
		let only = on && isolated.size === 1;
		let entries = [{
			icon: only ? 'show-all' : 'isolate',
			label: t(only ? 'menu-show-whole-graph' : 'menu-isolate'),
			hint: only
				? t('menu-isolate-hint-undim')
				: isolateDepth === 0
					? t('menu-isolate-hint-only')
					: t('menu-isolate-hint-depth', { depth: isolateDepth }),
			run: () => (only ? clearIsolated() : isolateOnly(n.id)),
		}];
		// Removing the last focused node is what the entry above already reads
		// as "Show whole graph", so there is nothing left for this one to say.
		if (isolated.size && !only) {
			entries.push({
				icon: on ? 'minus-circle' : 'plus-circle',
				label: t(on ? 'menu-remove-from-isolation' : 'menu-add-to-isolation'),
				hint: t(on ? 'menu-remove-from-isolation-hint' : 'menu-add-to-isolation-hint'),
				run: () => (on ? dropIsolated(n.id) : addIsolated(n.id)),
			});
		}
		return entries;
	}

	function pinEntry(n) {
		let pinned = isPinned(n);
		return {
			icon: pinned ? 'unpin' : 'pin',
			label: t(pinned ? 'menu-unpin' : 'menu-pin'),
			hint: t(pinned ? 'menu-unpin-hint' : 'menu-pin-hint'),
			run: () => (pinned ? unpin(n) : pin(n)),
		};
	}

	function ghostMenu(n) {
		let x = n.meta || {};
		let url = Links.externalUrl(x.ns, x.id || n.name);
		return [
			{
				// A held node's answer to "tell me about this one" is Zotero's
				// own item pane, which a click already opens. An outside
				// reference has no item to put there, so the card is it -- and
				// it lives here now that the double click isolates.
				icon: 'show-item',
				label: t('menu-show-details'),
				hint: x.title || n.name,
				run: event => showAction(n, event),
			},
			{
				icon: 'open-link',
				label: t('menu-open-in-browser'),
				hint: url || t('menu-open-in-browser-no-id'),
				disabled: !url,
				run: () => emit({ type: 'open-url', url }),
			},
			{
				// Straight to the add, where the card above it asks first. A
				// menu entry cannot be hit by a stray click while panning, and
				// that is the only thing the confirmation was ever there to
				// prevent.
				icon: 'add-to-zotero',
				label: t('menu-add-to-zotero'),
				hint: n.name,
				disabled: x.ns !== 'doi',
				run: () => emit({ type: 'add-item', doi: n.name, title: x.title || null }),
			},
		];
	}

	/**
	 * Open at the pointer, clamped so a floating panel cannot land off-screen at
	 * the right or bottom edge -- which is exactly where a dense graph pushes
	 * you to click.
	 */
	function positionAt(node, event) {
		let w = node.offsetWidth;
		let h = node.offsetHeight;
		let px = event ? event.clientX : window.innerWidth / 2;
		let py = event ? event.clientY : window.innerHeight / 2;
		node.style.left = Math.max(4, Math.min(px + 12, window.innerWidth - w - 8)) + 'px';
		node.style.top = Math.max(4, Math.min(py + 12, window.innerHeight - h - 8)) + 'px';
	}

	/** Hung under the button it was opened from, start edges together, with
	 *  the same clamp: the bar's buttons are at the top of a narrow pane. */
	function positionUnder(node, anchor) {
		let r = anchor.getBoundingClientRect();
		let w = node.offsetWidth;
		let h = node.offsetHeight;
		node.style.left = Math.max(4, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
		node.style.top = Math.max(4, Math.min(r.bottom + 2, window.innerHeight - h - 8)) + 'px';
	}

	// --- the outside-reference action popover -----------------------------

	/**
	 * A ghost's detail card -- the outside reference's answer to Zotero's item
	 * pane, which a click opens for a held node and which has nothing to show
	 * for one of these.
	 *
	 * Opened from the context menu. It used to be the double click, back when
	 * that meant "open this"; the double click now isolates, and everything a
	 * card is for -- reading the metadata, and the Add button below it -- is
	 * worth a deliberate gesture rather than a stray one made while panning.
	 *
	 * The Add here is still a button rather than the act of opening the card,
	 * because adding WRITES to the library. The menu's own "Add to Zotero" goes
	 * straight there: a right-click entry cannot be hit by accident, which is
	 * the only thing the confirmation was ever guarding against.
	 */
	let actionNode = null;

	function showAction(n, event) {
		actionNode = n;
		let x = n.meta || {};
		el('action-title').textContent = x.title || n.name;
		let sub = [];
		if (x.creators && x.creators.length) sub.push(creatorList(x.creators));
		if (x.year) sub.push(x.year);
		sub.push(t('tooltip-cited-here', { count: n.inDeg }));
		if (x.citedByGlobal != null) {
			sub.push(t('tooltip-citations-total', { count: x.citedByGlobal }));
		}
		// The DOI is the thing actually being added, so show it verbatim -- but
		// only when there IS one. A `ref:` node's id is a slug of its own title
		// (citation-graph/edges/refParse.js), so printing it here would repeat
		// the heading back in punctuation-stripped form and read as an
		// identifier the work does not have. Its venue is the useful line
		// instead, being the one field the card is not already showing.
		if (x.ns === 'doi') sub.push(n.name);
		else if (x.venue) sub.push(x.venue);
		el('action-sub').textContent = sub.join(' · ');

		let add = el('action-add');
		// Nothing can add a work that has no identifier: Zotero's add-by-
		// identifier path is what does the adding, and a parsed title is not one.
		// Disabled rather than hidden, so the card still says the button exists
		// and this particular node is the reason it cannot be used.
		add.disabled = x.ns !== 'doi';
		add.textContent = t('action-add');

		elAction.hidden = false;
		positionAt(elAction, event);
	}

	function hideAction() {
		elAction.hidden = true;
		actionNode = null;
	}

	/** A click on a node: see where render() hands this to force-graph. */
	function nodeClicked(n, event) {
		if (spentPress()) return;
		// The second click of a double click, whose own gesture has already
		// been answered. See spentDouble().
		if (spentDouble()) return;
		// Whoever has clicked a paper has found the first of the gestures the
		// hint is there to name.
		endHint();
		// The card that describes an outside reference is about that one. A
		// click on the canvas closed it and a click on another node did not, so
		// it went on describing a work -- and offering to add it -- beside a
		// ring that had moved to something else.
		if (actionNode && actionNode !== n) hideAction();
		paneEngaged = true;
		if (event && (event.ctrlKey || event.metaKey)) togglePick(n.id);
		else pickOnly(n.id);
	}

	el('action-close').addEventListener('click', hideAction);
	el('action-add').addEventListener('click', () => {
		if (!actionNode) return;
		let add = el('action-add');
		add.disabled = true;
		add.textContent = t('action-adding');
		// Chrome answers by rebuilding, which re-pushes and re-renders; the
		// popover is dismissed now because the node it describes is about to
		// stop existing as a ghost.
		emit({ type: 'add-item', doi: actionNode.name, title: (actionNode.meta || {}).title || null });
		hideAction();
	});
	// One layer per press, outermost first, so Escape never throws away more
	// state than the user was looking at.
	window.addEventListener('keydown', (e) => {
		if (e.key !== 'Escape') return;
		if (!elMenu.hidden) hideMenu();
		else if (!elGroup.hidden) closeGroup();
		else if (!elAction.hidden) hideAction();
		// The isolation before the card that caused it: a row lights a
		// neighbourhood, and the press that undoes that must not instead take
		// away the list you were reading down.
		else if (isolated.size) clearIsolated();
		// After the isolation, not before it: a highlight takes nothing away,
		// so the graph an Escape is most likely asking for back is the undimmed
		// one. Both come off in two presses either way.
		else if (picked.size) clearPicked();
		else if (gapsOpen) closeGaps();
	});

	/**
	 * The keys a graph is worked with besides Escape: Ctrl-F to the search
	 * field, Ctrl-Shift-F to Advanced Search, Ctrl-A to pick every node on
	 * screen, P to pin the pick.
	 *
	 * A text field keeps its own keys -- P is a letter there, and Ctrl-A
	 * selects what was typed -- and only Ctrl-F reaches past one, since no
	 * field on this page has a find of its own. Ctrl or Cmd, as the click
	 * reads them: see onNodeClick.
	 */
	window.addEventListener('keydown', (e) => {
		if (e.defaultPrevented || e.altKey) return;
		let mod = e.ctrlKey || e.metaKey;
		let key = e.key.toLowerCase();
		// Core's own key for Advanced Search, taken before the main window's
		// keyset gets it: there it opens the library's pane and switches to the
		// library tab, away from the graph the search was meant for.
		if (mod && e.shiftKey && key === 'f') {
			e.preventDefault();
			advanced('toggle');
			return;
		}
		if (e.shiftKey) return;
		if (mod && key === 'f') {
			e.preventDefault();
			// To where the field is, which is the Advanced Search while there is
			// one: core's field hands its focus() on the same way.
			if (advState === 'open') advanced('focus');
			else if (advState === 'collapsed') elAdvCollapse.focus();
			else {
				elSearch.focus();
				elSearch.select();
			}
			return;
		}
		if (ownsKey(e.target, mod)) return;
		// A menu holds the node it was opened over, and gives it back to the
		// layout when it closes: a pin written in between would be undone by
		// that release. The same order zgMenuPicked() keeps.
		if (!elMenu.hidden || nativeOpen) return;
		if (mod && key === 'a') {
			// Instead of the page's own select-all, which would paint every
			// label in the sidebar blue and pick nothing anyone wanted.
			e.preventDefault();
			let d = fg && fg.graphData();
			if (!d || !d.nodes.length) return;
			paneEngaged = true;
			setPicked(new Set(d.nodes.map(n => n.id)));
			return;
		}
		if (!mod && key === 'p') {
			if (!picked.size || e.repeat) return;
			e.preventDefault();
			togglePinPicked();
		}
	});

	/**
	 * Whether a key belongs to the control it was pressed on rather than to the
	 * graph.
	 *
	 * A field that takes text keeps all of them. That used to be every <input>
	 * there is, which on this page is mostly checkboxes and sliders -- and one
	 * of those holds the focus from the moment it is clicked, so Ctrl-A and P
	 * were dead after any trip to the sidebar until something else was clicked.
	 * Neither has a use for a letter or a select-all.
	 *
	 * A <select> is the one in between: a bare letter is its type-ahead -- P
	 * would jump to an option -- but it has no select-all of its own to keep.
	 */
	function ownsKey(target, mod) {
		if (!target || !target.tagName) return false;
		if (target.isContentEditable || target.tagName === 'TEXTAREA') return true;
		if (target.tagName === 'SELECT') return !mod;
		if (target.tagName !== 'INPUT') return false;
		return !/^(checkbox|radio|range|button|submit|reset|image|color|file)$/.test(target.type);
	}

	/**
	 * Pin the pick, or unpin it when it is all pinned already -- one key that
	 * undoes itself, as the menu entry's label flips. A pick that is part
	 * pinned is pinned the rest of the way: "hold these" is the likelier ask,
	 * and a second press still frees the lot.
	 */
	function togglePinPicked() {
		let ns = [];
		for (let id of picked) {
			let n = nodeCache.get(id);
			if (n && Number.isFinite(n.x) && Number.isFinite(n.y)) ns.push(n);
		}
		if (!ns.length) return;
		if (ns.every(isPinned)) unpinAll(ns);
		else pinAll(ns.filter(n => !isPinned(n)));
	}

	// --- controls ---------------------------------------------------------

	/**
	 * The energy sliders, live or greyed with the engine they speak to.
	 *
	 * All three ask about alpha -- how much of it a drag spends, how little of
	 * it counts as stopped, how much of it to keep on the boil -- and
	 * performance mode is the switch that decides whether the layout is given
	 * any alpha at all. With the engine off there is nothing for them to move,
	 * so they go out with it rather than being left live. A control that
	 * answers a question the mode has already closed reads as a broken
	 * control; and this one was worse than broken -- moving the hold slider
	 * under a static layout lifted the two props that were keeping the graph
	 * still, so the next drag left it ticking and every node the user had
	 * placed crawled away from where it was dropped. See holdLevel().
	 *
	 * The values are left exactly where the user put them. Turning the mode off
	 * hands all three back unchanged, and perfEngine() re-runs applyHold() on
	 * the way out so the schedule follows.
	 */
	function syncEnergyEnabled() {
		let off = !PERF.physics;
		for (let [input, label] of [
			[elDragAlpha, 'drag-alpha-label'],
			[elSettle, 'settle-label'],
			[elHold, 'hold-label'],
		]) {
			// Guarded for the reason perfSet() guards the checkbox: this runs
			// for every caller of zgPerf, and a panel without the control is
			// not a reason to refuse a switch chrome asked for.
			if (!input) continue;
			input.disabled = off;
			el(label).classList.toggle('disabled', off);
		}
	}

	function syncEnabled() {
		// "cited by ≥" is a filter over outside refs and has nothing to act on
		// without them. "query metadata" is NOT gated the same way: with ghosts
		// off it still resolves the held items' own DOIs, and those counts are
		// what "global citations" sizes the whole graph by.
		//
		// Gated on the ghosts being ON SCREEN, which with Autobuild off is not
		// what the box says: a box unticked for the next build leaves this
		// build's ghosts drawn, and these two still act on them.
		let on = builtWith('includeExternal', elIncludeExternal);
		elMinCites.disabled = !on;
		el('min-cites-label').classList.toggle('disabled', !on);
		// Same again for the names on them: with the ghosts off there is nothing
		// on screen for this to label.
		elHideGhostNames.disabled = !on;
		el('hide-ghost-names-label').classList.toggle('disabled', !on);

		// Nothing has a global count until the query has run, so sizing by one
		// would flatten every node to the same "unknown" dot. Not while it is
		// in flight or waiting for Rebuild: the mode the user just picked has to
		// survive the wait.
		if (!enrich && !countsDue && elSizeBy.value === 'global') elSizeBy.value = 'here';
		syncQueryButton();
	}

	/** Whether "Query metadata" has been answered for every work on screen.
	 *  A rebuild asks OpenAlex nothing, so a work new to it makes this false. */
	function queried() {
		return !!(raw && raw.options && raw.options.enrich && !raw.unasked);
	}

	/** Whether there is any answer to ask for again. A count is what OpenAlex
	 *  gives every work it knows, so one count is one answer. */
	function answered() {
		if (!raw || !raw.options || !raw.options.enrich) return false;
		let counted = n => n.citedByGlobal !== null && n.citedByGlobal !== undefined;
		return queried() || raw.items.some(counted) || (raw.external || []).some(counted);
	}

	/**
	 * The two halves of the query button. The words ask about the works nobody
	 * has asked about, the arrows about every work again, and each is greyed
	 * while it has nothing to do. Greyed by aria-disabled and not `disabled`,
	 * which would take the tooltip that says why, and the focus of whoever
	 * just pressed it.
	 */
	function syncQueryButton() {
		// The markup's English stays until the strings land; onReady calls again.
		if (!ZGL10n.loaded()) return;
		let set = (button, live, hint) => {
			button.setAttribute('aria-disabled', String(!live));
			button.title = hint;
		};
		let done = queried();
		let again = answered();
		set(elEnrich, !querying && !done,
			querying ? t('scope-enrich-running-hint') : done ? t('scope-enrich-done-hint') : t('scope-enrich-hint'));
		set(elEnrichAgain, !querying && again,
			querying ? t('scope-enrich-running-hint') : again ? t('scope-enrich-again-hint') : t('scope-enrich-wait-hint'));
		elEnrichAgain.setAttribute('aria-label', t('scope-enrich-again'));
	}

	function queryEnded() {
		if (!querying) return;
		querying = false;
		syncQueryButton();
	}

	/** A press, on whichever half. A greyed one is still a button: see above. */
	function queryPressed(button, fresh) {
		if (button.getAttribute('aria-disabled') !== 'true') queryMetadata(fresh);
	}

	/**
	 * A scope option as the graph ON SCREEN was built with it, which is not
	 * always what its checkbox says.
	 *
	 * With Autobuild off the panel runs ahead of the graph on purpose: a box is
	 * an order for the next build -- see syncPending(). So whatever decides
	 * what is DRAWN, or what a control has to act on, asks this and not the
	 * box. Asking the box let the order leak: unticking Outside refs took every
	 * ghost off the canvas at the next repaint -- a move of the confidence
	 * slider was enough -- with no build run and Rebuild still lit to say one
	 * was owed.
	 *
	 * A payload from before options were stamped carries none, and then the box
	 * is the only record there is. zgSetData() keeps the two the same whenever
	 * nothing is pending, so with Autobuild on this is the box.
	 */
	function builtWith(option, box) {
		let o = raw && raw.options;
		return o ? !!o[option] : box.checked;
	}

	/** The scope the controls are currently asking for, in the shape chrome
	 *  stores it in and pushes it back in. Not `enrich`: that is no order for
	 *  the next build, and chrome keeps it -- see queryMetadata(). */
	function scopeOptions() {
		return {
			recursive: elRecursive.checked,
			includeExternal: elIncludeExternal.checked,
			openalexRefs: elOpenAlexRefs.checked,
			refStrings: elRefStrings.checked,
		};
	}

	/**
	 * Whether the panel is asking for something the graph on screen was not
	 * built with.
	 *
	 * Derived rather than latched, by comparing the controls against the
	 * options the last payload came stamped with, which has two consequences
	 * worth having. A switch flicked on and off again leaves nothing pending,
	 * because nothing about the order changed. And the state clears itself the
	 * moment a build that used those options lands, with no separate signal
	 * from chrome saying so.
	 *
	 * Only ever true with Autobuild off -- with it on the build is already on
	 * its way, and lighting the button to ask for one would be asking for it
	 * twice.
	 */
	function syncPending() {
		let want = scopeOptions();
		let built = raw && raw.options;
		pending = !elAutobuild.checked && !!built
			&& (countsDue || Object.keys(want).some(k => !!built[k] !== want[k]));
		elRebuild.classList.toggle('pending', pending);
		// The same bargain word() strikes, and for a tooltip the markup already
		// carries the English: before the strings land t() answers with the id
		// it was asked for, and writing that over the title would put
		// "rebuild-hint" on screen. The onReady block calls this again.
		if (ZGL10n.loaded()) {
			elRebuild.title = t(pending ? 'rebuild-pending-hint' : 'rebuild-hint');
		}
	}

	/**
	 * Scope changes cannot be filtered into existence -- they need a new build.
	 *
	 * Every control that would build by itself comes through here, which is what
	 * lets one switch answer for all of them. With Autobuild off none spends a
	 * build; the control still moves, and the next build finds it moved.
	 *
	 * Buttons do not come through here. Rebuild, "what's missing?" and the
	 * empty card's "include subcollections" all call rebuildNow(), because a
	 * button is a request to act now and gating one leaves it looking broken.
	 */
	function requestRebuild() {
		if (!elAutobuild.checked) {
			syncEnabled();
			syncPending();
			return;
		}
		rebuildNow();
	}

	/**
	 * The same gate for the sizing menu, which needs a query rather than a
	 * build. With Autobuild off, the next build runs it.
	 */
	function requestCounts() {
		countsDue = elSizeBy.value === 'global' && !queried();
		if (!countsDue || !elAutobuild.checked) {
			syncPending();
			return;
		}
		queryMetadata(false);
	}

	/** The button's own path, which builds whatever the switch says. */
	function rebuildNow() {
		// The one query a rebuild runs: the counts the sizing menu is waiting for.
		let lookup = countsDue;
		if (lookup) enrich = querying = true;
		countsDue = false;
		syncEnabled();
		statusLine(t('status-rebuilding'));
		emit({ type: 'rebuild', options: scopeOptions(), lookup });
		// Still pending until the payload lands: the graph being read is the
		// old one for as long as the new one takes.
		syncPending();
	}

	/**
	 * "Query metadata": the panel's button, the same one on the notice over
	 * the gap list (chrome calls it by its window name), and the sizing menu,
	 * which has no global counts to size by without it.
	 *
	 * It derives nothing -- no item joins or leaves the collection for it, and
	 * no edge is found or lost -- so it is not a rebuild: chrome runs it as one
	 * phase over the graph already on screen, which is what lets the layout
	 * survive it. Being a button it acts at once whatever Autobuild says; the
	 * menu is a control, and asks the switch first. `fresh` is the arrows beside
	 * it: every work again, past the cache.
	 */
	function queryMetadata(fresh) {
		enrich = true;
		querying = true;
		countsDue = false;
		syncEnabled();
		syncPending();
		statusLine(t('status-looking-up'));
		emit({ type: 'lookup', fresh });
	}
	window.zgQueryMetadata = () => queryMetadata(false);

	// Ticks the box the panel already owns rather than sending a scope of its
	// own, so the control and the shortcut to it cannot drift apart.
	elEmptyRecursive.addEventListener('click', () => {
		elRecursive.checked = true;
		// A button, so it builds whatever Autobuild says -- see openGaps().
		// This one is the clearest case of all: it is on a card that exists
		// only because there is no graph.
		rebuildNow();
	});

	elRecursive.addEventListener('change', requestRebuild);
	elIncludeExternal.addEventListener('change', requestRebuild);
	elOpenAlexRefs.addEventListener('change', requestRebuild);
	el('openalex-refs-dot').style.background = viaColor('openalex');
	elRefStrings.addEventListener('change', requestRebuild);
	el('ref-strings-dot').style.background = viaColor('ref-strings');
	elEnrich.addEventListener('click', () => queryPressed(elEnrich, false));
	elEnrichAgain.addEventListener('click', () => queryPressed(elEnrichAgain, true));
	elRebuild.addEventListener('click', rebuildNow);
	/**
	 * Turning it on is a request to be up to date, so a panel that had run
	 * ahead of the graph is made good on the spot rather than staying lit next
	 * to a switch that now says builds happen by themselves.
	 */
	elAutobuild.addEventListener('change', () => {
		remember(AUTOBUILD_KEY, elAutobuild.checked ? '1' : '0');
		if (elAutobuild.checked && pending) rebuildNow();
		else syncPending();
	});

	/**
	 * render(), at most once a frame.
	 *
	 * For the two sliders that filter the graph. A range input fires `input`
	 * for every step the thumb crosses, and a fast drag crosses several between
	 * two frames -- each of which was a whole render, and, since a filter
	 * changes which edges are drawn, a graphData() that re-anneals the layout.
	 * Only the last of them was ever going to be seen.
	 */
	let renderQueued = false;

	function renderSoon() {
		if (renderQueued) return;
		renderQueued = true;
		requestAnimationFrame(() => {
			renderQueued = false;
			render();
		});
	}

	// Confidence, like "cited by" further down and the strategy toggles and the
	// chips, is saved with the tab and never made a new tab's starting point:
	// it is about this graph's papers, not about how anyone likes to read a
	// graph. Hence viewChanged() and not remember().
	elMinConf.addEventListener('input', () => {
		renderSoon();
		viewChanged();
	});
	// Pure layout: no node or edge changes, so this reheats rather than renders.
	elLinkPull.addEventListener('input', () => {
		applyLinkPull();
		remember(PULL_KEY, elLinkPull.value);
	});
	elLayout.addEventListener('change', () => {
		applyLayout();
		remember(LAYOUT_KEY, elLayout.value);
	});
	// Same again for the middle of the canvas: layout, not data.
	elCenterPull.addEventListener('input', () => {
		applyCenterPull();
		remember(CENTER_KEY, elCenterPull.value);
	});
	// And for the anchors, and for the pins.
	elGroupPull.addEventListener('input', () => {
		applyGroupPull();
		remember(GROUP_PULL_KEY, elGroupPull.value);
	});
	elPinPull.addEventListener('input', () => {
		applyPinPull();
		remember(PIN_PULL_KEY, elPinPull.value);
	});
	elDragAlpha.addEventListener('input', () => {
		applyDragAlpha();
		remember(DRAG_ALPHA_KEY, elDragAlpha.value);
	});
	elHold.addEventListener('input', () => {
		applyHold();
		remember(HOLD_KEY, elHold.value);
	});
	elSettle.addEventListener('input', () => {
		applySettle();
		remember(SETTLE_KEY, elSettle.value);
	});
	elMinCites.addEventListener('input', () => {
		renderSoon();
		viewChanged();
	});
	// When the typing is over, the box says the number that is in force. A 0
	// or a -3 typed into it drew the graph for 1 -- render() never took less --
	// and stayed in the box, and in the tab's saved view, saying otherwise.
	elMinCites.addEventListener('change', () => {
		let asked = String(minCitesAsked());
		if (elMinCites.value !== asked) elMinCites.value = asked;
	});
	// Paint, not data: the graph only has to be recoloured and its legend
	// rebuilt. Going through render() would hand force-graph the same nodes and
	// edges back and re-anneal the layout, moving every node on screen to
	// explain a change of hue.
	//
	// But skipping render() skips the two things render() does for colour: it
	// is where colorMode is read out of the <select>, and where colorGen is
	// bumped so the memoised node colours are believed no longer. Both have to
	// happen here as well. Without them the legend's title -- which is the one
	// thing that read the <select> directly -- followed the menu, while every
	// row under it went on being keyed by the old mode and every node went on
	// wearing its old colour, until the next rebuild.
	elColorBy.addEventListener('change', () => {
		colorMode = elColorBy.value;
		remember(COLOR_BY_KEY, colorMode);
		recoloured();
		if (!fg) return;
		renderLegend(drawnNodes);
		repaint();
	});
	elSizeBy.addEventListener('change', () => {
		// Picking "global citations" IS the request for the counts it needs, so
		// it fetches them instead of refusing to be picked until someone finds
		// the button that would have allowed it. The graph rescales itself
		// when the lookup lands.
		requestCounts();
		// Sizing changes node radii, and the collision force caches the radii
		// it was built with -- but render() compares the new ones against the
		// drawn ones and re-registers it itself, so a size change that alters
		// nothing (picking "global citations" before any counts have arrived)
		// costs nothing.
		render();
		remember(SIZE_BY_KEY, elSizeBy.value);
	});
	/**
	 * The whole mode, from one checkbox.
	 *
	 * Through zgPerf rather than by calling perfSet directly, so the panel goes
	 * in by the same door chrome and the benchmark use and there is one place
	 * where a switch can be turned. A new tab opens with the last answer given:
	 * a laptop that needs this needs it every time it opens a graph, and being
	 * asked again each time is the whole cost of the feature paid twice.
	 */
	function applyPerfMode() {
		window.zgPerf(JSON.stringify(!!elPerf.checked));
	}

	elPerf.addEventListener('change', () => {
		remember(PERF_KEY, elPerf.checked ? '1' : '0');
		applyPerfMode();
	});

	elHideIsolated.addEventListener('change', () => {
		remember(HIDE_ISOLATED_KEY, elHideIsolated.checked ? '1' : '0');
		render();
	});

	/**
	 * Names on the outside references, or not.
	 *
	 * A repaint, not a render: no node enters or leaves the graph and nothing
	 * moves. The next frame's label pass reads the checkbox and hands the room
	 * back to the held items -- which is the other half of what this buys, on a
	 * graph where the ghosts were crowding the papers out of their own names.
	 */
	elHideGhostNames.addEventListener('change', () => {
		remember(HIDE_GHOST_NAMES_KEY, elHideGhostNames.checked ? '1' : '0');
		try {
			window.localStorage.removeItem(GHOST_NAMES_KEY);
		}
		catch (e) { /* see remember() */ }
		repaint();
	});

	/**
	 * Edges in their strategy's colour, or all in one gray. A repaint, like the
	 * names: every cached edge colour goes stale and nothing else changes.
	 */
	elColorEdges.addEventListener('change', () => {
		colorEdges = elColorEdges.checked;
		remember(COLOR_EDGES_KEY, colorEdges ? '1' : '0');
		colorGen++;
		repaint();
	});

	/**
	 * Whether an edge names its strategies under the pointer.
	 *
	 * A repaint for the hit-test canvas's sake, not the picture's: nothing
	 * visible changes, but the shadow pass has to run again for the edges to
	 * start or stop being findable -- see edgeHitArea(). No colour goes stale,
	 * so colorGen stands.
	 */
	elEdgeTips.addEventListener('change', () => {
		edgeTips = elEdgeTips.checked;
		remember(EDGE_TIPS_KEY, edgeTips ? '1' : '0');
		if (fg) fg.linkPointerAreaPaint(edgeHitArea());
		repaint();
	});

	/**
	 * How far an isolation reaches. Paint, not data, exactly like isolating
	 * itself: the neighbourhood is recomputed and the canvas redrawn, and no
	 * node moves while you widen or narrow what is lit.
	 */
	function applyIsolateDepth() {
		// A number box hands back whatever is in it -- a half-typed value, a
		// blank, or a number restored from a future build -- so the clamp a
		// range input did for us is ours to do here. 0 is a depth like any
		// other now, so an empty box has to be told apart from a typed zero
		// rather than folded into it by a falsy test: blank means the default.
		let typed = String(elIsolateDepth.value).trim();
		let n = typed === '' ? 1 : Math.round(Number(typed));
		isolateDepth = Number.isFinite(n) ? Math.min(4, Math.max(0, n)) : 1;
		recoloured();
		repaint();
		syncIsoChip();
	}

	elIsolateDepth.addEventListener('input', () => {
		applyIsolateDepth();
		// The clamped depth, not the box: what gets stored is what was acted
		// on, so a reopened graph never shows a number it is not using.
		remember(DEPTH_KEY, String(isolateDepth));
	});

	// Typing is left alone until it is finished -- rewriting the box on every
	// keystroke would stop you clearing it to type another number -- and then
	// the box is put back in step with the depth in force.
	elIsolateDepth.addEventListener('change', () => {
		if (elIsolateDepth.value !== String(isolateDepth)) elIsolateDepth.value = String(isolateDepth);
	});

	/**
	 * Put the whole graph back in view.
	 *
	 * Nothing else can do this: the layout wanders as later build phases add
	 * edges, dragging a node pans nothing, and a graph built at one zoom can
	 * land far outside the viewport of the next. force-graph's zoomToFit works
	 * off the node bounding box, which accounts for node radii but not for the
	 * labels we draw beside them, hence the margin.
	 *
	 * Proportional rather than fixed, because this runs in a Zotero pane as
	 * well as a full tab, and 40px a side out of a 300px pane is a third of the
	 * graph spent on nothing.
	 */
	const REFRAME_MS = 400;

	function reframe() {
		if (!fg) return;
		let pad = Math.round(Math.min(40, Math.min(elGraph.clientWidth, elGraph.clientHeight) * 0.1));
		fg.zoomToFit(REFRAME_MS, Math.max(8, pad));
	}

	// The button is the reader's own hand on the camera: see firstFit().
	elReframe.addEventListener('click', reframeAsked);

	/**
	 * The first view: the whole graph, in the window, once.
	 *
	 * Nothing framed a graph but the button above. A tab opened at zoom 1 with
	 * the layout's origin in the middle of the canvas, whatever came to be
	 * built there: fifteen hundred papers ran off every edge of the window and
	 * a dozen sat small in the middle of it, and the first thing anyone did in
	 * a new tab was press reframe.
	 *
	 * So it is pressed for them -- when the first FINISHED graph of the tab
	 * comes to rest, and never again. Finished, because a build lands in
	 * phases and a fit to the first of them frames a graph that is about to
	 * grow. At rest, because a layout still flying apart has no size to fit.
	 * And once, because after that the camera is the reader's: a later payload
	 * -- a lookup, a paper added, a rebuild -- must not take it off whatever
	 * they have gone to look at.
	 *
	 * For the same reason it is not done at all if they have already moved it:
	 * see cameraTaken(). The view saved with a tab holds no camera, so a
	 * restored tab is fitted like a new one.
	 *
	 * Asked when the engine stops, and when a payload lands on a layout that is
	 * already at rest and is not about to move -- a build whose last phase
	 * changed nothing the layout is made of.
	 */
	let fitSpent = false;     // the one automatic fit has been made, or forfeited
	let engineDue = false;    // an update has set the layout going; no tick yet

	function firstFit() {
		if (fitSpent || !fg || !raw) return;
		let phase = raw.meta && raw.meta.phase;
		if (phase && phase !== 'done') return;
		// Nothing to frame yet: an empty collection, or everything masked. The
		// fit is kept for the graph that does arrive.
		if (!drawnNodes.length) return;
		fitSpent = true;
		if (!cameraTouched) reframe();
	}

	/**
	 * The reader has moved the camera themselves.
	 *
	 * Where the camera IS cannot answer that. force-graph zooms a new graph by
	 * its size the moment it is handed one -- 4 over the cube root of the node
	 * count -- and re-centres on every resize, so there is no resting place to
	 * compare against; and its zoom callback does not say what moved it. So
	 * the four gestures that are the reader's are each told here instead: a
	 * wheel over the canvas, a drag of it (a zoom event while a pointer is held
	 * down on it -- carrying a NODE raises none), the reframe button or its
	 * menu entry, and going to a search result.
	 */
	let cameraTouched = false;
	let canvasHeld = false;   // a pointer is down on the canvas

	function cameraTaken() {
		cameraTouched = true;
	}

	/** Reframe because the reader asked: the button, and the canvas menu. */
	function reframeAsked() {
		cameraTaken();
		reframe();
	}

	elGraph.addEventListener('wheel', cameraTaken, { capture: true, passive: true });
	elGraph.addEventListener('pointerdown', () => { canvasHeld = true; }, true);
	for (let type of ['pointerup', 'pointercancel']) {
		window.addEventListener(type, () => { canvasHeld = false; }, true);
	}

	// --- the sidebar ------------------------------------------------------

	/**
	 * Re-measure the canvas.
	 *
	 * force-graph is told its size in pixels rather than reading it, so a grid
	 * column changing under it leaves it drawing at the old width -- the nodes
	 * stay put and the canvas is simply the wrong shape. The window's own
	 * resize listener does not fire for this: nothing about the window changed.
	 *
	 * Only what moved is set, and that is not tidiness. force-graph runs its
	 * resize on every set of either prop, changed or not, and the resize writes
	 * width and height onto the visible canvas AND the hit-test one -- each
	 * write throws the bitmap away and allocates a new one. Unguarded, every
	 * render() reallocated both canvases four times over: every step of a
	 * slider, every build phase landing, every pointermove of a sidebar drag.
	 */
	function remeasure() {
		if (!fg) return;
		let w = elGraph.clientWidth;
		let h = elGraph.clientHeight;
		if (w !== fg.width()) fg.width(w);
		if (h !== fg.height()) fg.height(h);
	}

	/**
	 * Show or hide the sidebar.
	 *
	 * The button looks the same in both states, because every other pane toggle
	 * in Zotero does -- it says which way it will go by its own icon and its
	 * tooltip, and what says the pane is open is the pane. It wore a lit
	 * background here for a while and read as stuck rather than as on; see
	 * graph.css.
	 */
	function setSideOpen(on) {
		elFrame.classList.toggle('side-closed', !on);
		elSideToggle.setAttribute('aria-expanded', on ? 'true' : 'false');
		// Both ids written out at each call rather than picked into a variable:
		// npm test reads the ids this page asks for out of the source, and a
		// name it cannot see is a string nothing knows is needed.
		elSideToggle.title = t(on ? 'side-toggle-hide' : 'side-toggle-show');
		elSideToggle.setAttribute('aria-label', t(on ? 'side-toggle-hide' : 'side-toggle-show'));
		remeasure();
	}

	// Remembered by the click and not by setSideOpen(), which also runs to
	// restore a tab and to re-word the tooltip. Neither of those is the user
	// choosing anything, and a new tab should not open the way some old tab
	// was merely restored.
	elSideToggle.addEventListener('click', () => {
		let on = elFrame.classList.contains('side-closed');
		setSideOpen(on);
		remember(SIDE_KEY, on ? '1' : '0');
	});

	/**
	 * Show the button, or take it away.
	 *
	 * Deliberately NOT a toggle that stays put and lights up, which is what
	 * #side-toggle is. There is one collapse control for the item pane and it
	 * moves: while the pane is open it is the first button of the pane's own
	 * sidenav, and this button would be a second one saying the same thing. When
	 * the pane goes, the sidenav goes with it -- it is inside the pane -- and
	 * this takes over the place on screen it just left, because the bar now
	 * reaches that far. The reader does exactly this.
	 *
	 * So there is nothing to light: whenever it is visible the pane is away, and
	 * pressing it can only mean one thing.
	 *
	 * Whether the pane has ever been BUILT is not part of it, which it once was.
	 * A tab that has just opened has no pane yet, and hiding the button until
	 * one existed left the tab with no way to ask for it -- unlike the library
	 * tab, whose item pane is beside the list before a row is picked. The pane
	 * has an answer for an empty selection ("N items in this view", core's own
	 * message pane), so the button means the same thing on the first press as on
	 * every one after it.
	 */
	function setPaneOpen(on) {
		elPaneToggle.hidden = on;
	}

	// The pick travels with the press, because this may be what builds the pane:
	// before the first click on a node nothing has told chrome what is selected
	// or how much is on screen, and an empty pick is exactly the case whose
	// answer is the count. From here on the count is kept up to date, which is
	// what paneEngaged asks for -- see render().
	elPaneToggle.addEventListener('click', () => {
		paneEngaged = true;
		emit({ type: 'item-pane-toggle', itemIDs: pickedItemIDs(), inView: heldOnScreen });
	});

	function setSideWidth(px) {
		let w = Math.round(Math.min(SIDE_MAX, Math.max(SIDE_MIN, px)));
		document.documentElement.style.setProperty('--zg-side-width', w + 'px');
		sideWidth = w;
		return w;
	}

	/**
	 * Drag the sidebar's edge.
	 *
	 * Pointer events rather than a <splitter>, because there is no such element
	 * in an HTML document -- which is exactly why Zotero's reader carries a
	 * sidebar resizer of its own instead of using core's.
	 *
	 * setPointerCapture is what makes the drag survive the pointer leaving the
	 * 6px handle, which at any speed it immediately does; without it the grip
	 * is only draggable as fast as the layout can keep up.
	 */
	elSideGrip.addEventListener('pointerdown', (e) => {
		if (e.button !== 0) return;
		e.preventDefault();
		elSideGrip.setPointerCapture(e.pointerId);
		let startX = e.clientX;
		let startW = elSide.getBoundingClientRect().width;

		let move = (ev) => {
			// Live, so the graph reflows under the hand rather than jumping
			// when it is let go. Only the width moves here, so remeasure() leaves
			// the height alone and reallocates each canvas once, not twice.
			setSideWidth(startW + (ev.clientX - startX));
			remeasure();
		};
		let up = () => {
			elSideGrip.removeEventListener('pointermove', move);
			elSideGrip.removeEventListener('pointerup', up);
			elSideGrip.removeEventListener('pointercancel', up);
			// Written back only on release: a pref written sixty times a second
			// is a pref written sixty times a second. The width as laid out,
			// which is the one the next opening should get.
			sideWidth = Math.round(elSide.getBoundingClientRect().width);
			remember(SIDE_WIDTH_KEY, String(sideWidth));
		};

		elSideGrip.addEventListener('pointermove', move);
		elSideGrip.addEventListener('pointerup', up);
		elSideGrip.addEventListener('pointercancel', up);
	});

	// The two bar buttons and the field's two icons. Drawn from icons.js rather
	// than written as glyphs, for the reason that file exists: a near-miss
	// beside the real thing is worse than either.
	elSideToggle.appendChild(Icons.svg('open-pane'));
	// The same icon as the sidebar's toggle, mirrored in CSS -- see graph.css.
	elPaneToggle.appendChild(Icons.svg('open-pane'));
	elReframe.appendChild(Icons.svg('zoom-to-fit'));
	// The same two the canvas menu's rows wear.
	elGapsToggle.appendChild(Icons.svg('gaps'));
	elExportMenu.appendChild(Icons.svg('export'));
	elEnrichAgain.appendChild(Icons.svg('refresh'));
	elIsoChipClear.appendChild(Icons.svg('clear'));
	elSearchMode.appendChild(Icons.svg('magnifier'));
	elSearchMode.appendChild(Icons.svg('chevron-6'));
	elSearchAdvanced.appendChild(Icons.svg('filter'));
	elAdvCollapse.appendChild(Icons.svg('collapse'));
	elAdvClose.appendChild(Icons.svg('close'));
	elSearchClear.appendChild(Icons.svg('clear'));
	for (let name of SECTIONS) {
		el('sec-' + name).querySelector('.section-chevron').appendChild(Icons.svg('chevron-12'));
	}

	try {
		let saved = window.localStorage.getItem(SIDE_WIDTH_KEY);
		if (saved !== null && Number.isFinite(Number(saved))) setSideWidth(Number(saved));
	}
	catch (e) { /* see remember() */ }

	try {
		if (window.localStorage.getItem(SIDE_KEY) === '0') setSideOpen(false);
	}
	catch (e) { /* see remember() */ }

	// --- the search field -------------------------------------------------

	/**
	 * Find a paper on the canvas and go to it.
	 *
	 * Deliberately NOT a second filter. The panel's chips already narrow the
	 * graph, and typing the same thing into two boxes to mean two different
	 * things would be a trap. What had no answer until now is the other
	 * question -- "where in here is the paper I am thinking of" -- because a
	 * force-directed layout puts a known paper somewhere you have to hunt for,
	 * and there is no ordering to hunt along.
	 *
	 * What counts as a match is Zotero's answer rather than this page's. The
	 * text goes to chrome as core's quicksearch-<mode> condition, in whichever
	 * of its three modes the menu in front of the field is set to, and comes
	 * back as the items it found -- so All Fields & Tags finds here exactly
	 * the papers it finds in the library, notes and all. See
	 * lib/searchPane.js. An outside reference is not an item and the library
	 * cannot answer for it, so those are matched here, on what the graph
	 * knows of them.
	 */
	const SEARCH_MAX = 10;
	// Long enough that a word typed at speed is one question, not six.
	const SEARCH_DEBOUNCE_MS = 120;

	let searchRows = [];     // the nodes offered, in the order they are drawn
	let searchAt = -1;       // which row the keyboard is on, or -1
	let searchSeq = 0;       // which question the next answer has to be for
	let searchTimer = null;
	let searchFound = null;  // item IDs Zotero found, or null while it is asked
	let searchEnter = false; // Enter pressed before the answer was in
	let searchMode = 'fields';

	/** Words as core's quick search takes them: a quoted phrase is one. */
	function searchWords(text) {
		let out = [];
		for (let m of text.matchAll(/"([^"]*)"|(\S+)/g)) {
			let w = (m[1] != null ? m[1] : m[2]).trim().toLowerCase();
			if (w) out.push(w);
		}
		return out;
	}

	function searchMatches(text) {
		let words = searchWords(text);
		if (!words.length) return [];
		let out = [];
		for (let n of (drawnNodes || [])) {
			let hit = n.ghost ? ghostMatches(words, n) : !!(searchFound && searchFound.has(n.itemID));
			if (hit) out.push(n);
			if (out.length >= SEARCH_MAX) break;
		}
		return out;
	}

	/**
	 * A ghost's own text, since Zotero has no record of it. Every word has to
	 * be in it somewhere, which is how core joins them. Title, Creator, Year
	 * reads those three and the name drawn on the node; the other two modes
	 * read everything the graph has on it, the identifier included.
	 */
	function ghostMatches(words, n) {
		let x = n.meta || {};
		let parts = [n.label, x.title, x.year];
		for (let c of (x.creators || [])) {
			parts.push(typeof c === 'string' ? c : [c.firstName, c.lastName, c.name].join(' '));
		}
		if (searchMode !== 'titleCreatorYear') parts.push(n.name, n.id, x.id);
		let hay = parts.filter(v => v != null).join(' ').toLowerCase();
		return words.every(w => hay.includes(w));
	}

	/** Ask Zotero, once the typing has paused. */
	function askSearch() {
		clearTimeout(searchTimer);
		searchSeq++;
		searchFound = null;
		// An Enter pressed ahead of the answer is an Enter on THAT text. It was
		// only let go of when the box was emptied, so typing on after it left
		// it armed: the next answer to arrive, to whatever was typed since,
		// moved the camera and changed the pick with no key pressed at all.
		searchEnter = false;
		let text = elSearch.value.trim();
		if (!text) return;
		let seq = searchSeq;
		searchTimer = setTimeout(() => emit({ type: 'quick-search', text, seq }), SEARCH_DEBOUNCE_MS);
	}

	window.zgQuickSearch = function (json) {
		let msg;
		try {
			msg = JSON.parse(json);
		}
		catch (e) {
			return;
		}
		// An answer to a question the field has since stopped asking.
		if (!msg || msg.seq !== searchSeq) return;
		searchFound = new Set(msg.itemIDs || []);
		if (searchEnter) {
			searchEnter = false;
			renderSearch();
			goTo(0);
		}
		else if (document.activeElement === elSearch) renderSearch();
	};

	function renderSearch() {
		let text = elSearch.value.trim();
		elSearchClear.hidden = !text;
		if (!text) return hideSearch();

		// Still waiting on Zotero: leave up the list that is there rather than
		// blink it empty, and never say "nothing found" before anything was.
		if (searchFound === null) {
			if (elSearchSuggest.hidden) hideSearch();
			return;
		}
		searchRows = searchMatches(text);
		searchAt = -1;
		elSearchSuggest.textContent = '';

		if (!searchRows.length) {
			let none = document.createElement('div');
			none.className = 'search-empty';
			none.textContent = t('search-empty');
			elSearchSuggest.appendChild(none);
		}
		for (let i = 0; i < searchRows.length; i++) {
			elSearchSuggest.appendChild(searchRow(searchRows[i], i));
		}

		elSearchSuggest.hidden = false;
		elSearch.setAttribute('aria-expanded', 'true');
		placeSearch();
	}

	/**
	 * What a row says the node is. A paper's title; and an outside
	 * reference's, where it has one -- its `name` is its identifier, which is
	 * what the row used to show for every ghost: a search for a word of a
	 * title answered with a list of DOIs, each of them the right one and none
	 * of them recognisable.
	 */
	function searchTitle(n) {
		let title = n.ghost && n.meta && n.meta.title;
		return title || n.name || n.id || '';
	}

	function searchRow(n, i) {
		let row = document.createElement('div');
		row.className = 'search-row';
		row.setAttribute('role', 'option');

		let key = document.createElement('span');
		key.className = 'search-key';
		key.textContent = n.label || '';

		let title = document.createElement('span');
		title.className = 'search-title';
		title.textContent = searchTitle(n);
		row.title = searchTitle(n);

		row.appendChild(key);
		row.appendChild(title);
		// mousedown, not click: the field is about to lose the focus either
		// way, and a blur handler that closed the list first would take the
		// row out from under the pointer before the click landed on it.
		row.addEventListener('mousedown', (e) => {
			e.preventDefault();
			goTo(i);
		});
		return row;
	}

	/** Against the field, by hand, because #bar is 41px tall and clips. */
	function placeSearch() {
		let r = elSearchBox.getBoundingClientRect();
		elSearchSuggest.style.top = Math.round(r.bottom + 2) + 'px';
		elSearchSuggest.style.left = Math.round(r.left) + 'px';
		elSearchSuggest.style.width = Math.round(r.width) + 'px';
	}

	function hideSearch() {
		elSearchSuggest.hidden = true;
		elSearch.setAttribute('aria-expanded', 'false');
		searchRows = [];
		searchAt = -1;
	}

	function markSearch(i) {
		let rows = elSearchSuggest.querySelectorAll('.search-row');
		for (let k = 0; k < rows.length; k++) rows[k].classList.toggle('on', k === i);
		if (rows[i]) rows[i].scrollIntoView({ block: 'nearest' });
		searchAt = i;
	}

	/**
	 * Go to the paper on row i.
	 *
	 * The same three things a click on the node itself does -- centre it, ring
	 * it, describe it in the item pane -- because they are the same gesture
	 * arrived at from a list instead of from the canvas, and the two must not
	 * come to mean different things.
	 *
	 * The zoom is deliberately left alone. Someone reading a dense cluster at
	 * one magnification did not ask to be pulled out of it; centring is what
	 * was asked for, and it is enough to put the node under the eye.
	 */
	function goTo(i) {
		let n = searchRows[i];
		if (!n || !fg) return;
		if (Number.isFinite(n.x) && Number.isFinite(n.y)) {
			// Going to a paper is the reader choosing where to look.
			cameraTaken();
			fg.centerAt(n.x, n.y, REFRAME_MS);
		}
		// The pick, not a toggle of it: a row chosen out of the search results
		// is "show me this one", and a second visit to the same paper must not
		// answer by deselecting it.
		//
		// And the pick only. This used to isolate the paper as well, left over
		// from when a click did: every search dimmed the rest of the graph, and
		// replaced whatever neighbourhoods had been lit on purpose.
		paneEngaged = true;
		setPicked(new Set([n.id]));
		hideSearch();
		elSearch.blur();
	}

	function clearSearch() {
		elSearch.value = '';
		askSearch();
		elSearchClear.hidden = true;
		hideSearch();
	}

	elSearch.addEventListener('input', () => {
		askSearch();
		renderSearch();
	});
	elSearch.addEventListener('focus', () => {
		// The mode is core's pref and the library's field can change it, so it
		// is asked for again whenever this one is about to be used.
		emit({ type: 'search-mode' });
		if (!elSearch.value.trim()) return;
		// And the search with it: the graph may have been rebuilt since.
		askSearch();
		renderSearch();
	});
	// The list is closed on the way out, but the field keeps its text: what was
	// typed is still the answer to "what was I looking for", and clearing it
	// silently would be the box forgetting on the user's behalf.
	elSearch.addEventListener('blur', hideSearch);

	elSearch.addEventListener('keydown', (e) => {
		// Alt-Up/Down opens the mode menu, as it does in core's field.
		if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
			e.preventDefault();
			openModeMenu();
			return;
		}
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			if (!searchRows.length) return;
			e.preventDefault();
			let step = e.key === 'ArrowDown' ? 1 : -1;
			let i = searchAt < 0
				? (step > 0 ? 0 : searchRows.length - 1)
				: (searchAt + step + searchRows.length) % searchRows.length;
			markSearch(i);
			return;
		}
		if (e.key === 'Enter') {
			e.preventDefault();
			// Typed faster than Zotero answered: go when it does.
			if (searchFound === null && elSearch.value.trim()) {
				searchEnter = true;
				return;
			}
			// With nothing picked, Enter means the first row -- which is what
			// the list is ordered to make true.
			goTo(searchAt < 0 ? 0 : searchAt);
			return;
		}
		if (e.key === 'Escape') {
			// Escape closes the list, then empties the box, and only then is
			// let through. The same ladder the filter box climbs, so that one
			// key means one thing everywhere on this page.
			e.stopPropagation();
			if (!elSearchSuggest.hidden) hideSearch();
			else if (elSearch.value) clearSearch();
			else elSearch.blur();
		}
	});

	elSearchClear.addEventListener('click', () => {
		clearSearch();
		elSearch.focus();
	});

	// --- core's two searches, around the field ----------------------------

	/**
	 * The Quick Search mode menu. Chrome's to draw -- it is core's own
	 * menupopup, with core's names for the three modes -- and placed under the
	 * field, as core's opens under its dropmarker.
	 */
	function openModeMenu() {
		let r = elSearchBox.getBoundingClientRect();
		emit({ type: 'search-mode-menu', x: Math.round(r.left), y: Math.round(r.bottom) });
	}

	// On the press, as core's type="menu" button opens, and without taking the
	// focus from the field: the mode is chosen for the text in it.
	elSearchMode.addEventListener('mousedown', (e) => {
		if (e.button !== 0) return;
		e.preventDefault();
		openModeMenu();
	});
	// Enter or Space on the focused button, which is the only click that gets
	// here: the pointer's was answered on the press.
	elSearchMode.addEventListener('click', (e) => {
		if (e.detail === 0) openModeMenu();
	});

	window.zgSetSearchMode = function (json) {
		let msg;
		try {
			msg = JSON.parse(json);
		}
		catch (e) {
			return;
		}
		if (!msg || !msg.mode) return;
		let changed = msg.mode !== searchMode;
		searchMode = msg.mode;
		// Core's placeholder is the mode's name, and so is this one.
		if (msg.label) elSearch.placeholder = msg.label;
		if (msg.picked) elSearch.focus();
		// Core runs the search again when the mode changes under text.
		if (changed && elSearch.value.trim()) {
			askSearch();
			if (document.activeElement === elSearch) renderSearch();
		}
	};

	/**
	 * Advanced Search. The pane is chrome's -- core's <zoterosearch> editor,
	 * which is XUL -- and it is laid over the top of the canvas column, under
	 * the bar, as core lays its own over the items list and not over the
	 * collection tree. What it finds narrows the graph the way a filter chip
	 * does: see masked() and lib/searchPane.js.
	 */
	let advRect = null;

	/** Where the pane goes, whenever that changes: chrome cannot see it. */
	function sendAdvRect(force) {
		let bar = el('bar').getBoundingClientRect();
		let r = el('canvas-wrap').getBoundingClientRect();
		let next = { left: Math.round(r.left), top: Math.round(bar.bottom), width: Math.round(r.width) };
		if (!force && advRect && advRect.left === next.left && advRect.top === next.top
			&& advRect.width === next.width) return;
		advRect = next;
		emit({ type: 'advanced-search-rect', left: next.left, top: next.top, width: next.width });
	}
	new ResizeObserver(() => sendAdvRect(false)).observe(el('canvas-wrap'));

	function advanced(action, extra) {
		// Sent again first: the one the observer sent on load may have gone
		// before chrome was listening.
		sendAdvRect(true);
		emit(Object.assign({ type: 'advanced-search', action }, extra || {}));
	}

	// Core's button: with text in the field, the Advanced Search opens seeded
	// with it -- a condition a word, in the field's mode -- and the field is
	// emptied, since the text lives in the conditions now. With none it is
	// Ctrl+Shift+F.
	elSearchAdvanced.addEventListener('mousedown', e => e.preventDefault());
	elSearchAdvanced.addEventListener('click', () => {
		let text = elSearch.value.trim();
		advanced('button', { text, mode: searchMode });
		if (text) clearSearch();
	});

	elAdvCollapse.addEventListener('click', () => advanced('collapse'));
	elAdvClose.addEventListener('click', () => advanced('close'));

	/**
	 * What chrome says of its pane: open, folded or shut; how tall it is now;
	 * and what the search found, or that nothing is being searched.
	 */
	window.zgSetAdvanced = function (json) {
		let msg;
		try {
			msg = JSON.parse(json);
		}
		catch (e) {
			return;
		}
		if (!msg) return;
		if (msg.state) setAdvState(msg.state);
		if ('height' in msg) {
			elFrame.style.setProperty('--zg-adv-height', (Number(msg.height) || 0) + 'px');
			remeasure();
		}
		if ('matches' in msg) {
			advMatch = Array.isArray(msg.matches) ? new Set(msg.matches) : null;
			render();
		}
	};

	/** The field gives way to core's indicator while there is an Advanced Search. */
	function setAdvState(state) {
		advState = state;
		let on = state !== 'closed';
		let folded = state === 'collapsed';
		if (on) hideSearch();
		elSearchBox.hidden = on;
		elAdvIndicator.hidden = !on;
		elAdvIndicator.classList.toggle('collapsed', folded);
		elAdvCollapse.textContent = '';
		elAdvCollapse.appendChild(Icons.svg(folded ? 'expand' : 'collapse'));
		let tip = t(folded ? 'adv-expand' : 'adv-collapse');
		elAdvCollapse.title = tip;
		elAdvCollapse.setAttribute('aria-label', tip);
	}

		// --- what Zotero's chrome looks like ----------------------------------

	/**
	 * The three properties this page cannot work out for itself.
	 *
	 * A content document's matchMedia only ever sees the OS, so Zotero's own
	 * View > Color Scheme override is invisible from here; and the font size
	 * and interface density are prefs, which is to say chrome. Core pushes all
	 * three onto its own documents through Zotero.UIProperties.registerRoot(),
	 * which cannot reach across the privilege boundary -- so chrome reads them
	 * and hands them over, and this sets the same three things registerRoot()
	 * would have.
	 *
	 * Everything here is optional. A page that is never told keeps following
	 * the OS, which is what it did before and is right more often than not.
	 */
	window.zgSetChrome = function (json) {
		let props;
		try {
			props = JSON.parse(json);
		}
		catch (e) {
			return;
		}
		let root = document.documentElement;
		// The attribute name is core's own, from the reader's stylesheet, and
		// so is the three-way CSS it selects: absent means "follow the OS".
		if (props.scheme === 'dark' || props.scheme === 'light') {
			root.setAttribute('data-color-scheme', props.scheme);
		}
		else {
			root.removeAttribute('data-color-scheme');
		}
		// In px, as core's root measures it. Core writes the pref as rem, but a
		// rem here is not the length it is on core's root, and passing it on
		// as-is set the whole page a size larger than the library's own text.
		// Without a measurement, core's 13px scaled by the pref is the same
		// number by another road.
		let px = props.fontPx || (props.fontSize && 13 * parseFloat(props.fontSize));
		if (px > 0) root.style.setProperty('--zotero-font-size', px + 'px');
		if (props.density) root.setAttribute('zoteroUIDensity', props.density);
		// The canvas reads its background out of the stylesheet, so a scheme
		// arriving after the first paint has to be painted again -- and any
		// colour cached from the old one is an answer about the old one.
		_theme = null;
		colorGen++;
		if (fg) repaint();
	};

	// Each section folds inside the sidebar, so collapsing one does not resize
	// the graph -- the pane keeps its width and the section folds inside it.
	function setCollapsed(name, on) {
		el('sec-' + name).classList.toggle('collapsed', on);
		let toggle = el('sec-' + name + '-toggle');
		toggle.setAttribute('aria-expanded', on ? 'false' : 'true');
		toggle.title = t(on ? 'section-expand' : 'section-collapse');
	}

	function isCollapsed(name) {
		return el('sec-' + name).classList.contains('collapsed');
	}

	for (let name of SECTIONS) {
		// Remembered by the click, for the reason the sidebar toggle is.
		el('sec-' + name + '-toggle').addEventListener('click', () => {
			let on = !isCollapsed(name);
			setCollapsed(name, on);
			remember(sectionKey(name), on ? '1' : '0');
		});
		try {
			if (window.localStorage.getItem(sectionKey(name)) === '1') setCollapsed(name, true);
		}
		catch (e) { /* see remember() */ }
	}

	// --- the tab's own view -----------------------------------------------

	/**
	 * Every setting this page has, as one object chrome keeps with the tab.
	 *
	 * Chrome writes it into tab.data, which Zotero saves into session.json with
	 * the tab -- so a graph tab comes back from a restart with the panel, the
	 * filters, the groups and the pins it was left with, and two tabs of the
	 * same collection can be set up two different ways. Closing a tab throws its
	 * settings away with it. See saveTabData() in lib/graphTab.js.
	 *
	 * The scope options -- subcollections, outside references, the lookup, the
	 * two strategies that add nodes -- are not in here. Chrome already keeps
	 * those with the tab, as the options the graph was built with, and pushes
	 * them back with every payload.
	 *
	 * Nor, on purpose, are the zoom, a search, an isolation or the pick. Those
	 * are where the reader happens to be looking rather than how the graph is
	 * set up, and a tab that came back still isolated on one paper would look
	 * broken rather than remembered.
	 *
	 * Plain JSON, versioned so a later build that changes what a field means can
	 * tell an old one apart. Every field is optional on the way back in: see
	 * applyView().
	 */
	const VIEW_VERSION = 1;

	// Long enough that dragging a slider is one save, not sixty a second.
	const VIEW_SAVE_MS = 300;

	function snapshotView() {
		let sections = {};
		for (let name of SECTIONS) sections[name] = isCollapsed(name);
		let pins = [];
		for (let n of nodeCache.values()) {
			// As the user means it: a node with the button down on it is fixed
			// and not pinned, and a save that fell in that moment -- they are
			// 300ms behind every change -- wrote it into the tab as a pin. See
			// pinnedByUser().
			if (!pinnedByUser(n)) continue;
			pins.push({ id: n.id, x: n.fx != null ? n.fx : n.x, y: n.fy != null ? n.fy : n.y });
		}
		// Pins the tab came back with whose nodes have not been drawn yet. Left
		// out, they would be lost for good the first time anything was saved
		// before the build phase that brings their nodes landed.
		for (let [id, at] of pendingPins) {
			if (!nodeCache.has(id)) pins.push({ id, x: at.x, y: at.y });
		}
		return {
			v: VIEW_VERSION,
			sections,
			sideOpen: !elFrame.classList.contains('side-closed'),
			sideWidth,
			layout: elLayout.value,
			linkPull: Number(elLinkPull.value),
			centerPull: Number(elCenterPull.value),
			groupPull: Number(elGroupPull.value),
			pinPull: Number(elPinPull.value),
			dragAlpha: Number(elDragAlpha.value),
			settle: Number(elSettle.value),
			hold: Number(elHold.value),
			perf: elPerf.checked,
			autobuild: elAutobuild.checked,
			isolateDepth,
			hideIsolated: elHideIsolated.checked,
			hideGhostNames: elHideGhostNames.checked,
			colorEdges,
			edgeTips,
			sizeBy: elSizeBy.value,
			colorBy: elColorBy.value,
			minCites: minCitesAsked(),
			minConf: Number(elMinConf.value),
			disabledVia: [...disabledVia],
			filters: panelBox.filters().slice(),
			// A flag that names nothing is a gesture half-made, not a group --
			// see closeGroup() -- so an open card's new flag is not saved.
			groups: groups.filter(g => g.filters.length)
				.map(g => ({ x: g.x, y: g.y, filters: g.filters })),
			pins,
		};
	}

	/** A <select> set to `v` only if it offers `v`. Anything else -- a value
	 *  some later build added, or one an older build had -- would select
	 *  nothing and leave the menu blank. */
	function selectIfOffered(select, v) {
		if (typeof v !== 'string') return;
		for (let o of select.options) {
			if (o.value === v) {
				select.value = v;
				return;
			}
		}
	}

	/** Whether `f` has the shape Filters.parse() gives a mask. Saved data is
	 *  read back rather than trusted: a mask the matcher cannot read would take
	 *  the whole render down with it. */
	function isFilter(f) {
		return !!f && typeof f === 'object'
			&& (f.field === null || typeof f.field === 'string')
			&& Array.isArray(f.terms) && f.terms.length > 0
			&& f.terms.every(term => !!term && typeof term === 'object' && typeof term.op === 'string');
	}

	/**
	 * Put a saved view back on the page.
	 *
	 * Arrives before the first payload, so most of this only has to set the
	 * controls and the first render picks them up. A field that is missing or
	 * of the wrong type leaves that control as it was: at the last-used value a
	 * new tab would have opened with.
	 */
	function applyView(view) {
		let num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
		let bool = v => (typeof v === 'boolean' ? v : null);
		// A range input drops a value outside its own min/max by itself.
		let setRange = (input, v) => {
			if (num(v) !== null) input.value = String(v);
		};
		let setCheck = (input, v) => {
			if (bool(v) !== null) input.checked = v;
		};

		if (view.sections && typeof view.sections === 'object') {
			for (let name of SECTIONS) {
				let on = bool(view.sections[name]);
				if (on !== null) setCollapsed(name, on);
			}
		}
		if (num(view.sideWidth) !== null) {
			setSideWidth(view.sideWidth);
		}
		else if (view.sideWidth === null) {
			// Saved at the stylesheet's width; the last-used one is not this tab's.
			document.documentElement.style.removeProperty('--zg-side-width');
			sideWidth = null;
		}
		if (bool(view.sideOpen) !== null) setSideOpen(view.sideOpen);
		else remeasure();

		selectIfOffered(elLayout, view.layout);
		applyLayout();
		setRange(elLinkPull, view.linkPull);
		applyLinkPull();
		setRange(elCenterPull, view.centerPull);
		applyCenterPull();
		// Applied after the groups, below: it is what re-matches them.
		setRange(elGroupPull, view.groupPull);
		setRange(elPinPull, view.pinPull);
		applyPinPull();
		setRange(elDragAlpha, view.dragAlpha);
		applyDragAlpha();
		setRange(elSettle, view.settle);
		applySettle();
		// After the settle slider, which it overrules -- as at startup.
		setRange(elHold, view.hold);
		applyHold();

		let perf = bool(view.perf);
		if (perf !== null && perf !== elPerf.checked) {
			elPerf.checked = perf;
			applyPerfMode();
		}
		setCheck(elAutobuild, view.autobuild);

		if (num(view.isolateDepth) !== null) {
			elIsolateDepth.value = String(view.isolateDepth);
			applyIsolateDepth();
			elIsolateDepth.value = String(isolateDepth);
		}
		setCheck(elHideIsolated, view.hideIsolated);
		setCheck(elHideGhostNames, view.hideGhostNames);
		if (bool(view.colorEdges) !== null) {
			elColorEdges.checked = colorEdges = view.colorEdges;
			colorGen++;
		}
		if (bool(view.edgeTips) !== null) {
			elEdgeTips.checked = edgeTips = view.edgeTips;
			// The hit-test canvas follows the switch -- see edgeHitArea(). A
			// graph not built yet reads it when it is.
			if (fg) fg.linkPointerAreaPaint(edgeHitArea());
		}
		// "Global citations" falls back to "cited here" if nothing was queried --
		// but that is syncEnabled()'s call to make once the first payload has
		// said whether it is, not this one's before it has.
		selectIfOffered(elSizeBy, view.sizeBy);
		selectIfOffered(elColorBy, view.colorBy);
		colorMode = elColorBy.value;

		if (num(view.minCites) !== null) {
			elMinCites.value = String(view.minCites);
			// The user's own number, so the one-time fit to a small graph must
			// not overrule it. See applyScope().
			citesClamped = true;
		}
		setRange(elMinConf, view.minConf);
		elConfValue.textContent = Number(elMinConf.value).toFixed(2);
		if (Array.isArray(view.disabledVia)) {
			disabledVia = new Set(view.disabledVia.filter(v => typeof v === 'string'));
			// Or believedSig() goes on vouching for the subfield clusters of the
			// strategies that were switched on before.
			viaGen++;
			// The toggles are built from the payload's strategies, and would
			// otherwise keep the boxes they were drawn with.
			renderedVias = null;
		}
		if (Array.isArray(view.filters)) panelBox.load(view.filters.filter(isFilter));

		if (Array.isArray(view.groups)) {
			groups = [];
			for (let g of view.groups) {
				if (!g || num(g.x) === null || num(g.y) === null || !Array.isArray(g.filters)) continue;
				let filters = g.filters.filter(isFilter);
				if (filters.length) groups.push({ id: ++groupSeq, x: g.x, y: g.y, filters });
			}
		}
		applyGroupPull();

		if (Array.isArray(view.pins)) {
			pendingPins = new Map();
			for (let p of view.pins) {
				if (!p || typeof p.id !== 'string' || num(p.x) === null || num(p.y) === null) continue;
				let n = nodeCache.get(p.id);
				if (n) {
					// As in pinAll(): a settle's freeze must not free it on lifting.
					frozen.delete(n);
					n.x = n.fx = p.x;
					n.y = n.fy = p.y;
				}
				else pendingPins.set(p.id, { x: p.x, y: p.y });
			}
		}

		syncEnergyEnabled();
		syncPending();
		if (raw) {
			renderStrategyToggles();
			render();
		}
	}

	/**
	 * Chrome's answer to "which settings does this tab have" -- the view saved
	 * with it, or null for a tab that has none.
	 */
	window.zgSetView = function (json) {
		let view = null;
		try {
			view = JSON.parse(json);
		}
		catch (e) {
			view = null;
		}
		// A view this build cannot put back must not be what stops the tab
		// keeping one. applyView() reads saved data field by field and declines
		// what it does not recognise, but it also runs the page -- a render, the
		// groups, the pins -- and anything thrown from in there left viewKnown
		// unset: nothing was ever saved from this tab again, and it came back
		// from every restart with the view that had broken it.
		if (view && typeof view === 'object' && !Array.isArray(view)) {
			try {
				applyView(view);
			}
			catch (e) {
				if (window.console) window.console.error(e);
			}
		}
		viewKnown = true;
		// Reported straight back, saved view or not. A tab with none -- a new
		// one, or one saved by a build from before tabs kept their settings --
		// is open on the last-used settings, and has to keep THOSE: otherwise a
		// slider moved in some other tab would change how this one came back.
		viewChanged();
	};

	/** Something in the view changed; send the tab the whole of it, once the
	 *  changes stop coming. */
	function viewChanged() {
		if (!viewKnown) return;
		window.clearTimeout(viewTimer);
		viewTimer = window.setTimeout(() => {
			viewTimer = null;
			emit({ type: 'view', view: snapshotView() });
		}, VIEW_SAVE_MS);
	}

	/**
	 * The user set a control a new tab should open with. Stored as the
	 * last-used value, and this tab's own view is saved as well.
	 *
	 * Only ever called from a gesture. Restoring a tab and re-wording a tooltip
	 * run the same setters, and neither is the user choosing anything.
	 */
	function remember(key, value) {
		// Kept, and written once the gesture is over. A slider calls this on
		// every step of a drag, and each call was a write to localStorage --
		// synchronous, on the thread the drag is being drawn on, sixty times a
		// second -- of a value the next step replaced. The last one is the
		// only one a new tab will ever read.
		remembered.set(key, value);
		if (rememberTimer == null) rememberTimer = window.setTimeout(flushRemembered, REMEMBER_MS);
		viewChanged();
	}

	function flushRemembered() {
		if (rememberTimer != null) window.clearTimeout(rememberTimer);
		rememberTimer = null;
		for (let [key, value] of remembered) {
			// Storage is a nicety, not a requirement: a resource:// page can be
			// denied it, and the panel still works when the write throws.
			try {
				window.localStorage.setItem(key, value);
			}
			catch (e) { /* no persistence, no problem */ }
		}
		remembered.clear();
	}

	// A tab closed inside the wait still leaves what it was last set to.
	window.addEventListener('pagehide', flushRemembered);

	/**
	 * Repaint whatever was drawn before the strings landed.
	 *
	 * Almost nothing needs this: menus, tooltips, chips and the group card are
	 * built at the moment they are opened and ask for their strings then. What
	 * is left is the handful of things this file paints as it loads -- the
	 * collapse tooltips, which depend on a state the markup cannot know -- and
	 * anything a payload that beat the strings across has already rendered.
	 *
	 * l10n.js runs this immediately if the strings are already in, so it is not
	 * a race either way.
	 */
	ZGL10n.onReady(() => {
		for (let name of SECTIONS) setCollapsed(name, isCollapsed(name));
		// One of the same: at each slider's left end the readout is a word
		// rather than a number, and one restored to it painted its id.
		applySettle();
		applyHold();
		// Same reason as the ones above: the sidebar toggle's tooltip depends on
		// a state the markup cannot know, and a sidebar left open is the case
		// where setSideOpen() never ran to say so in the user's language.
		setSideOpen(!elFrame.classList.contains('side-closed'));
		// applyStatic() has just put the plain hint back on the Rebuild button
		// from its data-zg-title; if the panel is ahead of the graph, the
		// button says so again, now in the user's language.
		syncPending();
		// And the query button's, which has two.
		syncQueryButton();
		// And the bar's "What's missing?", whose name turns over with the list:
		// applyStatic() has just written the closed one's name on it.
		syncGapsButton();
		// The strategies' rows are built out of the payload and keep their
		// names until the list of them changes -- so a payload that beat the
		// strings across named them by id, and has to be asked again.
		renderedVias = null;
		if (raw) renderStrategyToggles();
		if (raw) render();
	});

	window.addEventListener('resize', () => {
		remeasure();
		// All of these were positioned against the viewport they opened in.
		hideMenu();
		hideAction();
		hideSuggest();
		hideSearch();
		closeGroup();
	});

	try {
		selectIfOffered(elLayout, window.localStorage.getItem(LAYOUT_KEY));
	}
	catch (e) { /* see remember() */ }

	try {
		let saved = window.localStorage.getItem(PULL_KEY);
		// A stored value from a future build could be anything; the range input
		// silently drops one outside its own min/max, so read back what stuck.
		if (saved !== null) elLinkPull.value = saved;
	}
	catch (e) { /* see remember() */ }
	applyLinkPull();

	try {
		let saved = window.localStorage.getItem(CENTER_KEY);
		if (saved !== null) elCenterPull.value = saved;
	}
	catch (e) { /* see remember() */ }
	applyCenterPull();

	try {
		let saved = window.localStorage.getItem(GROUP_PULL_KEY);
		if (saved !== null) elGroupPull.value = saved;
	}
	catch (e) { /* see remember() */ }
	applyGroupPull();

	try {
		let saved = window.localStorage.getItem(PIN_PULL_KEY);
		if (saved !== null) elPinPull.value = saved;
	}
	catch (e) { /* see remember() */ }
	applyPinPull();

	try {
		let saved = window.localStorage.getItem(DRAG_ALPHA_KEY);
		if (saved !== null) elDragAlpha.value = saved;
	}
	catch (e) { /* see remember() */ }
	applyDragAlpha();

	try {
		let saved = window.localStorage.getItem(SETTLE_KEY);
		if (saved !== null) elSettle.value = saved;
	}
	catch (e) { /* see remember() */ }
	applySettle();

	// After the settle slider, which it overrules: a hold restored from an
	// earlier window has to be the last word on the engine's schedule.
	try {
		let saved = window.localStorage.getItem(HOLD_KEY);
		if (saved !== null) elHold.value = saved;
	}
	catch (e) { /* see remember() */ }
	applyHold();

	try {
		let saved = window.localStorage.getItem(DEPTH_KEY);
		if (saved !== null) elIsolateDepth.value = saved;
	}
	catch (e) { /* see remember() */ }
	applyIsolateDepth();
	// A number box keeps a stored value its own min/max would reject, so the
	// clamp above has to be written back before it is ever read as the truth.
	elIsolateDepth.value = String(isolateDepth);

	try {
		// Only a stored yes turns it on: an empty store is a graph that draws
		// everything it was asked to draw.
		if (window.localStorage.getItem(HIDE_ISOLATED_KEY) === '1') elHideIsolated.checked = true;
	}
	catch (e) { /* see remember() */ }

	try {
		// Only a stored yes hides the names, and a store that cannot be read
		// leaves the graph named. The old switch's stored no means the same yes.
		let hide = window.localStorage.getItem(HIDE_GHOST_NAMES_KEY);
		if (hide === null && window.localStorage.getItem(GHOST_NAMES_KEY) === '0') hide = '1';
		if (hide === '1') elHideGhostNames.checked = true;
	}
	catch (e) { /* see remember() */ }

	try {
		if (window.localStorage.getItem(COLOR_EDGES_KEY) === '0') {
			elColorEdges.checked = false;
			colorEdges = false;
		}
	}
	catch (e) { /* see remember() */ }

	try {
		// Same rule: only a stored no takes the tooltips away.
		if (window.localStorage.getItem(EDGE_TIPS_KEY) === '0') {
			elEdgeTips.checked = false;
			edgeTips = false;
		}
	}
	catch (e) { /* see remember() */ }

	try {
		// Nothing stored leaves the markup's own defaults. A stored "global
		// citations" is undone by syncEnabled() below: a new tab has queried nothing.
		selectIfOffered(elSizeBy, window.localStorage.getItem(SIZE_BY_KEY));
		selectIfOffered(elColorBy, window.localStorage.getItem(COLOR_BY_KEY));
		colorMode = elColorBy.value;
	}
	catch (e) { /* see remember() */ }

	try {
		// Same rule, and it matters more here: an unreadable store must leave
		// the picture whole rather than quietly serving a degraded one.
		if (window.localStorage.getItem(PERF_KEY) === '1') elPerf.checked = true;
	}
	catch (e) { /* see remember() */ }

	try {
		// Only a stored no turns it off. An empty store -- and a store that
		// cannot be read at all -- leaves the panel doing what it has always
		// done, which is the behaviour nobody has to be told about.
		if (window.localStorage.getItem(AUTOBUILD_KEY) === '0') elAutobuild.checked = false;
	}
	catch (e) { /* see remember() */ }
	// Nothing is pending before the first payload; this is for the button's
	// tooltip, which is the one thing here the markup cannot state on its own.
	syncPending();
	// Applied before the first payload arrives, so the very first layout is
	// struck the way the mode asks for rather than annealed and then frozen.
	if (elPerf.checked) applyPerfMode();

	syncEnabled();
	// After applyPerfMode(), which has already done it if the mode came back on
	// -- this is for the other case, so the sliders are enabled by this rather
	// than by the markup happening to say so.
	syncEnergyEnabled();
}());
