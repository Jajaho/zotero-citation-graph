'use strict';

/**
 * Pre-flight for addon/lib/cjs.js.
 *
 * The shim depends on Services.scriptloader.loadSubScriptWithOptions() executing
 * a file with a plain object as its global-ish target. This harness fakes that
 * with vm.runInNewContext so the resolver and the module cache can be exercised
 * under Node, before any of it runs inside Zotero.
 *
 * It proves the thing that actually matters: that citation-graph/ -- the whole
 * tree, unmodified -- loads through this loader.
 */

const fs = require('fs');
const vm = require('vm');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');

const addonDir = path.join(__dirname, '..', 'addon');
const rootURI = pathToFileURL(addonDir).href + '/';

// --- fake just enough of the Zotero chrome sandbox --------------------------
const Services = {
	scriptloader: {
		loadSubScriptWithOptions(url, opts) {
			const file = fileURLToPath(url);
			const code = fs.readFileSync(file, 'utf8');
			const ctx = vm.createContext(opts.target);
			vm.runInContext(code, ctx, { filename: file });
		},
	},
};

// --- load the shim exactly as bootstrap.js does -----------------------------
const shim = { Services, URL };
Services.scriptloader.loadSubScriptWithOptions(rootURI + 'lib/cjs.js', { target: shim });

if (typeof shim.makeRequire !== 'function') {
	console.error('FAIL: cjs.js did not define makeRequire');
	process.exit(1);
}

// Stubs for the chrome globals lib/ touches. Nothing here is exercised beyond
// module load -- the point is that the chrome modules parse and resolve through
// the same loader, so a typo cannot wait until Zotero is running to show up.
const Zotero = {
	debug: () => {},
	logError: (e) => { if (process.env.ZG_LOG) console.log('LOGERROR', e && e.stack || e); },
	Promise: { delay: ms => new Promise(r => setTimeout(r, ms)) },
	DataDirectory: { dir: addonDir },
	// lib/l10n.js reads its .ftl through these two, so the chrome side of
	// localisation runs here exactly as it does inside Zotero.
	locale: 'en-US',
	File: { getResourceAsync: async url => fs.readFileSync(fileURLToPath(url), 'utf8') },
};

/**
 * chrome://zotero/content/elements/utils/collapsiblePane.mjs, transcribed.
 *
 * splitPane.js does not implement collapsing -- it calls core's helpers, which
 * write the `collapsed` attribute on the pane and `state`/`substate` on the
 * splitter before it. Stubbing them out would leave nothing to check, so this
 * is core's implementation, and what the checks below assert is that the
 * attributes it wrote are the ones core's stylesheet is written against.
 */
const collapsiblePane = {
	isPaneCollapsed(pane) {
		let parent = pane.closest('splitter:not([hidden="true"]) + *');
		if (!parent) return false;
		return parent.getAttribute('collapsed') === 'true';
	},
	setPaneCollapsed(pane, collapsed) {
		let parent = pane.closest('splitter:not([hidden="true"]) + *');
		if (!parent) return;
		let splitter = parent.previousElementSibling;
		if (collapsed) {
			parent.setAttribute('collapsed', 'true');
			parent.removeAttribute('width');
			parent.removeAttribute('height');
			splitter.setAttribute('state', 'collapsed');
			splitter.setAttribute('substate', 'after');
		}
		else {
			parent.removeAttribute('collapsed');
			splitter.setAttribute('state', '');
			splitter.setAttribute('substate', 'after');
		}
	},
};

const ChromeUtils = {
	importESModule(url) {
		if (url === 'chrome://zotero/content/elements/utils/collapsiblePane.mjs') {
			return collapsiblePane;
		}
		throw new Error('no such module: ' + url);
	},
};

// Every line lib/trace.js has put on disk, in order. Empty is the answer a
// profile nobody is debugging should be getting.
const traceWrites = [];

// The cache files removed and written, by path -- what lib/cacheStore.js's
// clear, and a flush racing it, actually did to the disk.
const removed = [];
const jsonWrites = [];

// The IOUtils every module is handed, by name: a check that needs a file to be
// there, or a read to take its time, swaps one method and puts it back.
let harnessIO = null;
// And the fetch they are handed. There is no network here; a check that wants
// OpenAlex to answer -- or to refuse -- swaps this and puts it back.
let harnessFetch = () => { throw new Error('network disabled in this harness'); };

const require_ = shim.makeRequire(rootURI, {
	Services, URL, console,
	Zotero, ChromeUtils,
	IOUtils: harnessIO = {
		exists: async () => false,
		read: async () => new Uint8Array(),
		stat: async () => ({ size: 0, lastModified: 0 }),
		readJSON: async () => { throw new Error('no cache'); },
		writeJSON: async (p) => { jsonWrites.push(p); },
		remove: async (p) => { removed.push(p); },
		makeDirectory: async () => {},
		// lib/trace.js's own file, which is the one thing here that is written
		// for its own sake. Recorded rather than written, so a check can ask
		// what the trail actually cost.
		readUTF8: async () => { throw new Error('no log yet'); },
		writeUTF8: async (p, text) => {
			traceWrites.push(text);
		},
	},
	PathUtils: { join: (...p) => p.join('/'), parent: p => p.slice(0, p.lastIndexOf('/')) },
	setTimeout, clearTimeout,
	fetch: (...args) => harnessFetch(...args),
});

// Started here rather than inside a check, because several checks want the
// strings loaded and the chrome side loads them exactly once, at startup.
const l10nReady = require_('./lib/l10n.js').load(rootURI);

let failures = 0;
const pending = [];

function check(label, fn) {
	const run = (async () => {
		try {
			await fn();
			console.log('  ok    ' + label);
		}
		catch (e) {
			console.log('  FAIL  ' + label + ' -- ' + e.message);
			failures++;
		}
	})();
	pending.push(run);
	return run;
}

/**
 * A check that needs the shared Zotero stub to itself.
 *
 * check() starts every check at once and lets them interleave at their awaits,
 * which suits a check that sets a stub and reads it in the same breath. One
 * that drives a whole build or a whole add crosses a dozen awaits on the stubs
 * it set, and any other check is free to replace them in between. So these
 * wait -- for every plain check to finish, and then for each other, in the
 * order they are written.
 */
const alone = new Set();
let lastAlone = Promise.resolve();
function checkAlone(label, fn) {
	const before = lastAlone;
	const run = check(label, async () => {
		// Past the end of the file's own turn: every check is registered by then.
		await new Promise(r => setImmediate(r));
		await Promise.all(pending.filter(p => !alone.has(p)));
		await before;
		await fn();
	});
	alone.add(run);
	lastAlone = run;
	return run;
}

console.log('cjs shim pre-flight (rootURI=' + rootURI + ')\n');

check('loads citation-graph/index.js through the shim', () => {
	const cg = require_('./citation-graph/index.js');
	if (typeof cg.build !== 'function') throw new Error('no build()');
	if (typeof cg.filterEdges !== 'function') throw new Error('no filterEdges()');
	if (typeof cg.listStrategies !== 'function') throw new Error('no listStrategies()');
});

check('every bundled strategy is registered via nested requires', () => {
	const cg = require_('./citation-graph/index.js');
	// Ignore anything a later check registers -- the registry is process-wide and
	// this must not depend on which check ran first.
	const ids = cg.listStrategies().map(s => s.id).filter(id => !id.startsWith('test-')).sort();
	const want = ['locator-match', 'openalex', 'pdf-links', 'ref-strings', 'text-doi', 'title-match'];
	if (JSON.stringify(ids) !== JSON.stringify(want)) {
		throw new Error('got ' + JSON.stringify(ids));
	}
});

check('module cache returns the same instance (no double registration)', () => {
	const a = require_('./citation-graph/index.js');
	const b = require_('./citation-graph/index.js');
	if (a !== b) throw new Error('two different module instances');
});

check('extensionless specifier resolves to .js', () => {
	const n = require_('./citation-graph/core/normalize');
	if (typeof n.normDoi !== 'function') throw new Error('no normDoi()');
});

check('normalize behaves identically to the Node-loaded copy', () => {
	const viaShim = require_('./citation-graph/core/normalize');
	const viaNode = require(path.join(addonDir, 'citation-graph/core/normalize.js'));
	const cases = ['https://doi.org/10.1038/NATURE12373', 'doi: 10.1103/PhysRevX.5.041037.', 'nonsense'];
	for (const c of cases) {
		if (viaShim.normDoi(c) !== viaNode.normDoi(c)) throw new Error('mismatch on ' + c);
	}
});

check('a DOI a PDF broke in half is put back together, and prose is not', () => {
	const { findDois } = require_('./citation-graph/core/normalize');
	// Every left-hand string was read out of a real PDF in the sample library,
	// and each one cost an edge or minted a ghost node before it was healed.
	const heals = [
		['https://doi.org/10.1016/0017-9310(69) 90011-8.', '10.1016/0017-9310(69)90011-8'],
		['https://doi.org/10.1016/j. ijthermalsci.2021.107156.', '10.1016/j.ijthermalsci.2021.107156'],
		['supplemental/10.1103/PhysRevLett .125.260502 for', '10.1103/physrevlett.125.260502'],
		['https://doi.org/10.1364/CLEO_SI.2019. STu4O.7 (2019).', '10.1364/cleo_si.2019.stu4o.7'],
		['https://doi.org/10.1016/S1369-8001 (03)00075-1 [XK11]', '10.1016/s1369-8001(03)00075-1'],
		['10.1002/1521-3978(200009)48:9/11&tnqx3c;771::AID-PROP771&tnqx3e;3.0.CO;2-E',
			'10.1002/1521-3978(200009)48:9/11<771::aid-prop771>3.0.co;2-e'],
	];
	for (const [text, want] of heals) {
		const got = findDois(text);
		if (!got.includes(want)) throw new Error(text + ' -> ' + JSON.stringify(got));
	}
	// The other half of the bargain: a sentence that merely follows a DOI must
	// never be swallowed into it, and a year in parentheses is a year.
	const leaveAlone = [
		['see 10.1038/nature12373. Smith et al. report', '10.1038/nature12373'],
		['Nature 499, 431 (2013), doi:10.1038/nature12373 (2013).', '10.1038/nature12373'],
		['(see 10.1234/abc5) 2020 is the year', '10.1234/abc5'],
	];
	for (const [text, want] of leaveAlone) {
		const got = findDois(text);
		if (got.length !== 1 || got[0] !== want) throw new Error(text + ' -> ' + JSON.stringify(got));
	}
	// A suffix with no digit in it is what a truncation looks like, and what no
	// real DOI looks like: 0 of the 8,107 Crossref deposited for the sample
	// library. Emitting one mints a node for a work that does not exist.
	if (findDois('the stub 10.1016/j is not a DOI').length) throw new Error('stub DOI emitted');
});

check('the next entry\'s number and another identifier are not joined onto a DOI', () => {
	const { findDois, flattenPdfText } = require_('./citation-graph/core/normalize');
	const dois = text => findDois(flattenPdfText(text));
	const same = (text, want) => {
		const got = dois(text);
		if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(text + ' -> ' + JSON.stringify(got));
	};
	// A numbered list that prints its DOIs last: where entry 14 stops, entry 15
	// starts with digits, and "a digit follows" read them as the DOI going on.
	// 10.1038/nature12373.15 names nothing, so the held paper lost its edge and
	// a ghost took its place -- once per entry, down the whole list.
	const N = ['10.1038/nature12373'];
	same('14. Kucsko G. A title. Nature. 2013;500:54-58. doi:10.1038/nature12373.\n15. Smith J, Jones K. Another.', N);
	same('14 G. Kucsko, Nature 500, 54 (2013). doi:10.1038/nature12373. 15 J. Smith, Another title.', N);
	same('14G. Kucsko, Nature 500, 54 (2013). doi:10.1038/nature12373. 15S. Smith, Another title.', N);
	same('(14) Kucsko, G. J. Eng. Mech. 2004. DOI: 10.1061/(ASCE)0733-9399(2004)130:8(951) 15. Smith, J.',
		['10.1061/(asce)0733-9399(2004)130:8(951)']);
	// A label is not a continuation either.
	same('doi:10.1103/PhysRevX.12.011001. arXiv:2101.00001', ['10.1103/physrevx.12.011001']);
	same('doi:10.1038/nature12373. PMID:23903748', N);
	same('doi:10.1038/nature12373. hdl:2027.42/62810', N);
	// What must still heal. Digits after a period are a marker only when the
	// marker before them is in sight: in an unnumbered list the same shape is
	// the DOI's own last segment, followed by the next entry's surname.
	same('Jones, K. (2009). A title. J. Magn. Reson. 201, 1. https://doi.org/10.1016/j.jmr.2009.11.\n'
		+ '123 Smith, J. (2010). Another.', ['10.1016/j.jmr.2009.11.123']);
	same('13. Jones K. A title. https://doi.org/10.1016/j.jmr.2009.11.\n123.\n14. Smith J. Another.',
		['10.1016/j.jmr.2009.11.123']);
	same('https://doi.org/10.1103/PhysRevLett.\n125.260502. Smith', ['10.1103/physrevlett.125.260502']);
	same('https://doi.org/10.1088/0022-3727/38/\n10A/001', ['10.1088/0022-3727/38/10a/001']);
});

check('a numeric-style reference naming no title is still resolved', () => {
	const cg = require_('./citation-graph/index.js');
	// The citing paper prints the APS/AIP form: no title, no DOI, just the
	// journal, the volume and the first page. Every other offline strategy is
	// blind to it by construction.
	const items = [
		{ key: 'A', itemType: 'journalArticle', title: 'Heat transport in thin dielectric films',
			doi: null, date: '1997', creators: ['Lee'], publication: 'Journal of Applied Physics',
			journalAbbreviation: 'J. Appl. Phys.', volume: '81', pages: '2590-2595' },
		{ key: 'B', itemType: 'journalArticle', title: 'A later paper citing it in a numeric style',
			doi: null, date: '2002', creators: ['Cahill'], publication: 'Review of Scientific Instruments',
			volume: '73', pages: '2959' },
	];
	const body = 'Introduction. '.repeat(30)
		+ '\nReferences\n'
		+ '12 R. Smith and K. Jones, High Temp.-High Press. 32, 135 (2000).\n'
		+ '13 S.-M. Lee and D. G. Cahill, J. Appl. Phys. 81, 2590 (1997).\n';
	const adapter = {
		listItems: async () => items,
		getAttachments: async k => (k === 'B' ? [{ key: 'B1', parentKey: 'B', contentType: 'application/pdf' }] : []),
		getAttachmentText: async () => body,
		getPdfLinkUris: async () => [],
	};
	return cg.build(adapter, { offline: true, enable: ['locator-match'] }).then((r) => {
		if (!r.edges.some(e => e.from === 'B' && e.to === 'A')) {
			throw new Error('expected B -> A from the locator, got ' + JSON.stringify(r.edges));
		}
	});
});

check('a locator with the wrong journal or the wrong year draws nothing', () => {
	const cg = require_('./citation-graph/index.js');
	const target = { key: 'A', itemType: 'journalArticle', title: 'Heat transport in thin dielectric films',
		doi: null, date: '1997', creators: ['Lee'], publication: 'Journal of Applied Physics',
		journalAbbreviation: 'J. Appl. Phys.', volume: '81', pages: '2590-2595' };
	const citing = { key: 'B', itemType: 'journalArticle', title: 'A later paper citing something else entirely',
		doi: null, date: '2002', creators: ['Cahill'], publication: 'Rev. Sci. Instrum.',
		volume: '73', pages: '2959' };
	// Same volume and page, a different journal -- and the same journal with a
	// year that contradicts it. Volume and page alone are four digits of
	// coincidence away from a wrong edge, which is why neither is enough.
	const bodies = [
		'13 S.-M. Lee, Phys. Rev. Lett. 81, 2590 (1997).\n',
		'13 S.-M. Lee, J. Appl. Phys. 81, 2590 (2011).\n',
	];
	const runs = bodies.map((ref) => {
		const body = 'Introduction. '.repeat(30) + '\nReferences\n' + ref;
		return cg.build({
			listItems: async () => [target, citing],
			getAttachments: async k => (k === 'B' ? [{ key: 'B1', parentKey: 'B', contentType: 'application/pdf' }] : []),
			getAttachmentText: async () => body,
			getPdfLinkUris: async () => [],
		}, { offline: true, enable: ['locator-match'] });
	});
	return Promise.all(runs).then((rs) => {
		rs.forEach((r, i) => {
			if (r.edges.length) throw new Error('case ' + i + ' drew ' + JSON.stringify(r.edges));
		});
	});
});

check('a journal known only by its full name is still named by its abbreviation', async () => {
	const cg = require_('./citation-graph/index.js');
	const { namesJournal } = require_('./citation-graph/edges/locatorMatch.js');
	// No journalAbbreviation, which is how most items arrive: the name to match
	// is "Journal of Applied Physics", and `J.` had to equal `journal` exactly.
	const held = (publication) => ({ key: 'A', itemType: 'journalArticle', title: 'Heat transport in thin dielectric films',
		doi: null, date: '1997', creators: ['Lee'], publication, volume: '81', pages: '2590-2595' });
	const citing = { key: 'B', itemType: 'journalArticle', title: 'A later paper citing it in a numeric style',
		doi: null, date: '2002', creators: ['Cahill'], publication: 'Review of Scientific Instruments',
		volume: '73', pages: '2959' };
	const edges = async (publication, ref) => (await cg.build({
		listItems: async () => [held(publication), citing],
		getAttachments: async k => (k === 'B' ? [{ key: 'B1', parentKey: 'B', contentType: 'application/pdf' }] : []),
		getAttachmentText: async () => 'Introduction. '.repeat(30) + '\nReferences\n' + ref + '\n',
		getPdfLinkUris: async () => [],
	}, { offline: true, enable: ['locator-match'] })).edges;

	const drawn = await edges('Journal of Applied Physics', '13 S.-M. Lee and D. G. Cahill, J. Appl. Phys. 81, 2590 (1997).');
	if (!drawn.some(e => e.from === 'B' && e.to === 'A')) throw new Error('J. Appl. Phys. did not name the journal');
	// An author's initial is not the journal's: `J.` followed by a surname, and
	// an `S.` that would otherwise be all of "Science".
	for (const [publication, ref] of [
		['Journal of Applied Physics', '13 J. Smith, Appl. Phys. Lett. 81, 2590 (1997).'],
		['Science', '13 S.-M. Lee and D. G. Cahill, Nature 81, 2590 (1997).'],
	]) {
		const got = await edges(publication, ref);
		if (got.length) throw new Error(publication + ' named by ' + ref + ': ' + JSON.stringify(got));
	}

	const words = s => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(' ').filter(Boolean);
	const names = (ref, tokens) => namesJournal(words(ref), tokens);
	if (!names('B. Author, J. Am. Chem. Soc.', ['journal', 'american', 'chemical', 'society'])) throw new Error('J. Am. Chem. Soc.');
	if (!names('B. Author, J. de Phys.', ['journal', 'physique'])) throw new Error('J. de Phys.');
	// Initials alone name nothing, and neither does one for the last word.
	if (names('J. C. P. Smith, Nature', ['journal', 'chemical', 'physics'])) throw new Error('initials alone named a journal');
	if (names('J. C. Smith, Phys. Rev. B', ['journal', 'chemical', 'physics'])) throw new Error('an author named a journal');
	// The series letter is a word of the NAME, and still has to agree exactly.
	if (!names('A. Author, Phys. Rev. B', ['physical', 'review', 'b'])) throw new Error('Phys. Rev. B');
	if (names('A. Author, Phys. Rev. D', ['physical', 'review', 'b'])) throw new Error('Phys. Rev. D read as B');
});

check('graphBuilder runs end-to-end against a stub adapter', () => {
	const cg = require_('./citation-graph/index.js');
	const items = [
		{ key: 'A', itemType: 'journalArticle', title: 'Nanometre-scale thermometry in a living cell', doi: '10.1038/nature12373', date: '2013', creators: ['Kucsko'] },
		{ key: 'B', itemType: 'journalArticle', title: 'A paper that cites the thermometry work and has a long enough title', doi: '10.1000/x', date: '2015', creators: ['Smith'] },
	];
	// segment() refuses text under 200 chars, so pad the body -- a real PDF's
	// text is never this short, and the guard is deliberate.
	const body = 'Introduction. '.repeat(30)
		+ '\nReferences\n'
		+ '[1] Kucsko et al. Nanometre-scale thermometry in a living cell. Nature 2013.\n'
		+ '[2] Someone else. An unrelated work not in this collection. Journal 2011.\n';
	const adapter = {
		listItems: async () => items,
		getAttachments: async k => (k === 'B' ? [{ key: 'B1', parentKey: 'B', contentType: 'application/pdf' }] : []),
		getAttachmentText: async () => body,
		getPdfLinkUris: async () => [],
	};
	return cg.build(adapter, { offline: true }).then((r) => {
		if (!r.edges.some(e => e.from === 'B' && e.to === 'A')) {
			throw new Error('expected B -> A edge, got ' + JSON.stringify(r.edges));
		}
		if (r.edges.some(e => e.from === e.to)) {
			throw new Error('self-edge leaked through');
		}
	});
});

check('short text is refused by segmentation (no bogus edges)', () => {
	const cg = require_('./citation-graph/index.js');
	const adapter = {
		listItems: async () => ([
			{ key: 'A', itemType: 'journalArticle', title: 'Nanometre-scale thermometry in a living cell', doi: null, date: '2013', creators: ['Kucsko'] },
			{ key: 'B', itemType: 'journalArticle', title: 'Another paper with a sufficiently long title here', doi: null, date: '2015', creators: ['Smith'] },
		]),
		getAttachments: async () => [{ key: 'X', contentType: 'application/pdf' }],
		getAttachmentText: async () => 'Nanometre-scale thermometry in a living cell',
		getPdfLinkUris: async () => [],
	};
	return cg.build(adapter, { offline: true }).then((r) => {
		if (r.edges.length) throw new Error('expected no edges, got ' + r.edges.length);
	});
});

// --- external (out-of-collection) nodes -------------------------------------

/** One item citing three DOIs, only one of which the collection holds. */
function externalFixture() {
	const items = [
		{ key: 'AAAAAAAA', itemType: 'journalArticle', title: 'Citing paper with a nice long title', doi: '10.1000/citing', date: '2020', creators: ['Smith'] },
		{ key: 'BBBBBBBB', itemType: 'journalArticle', title: 'Nanometre-scale thermometry in a living cell', doi: '10.1038/nature12373', date: '2013', creators: ['Kucsko'] },
		{ key: 'CCCCCCCC', itemType: 'journalArticle', title: 'A second citing paper with a long enough title', doi: '10.1000/citing2', date: '2021', creators: ['Jones'] },
	];
	return {
		listItems: async () => items,
		getAttachments: async k => (k === 'BBBBBBBB' ? [] : [{ key: k + '1', parentKey: k, contentType: 'application/pdf' }]),
		getAttachmentText: async () => null,
		getPdfLinkUris: async (attKey) => {
			// Both citing papers link the same outside work; only one links the
			// second outside work. That difference is what citedBy has to capture.
			const common = ['https://doi.org/10.1038/nature12373', 'https://doi.org/10.5555/shared.1'];
			return attKey === 'AAAAAAAA1' ? common.concat('https://doi.org/10.5555/lonely.1') : common;
		},
	};
}

check('external targets are dropped unless includeExternal is set', () => {
	const cg = require_('./citation-graph/index.js');
	return cg.build(externalFixture(), { enable: ['pdf-links'], offline: true }).then((r) => {
		if (r.externalNodes.length) throw new Error('leaked ' + r.externalNodes.length + ' external nodes');
		// The in-collection edges must be entirely unaffected by the new code path.
		const keys = r.edges.map(e => e.from + '->' + e.to).sort();
		if (JSON.stringify(keys) !== JSON.stringify(['AAAAAAAA->BBBBBBBB', 'CCCCCCCC->BBBBBBBB'])) {
			throw new Error('in-collection edges changed: ' + JSON.stringify(keys));
		}
	});
});

check('includeExternal adds ghost nodes with a citedBy count', () => {
	const cg = require_('./citation-graph/index.js');
	return cg.build(externalFixture(), { enable: ['pdf-links'], offline: true, includeExternal: true }).then((r) => {
		const byKey = Object.fromEntries(r.externalNodes.map(x => [x.key, x]));
		if (!byKey['doi:10.5555/shared.1']) throw new Error('missing shared external node');
		if (byKey['doi:10.5555/shared.1'].citedBy !== 2) {
			throw new Error('shared citedBy = ' + byKey['doi:10.5555/shared.1'].citedBy);
		}
		if (byKey['doi:10.5555/lonely.1'].citedBy !== 1) throw new Error('lonely citedBy wrong');
		// Sorted most-cited first, which is what makes the payload cap safe.
		if (r.externalNodes[0].key !== 'doi:10.5555/shared.1') throw new Error('not sorted by citedBy');
		// A work the collection DOES hold must stay a real node, never a ghost.
		if (byKey['doi:10.1038/nature12373']) throw new Error('resolved DOI became a ghost');
	});
});

check('an edge between two outside works is never kept', () => {
	const cg = require_('./citation-graph/index.js');
	const registry = require_('./citation-graph/core/registry');
	// Register a deliberately misbehaving provider rather than trusting that no
	// real one ever does this: the citing side must be a collection item.
	if (!registry._providers.has('test-rogue')) {
		registry.register({
			id: 'test-rogue',
			label: 'rogue',
			defaultEnabled: false,
			derive: () => [{ from: 'doi:10.1/a', to: 'doi:10.1/b', via: 'test-rogue', confidence: 1 }],
		});
	}
	return cg.build(externalFixture(), { enable: ['test-rogue'], offline: true, includeExternal: true })
		.then((r) => {
			if (r.edges.length) throw new Error('kept ' + r.edges.length + ' ghost-to-ghost edges');
		});
});

check('external keys cannot collide with Zotero item keys', () => {
	const t = require_('./citation-graph/core/types');
	// Zotero item keys are 8 uppercase alphanumerics -- no colon, so no overlap.
	if (t.isExternalKey('ABCD1234')) throw new Error('item key read as external');
	if (!t.isExternalKey('doi:10.1038/nature12373')) throw new Error('doi key not recognised');
	if (t.isExternalKey('nonsense:x')) throw new Error('unknown namespace accepted');
	const p = t.parseExternalKey(t.externalKey('doi', '10.1038/nature12373'));
	if (p.ns !== 'doi' || p.id !== '10.1038/nature12373') throw new Error('round-trip failed');
});

check('collectExternalNodes merges across separate builds without double-counting', () => {
	const cg = require_('./citation-graph/index.js');
	// The plugin runs text strategies and the PDF scan as two builds, so the same
	// outside work can appear in both edge lists. Summing the two builds' counts
	// would say 2 citers where there is 1.
	const edges = [
		{ from: 'AAAAAAAA', to: 'doi:10.5555/x', confidence: 0.9, via: ['text-doi'] },
		{ from: 'AAAAAAAA', to: 'doi:10.5555/x', confidence: 0.95, via: ['pdf-links'] },
	];
	const merged = require_('./lib/graphTab.js').mergeEdges([edges[0]], [edges[1]]);
	const out = cg.collectExternalNodes(merged, () => false);
	if (out.length !== 1) throw new Error('expected 1 external node, got ' + out.length);
	if (out[0].citedBy !== 1) throw new Error('double-counted: citedBy = ' + out[0].citedBy);
	if (out[0].via.length !== 2) throw new Error('lost provenance: ' + JSON.stringify(out[0].via));
});

// --- metadata enrichment ----------------------------------------------------

/** A canned OpenAlex /works response, in the shape the real API returns. */
function fakeOpenAlex(results) {
	return async (url) => ({
		ok: true,
		status: 200,
		_url: url,
		json: async () => ({ results }),
	});
}

check('the enrich registry is separate from the edge registry', () => {
	const cg = require_('./citation-graph/index.js');
	// Same id, two populations. If these ever shared a registry, registering the
	// enricher would have thrown on the duplicate 'openalex'.
	if (cg.registry === cg.enrichRegistry) throw new Error('one registry, not two');
	const ids = cg.listEnrichers().map(e => e.id).filter(id => !id.startsWith('test-'));
	if (JSON.stringify(ids) !== JSON.stringify(['openalex'])) {
		throw new Error('enrichers: ' + JSON.stringify(ids));
	}
	const oa = cg.listEnrichers().find(e => e.id === 'openalex');
	// Off by default: the plugin must not start using the network silently.
	if (oa.defaultEnabled) throw new Error('openalex enricher is on by default');
	if (!oa.requiresNetwork) throw new Error('openalex enricher not marked network');
});

check('both registries share one select() so offline means one thing', () => {
	const cg = require_('./citation-graph/index.js');
	const a = cg.registry.select({ enable: ['openalex'], offline: true });
	const b = cg.enrichRegistry.select({ enable: ['openalex'], offline: true });
	if (a.providers.length || b.providers.length) throw new Error('offline let a network provider through');
	if (JSON.stringify(a.skippedForOffline) !== JSON.stringify(b.skippedForOffline)) {
		throw new Error('registries disagree about what offline skipped');
	}
});

check('openalex enricher builds one filtered call and maps the response back', () => {
	const cg = require_('./citation-graph/index.js');
	const seen = [];
	const fetchImpl = async (url) => {
		seen.push(url);
		return fakeOpenAlex([
			{
				id: 'https://openalex.org/W2049772957',
				// The API returns DOIs as resolver URLs and in whatever case it
				// stored them; normDoi has to close that loop for the key to match.
				doi: 'https://doi.org/10.1038/NATURE12373',
				display_name: 'Nanometre-scale thermometry in a living cell',
				publication_year: 2013,
				authorships: [{ author: { display_name: 'Georg Kucsko' } },
					{ author: { display_name: 'Peter C. Maurer' } }],
				cited_by_count: 1234,
				type: 'article',
			},
		])(url);
	};
	return cg.enrich(['doi:10.1038/nature12373', 'doi:10.5555/missing'], {
		enable: ['openalex'],
		providers: { openalex: { fetchImpl } },
	}).then((r) => {
		const m = r.metadata['doi:10.1038/nature12373'];
		if (!m) throw new Error('did not resolve; got ' + JSON.stringify(Object.keys(r.metadata)));
		if (m.title !== 'Nanometre-scale thermometry in a living cell') throw new Error('title ' + m.title);
		if (m.year !== 2013) throw new Error('year ' + m.year);
		// Surnames only, to match how every other node in the graph is labelled.
		if (JSON.stringify(m.creators) !== JSON.stringify(['Kucsko', 'Maurer'])) {
			throw new Error('creators ' + JSON.stringify(m.creators));
		}
		if (m.citedByGlobal !== 1234) throw new Error('citedByGlobal ' + m.citedByGlobal);
		// The name that must never be `citedBy` -- that one means "citers in this
		// collection" and is computed locally.
		if ('citedBy' in m) throw new Error('enricher leaked a citedBy field');
		// A DOI the API did not return simply has no metadata; it must not appear.
		if (r.metadata['doi:10.5555/missing']) throw new Error('invented metadata');
		// Both DOIs in one request, not two.
		if (seen.length !== 1) throw new Error(seen.length + ' requests, expected 1');
		if (!/filter=doi%3A10\.1038%2Fnature12373%7C10\.5555%2Fmissing/.test(seen[0])) {
			throw new Error('unexpected filter: ' + seen[0]);
		}
		if (r.meta.resolved !== 1 || r.meta.requested !== 2) throw new Error(JSON.stringify(r.meta));
	});
});

check('openalex references resolve to held papers, and a warm cache asks nothing', async () => {
	const cg = require_('./citation-graph/index.js');
	const items = [
		{ key: 'AAAAAAAA', itemType: 'journalArticle', title: 'Paper A', doi: '10.1000/a' },
		{ key: 'BBBBBBBB', itemType: 'journalArticle', title: 'Paper B', doi: '10.1000/b' },
		// A DOI OpenAlex does not know.
		{ key: 'CCCCCCCC', itemType: 'journalArticle', title: 'Paper C', doi: '10.1000/c' },
	];
	const adapter = {
		listItems: async () => items,
		getAttachments: async () => [],
		getAttachmentText: async () => null,
		getPdfLinkUris: async () => [],
	};
	let requests = 0;
	const fetchImpl = async (url) => {
		requests++;
		return fakeOpenAlex([
			{ id: 'https://openalex.org/W1', doi: 'https://doi.org/10.1000/A',
				display_name: 'Paper A', publication_year: 2020, authorships: [], cited_by_count: 3,
				referenced_works: ['https://openalex.org/W2', 'https://openalex.org/W9'] },
			{ id: 'https://openalex.org/W2', doi: 'https://doi.org/10.1000/b',
				display_name: 'Paper B', publication_year: 2019, authorships: [], cited_by_count: 1,
				referenced_works: ['https://openalex.org/W8'] },
		])(url);
	};
	const memo = () => {
		const m = new Map();
		return { m, get: k => m.get(k) || null, set: (k, v) => m.set(k, v) };
	};
	const refs = memo();
	const names = memo();
	const run = includeExternal => cg.build(adapter, {
		enable: ['openalex'],
		includeExternal,
		providers: { openalex: { fetchImpl, cache: refs, metadataCache: names } },
	});
	const pairs = r => r.edges.map(e => e.from + '>' + e.to).sort().join(' ');

	const cold = await run(true);
	if (cold.meta.errors.length) throw new Error(JSON.stringify(cold.meta.errors));
	// A reference to a held paper resolves through that paper's own ID; the
	// rest are ghosts under their OpenAlex ID, unnamed.
	if (pairs(cold) !== 'AAAAAAAA>BBBBBBBB AAAAAAAA>openalex:W9 BBBBBBBB>openalex:W8') {
		throw new Error('edges: ' + pairs(cold));
	}
	if (requests !== 1) throw new Error(requests + ' requests for three DOIs, expected 1');
	// The unknown DOI is remembered as unknown, not asked about every build.
	const c = refs.m.get('doi:10.1000/c');
	if (!c || c.id !== null || c.refs.length) throw new Error('unknown DOI cached as ' + JSON.stringify(c));
	// The held papers' own names came in the same response and were kept for
	// the lookup -- and nothing was kept for the references, which nobody named.
	const a = names.m.get('doi:10.1000/a');
	if (!a || a.title !== 'Paper A' || a.citedByGlobal !== 3) throw new Error('held metadata: ' + JSON.stringify(a));
	if ([...names.m.keys()].some(k => k.startsWith('openalex:'))) throw new Error('a reference was named');

	const warm = await run(false);
	if (requests !== 1) throw new Error('a warm cache still asked: ' + requests + ' requests');
	if (pairs(warm) !== 'AAAAAAAA>BBBBBBBB') throw new Error('without outside refs: ' + pairs(warm));
});

check('a failed OpenAlex request keeps the edges of the papers that were answered', async () => {
	const cg = require_('./citation-graph/index.js');
	const items = ['a', 'b', 'c', 'd'].map(x => ({ key: x.toUpperCase().repeat(8), itemType: 'journalArticle',
		title: 'Paper ' + x, doi: '10.1000/' + x }));
	const adapter = {
		listItems: async () => items,
		getAttachments: async () => [],
		getAttachmentText: async () => null,
		getPdfLinkUris: async () => [],
	};
	// Two requests of two papers. The first answers -- A cites B -- and the
	// second is a 429. The throw used to discard A's edge with it.
	let requests = 0;
	const fetchImpl = async (url) => {
		if (++requests > 1) return { ok: false, status: 429, statusText: 'Too Many Requests', json: async () => ({}) };
		return fakeOpenAlex([
			{ id: 'https://openalex.org/W1', doi: 'https://doi.org/10.1000/a', referenced_works: ['https://openalex.org/W2'] },
			{ id: 'https://openalex.org/W2', doi: 'https://doi.org/10.1000/b', referenced_works: [] },
		])(url);
	};
	const m = new Map();
	const cache = { get: k => m.get(k) || null, set: (k, v) => m.set(k, v) };
	const r = await cg.build(adapter, { enable: ['openalex'],
		providers: { openalex: { fetchImpl, cache, batchSize: 2 } } });
	if (!r.edges.some(e => e.from === 'AAAAAAAA' && e.to === 'BBBBBBBB')) throw new Error('lost the answered edge: ' + JSON.stringify(r.edges));
	if (r.meta.errors.length !== 1 || !/429/.test(r.meta.errors[0].message)) throw new Error('errors: ' + JSON.stringify(r.meta.errors));
	// A batch that failed is not remembered as "OpenAlex does not know these".
	if (m.has('doi:10.1000/c') || m.has('doi:10.1000/d')) throw new Error('a failed batch was cached as unknown');
	if (!m.has('doi:10.1000/a')) throw new Error('the answered batch was not cached');
});

check('an OpenAlex ID OpenAlex does not return is marked gone, and a DOI is not', () => {
	const cg = require_('./citation-graph/index.js');
	// W4285719527 and friends: references a paper's OpenAlex record still
	// lists, for works OpenAlex has since deleted. Asked for by that very ID,
	// OpenAlex answers with nothing -- which is an answer, unlike a DOI it has
	// never heard of, whose work exists all the same.
	const fetchImpl = async (url) => fakeOpenAlex(/ids.openalex/.test(decodeURIComponent(url)) ? [
		{ id: 'https://openalex.org/W1', doi: 'https://doi.org/10.1000/one',
			display_name: 'Still here', publication_year: 2001, authorships: [], cited_by_count: 7 },
		// Asked for by ID and by DOI: it answers both, and is not gone.
		{ id: 'https://openalex.org/W3', doi: 'https://doi.org/10.1000/three',
			display_name: 'Both ways', publication_year: 2003, authorships: [], cited_by_count: 2 },
	] : [])(url);
	return cg.enrich(['openalex:W1', 'openalex:W2', 'openalex:W3', 'doi:10.1000/three', 'doi:10.1000/nobody'], {
		enable: ['openalex'],
		providers: { openalex: { fetchImpl } },
	}).then((r) => {
		const m = r.metadata;
		if (!m['openalex:W2'] || m['openalex:W2'].gone !== true) throw new Error('W2 not gone: ' + JSON.stringify(m['openalex:W2']));
		if (m['openalex:W2'].title) throw new Error('a gone work was named');
		if (m['openalex:W1'].gone || m['openalex:W1'].title !== 'Still here') throw new Error('W1: ' + JSON.stringify(m['openalex:W1']));
		if (m['openalex:W3'] && m['openalex:W3'].gone) throw new Error('W3 came back under its DOI and was called gone');
		// Both of its nodes are named. Filed under the DOI alone, the other
		// stayed nameless, was asked about again on every build, and never
		// learned the DOI that folds the two into one.
		for (const key of ['openalex:W3', 'doi:10.1000/three']) {
			if (!m[key] || m[key].title !== 'Both ways' || m[key].doi !== '10.1000/three') {
				throw new Error(key + ' was not named: ' + JSON.stringify(m[key]));
			}
		}
		if (m['doi:10.1000/nobody']) throw new Error('an unknown DOI was judged: ' + JSON.stringify(m['doi:10.1000/nobody']));
		// Answered, not named: the count of names stays a count of names.
		if (r.meta.resolved !== 3) throw new Error('resolved ' + r.meta.resolved);
	});
});

check('the API key travels in a header, never in the URL', () => {
	const cg = require_('./citation-graph/index.js');
	let seenUrl = null;
	let seenHeaders = null;
	const fetchImpl = async (url, opts) => {
		seenUrl = url;
		seenHeaders = opts && opts.headers;
		return { ok: true, json: async () => ({ results: [] }) };
	};
	// A real-shaped DOI: normDoi requires 4-9 digits in the registrant code, so
	// '10.1/x' would be rejected before any request was built.
	return cg.enrich(['doi:10.1000/x'], {
		enable: ['openalex'],
		providers: { openalex: { fetchImpl, apiKey: 'SECRET' } },
	}).then(() => {
		if (seenUrl.includes('SECRET')) throw new Error('key leaked into the URL: ' + seenUrl);
		if (seenHeaders.Authorization !== 'Bearer SECRET') {
			throw new Error('no bearer header: ' + JSON.stringify(seenHeaders));
		}
		// mailto was removed by OpenAlex in Feb 2026 and must not be sent.
		if (seenUrl.includes('mailto')) throw new Error('still sending mailto');
	});
});

check('enrichers chain fill-first and are only asked about what is missing', () => {
	const cg = require_('./citation-graph/index.js');
	const enrichRegistry = require_('./citation-graph/core/enrichRegistry');
	const asked = { first: null, second: null };
	if (!enrichRegistry._providers.has('test-first')) {
		enrichRegistry.register({
			id: 'test-first',
			label: 'first',
			requiresNetwork: false,
			supports: ['doi'],
			// Knows a title for A, and a count for neither.
			resolve: ({ refs }) => {
				asked.first = refs.map(r => r.key).sort();
				return [{ key: 'doi:10.1/a', title: 'A title', citedByGlobal: 7 },
					{ key: 'doi:10.1/b', title: 'B title' }];
			},
		});
		enrichRegistry.register({
			id: 'test-second',
			label: 'second',
			requiresNetwork: false,
			supports: ['doi'],
			resolve: ({ refs }) => {
				asked.second = refs.map(r => r.key).sort();
				// Would overwrite A's title if the merge were last-wins.
				return [{ key: 'doi:10.1/a', title: 'WRONG', citedByGlobal: 999 },
					{ key: 'doi:10.1/b', citedByGlobal: 42 }];
			},
		});
	}
	return cg.enrich(['doi:10.1/a', 'doi:10.1/b'], {
		enable: ['test-first', 'test-second'],
	}).then((r) => {
		// A was complete after the first enricher, so the second never saw it.
		if (JSON.stringify(asked.second) !== JSON.stringify(['doi:10.1/b'])) {
			throw new Error('second enricher was asked about ' + JSON.stringify(asked.second));
		}
		if (r.metadata['doi:10.1/a'].title !== 'A title') throw new Error('later enricher overwrote a title');
		if (r.metadata['doi:10.1/a'].citedByGlobal !== 7) throw new Error('later enricher overwrote a count');
		// B was filled across the two, and provenance records both.
		if (r.metadata['doi:10.1/b'].title !== 'B title') throw new Error('lost B title');
		if (r.metadata['doi:10.1/b'].citedByGlobal !== 42) throw new Error('did not fill B count');
		if (JSON.stringify(r.metadata['doi:10.1/b'].source) !== JSON.stringify(['test-first', 'test-second'])) {
			throw new Error('provenance ' + JSON.stringify(r.metadata['doi:10.1/b'].source));
		}
	});
});

check('an enricher is never handed a namespace it does not support', () => {
	const cg = require_('./citation-graph/index.js');
	const enrichRegistry = require_('./citation-graph/core/enrichRegistry');
	let got = null;
	if (!enrichRegistry._providers.has('test-doionly')) {
		enrichRegistry.register({
			id: 'test-doionly',
			label: 'doi only',
			requiresNetwork: false,
			supports: ['doi'],
			resolve: ({ refs }) => { got = refs.map(r => r.ns); return []; },
		});
	}
	return cg.enrich(['doi:10.1/a', 'arxiv:2101.00001', 'not-a-key'], {
		enable: ['test-doionly'],
	}).then((r) => {
		if (JSON.stringify(got) !== JSON.stringify(['doi'])) throw new Error('got ' + JSON.stringify(got));
		// A bare string that is not a namespaced key is dropped, not guessed at.
		if (r.meta.requested !== 2) throw new Error('requested ' + r.meta.requested);
	});
});

check('a failing enricher costs names, not the run', () => {
	const cg = require_('./citation-graph/index.js');
	const enrichRegistry = require_('./citation-graph/core/enrichRegistry');
	if (!enrichRegistry._providers.has('test-boom')) {
		enrichRegistry.register({
			id: 'test-boom',
			label: 'boom',
			requiresNetwork: false,
			supports: ['doi'],
			resolve: () => { throw new Error('429 Too Many Requests'); },
		});
	}
	return cg.enrich(['doi:10.1/a'], { enable: ['test-boom', 'test-first'] }).then((r) => {
		if (r.meta.errors.length !== 1) throw new Error('swallowed or duplicated the error');
		// The enricher after the failure still ran.
		if (!r.metadata['doi:10.1/a']) throw new Error('one failure lost the whole chain');
	});
});

check('a failed OpenAlex request costs its own batch, not the ones that were answered', async () => {
	const cg = require_('./citation-graph/index.js');
	const keys = Array.from({ length: 10 }, (_, i) => 'doi:10.1234/a' + i);
	// Five requests of two DOIs. Each answers what it was asked, unless told to fail.
	const lookup = (failOn) => {
		const calls = [];
		const fetchImpl = async (url) => {
			calls.push(url);
			if (failOn(calls.length)) return { ok: false, status: 429, statusText: 'Too Many Requests', json: async () => ({}) };
			const ids = new URL(url).searchParams.get('filter').slice('doi:'.length).split('|');
			return fakeOpenAlex(ids.map((d, i) => ({ id: 'https://openalex.org/W' + calls.length + i,
				doi: 'https://doi.org/' + d, display_name: 'Title of ' + d, publication_year: 2010,
				authorships: [], cited_by_count: 3 })))(url);
		};
		const store = new Map();
		const cache = { get: k => store.get(k) || null, set: (k, v) => store.set(k, v) };
		return { calls, store, run: () => cg.enrich(keys, { enable: ['openalex'], cache,
			providers: { openalex: { fetchImpl, batchSize: 2 } } }) };
	};

	// The third of five fails. It used to take the first two with it: nothing
	// named, nothing cached, and all five asked again on the next build.
	const one = lookup(n => n === 3);
	const r = await one.run();
	if (r.meta.errors.length !== 1 || !/429/.test(r.meta.errors[0].message)) throw new Error('errors: ' + JSON.stringify(r.meta.errors));
	if (r.meta.resolved !== 8) throw new Error('named ' + r.meta.resolved + ' of 10, expected the 8 that were answered');
	if (r.metadata['doi:10.1234/a4'] || r.metadata['doi:10.1234/a5']) throw new Error('the failed batch was named');
	if (one.store.size !== 8) throw new Error('cached ' + one.store.size + ', expected 8');
	if (one.calls.length !== 5) throw new Error(one.calls.length + ' requests: a single failure ended the run');
	// So the next build asks for the one batch it is missing.
	one.calls.length = 0;
	const again = await one.run();
	if (one.calls.length !== 1 || again.meta.fromCache !== 8) throw new Error('retry asked ' + one.calls.length + ' times');

	// Two in a row is the service, not the batch: the rest are not sent.
	const down = lookup(n => n >= 2);
	const d = await down.run();
	if (down.calls.length !== 3) throw new Error(down.calls.length + ' requests against a service that is down');
	if (d.meta.resolved !== 2 || d.meta.errors.length !== 1) throw new Error(JSON.stringify(d.meta));
});

check('enrichment honours the global offline switch', () => {
	const cg = require_('./citation-graph/index.js');
	return cg.enrich(['doi:10.1038/nature12373'], {
		enable: ['openalex'],
		offline: true,
		// Would throw if it were ever called -- the harness has no network.
		providers: { openalex: { fetchImpl: () => { throw new Error('network reached'); } } },
	}).then((r) => {
		if (JSON.stringify(r.meta.skippedForOffline) !== JSON.stringify(['openalex'])) {
			throw new Error('skipped ' + JSON.stringify(r.meta.skippedForOffline));
		}
		if (Object.keys(r.metadata).length) throw new Error('resolved something while offline');
	});
});

check('a cache hit short-circuits the providers entirely', () => {
	const cg = require_('./citation-graph/index.js');
	const enrichRegistry = require_('./citation-graph/core/enrichRegistry');
	let calls = 0;
	if (!enrichRegistry._providers.has('test-counting')) {
		enrichRegistry.register({
			id: 'test-counting',
			label: 'counting',
			requiresNetwork: false,
			supports: ['doi'],
			resolve: ({ refs }) => {
				calls++;
				return refs.map(r => ({ key: r.key, title: 'T', citedByGlobal: 1 }));
			},
		});
	}
	const store = new Map();
	const cache = { get: k => store.get(k) || null, set: (k, m) => store.set(k, m) };
	const cfg = () => ({ enable: ['test-counting'], cache });

	return cg.enrich(['doi:10.1000/a'], cfg()).then((first) => {
		if (calls !== 1) throw new Error('first run made ' + calls + ' provider calls');
		if (first.meta.fromCache !== 0) throw new Error('reported a hit on a cold cache');
		if (!store.has('doi:10.1000/a')) throw new Error('nothing was written back');
		return cg.enrich(['doi:10.1000/a'], cfg());
	}).then((second) => {
		// The whole point: a warm cache costs no requests at all.
		if (calls !== 1) throw new Error('warm run still called the provider (' + calls + ')');
		if (second.meta.fromCache !== 1) throw new Error('fromCache ' + second.meta.fromCache);
		if (second.metadata['doi:10.1000/a'].title !== 'T') throw new Error('lost the cached value');
	});
});

check('a half-answer is never cached, so the chain can still complete it', () => {
	const cg = require_('./citation-graph/index.js');
	const enrichRegistry = require_('./citation-graph/core/enrichRegistry');
	if (!enrichRegistry._providers.has('test-countonly')) {
		enrichRegistry.register({
			id: 'test-countonly',
			label: 'count only',
			requiresNetwork: false,
			supports: ['doi'],
			// Knows the count but not the title -- exactly the case that must not
			// be cached, or the enricher that knows the title never gets asked.
			resolve: ({ refs }) => refs.map(r => ({ key: r.key, citedByGlobal: 5 })),
		});
	}
	const store = new Map();
	const cache = { get: k => store.get(k) || null, set: (k, m) => store.set(k, m) };
	return cg.enrich(['doi:10.1000/b'], { enable: ['test-countonly'], cache }).then(() => {
		if (store.has('doi:10.1000/b')) throw new Error('cached a titleless entry');
	});
});

check('MetadataCache expires on age, unlike the content-stamped PDF cache', () => {
	const { MetadataCache } = require_('./lib/metadataCache.js');
	const c = new MetadataCache('/tmp/nowhere', { ttl: 50 });
	c.set('doi:10.1000/a', { key: 'doi:10.1000/a', title: 'T' });
	if (!c.get('doi:10.1000/a')) throw new Error('fresh entry missed');
	// Backdate past the TTL rather than sleeping.
	c.data.entries['doi:10.1000/a'].at = Date.now() - 1000;
	if (c.get('doi:10.1000/a')) throw new Error('stale entry served');
	// A citation count has no local invalidation signal, which is the whole
	// reason this cache ages out where pdfLinkCache stamps instead.
	if (c.size !== 1) throw new Error('expiry should not evict, only refuse');
});

check('clearing the cache removes every file, and a build already running does not put it back', async () => {
	const cacheStore = require_('./lib/cacheStore.js');
	const { MetadataCache } = require_('./lib/metadataCache.js');
	const { PdfLinkCache } = require_('./lib/pdfLinkCache.js');
	const ours = p => Object.values(cacheStore.FILES).some(f => p.endsWith('/' + f));

	// Loaded before the press, as a build in progress would have them.
	const running = [
		await MetadataCache.forProfile().load(),
		await MetadataCache.forProfile({ file: cacheStore.FILES.references }).load(),
		await PdfLinkCache.forProfile().load(),
	];
	running[0].set('doi:10.1000/a', { key: 'doi:10.1000/a', title: 'T' });
	running[1].set('doi:10.1000/a', { refs: [] });
	running[2].set('ATTKEY01', '1:1', []);

	await cacheStore.clear();
	for (const f of Object.values(cacheStore.FILES)) {
		if (!removed.some(p => p.endsWith('/' + f))) throw new Error('left ' + f + ' on disk');
	}

	const before = jsonWrites.filter(ours).length;
	await Promise.all(running.map(c => c.flush()));
	if (jsonWrites.filter(ours).length !== before) throw new Error('a stale flush wrote the cache back');

	// A cache loaded after the clear is the next build's, and writes as usual.
	const next = await MetadataCache.forProfile().load();
	next.set('doi:10.1000/b', { key: 'doi:10.1000/b', title: 'U' });
	await next.flush();
	if (jsonWrites.filter(ours).length !== before + 1) throw new Error('the next build could not write');
});

check('the Settings pane is registered, torn down, and its handlers exist', () => {
	const main = fs.readFileSync(path.join(addonDir, 'lib/main.js'), 'utf8');
	if (!/prefsPane\.register\(/.test(main)) throw new Error('main.js never registers the pane');
	if (!/prefsPane\.unregister\(\)/.test(main)) throw new Error('main.js never unregisters the pane');
	if (!/^\s*prefsPane,$/m.test(main)) throw new Error('main.js does not expose prefsPane to the markup');
	const pane = require_('./lib/prefsPane.js');
	// The markup calls these by name through Zotero.ZoteroCitationGraph.
	const xhtml = fs.readFileSync(path.join(addonDir, 'content/preferences.xhtml'), 'utf8');
	const calls = [...xhtml.matchAll(/Zotero\.ZoteroCitationGraph\.prefsPane\.(\w+)\(/g)].map(m => m[1]);
	if (!calls.length) throw new Error('the markup calls nothing; this check is stale');
	for (const fn of calls) {
		if (typeof pane[fn] !== 'function') throw new Error('the markup calls a missing ' + fn + '()');
	}
	// Core parses this as XML, where "--" inside a comment is a fatal error --
	// and a parse error is a blank pane, not a message anyone would see.
	for (const c of xhtml.matchAll(/<!--([\s\S]*?)-->/g)) {
		if (c[1].includes('--')) throw new Error('"--" inside an XML comment');
	}
});

check('cache sizes read in the strings\' locale', async () => {
	await l10nReady;
	const { formatBytes } = require_('./lib/prefsPane.js');
	if (formatBytes(1400000) !== '1.4 MB') throw new Error('MB: ' + formatBytes(1400000));
	if (formatBytes(820000) !== '820 kB') throw new Error('kB: ' + formatBytes(820000));
	if (formatBytes(12) !== '12 byte') throw new Error('bytes: ' + formatBytes(12));
});

check('toWireExternal keeps local and global counts as separate fields', () => {
	const { toWireExternal } = require_('./lib/graphTab.js');
	const x = { key: 'doi:10.1/a', ns: 'doi', id: '10.1/a', citedBy: 3, via: ['pdf-links'] };
	const bare = toWireExternal(x, null);
	if (bare.citedBy !== 3) throw new Error('lost the local count');
	if ('citedByGlobal' in bare) throw new Error('invented a global count with no metadata');
	const named = toWireExternal(x, { key: x.key, title: 'T', creators: ['Kucsko'], year: 2013, citedByGlobal: 900 });
	// The distinction the whole ghost feature rests on: 3 papers HERE cite a work
	// the literature cites 900 times. Collapsing these would be a silent bug.
	if (named.citedBy !== 3 || named.citedByGlobal !== 900) throw new Error(JSON.stringify(named));
});

// --- node sizing (content/nodeScale.js) -------------------------------------

/** Evaluate the content-page script the same way the browser does. */
function loadScale() {
	const src = fs.readFileSync(path.join(addonDir, 'content/nodeScale.js'), 'utf8');
	// Deliberately empty: nodeScale.js falls back to globalThis when `window` is
	// absent, and inside a vm context that IS the context object. Defining a
	// `globalThis` key here would shadow it and swallow the export.
	const ctx = {};
	vm.createContext(ctx);
	vm.runInContext(src, ctx, { filename: 'nodeScale.js' });
	if (!ctx.ZGScale) throw new Error('nodeScale.js did not publish ZGScale');
	return ctx.ZGScale;
}

check('the citation scale separates magnitudes instead of flattening them', () => {
	const S = loadScale();
	// A heavy-tailed spread with one landmark, which is the realistic shape.
	const counts = [0, 3, 8, 17, 25, 40, 55, 80, 100, 140, 190, 260, 350, 470,
		640, 900, 1200, 1600, 2200, 4000, 41000];
	const ref = S.referenceCount(counts);
	const r = (g) => S.globalRadius(g, ref);

	// The regression this exists for: the log scale it replaced drew these at
	// 8.5 and 10.8 -- a 1.27x radius for a 40x difference in citations.
	const ratio = r(4000) / r(100);
	if (ratio < 2.5) throw new Error('4000 vs 100 citations is only ' + ratio.toFixed(2) + 'x radius');

	// Strictly increasing across the whole domain: no plateau anywhere.
	for (let i = 1; i < counts.length; i++) {
		if (counts[i] === counts[i - 1]) continue;
		if (!(r(counts[i]) > r(counts[i - 1]))) {
			throw new Error(`not monotone at ${counts[i - 1]} -> ${counts[i]}`);
		}
	}
	// Including above the reference, where a hard clamp used to tie the
	// 41,000-citation landmark with the 4,000-citation one.
	if (!(r(41000) > r(4000))) throw new Error('outliers above the reference are tied');
	if (r(41000) > S.R_HARD) throw new Error('blew through the ceiling');
});

check('one landmark paper cannot flatten the rest of the graph', () => {
	const S = loadScale();
	// Same distribution, once with and once without an extreme outlier. The
	// outlier must not change how the bulk of the graph is drawn -- which is
	// exactly what normalising on the maximum would do.
	const bulk = [];
	for (let i = 0; i < 40; i++) bulk.push(10 * i);
	const withOutlier = bulk.concat([500000]);
	const a = S.referenceCount(bulk);
	const b = S.referenceCount(withOutlier);
	const shift = Math.abs(S.globalRadius(100, a) - S.globalRadius(100, b));
	if (shift > 1.5) throw new Error('outlier moved a typical node by ' + shift.toFixed(1) + ' units');
});

check('unknown counts stay distinguishable from zero counts', () => {
	const S = loadScale();
	// "not looked up" must not read as "never cited".
	const unknown = S.globalRadius(null, 100);
	const zero = S.globalRadius(0, 100);
	if (!(unknown < zero)) throw new Error(`unknown ${unknown} should be smaller than zero ${zero}`);
	if (unknown <= 0) throw new Error('unknown nodes would be invisible');
});

check('areaFor round-trips through force-graph own sqrt', () => {
	const S = loadScale();
	// force-graph draws radius = sqrt(val) * nodeRelSize. If this identity ever
	// breaks, every radius above is silently wrong -- which is the bug class
	// that produced the original flattened scale.
	for (const r of [2, 3, 7.5, 20, 28]) {
		const back = Math.sqrt(S.areaFor(r)) * S.NODE_REL_SIZE;
		if (Math.abs(back - r) > 1e-9) throw new Error(`radius ${r} came back as ${back}`);
	}
});

// --- label placement (content/labelLayout.js) -------------------------------

/** Evaluate the content-page script the same way the browser does. */
function loadLabels() {
	const src = fs.readFileSync(path.join(addonDir, 'content/labelLayout.js'), 'utf8');
	// Empty for the reason loadScale()'s is: the file falls back to globalThis
	// when `window` is absent, and inside a vm context that IS the context.
	const ctx = {};
	vm.createContext(ctx);
	vm.runInContext(src, ctx, { filename: 'labelLayout.js' });
	if (!ctx.ZGLabels) throw new Error('labelLayout.js did not publish ZGLabels');
	return ctx.ZGLabels;
}

/** A pass over boxes centred on points, offered in the given order. Returns the
 *  labels that got their room, which is the whole observable behaviour. */
function place(L, items, opts) {
	opts = opts || {};
	const p = L.pass();
	p.begin(opts.cell || 40, opts.cap || 1000, 0, 0);
	const shown = [];
	for (const it of items) {
		const hw = it.w / 2, hh = it.h / 2;
		if (p.offer(it.x - hw, it.y - hh, it.x + hw, it.y + hh)) shown.push(it.id);
	}
	return shown;
}

check('the most important name always gets its room', () => {
	const L = loadLabels();
	// Ten labels stacked on one point: only the first offered can possibly fit,
	// and which one that is must be the ranking's answer, not the geometry's.
	const at = [];
	for (let i = 0; i < 10; i++) at.push({ id: i, x: 100, y: 100, w: 60, h: 16 });
	const shown = place(L, at);
	if (shown.length !== 1 || shown[0] !== 0) throw new Error('kept ' + JSON.stringify(shown));
});

check('a low-ranked node alone in empty space keeps its name', () => {
	const L = loadLabels();
	// The property that makes this readable rather than merely sparse: crowding
	// is local, so a lone node is not punished for the pile-up across the page.
	const at = [
		{ id: 'big', x: 0, y: 0, w: 60, h: 16 },
		{ id: 'crowd', x: 4, y: 0, w: 60, h: 16 },
		{ id: 'lonely', x: 900, y: 700, w: 60, h: 16 },
	];
	const shown = place(L, at);
	if (shown.indexOf('crowd') !== -1) throw new Error('an overlapping name was kept');
	if (shown.indexOf('lonely') === -1) throw new Error('an isolated name was dropped');
});

check('the ranking is total, so two renders of one graph agree', () => {
	const L = loadLabels();
	// Ties broken by input order rather than left to the sort. Without that,
	// a graph where many nodes share a radius reshuffles which names show
	// between renders -- a flicker with no cause the user can see.
	const nodes = [];
	for (let i = 0; i < 50; i++) nodes.push({ id: i, r: 5, deg: 1 });
	const keys = n => [n.r, n.deg];
	const a = L.order(nodes, keys).map(n => n.id);
	const b = L.order(nodes, keys).map(n => n.id);
	if (a.join() !== b.join()) throw new Error('same input ranked two ways');
	if (a.join() !== nodes.map(n => n.id).join()) throw new Error('ties did not hold input order');

	// And the keys are compared in turn, descending, rather than summed.
	const mixed = [
		{ id: 'small-hub', r: 1, deg: 99 },
		{ id: 'landmark', r: 9, deg: 0 },
		{ id: 'both', r: 9, deg: 3 },
	];
	const got = L.order(mixed, keys).map(n => n.id);
	if (got.join() !== 'both,landmark,small-hub') throw new Error(got.join());
});

check('names go to what this collection cites, not to what the world cites', () => {
	const L = loadLabels();
	// graph.js ranks by [inDeg, radius]. With the panel sizing by global
	// citations, radius says how often the LITERATURE cites a paper -- so
	// ranking by size would hand the names to famous papers nobody here cites,
	// over the ones this library is actually built around.
	const key = n => [n.inDeg || 0, n.r];
	const nodes = [
		{ id: 'famous-elsewhere', inDeg: 1, r: 28 },   // 41k citations, cited here once
		{ id: 'local-backbone', inDeg: 12, r: 5 },     // barely cited outside, central here
		{ id: 'local-second', inDeg: 12, r: 3 },       // as central, drawn smaller
	];
	const got = L.order(nodes, key).map(n => n.id);
	if (got[0] !== 'local-backbone') throw new Error('the collection lost to the literature: ' + got.join());
	// Size still breaks a tie between two equally-cited papers.
	if (got[1] !== 'local-second') throw new Error(got.join());
});

check('pulling back thins the names instead of reshuffling them', () => {
	const L = loadLabels();
	// The reason the order must not depend on position or zoom: pulling back
	// has to THIN the names, from the bottom of the ranking upward, rather than
	// trade one for another. A position-dependent ranking churns the whole set
	// on every zoom step, which is the failure this design exists to avoid.
	//
	// Not a strict subset at every step, and deliberately not asserted as one:
	// greedy placement is not monotone under zoom-out. A name CAN come back
	// when whatever was blocking it is itself dropped -- below, 3 is blocked by
	// 2 until 2 loses to 0, and then 3 fits. That is why drawLabel fades rather
	// than switches; arriving gently is what makes it read as the picture
	// breathing rather than as a flash. What must hold is that the set only
	// gets smaller, and that the top of the ranking never loses.
	const spread = [];
	for (let i = 0; i < 40; i++) spread.push({ id: i, x: i * 30, y: (i % 5) * 30 });
	let last = Infinity;
	for (const zoom of [1, 0.8, 0.6, 0.45, 0.3, 0.2]) {
		const at = spread.map(n => ({ id: n.id, x: n.x * zoom, y: n.y * zoom, w: 50, h: 14 }));
		const shown = place(L, at, { cell: 50 * zoom });
		if (shown.length > last) {
			throw new Error('zoom ' + zoom + ' showed MORE names: ' + last + ' -> ' + shown.length);
		}
		// The one name the whole feature promises to keep.
		if (shown[0] !== 0) throw new Error('zoom ' + zoom + ' dropped the top-ranked name');
		last = shown.length;
	}
	if (last >= 40) throw new Error('the fixture never actually crowded');
});

check('a box too big to grid is still tested against everything', () => {
	const L = loadLabels();
	// The MAX_CELLS escape hatch is a performance shortcut on a correctness
	// path: a node circle at a deep zoom spans hundreds of cells and goes on a
	// linear list instead. If that list is ever skipped, the biggest node on
	// screen silently stops blocking anything.
	const p = L.pass();
	p.begin(1, 1000, 0, 0);
	if (!p.offer(0, 0, 500, 500)) throw new Error('the first box was refused');
	if (p.offer(250, 250, 260, 260)) throw new Error('a box inside the huge one was let through');
	if (!p.offer(600, 600, 610, 610)) throw new Error('a box clear of it was refused');
});

check('a pass reuses its buckets without leaking the last frame', () => {
	const L = loadLabels();
	// The generation stamp, which is what lets a frame allocate nothing. A
	// bucket left over from the previous frame must read as empty, or every
	// name would be blocked by where a name was one frame ago.
	const p = L.pass();
	p.begin(40, 1000, 0, 0);
	if (!p.offer(0, 0, 30, 12)) throw new Error('first frame refused');
	p.begin(40, 1000, 0, 0);
	if (!p.offer(0, 0, 30, 12)) throw new Error('last frame is still holding the space');
	if (p.count !== 1) throw new Error('the count carried over: ' + p.count);
});

check('the capacity ceiling never rations names on a readable graph', () => {
	const L = loadLabels();
	// It exists to stop a fifty-thousand-node graph testing candidates that
	// cannot change the answer -- not to cap what a person sees. A typical pane
	// must have room for far more names than any layout will actually pack.
	const cap = L.capacity(1200, 800, 26, 16);
	if (cap < 1000) throw new Error('a full-screen pane is capped at ' + cap + ' names');
});

check('label sizing shrinks to the node but never below the floor', () => {
	const L = loadLabels();
	const o = { min: 13, max: 28, perRadius: 0.85, fit: 1.9 };
	// Wide type on a big node: follows the radius, up to the ceiling.
	const big = L.size(100, 0.5, o);
	if (big.px !== o.max) throw new Error('a landmark was not clamped: ' + big.px);
	// A long name on a small node is shrunk toward its circle...
	const long = L.size(6, 4, o);
	if (long.px > 13.0001) throw new Error('a long name was not shrunk: ' + long.px);
	// ...but never past the floor, where it simply overhangs instead.
	if (long.px < o.min) throw new Error('shrank below the floor: ' + long.px);
	// The width the pass reserves is the width the draw will paint.
	if (Math.abs(long.w - long.px * 4) > 1e-9) throw new Error('width disagrees with size');
});

/**
 * A name already on screen is tested at 85% of its box, so that a layout
 * jittering by a pixel a frame does not strobe the names on a boundary. That
 * slack was applied at rest too, where nothing jitters -- so a graph came to
 * rest with whatever names had drifted across each other on the way still
 * lying across each other, for good: a stopped graph is not judged again until
 * something moves.
 *
 * So the slack is the moving layout's alone. Once the engine stops a shown
 * name is tested whole, and because the frame the engine stops on was still a
 * moving one, the stop asks for one more. That holds in the static mode too,
 * where a burst "stops" with no tick before it.
 */
check('names that drifted across each other give way once the layout has stopped', () => {
	const L = loadLabels();
	const pass = L.pass();
	const seen = { thaws: 0, repaints: 0, fits: 0 };
	const page = liftPage({
		functions: ['placeLabel', 'labelSlack', 'engineTicked', 'engineStopped'],
		consts: ['LABEL_PAD', 'LABEL_INK', 'LABEL_STICKY'],
		globals: {
			labelPass: pass, labelHideGhosts: false, labelViewW: 800, labelViewH: 600, labelSticky: 1,
			dimmed: () => false,
			// Every name 100px wide in 14px type.
			labelMetrics: () => ({ w: 100, px: 14 }),
			engineLive: false, engineDue: true,
			shed() {}, thaw() { seen.thaws++; }, repaint() { seen.repaints++; }, firstFit() { seen.fits++; },
		},
	});
	const PAD = vm.runInContext('LABEL_PAD', page);
	const STICKY = vm.runInContext('LABEL_STICKY', page);
	const half = 100 / 2 + PAD;
	// One frame's pass over a shown name and a second, `apart` px from it.
	const judge = (apart) => {
		pass.begin(40, 1000, 0, 0);
		page.labelSticky = page.labelSlack();
		const a = { label: 'A', x: 100, y: 100, _labelLit: 1 };
		const b = { label: 'B', x: 100 + apart, y: 100, _labelLit: 1 };
		page.placeLabel(a, null, 1, 0, 0, false);
		page.placeLabel(b, null, 1, 0, 0, false);
		return a._labelWant + ',' + b._labelWant;
	};
	// Brushing: past the slack's reach, inside the whole box's.
	const brushing = half + half * STICKY + 1;

	// While the layout moves, a brushed name keeps its place.
	page.engineTicked();
	if (!page.engineLive || page.engineDue) throw new Error('a tick did not say the layout is moving');
	if (judge(brushing) !== '1,1') throw new Error('a name merely brushed lost its place mid-layout');

	// Stopped: thawed as a stop always was, one more frame asked for, and in
	// that frame the brushed name gives way.
	page.engineStopped();
	if (page.engineLive) throw new Error('the stop did not say the layout is at rest');
	if (seen.thaws !== 1) throw new Error('the stop no longer ends a settle');
	if (seen.repaints !== 1) throw new Error('the stop asked for ' + seen.repaints + ' frames, not the one the names are owed');
	if (seen.fits !== 1) throw new Error('the stop did not offer the first fit');
	if (judge(brushing) !== '1,0') throw new Error('two names still lie across each other at rest');

	// And the air between two names that both stay: 3px a side, where 1px let
	// two citekeys read as one word.
	if (PAD !== 3) throw new Error('names are kept ' + PAD + 'px apart');
	if (judge(100 + 4) !== '1,0') throw new Error('two names 4px apart were both kept');
	if (judge(100 + 2 * PAD) !== '1,1') throw new Error('two names with their air between them were not both kept');
});

/**
 * The cited-by threshold, fitted to a graph too small to meet it.
 *
 * It counts how many papers HERE cite an outside work, so it can never exceed
 * the number of papers here. At a graph of one the default of 2 hides every
 * ghost there is -- and one paper is exactly the selection that opens with
 * outside refs switched on. So the first payload that says how many papers are
 * held clamps it, once, and never again: a number the reader has since moved is
 * theirs.
 *
 * applyScope() is a closure inside the page, so it is lifted out of graph.js by
 * name and run against stand-ins for the three things it touches. The code
 * under test is the code that ships, not a copy of it.
 */
/**
 * No block in the page reads a page-level name and then declares its own.
 *
 * graph.js is one closure with two hundred-odd `let`s at its top, and a `let`
 * of the same name further in shadows one of them for its WHOLE block -- not
 * from the line it is written on. Every read of the name above that line then
 * reaches a binding that does not exist yet, and throws. 0.61.0 shipped exactly
 * this: render() reads the page's `picked` set to prune the pick, and a stats
 * line added at its foot declared `let picked` for a count. Every render threw
 * before drawing anything, for every graph, and nothing here noticed, because
 * nothing here runs render().
 *
 * So the rule is checked where it is cheap to check. For each inner
 * declaration of a page-level name, the enclosing block is found by indentation
 * -- the file is tab-indented throughout, which is what makes that sound -- and
 * searched for a use of the name above the declaration. A shadow nothing reads
 * early is left alone: shortLabel() has a `word` of its own inside an `if`,
 * and the page's word() is never called there.
 */
check('no block in the page reads a name it is about to shadow', () => {
	const lines = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8').split('\n');
	const indent = l => l.match(/^\t*/)[0].length;
	const code = l => l.replace(/\/\/.*$/, '').replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""');

	const pageLevel = new Set();
	for (const l of lines) {
		const m = l.match(/^\t(?:let|const) (\w+)/);
		if (m) pageLevel.add(m[1]);
	}
	if (pageLevel.size < 50) throw new Error('found only ' + pageLevel.size + ' page-level names; the scan is broken');

	const bad = [];
	lines.forEach((line, i) => {
		const m = line.match(/^(\t{2,})(?:let|const) (\w+)\b/);
		if (!m || !pageLevel.has(m[2])) return;
		const depth = m[1].length;
		// The block this declaration belongs to opens on the nearest line above
		// it that is less indented and ends in a brace.
		let open = i - 1;
		while (open >= 0 && !(indent(lines[open]) < depth && /\{\s*$/.test(code(lines[open])))) open--;
		const use = new RegExp('(^|[^\\w.$])' + m[2] + '\\b');
		for (let j = open + 1; j < i; j++) {
			if (use.test(code(lines[j]))) {
				bad.push(`line ${i + 1} declares ${m[2]}, which line ${j + 1} of the same block already read`);
				break;
			}
		}
	});
	if (bad.length) throw new Error(bad.join('; '));
});

check('a graph too small for the cited-by threshold has it fitted, once', () => {
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const m = js.match(/\n\tfunction applyScope\(\) \{[\s\S]*?\n\t\}\n/);
	if (!m) throw new Error('applyScope() is no longer in graph.js under that name');

	const run = () => {
		const ctx = {
			raw: null,
			citesClamped: false,
			elRecursiveLabel: { hidden: false },
			elMinCites: { value: '2' },
			saves: 0,
			viewChanged: () => { ctx.saves++; },
		};
		vm.createContext(ctx);
		// `let` bindings in the page become context globals here, which is all
		// the function needs: it reads and writes them by name.
		vm.runInContext(m[0].replace(/^\s*function applyScope/, 'this.applyScope = function'), ctx);
		return ctx;
	};

	// One paper: the threshold drops to 1, or nothing outside could be drawn.
	let c = run();
	c.raw = { scope: { kind: 'selection' }, items: [{ key: 'A' }] };
	c.applyScope();
	if (c.elMinCites.value !== '1') throw new Error('one paper kept cited-by at ' + c.elMinCites.value);
	if (!c.elRecursiveLabel.hidden) throw new Error('a selection kept its Subcollections switch');
	// And the fitted number is what the tab keeps. The view is first saved before
	// this payload lands, with the 2 in it, and a restored tab takes a saved
	// number for the reader's own: unsaved, the fit was lost on every restart.
	if (c.saves !== 1) throw new Error('the fitted threshold was not saved with the tab');

	// Once. The reader puts it back up; the next push -- a later phase, a
	// rebuild -- must leave their number alone.
	c.elMinCites.value = '3';
	c.applyScope();
	if (c.elMinCites.value !== '3') throw new Error('a later push overruled the reader');

	// Two papers or more meet the default, so it is left exactly as it was: on a
	// real collection the 2 is what keeps thousands of single-citation ghosts
	// off the canvas.
	c = run();
	c.raw = { scope: { kind: 'collection' }, items: [{ key: 'A' }, { key: 'B' }, { key: 'C' }] };
	c.applyScope();
	if (c.elMinCites.value !== '2') throw new Error('a collection had its default moved');
	if (c.saves) throw new Error('a threshold that was left alone was saved as a change');
	if (c.elRecursiveLabel.hidden) throw new Error('a collection lost its Subcollections switch');

	// The empty first payload of phase 1 is not the one to decide on: it says
	// nothing about how many papers there are, so the clamp waits for one that
	// does rather than spending its one go on nothing.
	c = run();
	c.raw = { scope: { kind: 'selection' }, items: [] };
	c.applyScope();
	if (c.citesClamped) throw new Error('an empty payload spent the clamp');
	c.raw = { scope: { kind: 'selection' }, items: [{ key: 'A' }] };
	c.applyScope();
	if (c.elMinCites.value !== '1') throw new Error('the clamp never came');

	// A payload from before scopes existed has no kind, and is a collection.
	c = run();
	c.raw = { items: [{ key: 'A' }, { key: 'B' }] };
	c.applyScope();
	if (c.elRecursiveLabel.hidden) throw new Error('a payload with no scope was taken for a selection');
});

/**
 * A paper with no author is named by the first real word of its title, and
 * "word" was \W's: ASCII letters, digits and the underscore. "Étude sur la
 * lumière" was drawn as tude1905, and a title in Greek or Cyrillic had every
 * letter taken off it and was drawn as its year alone.
 */
check('a paper with no author is named by its title in any script', () => {
	const page = liftPage({ functions: ['shortLabel'], consts: ['NOT_WORD'] });
	const name = (title, y) => page.shortLabel({ title, creators: [] }, y);
	if (name('Étude sur la lumière', 1905) !== 'Étude1905') throw new Error('French: ' + name('Étude sur la lumière', 1905));
	if (name('Über die Erhaltung der Kraft', 1847) !== 'Über1847') throw new Error('German: ' + name('Über die Erhaltung der Kraft', 1847));
	if (name('Περί ψυχής', null) !== 'Περί') throw new Error('Greek: ' + name('Περί ψυχής', null));
	// A mark that rides on a letter is part of the word: the decomposed É, and
	// every vowel sign in Devanagari.
	if (name('E\u0301tude', 1905) !== 'E\u0301tude1905') throw new Error('a combining accent was stripped');
	// Punctuation still goes, and a short word is still passed over.
	if (name('"On the (so-called) problem"', 2001) !== 'socalled2001') throw new Error('punctuation: ' + name('"On the (so-called) problem"', 2001));
	// An author still comes first.
	if (page.shortLabel({ title: 'Étude', creators: ['Kucsko'] }, 2013) !== 'Kucsko2013') throw new Error('the author lost to the title');
});

/**
 * Smith wrote two papers in 2019 and both were drawn as "Smith2019": two nodes
 * with one name on the canvas, in the search list, and as two rows with the
 * same label in an exported GraphML. They are told apart by a letter now -- and
 * which paper has which letter is a fact about the payload, not about what
 * happens to be on screen, because a name is how a node is found again.
 */
check('two papers that would share a name are told apart by a letter, and keep it', () => {
	const page = liftPage({
		functions: ['nameNodes', 'suffixLetters', 'shortLabel', 'ghostLabel', 'ghostNamed', 'year'],
		consts: ['NOT_WORD'],
	});
	const held = (key, itemID, author, date, title) => ({ key, itemID, creators: author ? [author] : [], date, title: title === undefined ? 'A title' : title });
	const names = (items, external) => Object.fromEntries(page.nameNodes(items, external || []));

	// Lettered oldest in the library first, whatever order the payload lists
	// them in; a paper with a name of its own is left alone.
	const three = [held('ZZZ', 30, 'Smith', '2019-03'), held('MMM', 10, 'Smith', '2019'), held('AAA', 20, 'Smith', '2019-11-02'), held('KKK', 5, 'Kucsko', '2013')];
	let n = names(three);
	if (n.MMM !== 'Smith2019a' || n.AAA !== 'Smith2019b' || n.ZZZ !== 'Smith2019c') throw new Error('three of a name: ' + JSON.stringify(n));
	if (n.KKK !== 'Kucsko2013') throw new Error('a name nobody shares was changed to ' + n.KKK);
	// The same papers in another order are the same names.
	const back = names(three.slice().reverse());
	if (['MMM', 'AAA', 'ZZZ', 'KKK'].some(k => back[k] !== n[k])) throw new Error('the order of the payload decides who is "a": ' + JSON.stringify(back));
	// A fourth, added later, takes the next letter and moves nobody.
	n = names(three.concat([held('BBB', 40, 'Smith', '2019')]));
	if (n.MMM !== 'Smith2019a' || n.AAA !== 'Smith2019b' || n.ZZZ !== 'Smith2019c' || n.BBB !== 'Smith2019d') {
		throw new Error('a paper added later renamed the ones already there: ' + JSON.stringify(n));
	}
	// With no item id to go by, the key is the order.
	n = names([held('B', undefined, 'Smith', '2019'), held('A', undefined, 'Smith', '2019')]);
	if (n.A !== 'Smith2019a' || n.B !== 'Smith2019b') throw new Error('no item ids: ' + JSON.stringify(n));

	// Outside references come after every held paper, so a lookup that gives
	// one its name a phase later cannot reshuffle the held ones.
	const two = [held('H1', 1, 'Smith', '2019'), held('H2', 2, 'Smith', '2019')];
	const ghost = { key: 'doi:10.1/zzz', id: '10.1/zzz', ns: 'doi' };
	n = names(two, [ghost]);
	if (n.H1 !== 'Smith2019a' || n.H2 !== 'Smith2019b' || n['doi:10.1/zzz'] !== 'zzz') throw new Error('before the lookup: ' + JSON.stringify(n));
	n = names(two, [Object.assign({}, ghost, { title: 'Found', creators: ['Smith'], year: 2019 })]);
	if (n.H1 !== 'Smith2019a' || n.H2 !== 'Smith2019b' || n['doi:10.1/zzz'] !== 'Smith2019c') throw new Error('after the lookup: ' + JSON.stringify(n));
	// One held paper and its outside namesake: both lettered, the held one first.
	n = names([held('H1', 1, 'Smith', '2019')], [{ key: 'doi:10.1/a', id: '10.1/a', title: 'T', creators: ['Smith'], year: 2019 }]);
	if (n.H1 !== 'Smith2019a' || n['doi:10.1/a'] !== 'Smith2019b') throw new Error('held and outside: ' + JSON.stringify(n));

	// Only names in the citekey form. Two identifiers cut to the same tail stay
	// as they are -- a letter there would read as part of the DOI -- and so
	// does "?", the paper with nothing to call it by.
	const long = '10.1000/' + 'x'.repeat(30);
	n = names([held('Q1', 1, '', '', ''), held('Q2', 2, '', '', '')], [{ key: 'doi:' + long + '1', id: long + '1' }, { key: 'doi:' + long + '2', id: long + '2' }]);
	if (n.Q1 !== '?' || n.Q2 !== '?') throw new Error('"?" was lettered: ' + n.Q1 + ' ' + n.Q2);
	if (n['doi:' + long + '1'] !== n['doi:' + long + '2'] || !n['doi:' + long + '1'].endsWith('…')) {
		throw new Error('a cut-off identifier was lettered: ' + n['doi:' + long + '1']);
	}
	// After a name with no year the letter is set off, or it reads as the name.
	n = names([held('K1', 1, 'Kucsko', ''), held('K2', 2, 'Kucsko', '')]);
	if (n.K1 !== 'Kucsko-a' || n.K2 !== 'Kucsko-b') throw new Error('no year: ' + JSON.stringify(n));
	// Past z.
	const many = Array.from({ length: 28 }, (_, i) => held('K' + String(i).padStart(2, '0'), i + 1, 'Rossi', '2001'));
	n = names(many);
	if (n.K25 !== 'Rossi2001z' || n.K26 !== 'Rossi2001aa' || n.K27 !== 'Rossi2001ab') throw new Error('past z: ' + n.K25 + ' ' + n.K26 + ' ' + n.K27);
	if (new Set(Object.values(n)).size !== 28) throw new Error('two of the 28 still share a name');

	// The names are the payload's: dealt over all of it, once, and what a
	// filter hides plays no part. So render() only looks them up.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	if (!js.includes('nodeNames = nameNodes(raw.items || [], raw.external || []);')) {
		throw new Error('the names are no longer dealt over the whole payload');
	}
	const set = [...js.matchAll(/\n\t+n\.label = ([^;]*);/g)].map(m => m[1]);
	if (set.length !== 2 || set.some(s => !/^names\(\)\.get\((it\.key|key)\)$/.test(s))) {
		throw new Error('a node is named by something other than the payload\'s names: ' + set.join(' | '));
	}
	const data = js.slice(js.indexOf('window.zgSetData = function'), js.indexOf('function keepHover'));
	if (!data.includes('nodeNames = null;')) throw new Error('a new payload keeps the last one\'s names');
	// And everything that shows a name shows that one.
	for (const [what, needle] of [
		['the search list', "key.textContent = n.label || '';"],
		['an exported figure', 'text: n.label,'],
		['an exported GraphML', 'label: n.label,'],
	]) {
		if (!js.includes(needle)) throw new Error(what + ' no longer shows the name the canvas draws');
	}
});

check('the benchmark fixture is a payload the renderer can actually read', () => {
	// The benchmark drives the real graph page through the real zgSetData
	// bridge, so a fixture in the wrong shape does not fail loudly -- it draws
	// an empty graph and reports excellent frame times for rendering nothing.
	// These are the fields render() reads off a payload; see content/graph.js.
	const src = fs.readFileSync(path.join(addonDir, 'content/bench/fixture.js'), 'utf8');
	const ctx = {};
	vm.createContext(ctx);
	vm.runInContext(src, ctx, { filename: 'fixture.js' });
	if (!ctx.ZGFixture) throw new Error('fixture.js did not publish ZGFixture');

	const g = ctx.ZGFixture.collection({ n: 300, seed: 3 });
	if (g.items.length !== 300) throw new Error('asked for 300 items, got ' + g.items.length);
	// Counted per population, not in total: edges to outside refs are edges
	// too, and a fixture that had lost every item-to-item citation would still
	// pass a bare length check while laying out a graph with no structure.
	const held = new Set(g.items.map(i => i.key));
	const internal = g.edges.filter(e => held.has(e.from) && held.has(e.to));
	const outward = g.edges.filter(e => !held.has(e.to));
	if (internal.length < g.items.length / 2) {
		throw new Error('only ' + internal.length + ' citations among held items');
	}
	if (!outward.length) throw new Error('no edges to outside refs — the ghost path never runs');
	if (!g.external.length) throw new Error('no outside refs — the ghost path would never run');

	const keys = new Set(g.items.map(i => i.key));
	if (keys.size !== g.items.length) throw new Error('duplicate item keys');
	for (const it of g.items) {
		for (const field of ['key', 'itemType', 'title', 'creators', 'date']) {
			if (it[field] == null) throw new Error('item is missing ' + field);
		}
		// year() parses this with a regex and shortLabel() builds the citekey
		// from it; a date it cannot read gives every node the label "?" and
		// quietly makes the label pass trivial.
		if (!/(1[89][0-9][0-9]|20[0-9][0-9])/.test(String(it.date))) {
			throw new Error('date ' + it.date + ' is not one year() can read');
		}
	}
	// By `key`, which is what render() looks an outside reference up under and
	// what an edge's `to` names. This read `id`, and the fixture put the key
	// there: every edge landed, the check passed, and the page -- which reads
	// x.key -- drew no ghost at all, on a benchmark whose header counted them.
	const ext = new Set(g.external.map(x => x.key));
	if (ext.has(undefined) || ext.size !== g.external.length) {
		throw new Error('outside refs are not keyed: ' + JSON.stringify(g.external[0]));
	}
	for (const e of g.edges) {
		if (!keys.has(e.from)) throw new Error('edge from an item that is not here: ' + e.from);
		if (!keys.has(e.to) && !ext.has(e.to)) throw new Error('edge to nothing: ' + e.to);
		if (!(e.confidence > 0 && e.confidence <= 1)) throw new Error('confidence ' + e.confidence);
		if (!Array.isArray(e.via) || !e.via.length) throw new Error('edge with no strategy');
	}
	// And the whole of the shape, held against the code that makes the real
	// one rather than against a list of fields written out here: the builder
	// derives the outside references from these very edges, and chrome's
	// toWireExternal() is what the page is then sent.
	const { collectExternalNodes } = require_('./citation-graph/core/graphBuilder.js');
	const { toWireExternal } = require_('./lib/graphTab.js');
	const built = new Map(collectExternalNodes(g.edges, k => keys.has(k)).map(x => [x.key, toWireExternal(x, null)]));
	if (built.size !== g.external.length) throw new Error(built.size + ' outside refs in the edges, ' + g.external.length + ' in the payload');
	for (const x of g.external) {
		const wire = built.get(x.key);
		if (!wire) throw new Error('nothing cites ' + x.key);
		for (const field of Object.keys(wire)) {
			if (JSON.stringify(x[field]) !== JSON.stringify(wire[field])) {
				throw new Error(x.key + ': ' + field + ' is ' + JSON.stringify(x[field]) + ', the builder says ' + JSON.stringify(wire[field]));
			}
		}
		// The bare identifier, which is what the ghost's menu opens.
		if (loadLinks().externalUrl(x.ns, x.id) !== 'https://doi.org/' + x.id) throw new Error(x.key + ' opens nowhere');
	}

	// Heavy-tailed, not uniform: a few hubs is the shape the layout, the
	// collision force and the label ranking are all tuned against, and a flat
	// distribution would make every one of them look easier than it is.
	const deg = new Map();
	for (const e of g.edges) deg.set(e.to, (deg.get(e.to) || 0) + 1);
	const counts = [...deg.values()].sort((a, b) => b - a);
	if (counts[0] < counts[Math.floor(counts.length / 2)] * 4) {
		throw new Error('degrees are too flat to be a realistic collection');
	}

	// grow() is what the add-papers scenario feeds in.
	const bigger = ctx.ZGFixture.grow(g, 30, 5);
	if (bigger.items.length !== 330) throw new Error('grow() lost items');
	if (bigger.edges.length <= g.edges.length) throw new Error('grow() added no edges');
	const grown = new Set(bigger.items.map(i => i.key));
	if (grown.size !== bigger.items.length) throw new Error('grow() collided with an existing key');
});

// --- chrome-side modules ---------------------------------------------------

check('lib/ modules load through the shim', () => {
	const za = require_('./lib/zoteroAdapter.js');
	if (typeof za.ZoteroAdapter !== 'function') throw new Error('no ZoteroAdapter');
	const c = require_('./lib/pdfLinkCache.js');
	if (typeof c.PdfLinkCache !== 'function') throw new Error('no PdfLinkCache');
	const m = require_('./lib/metadataCache.js');
	if (typeof m.MetadataCache !== 'function') throw new Error('no MetadataCache');
	const t = require_('./lib/graphTab.js');
	if (typeof t.open !== 'function') throw new Error('no open()');
	const i = require_('./lib/itemPane.js');
	// Closing the panel is the item pane's: it is the only thing that goes in it.
	for (const fn of ['show', 'close']) {
		if (typeof i[fn] !== 'function') throw new Error('itemPane must expose ' + fn + '()');
	}
	const s = require_('./lib/splitPane.js');
	// The whole surface, not a sample: the module's stylesheet is a template
	// literal, and one stray backtick in a CSS comment ends the string, turns the
	// rest of the file into whatever it happens to parse as, and leaves exports
	// silently missing rather than throwing.
	for (const fn of ['panel', 'collapsed', 'setCollapsed', 'close']) {
		if (typeof s[fn] !== 'function') throw new Error('splitPane must expose ' + fn + '()');
	}
	if (s.MIN_WIDTH !== 357) throw new Error('splitPane.MIN_WIDTH: ' + s.MIN_WIDTH);
	// Same reasoning as splitPane above: addDialog.js interpolates its own id
	// into a CSS template literal, so its exports are the canary for that string
	// ending where it was meant to.
	const a = require_('./lib/addDialog.js');
	if (typeof a.open !== 'function') throw new Error('addDialog must expose open()');
	if (a.PANEL_WIDTH !== 420) throw new Error('addDialog.PANEL_WIDTH: ' + a.PANEL_WIDTH);
});

/**
 * A window just real enough for splitPane.js and the item pane that builds into
 * it: elements that can be appended, detached and asked for their first child.
 */
class FakeElement {
	constructor(localName, made, onRender, doc = () => null) {
		this.localName = localName;
		this.children = [];
		this.attrs = {};
		this.className = '';
		this.style = { props: {}, setProperty(k, v) {
			this.props[k] = v;
		} };
		this.parent = null;
		this.removed = false;
		this.listeners = {};
		// Where a XUL popup is in its life: 'closed', 'open' or 'hiding'. The
		// third is the one worth modelling -- see hidePopup().
		this.state = 'closed';
		// data-* attributes, which is how nodeMenu.js marks the rows it added
		// with the id the page will want back.
		this.dataset = {};
		if (localName === 'item-details') {
			this.render = () => onRender(this);
			// The head of the pane, which core fills through a callback handed
			// a document and an append. Batch editing is the only thing that
			// puts anything there; recorded so a check can read it back.
			this.head = [];
			this.renderCustomHead = (cb) => {
				this.head = [];
				if (cb) cb({ doc: doc(), append: (...els) => this.head.push(...els) });
			};
		}
		// Core's message pane, whose whole API is render({ l10nId, l10nArgs }).
		if (localName === 'item-message-pane') {
			this.render = (content) => {
				this.rendered = content;
			};
		}
		// Core's sidenav starts disabled and is told when something is being
		// viewed; record the telling so a check can insist it happened.
		if (localName === 'item-pane-sidenav') {
			this.defaultStatus = true;
			this.toggleDefaultStatus = (val) => {
				this.defaultStatus = val;
				this.toldWhileContainerWas = this.container;
			};
		}
		made.push(this);
	}

	get firstChild() {
		return this.children[0] || null;
	}

	get previousElementSibling() {
		if (!this.parent) return null;
		const i = this.parent.children.indexOf(this);
		return i > 0 ? this.parent.children[i - 1] : null;
	}

	/** Only the one selector core's collapse helpers use: an element sitting
	 *  immediately after a splitter that is not hidden. */
	closest(sel) {
		// A bare tag name, which is how addDialog.js asks whether a key was
		// pressed on a button.
		if (/^[\w-]+$/.test(sel)) {
			for (let el = this; el; el = el.parent) if (el.localName === sel) return el;
			return null;
		}
		if (sel !== 'splitter:not([hidden="true"]) + *') {
			throw new Error('unsupported selector: ' + sel);
		}
		for (let el = this; el; el = el.parent) {
			const prev = el.previousElementSibling;
			if (prev && prev.localName === 'splitter' && prev.getAttribute('hidden') !== 'true') {
				return el;
			}
		}
		return null;
	}

	/** Enough of one for add(), remove() and the toggle the gap list marks its
	 *  rows with. */
	get classList() {
		const names = () => String(this.className).split(/\s+/).filter(Boolean);
		const set = list => {
			this.className = list.join(' ');
		};
		const list = {
			add: (...add) => {
				const have = names();
				for (const n of add) if (!have.includes(n)) have.push(n);
				set(have);
			},
			remove: (...drop) => set(names().filter(n => !drop.includes(n))),
			contains: n => names().includes(n),
			toggle: (n, on) => {
				if (on === undefined ? list.contains(n) : !on) list.remove(n);
				else list.add(n);
			},
		};
		return list;
	}

	/**
	 * The DOM's own rule, because the gap list leans on it: assigning text
	 * replaces every child, which is how a redraw empties the list before
	 * building it again. A fake that only stored the string would leave the old
	 * rows in the tree and let a check find a row that is no longer on screen.
	 */
	get textContent() {
		return this._text || '';
	}

	set textContent(v) {
		this._text = String(v);
		for (const c of [...this.children]) c.remove();
	}

	setAttribute(k, v) {
		this.attrs[k] = String(v);
	}

	getAttribute(k) {
		return k in this.attrs ? this.attrs[k] : null;
	}

	removeAttribute(k) {
		delete this.attrs[k];
	}

	appendChild(c) {
		if (c.parent) c.remove();
		c.parent = this;
		this.children.push(c);
		return c;
	}

	insertBefore(c, before) {
		if (c.parent) c.remove();
		c.parent = this;
		let i = this.children.indexOf(before);
		if (i < 0) this.children.push(c);
		else this.children.splice(i, 0, c);
		return c;
	}

	remove() {
		if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this);
		this.parent = null;
		this.removed = true;
	}

	replaceChildren(...kids) {
		for (const c of [...this.children]) c.remove();
		for (const c of kids) this.appendChild(c);
	}

	get tagName() {
		return this.localName;
	}

	/** Enough of a selector engine for the shapes asked of it: [attr="..."],
	 *  which is how addDialog.js finds the collection the menu ticked and how
	 *  itemPane.js finds the sidenav's toggle; the same with a tag in front of
	 *  it, which is how itemPane.js reaches core's info section to pin it open
	 *  for batch editing; and a bare .class, which is how graphTab.load() asks
	 *  whether a container it is about to mount into already holds a graph. */
	querySelector(sel) {
		let match;
		const attr = /^([\w-]*)\[([\w-]+)="(.*)"\]$/.exec(sel);
		const cls = /^\.([\w-]+)$/.exec(sel);
		if (attr) {
			match = c => (!attr[1] || c.localName === attr[1])
				&& c.getAttribute(attr[2]) === attr[3];
		}
		else if (cls) match = c => String(c.className).split(/\s+/).includes(cls[1]);
		else throw new Error('unsupported selector: ' + sel);
		const walk = (el) => {
			for (const c of el.children) {
				if (match(c)) return c;
				const found = walk(c);
				if (found) return found;
			}
			return null;
		};
		return walk(this);
	}

	/** The class half of querySelector(), for every match rather than the first.
	 *  nodeMenu.js sweeps its own rows off a popup with it. */
	querySelectorAll(sel) {
		const cls = /^\.([\w-]+)$/.exec(sel);
		if (!cls) throw new Error('unsupported selector: ' + sel);
		const out = [];
		const walk = (el) => {
			for (const c of el.children) {
				if (String(c.className).split(/\s+/).includes(cls[1])) out.push(c);
				walk(c);
			}
		};
		walk(this);
		return out;
	}

	focus() {}

	select() {}

	/** Recorded rather than acted on: what matters is that the row the pick
	 *  just marked was the one brought into view. */
	scrollIntoView(opts) {
		this.scrolledIntoView = opts || true;
	}

	// A XUL popup announces both edges of its life, and addDialog.js hangs the
	// focus on one and the answer on the other.
	openPopup() {
		this.state = 'open';
		this.fire('popupshown', { target: this });
	}

	hidePopup() {
		this.openedAt = null;
		this.state = 'hiding';
		// Gecko raises popuphidden from a runnable of its own, later than the
		// turn the hide was asked for, and what a menu's listeners do in the
		// meantime is the whole question in nodeMenu.js. `deferHide` is a check
		// saying so: the event waits to be fired by hand.
		if (this.deferHide) return;
		this.state = 'closed';
		this.fire('popuphidden', { target: this });
	}

	// Where a context menu is asked to appear, in screen coordinates. Recorded
	// rather than acted on: what matters is that it is the pointer's own spot.
	openPopupAtScreen(x, y, isContextMenu) {
		this.state = 'open';
		this.openedAt = { x, y, isContextMenu };
	}

	addEventListener(type, fn) {
		(this.listeners[type] = this.listeners[type] || []).push(fn);
	}

	removeEventListener(type, fn) {
		this.listeners[type] = (this.listeners[type] || []).filter(f => f !== fn);
	}

	/** Press whatever the panel wired up. */
	fire(type, event) {
		for (const fn of this.listeners[type] || []) fn(event);
	}

	getBoundingClientRect() {
		// Nothing once collapsed: the panel goes out of the layout entirely,
		// sidenav and all, the way the reader's context pane does. Under
		// MIN_WIDTH, which is what stops a collapse from being remembered as a
		// width.
		return { width: this.getAttribute('collapsed') === 'true' ? 0 : 400 };
	}
}

function fakeWindow(onRender = async () => {}) {
	const made = [];
	let doc;
	const element = localName => new FakeElement(localName, made, onRender, () => doc);
	doc = {
		createElement: element,
		createXULElement: element,
		// A dialog is appended to the window itself and looked up by id,
		// which is how a second one displaces the first.
		documentElement: element('window'),
		getElementById: id => made.find(el => el.id === id && !el.removed) || null,
		// Core's strings, which is how every count in the pane is worded --
		// the message, the batch-editing prompt and its head. Recorded rather
		// than formatted: what matters is which string and which count.
		l10n: {
			setAttributes(el, id, args) {
				el.l10nID = id;
				el.l10nArgs = args || null;
			},
		},
	};
	const win = {
		document: doc,
		// splitPane mirrors the splitter's width attribute through one of these.
		MutationObserver: class {
			observe() {}
			disconnect() {}
		},
		addEventListener() {},
		removeEventListener() {},
	};
	return { made, win, element };
}

/** A graph tab with nothing in its side panel yet. */
function fakeEntry(win, element, tabID) {
	return { win, split: element('hbox'), tabID, pane: null, itemPane: null };
}

/**
 * Zotero.Items, as far as itemPane.js asks it: a list of ids in and a list of
 * items out, with whatever does not exist left out -- core's own contract for
 * getAsync() handed an array (xpcom/data/dataObjects.js).
 */
function itemsByID(lookup) {
	return { getAsync: async ids => ids.map(lookup).filter(Boolean) };
}

check('the side panel is built once and closes with the tab', () => {
	const splitPane = require_('./lib/splitPane.js');
	const { made, win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-9');
	Zotero.Prefs = { get: () => 420, set: () => {} };

	const box = splitPane.panel(entry);
	box.appendChild(element('hbox'));
	// Asking again is not a reason to rebuild: the item pane asks on every
	// click, and a rebuilt panel would throw away the pane inside it.
	if (splitPane.panel(entry) !== box) throw new Error('the panel was rebuilt');
	if (box.children.length !== 1) throw new Error('a second ask emptied the panel');

	const splitter = made.find(el => el.className === 'zg-pane-splitter');
	if (!splitter) throw new Error('the panel has no divider');
	if (splitter.parent !== entry.split) throw new Error('the divider is not beside the panel');
	// Every one of core's divider rules is keyed on [collapse=...] or
	// [substate=...]. A <splitter> carrying neither matches only
	// "splitter:not([orient=vertical]) { min-width: var(--draggable-size) }",
	// which is 5-8px of transparent layout width and no line at all -- a strip
	// of window between the graph and the panel, which is what shipped until a
	// chevron sitting on top of it was removed and uncovered it.
	if (splitter.getAttribute('substate') !== 'after') {
		throw new Error('the divider matches none of the rules core styles dividers with: '
			+ 'it draws no line and takes real width. substate=' + splitter.getAttribute('substate'));
	}
	// Not 'collapse': that is what nsSplitterFrame keys its own drag-to-collapse
	// off, and it writes collapsed="true" onto the panel without going through
	// this module -- a second collapse the sidenav's toggle knows nothing about.
	if (splitter.getAttribute('collapse')) {
		throw new Error('collapse= gives the splitter a collapse of its own, behind _collapsed');
	}

	splitPane.close(entry);
	if (entry.pane) throw new Error('close() left the panel on the tab');
	if (!box.removed) throw new Error('close() left the panel in the DOM');
	if (!splitter.removed) throw new Error('close() left the divider behind');
});

check('collapsing takes the whole panel away, and remembers the width', () => {
	const splitPane = require_('./lib/splitPane.js');
	const { made, win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-11');
	Zotero.Prefs = { get: () => 400, set: () => {} };

	const box = splitPane.panel(entry);
	const splitter = made.find(el => el.className === 'zg-pane-splitter');
	const inside = box.appendChild(element('hbox'));

	splitPane.setCollapsed(entry, true);
	if (!splitPane.collapsed(entry)) throw new Error('the panel did not collapse');
	// The collapse is core's, so the state is written where core's stylesheet
	// looks for it -- not on a data- attribute of our own, which is what this
	// shipped with and what left the rules below unmatched.
	if (box.getAttribute('collapsed') !== 'true') throw new Error('the panel kept its width');
	// The one that matters for how it LOOKS: with the panel out of the layout
	// there is nothing for the splitter to sit beside, and core's own
	// [state=collapsed] rules would leave a hairline and a strip of splitter
	// down the right of a tab that is otherwise all graph. PANE_CSS overrides
	// them, and it can only do so once core's helper has written the state.
	if (splitter.getAttribute('state') !== 'collapsed') {
		throw new Error('the divider keeps drawing an edge for a panel that is no longer '
			+ 'there: state=' + splitter.getAttribute('state'));
	}
	if (splitter.getAttribute('substate') !== 'after') throw new Error('the divider lost its side');

	// This tab is the READER's shape, not the library's, and the difference is
	// exactly here. The library keeps 37px of sidenav on screen and overrides
	// XUL's visibility: collapse to do it (item-pane[collapsed=true]); the
	// reader's context pane has no such override, so the pane and the sidenav
	// inside it both go and the toolbar takes the width back. That override was
	// copied into this plugin once, and what shipped was a column of icons
	// beside a graph with no way to read it as a pane that had been put away.
	const css = fs.readFileSync(path.join(addonDir, 'lib', 'splitPane.js'), 'utf8');
	if (css.includes('.zg-pane[collapsed')) {
		throw new Error('a rule overrides the collapse for .zg-pane, which is what the '
			+ 'library does: 37px of sidenav stays behind instead of the panel going');
	}

	// Collapsed, not emptied and not hidden: collapsed is the attribute core's
	// helper writes and core's stylesheet reads, and the pane inside has to keep
	// its scroll position for the way back.
	if (box.getAttribute('hidden')) throw new Error('hidden is not the attribute core writes');
	if (inside.parent !== box) throw new Error('collapsing emptied the panel');
	// Neither an inline width nor a XUL width attribute may be left behind to
	// argue with the collapsed rule. Core's helper clears the attribute; the
	// inline width mirrored from it is ours to clear.
	if (box.style.width) throw new Error('an inline width outranks the collapsed rule: ' + box.style.width);
	if (box.getAttribute('width')) throw new Error('a width attribute survived the collapse');

	splitPane.setCollapsed(entry, false);
	if (splitPane.collapsed(entry)) throw new Error('the panel did not come back');
	// Core's helper takes the collapse off but restores no width -- an
	// <item-pane> gets its own back from handleResize() and zotero-persist,
	// neither of which a plain box has. That part is this module's.
	if (box.style.width !== '400px') throw new Error('came back at ' + box.style.width);
	if (splitter.getAttribute('state')) throw new Error('the divider stayed in its collapsed shape');
});

/**
 * The bar's item pane toggle is drawn from what chrome pushes back, and chrome
 * pushes it from one notifier rather than from each of the four gestures that
 * move the panel -- a click on a node, "what's missing?", core's own Toggle Item
 * Pane in the sidenav, and the button itself. A gesture that stopped going
 * through splitPane would leave the button lit over a collapsed pane, and
 * nothing about it would throw.
 *
 * Reported on change and only on change: the item pane asks for the panel on
 * every single click, and a message per click is a message per click.
 */
check('every gesture that moves the panel reports it', () => {
	const splitPane = require_('./lib/splitPane.js');
	const { win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-12');
	Zotero.Prefs = { get: () => 400, set: () => {} };

	const seen = [];
	// Borrowed and given back: graphTab registers the real one at require time,
	// and the checks after this one would otherwise run without it.
	const was = splitPane.watch(
		e => seen.push(!e.pane ? 'gone' : (splitPane.showing(e) ? 'open' : 'shut')));
	try {
		splitPane.panel(entry);
		// The item pane asks on every click. Only the first ask opens anything.
		splitPane.panel(entry);
		splitPane.setCollapsed(entry, true);
		splitPane.setCollapsed(entry, true);
		splitPane.setCollapsed(entry, false);
		splitPane.close(entry);
	}
	finally {
		splitPane.watch(was);
	}

	if (seen.join(',') !== 'open,shut,open,gone') {
		throw new Error('the button in the top bar would be left saying something the '
			+ 'panel is not doing: ' + (seen.join(',') || 'nothing was reported at all'));
	}
});
check('the item pane is handed what <item-details> needs, and nothing more', async () => {
	const itemPane = require_('./lib/itemPane.js');
	const { made, win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-7');
	// Set immediately before the call: show() reads Zotero.Items synchronously,
	// and the checks in this file share one Zotero stub.
	const fakeItems = {
		11: { id: 11, libraryID: 1, parentItem: false, deleted: false, isNote: () => false },
		12: { id: 12, libraryID: 1, parentItem: { id: 11 }, deleted: false, isNote: () => true },
	};
	Zotero.Items = itemsByID(id => fakeItems[id]);
	Zotero.Libraries = { get: () => ({ editable: true }) };
	Zotero.Prefs = { get: () => 400, set: () => {} };
	await itemPane.show(entry, [11]);

	const details = made.find(el => el.localName === 'item-details');
	const sidenav = made.find(el => el.localName === 'item-pane-sidenav');
	if (!details || !sidenav) throw new Error('no item pane was built');
	// The three properties contextPane.js sets on its own item-details. Without
	// tabID the pane renders in a tab nobody is looking at; without a sidenav
	// ItemDetails throws the first time it updates one; and tabType decides
	// which of core's library-only branches are taken.
	if (details.tabID !== 'tab-7') throw new Error('tabID: ' + details.tabID);
	if (details.tabType !== 'graph') throw new Error('tabType: ' + details.tabType);
	if (details.sidenav !== sidenav) throw new Error('the sidenav was not attached');
	// A sidenav starts with every button disabled -- 60% opacity and no pointer
	// events -- until something says an item is being viewed. Nothing says it
	// for a graph tab, so this has to.
	if (sidenav.defaultStatus !== false) throw new Error('the sidenav was left greyed out');
	// And said before the container was attached, which is the order
	// contextPane.js uses: render() no-ops until there is a container, so the
	// strip is drawn once and drawn already enabled.
	if (sidenav.toldWhileContainerWas !== undefined) {
		throw new Error('the sidenav was enabled after its container was set');
	}
	if (details.item.id !== 11) throw new Error('the item never arrived');
	if (details.editable !== true) throw new Error('an editable library came out read-only');

	// The sidenav's first button is one line on top of _collapsed, and so is the
	// expand a section icon does on the way past. ItemPaneContainerBase resolves
	// that property through an enclosing <item-pane>, which there is none of
	// here, so the pane must carry its own -- an own property, shadowing core's.
	const own = Object.getOwnPropertyDescriptor(details, '_collapsed');
	if (!own || typeof own.set !== 'function') {
		throw new Error("core's toggle has nothing to drive: _collapsed is still the base class's");
	}

	details._collapsed = true;
	if (!entry.pane.box.getAttribute('collapsed')) throw new Error('the toggle did not collapse the panel');
	if (details._collapsed !== true) throw new Error('the toggle cannot read back what it wrote');

	// A click on a node while the pane is collapsed must NOT put it back --
	// collapsing it was a decision -- and must not spend a render nobody can
	// see either. It is recorded, and drawn on the way back out.
	Zotero.Items = itemsByID(id => ({ id, libraryID: 1, parentItem: false, deleted: false, isNote: () => false }));
	await itemPane.show(entry, [13]);
	if (!entry.pane.box.getAttribute('collapsed')) throw new Error('a click reopened a collapsed pane');
	if (details.item.id !== 11) throw new Error('a collapsed pane rendered anyway');

	details._collapsed = false;
	if (entry.pane.box.getAttribute('collapsed')) throw new Error('the toggle did not bring it back');
	// The redraw is not awaited by the setter -- core's button is not async --
	// so let it land.
	await new Promise(r => setTimeout(r, 0));
	if (details.item.id !== 13) throw new Error('coming back did not land on the paper last clicked');

	// A note is not a paper with sections: core answers a selected note with its
	// own editor, and so does this. The paper it hangs off is NOT put in front
	// of it -- that substitution is for attachments, and a note is the thing
	// being opened.
	Zotero.Items = itemsByID(id => fakeItems[id]);
	Zotero.Libraries = { get: () => ({ editable: true }) };
	await itemPane.show(entry, [12], { expand: true });
	const note = made.find(el => el.localName === 'note-editor');
	const deck = made.find(el => el.localName === 'deck');
	if (!note) throw new Error('a note did not open an editor');
	if (note.item !== fakeItems[12]) throw new Error('the editor was handed something else');
	if (note.mode !== 'edit') throw new Error('an editable note came out read-only');
	// A deck page, not a hidden element. display: none would take the item
	// pane's box away, its sections would stop intersecting, and the observer
	// that watches them would strip every button off the sidenav -- for good,
	// because nothing puts them back until the sections render again.
	if (note.parent !== deck) throw new Error('the editor was not put in the deck');
	if (deck.selectedPanel !== note) throw new Error('the deck is not showing the note');
	if (note.hidden || details.hidden) throw new Error('a deck page was hidden as well');
	// EditorInstance closes the tab a note belongs to when the note is deleted.
	// The tab this one sits in is the graph.
	if (note.tabID !== undefined) throw new Error('a deleted note would close the graph tab');
	// Section buttons mean nothing beside an editor -- core's own rule.
	if (sidenav.defaultStatus !== true) throw new Error('the sidenav still offers sections');

	// And back to a paper, which puts the pane in front again.
	await itemPane.show(entry, [11], { expand: true });
	if (deck.selectedPanel !== details) throw new Error('the paper did not come back');
	if (sidenav.defaultStatus !== false) throw new Error('the sidenav was left greyed out');

	// An explicit request to look at something -- unlike a click on a node --
	// opens the pane that was put away, and draws what it was asked for.
	details._collapsed = true;
	await itemPane.show(entry, [12], { expand: true });
	if (entry.pane.box.getAttribute('collapsed')) throw new Error('select did not reopen the pane');
	if (note.item !== fakeItems[12]) throw new Error('the pane came back on the wrong thing');

	const box = entry.pane.box;
	const row = made.find(el => el.className === 'zg-item-row');
	itemPane.close(entry);
	if (entry.itemPane) throw new Error('close() left the pane on the tab');
	if (entry.pane) throw new Error('close() left the panel on the tab');
	// Taking the panel out of the document is the whole of the item pane's
	// cleanup: ItemDetails, the sidenav and the note editor all unregister their
	// observers from disconnectedCallback, so all three have to still be inside
	// the panel when the panel goes.
	if (details.parent !== deck) throw new Error('the pane was taken out of its deck');
	if (note.parent !== deck) throw new Error('the editor was taken out of its deck');
	if (deck.parent !== row) throw new Error('the deck was not left inside the row it was built in');
	if (row.parent !== box) throw new Error('the row was taken out of the panel before it was closed');
	if (!box.removed) throw new Error('close() left the panel in the DOM');
});

check('a pointer crossing three nodes draws the last, not all three', async () => {
	const itemPane = require_('./lib/itemPane.js');
	const drawn = [];
	let release;
	// The first render is held open, which is the whole scenario: a render walks
	// every section of the pane, and the pointer moves on while it does.
	const held = new Promise((r) => {
		release = r;
	});
	const { win, element } = fakeWindow(async (el) => {
		drawn.push(el.item.id);
		await held;
	});
	const entry = fakeEntry(win, element, 'tab-8');
	const items = itemsByID(id => ({ id, libraryID: 1, parentItem: false, deleted: false, isNote: () => false }));
	Zotero.Libraries = { get: () => ({ editable: true }) };
	Zotero.Prefs = { get: () => 400, set: () => {} };

	Zotero.Items = items;
	const first = itemPane.show(entry, [1]);
	// Into its render before the pointer moves on: asked for in one breath,
	// only the last of the three is looked up to the end -- see the check on
	// a slow pick below -- and nothing would be drawing for 2 to be passed over.
	await new Promise(r => setTimeout(r, 0));
	if (drawn.join(',') !== '1') throw new Error('the first pick is not drawing: ' + drawn.join(','));
	Zotero.Items = items;
	const second = itemPane.show(entry, [2]);
	Zotero.Items = items;
	const third = itemPane.show(entry, [3]);
	// Let all three past their item lookups before the held render lets go.
	await new Promise(r => setTimeout(r, 0));
	release();
	await Promise.all([first, second, third]);

	// 2 was passed over while 1 was still drawing, and drawing it would have
	// cost a full render of a pane nobody was going to look at.
	if (drawn.join(',') !== '1,3') throw new Error('drew ' + drawn.join(','));
});

check('a pick is read out of the library in one ask, and keeps its order', async () => {
	const itemPane = require_('./lib/itemPane.js');
	const { made, win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-14');
	const paper = id => ({
		id, libraryID: 1, parentItem: false, deleted: false,
		isNote: () => false, isRegularItem: () => true,
	});
	const asks = [];
	Zotero.Items = {
		getAsync: async (ids) => {
			asks.push(ids);
			// Core answers with what was already loaded first and what it had to
			// load after -- so not in the order asked. 14 does not exist.
			return ids.filter(id => id !== 14).map(paper).reverse();
		},
	};
	Zotero.Libraries = { get: () => ({ editable: true }) };
	Zotero.Prefs = { get: () => 400, set: () => {} };
	await itemPane.show(entry, [13, 14, 11, 12], {});
	// One await per paper is hundreds of them for a Ctrl+A over a collection.
	if (asks.length !== 1 || !Array.isArray(asks[0])) throw new Error('asked ' + asks.length + ' times');
	// Click order is the selection's: the first paper is the one a batch edit
	// describes, and the pane's key is built from it.
	if (entry.itemPane.wanted.map(i => i.id).join() !== '13,11,12') {
		throw new Error('order: ' + entry.itemPane.wanted.map(i => i.id).join());
	}
	const deck = made.find(el => el.localName === 'deck');
	if (!String(deck.selectedPanel.className).includes('zg-batch-prompt')) throw new Error('three papers were not offered together');
});

check('a selection cleared while the pane was put away is faced on the way back', async () => {
	const itemPane = require_('./lib/itemPane.js');
	const { made, win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-15');
	const show = (ids, inView) => {
		Zotero.Items = itemsByID(id => ({ id, libraryID: 1, parentItem: false, deleted: false, isNote: () => false }));
		Zotero.Libraries = { get: () => ({ editable: true }) };
		Zotero.Prefs = { get: () => 400, set: () => {} };
		return itemPane.show(entry, ids, { inView });
	};
	await show([11], 27);
	const deck = made.find(el => el.localName === 'deck');
	const details = made.find(el => el.localName === 'item-details');
	if (details.item.id !== 11) throw new Error('one paper did not open the item pane');

	// Put away; the canvas is clicked, which clears the pick; and a filter is
	// moved, which restates the count. Both are recorded and neither is drawn.
	itemPane.collapse(entry, true);
	await show([], 27);
	await show([], 4);
	// The second of those repeats the first, and a repeat used to be taken for
	// something already on screen -- so the count was rendered on a page nobody
	// could see, and the pane came back on the paper that is no longer picked.
	itemPane.collapse(entry, false);
	await new Promise(r => setTimeout(r, 0));
	const message = made.find(el => el.localName === 'item-message-pane');
	if (!message || message.rendered.l10nArgs.count !== 4) throw new Error('the count was never drawn');
	if (deck.selectedPanel !== message) throw new Error('the pane came back on a paper that is no longer picked');
});

/**
 * The three answers core's item pane gives a selection, given to the same three
 * selections here -- ItemPane.render(), and the strings are core's own.
 *
 * The counting one is the reason the pane is never blank: a graph with nothing
 * picked is a collection with no row selected, and the library says how many
 * rows there are rather than nothing at all.
 */
check('the pane answers a selection of none, one and several the way the library does', async () => {
	const itemPane = require_('./lib/itemPane.js');
	const { made, win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-13');
	const paper = id => ({
		id, libraryID: 1, parentItem: false, deleted: false,
		isNote: () => false, isRegularItem: () => true,
	});
	// Every check in this file shares one Zotero stub and they run
	// interleaved, so the stubs are put back immediately before each call --
	// show() reads Zotero.Items on its first line and Zotero.Libraries on the
	// far side of an await.
	const show = (ids, inView) => {
		Zotero.Items = itemsByID(paper);
		Zotero.Libraries = { get: () => ({ editable: true }) };
		Zotero.Prefs = { get: () => 400, set: () => {} };
		return itemPane.show(entry, ids, { inView });
	};

	// Nothing picked, and twenty-seven nodes on screen.
	await show([], 27);
	const message = made.find(el => el.localName === 'item-message-pane');
	const deck = made.find(el => el.localName === 'deck');
	const details = made.find(el => el.localName === 'item-details');
	const sidenav = made.find(el => el.localName === 'item-pane-sidenav');
	if (!message) throw new Error('an empty selection left the pane blank');
	if (deck.selectedPanel !== message) throw new Error('the deck is not showing the message');
	if (message.rendered.l10nId !== 'item-pane-message-unselected'
		|| message.rendered.l10nArgs.count !== 27) {
		throw new Error('wrong message: ' + JSON.stringify(message.rendered));
	}
	// Section buttons mean nothing beside a count -- core's own rule, the same
	// one that greys them beside a note.
	if (sidenav.defaultStatus !== true) throw new Error('the sidenav still offers sections');
	// A filter that takes nodes off screen restates the count. Nothing else
	// about the pane has changed, so nothing else may be redrawn for it -- and
	// in particular the deck must stay where it is. The gap list is a page of
	// this same deck, and the count moves with every pixel of a slider drag, so
	// a count that took the deck would close that list and go on closing it.
	deck.selectedPanel = details;
	await show([], 4);
	if (message.rendered.l10nArgs.count !== 4) throw new Error('the count went stale under a filter');
	if (deck.selectedPanel !== details) throw new Error('a restated count took the deck');
	// But a real change of selection back to nothing does take it -- clicking
	// the canvas is how the whole graph is given back, and the pane has to say
	// so.
	await show([11], 27);
	await show([], 27);
	if (deck.selectedPanel !== message) throw new Error('clearing the selection left the paper up');

	// One picked: the paper's own sections, as it always was.
	await show([11], 27);
	if (deck.selectedPanel !== details) throw new Error('one paper did not open the item pane');
	if (details.item.id !== 11) throw new Error('the item never arrived');
	if (details.extraItems.length) throw new Error('one paper was drawn as several');
	if (details.head.length) throw new Error('a single paper was given a batch-editing head');

	// Several: the count, and the offer -- never the multi-item box unasked.
	// Editing every selected paper at once is not something to walk into by
	// clicking a second node.
	await show([11, 12, 13], 27);
	const prompt = made.find(el => String(el.className).includes('zg-batch-prompt'));
	if (!prompt) throw new Error('several papers did not raise the batch-editing offer');
	if (deck.selectedPanel !== prompt) throw new Error('the deck is not showing the offer');
	const promptMessage = prompt.querySelector('.zg-batch-prompt-message');
	if (promptMessage.l10nID !== 'item-pane-message-items-selected'
		|| promptMessage.l10nArgs.count !== 3) {
		throw new Error('the offer does not say what is selected');
	}
	if (details.extraItems.length) throw new Error('the multi-item box was filled unasked');

	// Taking the offer up: core's own multi-item pane, and a head that says so
	// with a way back out of it.
	prompt.children.find(c => c.localName === 'button').fire('command', {});
	await new Promise(r => setTimeout(r, 0));
	if (deck.selectedPanel !== details) throw new Error('the offer did not open the pane');
	if (details.item.id !== 11) throw new Error('the first paper is not the one described');
	if (details.extraItems.map(i => i.id).join(',') !== '12,13') {
		throw new Error('the rest were not handed over as extraItems');
	}
	const head = details.head.find(el => el.l10nID === 'item-pane-batch-editing-header');
	if (!head || head.l10nArgs.count !== 3) throw new Error('the head does not say what is being edited');

	// Done: back to the offer, with the same three still selected.
	details.head.find(el => el.l10nID === 'item-pane-batch-editing-done').fire('command', {});
	await new Promise(r => setTimeout(r, 0));
	if (deck.selectedPanel !== prompt) throw new Error('Done did not put the offer back');

	// And a different selection asks again rather than carrying the opt-in over
	// -- core drops it on every change of selection, for the same reason it is
	// an opt-in at all.
	prompt.children.find(c => c.localName === 'button').fire('command', {});
	await new Promise(r => setTimeout(r, 0));
	await show([11, 12], 27);
	if (deck.selectedPanel !== prompt) throw new Error('a new selection inherited the last one\'s opt-in');
});

/**
 * Core's collection menu, as far as this side of it goes: a flat list of
 * entries, each carrying the treeViewID addDialog.js ticks against and calling
 * back with the library or collection it stands for.
 */
function collectionMenuStub(element, rows) {
	return (libraryOrCollection, elem, currentTarget, clickAction) => {
		let first = null;
		for (const row of rows) {
			const item = element('menuitem');
			item.setAttribute('value', row.target.treeViewID);
			item.setAttribute('label', row.target.name);
			item.setAttribute('image', '');
			if (row.target.treeViewID === currentTarget) item.setAttribute('checked', 'true');
			item.addEventListener('command', () => clickAction({ target: item }, row.target));
			elem.appendChild(item);
			first = first || item;
		}
		return first;
	};
}

const MY_LIBRARY = {
	libraryID: 1, objectType: 'library', name: 'My Library', treeViewID: 'L1', treeViewImage: '',
};
const READING_LIST = {
	libraryID: 1, objectType: 'collection', id: 7, name: 'Reading list',
	treeViewID: 'C7', treeViewImage: '',
};

/** A dialog on screen, with core's two collaborators stubbed. Everything the
 *  dialog asks of them it asks synchronously, inside open(). */
function openAddDialog(opts = {}) {
	const addDialog = require_('./lib/addDialog.js');
	const { win, made, element } = fakeWindow();
	Zotero.Libraries = { get: () => MY_LIBRARY };
	Zotero.Utilities = {
		Internal: {
			createMenuForTarget: collectionMenuStub(element, [
				{ target: MY_LIBRARY }, { target: READING_LIST },
			]),
		},
	};
	const asked = addDialog.open(win, {
		doi: '10.5555/outside',
		title: 'A paper the collection cites',
		libraryID: 1,
		collectionID: 7,
		tag: 'added by citation graph',
		...opts,
	});
	const find = (localName, pred = () => true) =>
		made.find(el => el.localName === localName && !el.removed && pred(el));
	const press = label => find('button', el => el.textContent === label).fire('click');
	return { asked, made, find, press, panel: made.find(el => el.id === addDialog.PANEL_ID) };
}

check('the add dialog opens on the collection the graph is of', async () => {
	await l10nReady;
	const { asked, find, press } = openAddDialog();
	// Not "selected" in the menulist's own sense -- a native menulist filled by
	// core's menu builder wears the label of whichever entry is ticked.
	if (find('menulist').getAttribute('label') !== 'Reading list') {
		throw new Error('opened on ' + find('menulist').getAttribute('label'));
	}
	press('Add');
	const out = await asked;
	if (out.libraryID !== 1 || out.collectionID !== 7) {
		throw new Error('target: ' + JSON.stringify(out));
	}
	if (out.tag !== 'added by citation graph' || out.tagOn !== true) {
		throw new Error('tag: ' + JSON.stringify(out));
	}
});

check('picking the library itself out of the menu means the library root', async () => {
	await l10nReady;
	const { asked, find, press } = openAddDialog();
	find('menuitem', el => el.getAttribute('value') === 'L1').fire('command');
	if (find('menulist').getAttribute('label') !== 'My Library') {
		throw new Error('the menu did not follow the pick');
	}
	press('Add');
	const out = await asked;
	// No collection is an answer, not a missing one: it is what the translator
	// is handed as an empty collections list.
	if (out.collectionID !== null) throw new Error('collectionID: ' + out.collectionID);
});

check('unticking the tag greys the field without forgetting what is in it', async () => {
	await l10nReady;
	const { asked, find, press } = openAddDialog();
	const box = find('input', el => el.type === 'checkbox');
	box.checked = false;
	box.fire('change');
	if (!find('input', el => el.type === 'text').disabled) {
		throw new Error('the field stayed live with the box unticked');
	}
	press('Add');
	const out = await asked;
	// The two come back separately so that a box unticked this once is not what
	// forgets the tag someone typed -- chrome writes both back to the prefs.
	if (out.tagOn !== false) throw new Error('tagOn: ' + out.tagOn);
	if (out.tag !== 'added by citation graph') throw new Error('tag: ' + out.tag);
});

check('the collection menu opening and closing is not the dialog closing', async () => {
	await l10nReady;
	const { asked, find, press, panel } = openAddDialog();
	let answered = false;
	asked.then(() => {
		answered = true;
	});
	// Exactly what a pick out of the collection menu does. Popup events bubble,
	// and this one is a popup inside the dialog's own -- which is what used to
	// tear the dialog down and abort the add on every click in the menu.
	const menupopup = find('menupopup');
	panel.fire('popupshown', { target: menupopup });
	panel.fire('popuphidden', { target: menupopup });
	await Promise.resolve();
	await Promise.resolve();
	if (answered) throw new Error('the dialog took its own menu closing for a cancel');
	if (panel.removed) throw new Error('the dialog was torn down by its own menu');
	press('Add');
	if (!await asked) throw new Error('the dialog stopped answering');
});

check('a cancelled dialog answers null once and leaves nothing behind', async () => {
	await l10nReady;
	const { asked, press, panel } = openAddDialog();
	press('Cancel');
	// Cancelling hides the popup, which fires popuphidden, which answers again.
	// One question, one answer, whichever of the two paths gets there first.
	if (await asked !== null) throw new Error('cancel must answer null');
	if (!panel.removed) throw new Error('the panel outlived the question');
});

check('Enter on a focused button is that button\'s, not the dialog\'s Add', async () => {
	await l10nReady;
	const { asked, find, panel } = openAddDialog();
	let answered = false;
	asked.then(() => {
		answered = true;
	});
	const enter = (target) => {
		const event = { key: 'Enter', target, taken: false, preventDefault() {
			this.taken = true;
		} };
		panel.fire('keydown', event);
		return event;
	};
	// Gecko answers Enter on a focused button with a click on it, unless the key
	// is taken first. The panel's handler took every Enter and accepted, so Tab
	// to Cancel and Enter added the paper -- and Enter on "New Collection…"
	// added it without that dialog ever opening.
	for (const label of ['Cancel', 'New Collection…']) {
		const onButton = enter(find('button', el => el.textContent === label));
		await Promise.resolve();
		await Promise.resolve();
		if (answered) throw new Error('Enter on ' + label + ' answered the dialog with Add');
		if (onButton.taken) throw new Error('Enter was taken from ' + label + ', so its own click never comes');
	}
	// Anywhere else in the panel it is still the dialog's default.
	const inField = enter(find('input', el => el.type === 'text'));
	if (!inField.taken) throw new Error('Enter in the tag field was left to do something else as well');
	const out = await asked;
	if (!out || out.collectionID !== 7) throw new Error('Enter in the tag field no longer adds');
});

check('a work the library already holds is offered for filing, with no tag to ask about', async () => {
	await l10nReady;
	const { asked, find, press, made } = openAddDialog({ held: true, tagOn: true });
	// Said before the question is answered, since it changes what "yes" does.
	const note = made.find(el => el.className === 'zg-add-held' && !el.removed);
	if (!note || !note.parent || !/already in your library/i.test(note.textContent)) {
		throw new Error('the dialog does not say the library holds it');
	}
	// The tag marks what the graph added, and nothing is being added.
	const tagField = find('input', el => el.type === 'text');
	if (tagField && tagField.parent && tagField.parent.parent) {
		throw new Error('the dialog asks for a tag on an item that is not new');
	}
	if (find('button', el => el.textContent === 'Add')) throw new Error('the button still says a paper will be added');
	press('Add to Collection');
	const out = await asked;
	if (!out || out.collectionID !== 7) throw new Error('target: ' + JSON.stringify(out));
	// Handed back as they came, so the remembered tag is not what this forgets.
	if (out.tag !== 'added by citation graph' || out.tagOn !== true) {
		throw new Error('the remembered tag did not survive: ' + JSON.stringify(out));
	}
});

/** A Zotero item with just the surface itemRecord() reads. */
function fakeZoteroItem(over = {}) {
	const fields = { title: 'The work they all cite', DOI: '10.5555/outside', date: '2019' };
	return {
		key: 'BBBBBBBB',
		id: 42,
		itemTypeID: 1,
		isRegularItem: () => true,
		getField: name => fields[name] || '',
		getCreators: () => [{ lastName: 'Ada' }],
		getTags: () => [{ tag: 'added by citation graph' }],
		// The collection the graph is of, so the graph can take it in.
		getCollections: () => [11],
		...over,
	};
}

/** One held paper citing one work the collection does not hold. */
function fakeAddedTab() {
	const sent = [];
	const state = {
		items: [{ key: 'AAAAAAAA', itemType: 'journalArticle', title: 'Citing paper', doi: null }],
		inCollection: new Set(['AAAAAAAA']),
		edges: [{
			from: 'AAAAAAAA', to: 'doi:10.5555/outside',
			confidence: 0.95, via: ['pdf-links'], evidence: [],
		}],
		metadata: { 'doi:10.5555/outside': { title: 'The work they all cite', citedByGlobal: 90 } },
		heldCounts: Object.create(null),
	};
	const entry = {
		browser: { contentWindow: { wrappedJSObject: { zgSetData: j => sent.push(JSON.parse(j)) } } },
		scope: {
			kind: 'collection',
			libraryID: 1,
			collection: { id: 11, key: 'C1', name: 'Reading list' },
			itemKeys: null,
		},
		options: { recursive: false, includeExternal: true, enrich: true },
		built: {
			state,
			baseMeta: { items: 1, perProvider: {}, errors: [] },
			heldByDoiKey: new Map(),
		},
	};
	return { entry, state, sent };
}

check('an added paper is folded into the graph, not re-derived from it', async () => {
	const { adoptAdded } = require_('./lib/graphTab.js');
	const { entry, state, sent } = fakeAddedTab();
	Zotero.Items = { loadDataTypes: async () => {} };
	Zotero.ItemTypes = { getName: () => 'journalArticle' };

	const took = await adoptAdded(entry, 'doi:10.5555/outside', fakeZoteroItem(), ['Reading list']);
	if (!took) throw new Error('the graph refused a paper filed into its own collection');
	// One payload, and no phase-1 empty edge list before it -- that push is the
	// whole reason a rebuild re-anneals the layout.
	if (sent.length !== 1) throw new Error('pushes: ' + sent.length);
	const out = sent[0];
	if (out.edges.length !== 1 || out.edges[0].to !== 'BBBBBBBB') {
		throw new Error('the edge still points at the ghost: ' + JSON.stringify(out.edges));
	}
	if (out.external.length) throw new Error('the ghost outlived its promotion');
	const added = out.items.find(i => i.key === 'BBBBBBBB');
	if (!added) throw new Error('the paper is not in the collection it was filed into');
	if (added.collections.join() !== 'Reading list') throw new Error('collections: ' + added.collections);
	// The count it was looked up with, kept across the promotion: it is the same
	// work, and losing it would flatten the node under 'size by global citations'.
	if (added.citedByGlobal !== 90) throw new Error('citedByGlobal: ' + added.citedByGlobal);
	// What lets the page put the new node exactly where the ghost stood.
	if (!out.meta.adopted || out.meta.adopted.was !== 'doi:10.5555/outside'
		|| out.meta.adopted.now !== 'BBBBBBBB') {
		throw new Error('meta.adopted: ' + JSON.stringify(out.meta.adopted));
	}
	// A later lookup asks about it as a held item rather than as a ghost.
	if (entry.built.heldByDoiKey.get('doi:10.5555/outside') !== 'BBBBBBBB') {
		throw new Error('the lookup cannot address it by DOI any more');
	}
	if (!state.inCollection.has('BBBBBBBB')) throw new Error('not in the collection set');
});

check('a paper filed somewhere else is not folded into this graph', async () => {
	const { adoptAdded } = require_('./lib/graphTab.js');
	const { entry, sent } = fakeAddedTab();
	Zotero.Items = { loadDataTypes: async () => {} };
	Zotero.ItemTypes = { getName: () => 'journalArticle' };
	// scopeNames() found nothing, which is what a collection outside this graph
	// comes to. The ghost is still a ghost, and nothing on screen may move.
	const took = await adoptAdded(entry, 'doi:10.5555/outside', fakeZoteroItem(), null);
	if (took) throw new Error('the graph took in a paper it does not hold');
	if (sent.length) throw new Error('it pushed anyway');
});

/**
 * An outside reference is outside the COLLECTION, not outside the library: the
 * paper on another shelf is the commonest ghost there is. Add-by-identifier
 * never asks -- lookup.js saves whatever the translator returns -- so "Add to
 * Zotero" over one made a second copy of a paper the library already had.
 */
checkAlone('a work the library already holds is filed, not added a second time', async () => {
	await l10nReady;
	const addDialog = require_('./lib/addDialog.js');
	const citing = fakeZoteroItem({ key: 'AAAAAAAA', id: 1, getAttachments: () => [], getCollections: () => [7] });
	stubLibrary({ 1: citing });
	stubCollections();
	const tab = await fakeLiveTab({ collection: liveCollection([citing]) });
	await tab.built();

	// On another shelf of the same library, under a DOI typed the way DOIs get
	// typed: in capitals, behind the resolver's address.
	const shelves = new Set([3]);
	const tagged = [];
	const held = fakeZoteroItem({
		key: 'HELDHELD', id: 42, libraryID: 1, deleted: false,
		getField: name => ({ title: 'The work they all cite', DOI: 'https://doi.org/10.5555/OUTSIDE' }[name] || ''),
		getAttachments: () => [],
		getCollections: () => [...shelves],
		inCollection: id => shelves.has(id),
		addTag: tag => tagged.push(tag),
		getDisplayTitle: () => 'The work they all cite',
	});
	const asked = [];
	const filed = [];
	let fetched = 0;
	stubLibrary({ 1: citing, 42: held });
	Zotero.Search = class {
		addCondition(...condition) {
			asked.push([this.libraryID, ...condition]);
		}

		async search() {
			return [42];
		}
	};
	Zotero.Collections.get = id => (id === 7 ? {
		id: 7,
		name: 'Reading list',
		addItems: async (ids) => {
			filed.push(ids);
			shelves.add(7);
		},
	} : null);
	Zotero.DB = { executeTransaction: async fn => fn() };
	Zotero.Translate = {
		Search: class {
			constructor() {
				fetched++;
			}

			setIdentifier() {}

			async getTranslators() {
				return [];
			}
		},
	};
	Zotero.Libraries = { get: () => MY_LIBRARY };
	Zotero.Utilities = {
		Internal: {
			createMenuForTarget: collectionMenuStub(tab.element, [
				{ target: MY_LIBRARY }, { target: READING_LIST },
			]),
		},
	};

	const from = tab.calls.length;
	tab.emit({ type: 'add-item', doi: '10.5555/outside', title: 'The work they all cite' });
	const panel = await until('the add dialog', () => tab.made.find(el => el.id === addDialog.PANEL_ID && !el.removed));
	if (!asked.some(c => c[0] === 1 && c[1] === 'DOI' && c[3] === '10.5555/outside')) {
		throw new Error('the library was never asked whether it holds the DOI: ' + JSON.stringify(asked));
	}
	const button = label => tab.made.find(el => el.localName === 'button' && !el.removed
		&& el.textContent === label && el.parent && el.parent.parent && el.parent.parent.parent === panel);
	if (!button('Add to Collection')) throw new Error('the dialog offered to add it, not to file the one there is');
	button('Add to Collection').fire('click');

	const payload = await tab.built(from);
	if (fetched) throw new Error('the paper was fetched a second time');
	if (filed.length !== 1 || filed[0].join() !== '42') {
		throw new Error('the item the library holds was not filed: ' + JSON.stringify(filed));
	}
	if (tagged.length) throw new Error('an item that was already there was tagged as added');
	// And it joins the graph the way a fetched paper does: in place, no rebuild.
	if (!payload.meta.adopted || payload.meta.adopted.now !== 'HELDHELD') {
		throw new Error('meta.adopted: ' + JSON.stringify(payload.meta.adopted));
	}
	if (!payload.items.some(i => i.key === 'HELDHELD')) throw new Error('the filed paper is not in the graph');
	const said = tab.calls.slice(from).filter(c => c.fn === 'zgSetStatus').map(c => c.value).pop();
	if (!/^Filed /.test(said)) throw new Error('the status line said: ' + said);
});

check('an OpenAlex reference, once named, joins the node its DOI already has', () => {
	const { rekeyByDoi } = require_('./lib/graphTab.js');
	const { collectExternalNodes } = require_('./citation-graph/index.js');
	const edge = (from, to, via) => ({ from, to, confidence: 0.95, via: [via], evidence: [] });
	const state = {
		inCollection: new Set(['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC']),
		edges: [
			edge('AAAAAAAA', 'doi:10.5555/x', 'pdf-links'),
			edge('CCCCCCCC', 'openalex:W9', 'openalex'),   // the same work as A's
			edge('CCCCCCCC', 'openalex:W2', 'openalex'),   // a paper the graph holds
			edge('CCCCCCCC', 'openalex:W7', 'openalex'),   // never named: stays as it is
		],
		metadata: {
			'openalex:W9': { key: 'openalex:W9', title: 'Shared work', doi: '10.5555/X', citedByGlobal: 5 },
			'openalex:W2': { key: 'openalex:W2', title: 'Held paper', doi: '10.1000/b' },
		},
	};
	rekeyByDoi(state, new Map([['doi:10.1000/b', 'BBBBBBBB']]));
	const pairs = state.edges.map(e => e.from + '>' + e.to).sort().join(' ');
	const want = 'AAAAAAAA>doi:10.5555/x CCCCCCCC>BBBBBBBB CCCCCCCC>doi:10.5555/x CCCCCCCC>openalex:W7';
	if (pairs !== want) throw new Error('edges: ' + pairs);
	const x = collectExternalNodes(state.edges, k => state.inCollection.has(k))
		.find(n => n.key === 'doi:10.5555/x');
	if (!x || x.citedBy !== 2) throw new Error('one work cited twice came out as ' + JSON.stringify(x));
	if (!state.metadata['doi:10.5555/x'] || state.metadata['doi:10.5555/x'].title !== 'Shared work') {
		throw new Error('the name did not move with the node');
	}
});

check('naming a graph changes no node and no edge', () => {
	const { pushData } = require_('./lib/graphTab.js');
	const sent = [];
	const entry = {
		browser: { contentWindow: { wrappedJSObject: { zgSetData: j => sent.push(JSON.parse(j)) } } },
		scope: {
			kind: 'collection',
			libraryID: 1,
			collection: { key: 'C1', name: 'Reading list' },
			itemKeys: null,
		},
		options: { recursive: false, includeExternal: true, enrich: true },
	};
	// One held item citing one work the collection does not hold.
	const state = {
		items: [{ key: 'AAAAAAAA', itemType: 'journalArticle', title: 'Citing paper', doi: '10.1000/citing' }],
		inCollection: new Set(['AAAAAAAA']),
		edges: [{ from: 'AAAAAAAA', to: 'doi:10.5555/outside', confidence: 0.95, via: ['pdf-links'], evidence: [] }],
		metadata: Object.create(null),
		heldCounts: Object.create(null),
	};

	pushData(entry, state, { phase: 'edges' });
	// Exactly what the lookup phase writes, and nothing else.
	state.metadata['doi:10.5555/outside'] = { title: 'An outside work', creators: ['Kucsko'], year: 2013, citedByGlobal: 900 };
	state.heldCounts.AAAAAAAA = 7;
	pushData(entry, state, { phase: 'done' });

	const [before, after] = sent;
	// The renderer holds its layout only as long as the node set and the edges
	// come back unchanged; a lookup that altered either would re-anneal it.
	if (JSON.stringify(before.edges) !== JSON.stringify(after.edges)) {
		throw new Error('the lookup changed an edge');
	}
	const nodeKeys = p => p.items.map(i => i.key).concat(p.external.map(x => x.key)).join(',');
	if (nodeKeys(before) !== nodeKeys(after)) throw new Error('the lookup changed the node set');
	// And it does have to deliver what it went to the network for.
	if (before.external[0].title) throw new Error('a ghost was named before the lookup ran');
	if (after.external[0].title !== 'An outside work') throw new Error('the ghost was not named');
	if (after.external[0].citedBy !== 1) throw new Error('the local count was lost');
	if (after.items[0].citedByGlobal !== 7) throw new Error('the held count did not arrive');
});

/* --- what survives a restart ---------------------------------------------
 *
 * A graph tab comes back from session.json and nothing else, so what tabData()
 * puts there is the whole of what a restored tab can know about itself. These
 * check the round trip rather than the tab machinery: Zotero_Tabs.getState()
 * JSON-serialises tab.data, and restoreOptions() is what reads it back.
 */

check('a graph tab reduces to what session.json can hold, and reads back', () => {
	const { tabData, restoreOptions, collectionScope } = require_('./lib/graphTab.js');
	const collection = { key: 'ABCD1234', libraryID: 1, name: 'Reading list' };
	const options = { recursive: true, includeExternal: true, enrich: false, openalexRefs: true, refStrings: true };

	const data = JSON.parse(JSON.stringify(tabData(collectionScope(collection), options)));
	if (data.collectionKey !== 'ABCD1234') throw new Error('key: ' + data.collectionKey);
	if (data.libraryID !== 1) throw new Error('libraryID: ' + data.libraryID);
	// null, not absent: it is what says "a collection graph" on the way back in,
	// and it is exactly the shape a tab written before selections existed has.
	if (data.itemKeys !== null) throw new Error('itemKeys: ' + JSON.stringify(data.itemKeys));
	// tabs.js _update() goes looking for an item to take a type icon from when
	// this is missing, and a graph tab has no item to find.
	if (data.icon !== 'zotero-citation-graph') throw new Error('icon: ' + data.icon);
	// Nothing derived: an edge list or a layout stored here would be reread
	// stale, and is re-derived off the two caches far more cheaply than it
	// could be invalidated honestly. `view` is the page's settings, which are
	// the user's rather than derived -- see the per-tab settings check.
	if (Object.keys(data).sort().join(',') !== 'collectionKey,icon,itemKeys,libraryID,options,view') {
		throw new Error('carries more than it should: ' + Object.keys(data).join(','));
	}
	// A new tab has no settings of its own until its page reports them.
	if (data.view !== null) throw new Error('a new tab came with a view: ' + JSON.stringify(data.view));
	if (JSON.stringify(restoreOptions(data)) !== JSON.stringify(options)) {
		throw new Error('scope did not survive: ' + JSON.stringify(restoreOptions(data)));
	}
	// The stored copy must not alias the live options, or a later rebuild would
	// silently rewrite what the last save recorded.
	options.recursive = false;
	if (!restoreOptions(data).recursive) throw new Error('the stored scope aliases the live one');
});

/**
 * Settings belong to the tab (#4). The page's whole view goes into tab.data and
 * comes back through zgSetView, so a field the page saves but never reads back
 * is a setting that silently resets at every restart -- the bug this exists to
 * fix, reintroduced one control at a time. Read off the source, because the
 * page needs a DOM to run.
 */
check('every setting the page saves with its tab, it reads back', () => {
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const body = (sig) => {
		const from = js.indexOf(sig);
		if (from < 0) throw new Error(sig + ' is gone');
		// One tab in is where a function of the page's IIFE closes.
		return js.slice(from, js.indexOf('\n\t}\n', from));
	};
	const snap = body('function snapshotView() {');
	const literal = snap.slice(snap.indexOf('return {'));
	// Three tabs in is a key of the returned object; continuation lines are deeper.
	const keys = [...literal.matchAll(/^\t\t\t([A-Za-z]+)\b(?=[:,])/gm)].map(m => m[1]);
	if (keys.length < 20) throw new Error('read only ' + keys.length + ' keys out of snapshotView()');
	const apply = body('function applyView(view) {');
	// `v` is the format's version, read by nobody yet.
	const unread = keys.filter(k => k !== 'v' && !apply.includes('view.' + k));
	if (unread.length) throw new Error('saved but never restored: ' + unread.join(', '));
	// And the other way: a field restored that is never saved can only ever
	// come back as whatever an older build wrote.
	const saved = new Set(keys);
	const unsaved = [...new Set([...apply.matchAll(/\bview\.([A-Za-z]+)/g)].map(m => m[1]))]
		.filter(k => !saved.has(k));
	if (unsaved.length) throw new Error('restored but never saved: ' + unsaved.join(', '));
});

/**
 * A restored view sets state that a gesture would have set, so it owes what
 * the gesture's handler pays. Three of those were missed when per-tab settings
 * met the 0.73 audit, and each is silent: new strategy switches that the
 * cluster memo never hears of (believedSig() is keyed on viaGen), an
 * edge-tips switch the hit-test canvas does not follow, and a restored pin
 * that a running settle frees when it lifts its freeze.
 */
check('a restored view pays what the controls it sets would have', () => {
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const lines = js.split('\n');
	lines.forEach((l, i) => {
		if (!/\bdisabledVia(\s*=[^=]|\.(add|delete|clear)\()/.test(l) || /\blet disabledVia\b/.test(l)) return;
		if (!lines.slice(i, i + 5).some(x => /\bviaGen\+\+/.test(x))) {
			throw new Error('line ' + (i + 1) + ' changes the strategy switches without bumping viaGen: ' + l.trim());
		}
	});
	const from = js.indexOf('function applyView(view) {');
	if (from < 0) throw new Error('applyView is gone');
	const apply = js.slice(from, js.indexOf('\n\t}\n', from));
	if (!/edgeTips = view\.edgeTips;[\s\S]{0,200}linkPointerAreaPaint\(edgeHitArea\(\)\)/.test(apply)) {
		throw new Error('a restored edge-tips switch leaves the hit-test canvas as it was');
	}
	if (!/frozen\.delete\(n\);\s*n\.x = n\.fx = p\.x;/.test(apply)) {
		throw new Error('a restored pin can be freed by the settle it lands in');
	}
});

/**
 * localStorage is now only what a NEW tab opens with: the last value the user
 * gave a control. So restoring a tab must write nothing there -- otherwise
 * merely selecting an old tab would change how the next new one opens -- and
 * the setters a restore runs must not write either. The tooltip refresh runs
 * the same two setters, for the same reason.
 */
check('restoring a tab does not rewrite what a new tab opens with', () => {
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	for (const sig of ['function setCollapsed(name, on) {', 'function setSideOpen(on) {',
		'function setSideWidth(px) {', 'function applyView(view) {']) {
		const from = js.indexOf(sig);
		if (from < 0) throw new Error(sig + ' is gone');
		const fn = js.slice(from, js.indexOf('\n\t}\n', from));
		if (/localStorage|remember\(/.test(fn)) throw new Error(sig + ' writes the last-used values');
	}
	// And nothing is reported until chrome has said which view the tab has.
	const from = js.indexOf('function viewChanged() {');
	if (from < 0 || !js.slice(from, from + 120).includes('if (!viewKnown) return;')) {
		throw new Error('viewChanged() reports before zgSetView has arrived');
	}
});

check('chrome hands the page its settings before the build, and keeps what comes back', () => {
	const src = fs.readFileSync(path.join(addonDir, 'lib/graphTab.js'), 'utf8');
	const { restoreView } = require_('./lib/graphTab.js');
	// After the listener, so the page's answer is heard.
	const ready = src.slice(src.indexOf('async function ready('), src.indexOf('\n}\n', src.indexOf('async function ready(')));
	const listen = ready.indexOf("cw.addEventListener('zg-event'");
	const push = ready.indexOf("send(entry, 'zgSetView'");
	if (listen < 0 || push < 0 || push < listen) throw new Error('zgSetView is not sent after the listener is up');
	if (!/case 'view': \{[\s\S]{0,200}entry\.view = msg\.view;[\s\S]{0,40}saveTabData\(entry\);/.test(src)) {
		throw new Error("a 'view' message is not stored and saved");
	}
	const save = src.slice(src.indexOf('function saveTabData('), src.indexOf('\n}\n', src.indexOf('function saveTabData(')));
	if (!save.includes('view: entry.view')) throw new Error('saveTabData() does not write the view');

	const view = { v: 1, linkPull: 0.5 };
	if (restoreView({ view }) !== view) throw new Error('a saved view does not come back');
	for (const data of [null, {}, { view: null }, { view: [1] }, { view: 'x' }]) {
		if (restoreView(data) !== null) throw new Error('restoreView(' + JSON.stringify(data) + ') is not null');
	}
});

check('a selection graph persists its pick, and anchors itself where it can', () => {
	const { tabData, selectionScope, isSelection } = require_('./lib/graphTab.js');
	const collection = { key: 'ABCD1234', libraryID: 1, name: 'Reading list' };
	const keys = ['AAAAAAAA', 'BBBBBBBB'];
	const options = { recursive: false, includeExternal: false, enrich: false, openalexRefs: false };

	// Made inside a collection: the nodes are the pick, but the collection is
	// kept as the anchor -- what "which collection is open" and the Add
	// dialog's default target read. See lib/tabContext.js.
	const anchored = selectionScope(1, keys, collection);
	if (!isSelection(anchored)) throw new Error('not a selection');
	const data = JSON.parse(JSON.stringify(tabData(anchored, options)));
	if (data.itemKeys.join() !== 'AAAAAAAA,BBBBBBBB') throw new Error('keys: ' + data.itemKeys);
	if (data.collectionKey !== 'ABCD1234') throw new Error('lost its anchor');
	if (data.libraryID !== 1) throw new Error('libraryID: ' + data.libraryID);

	// Made in My Library, a saved search or a tag view: no collection to anchor
	// to, and inventing one would be worse than the library answering.
	const loose = selectionScope(1, keys, null);
	if (loose.collection !== null) throw new Error('invented a collection');
	if (JSON.parse(JSON.stringify(tabData(loose, options))).collectionKey !== null) {
		throw new Error('a loose selection claimed a collection');
	}

	// The pick is copied on the way in and on the way out. It is not frozen for
	// the life of the tab -- restore drops keys whose items are gone, and an
	// added paper joins -- so an alias here would let one of those rewrite what
	// the last save recorded.
	keys.push('CCCCCCCC');
	if (anchored.itemKeys.length !== 2) throw new Error('the scope aliases the caller\'s array');
	anchored.itemKeys.push('DDDDDDDD');
	if (data.itemKeys.length !== 2) throw new Error('the stored copy aliases the live scope');
});

check('a scope written by an older version fills in from the defaults', () => {
	const { restoreOptions } = require_('./lib/graphTab.js');
	for (const data of [undefined, {}, { options: null }, { options: { recursive: true } }]) {
		const o = restoreOptions(data);
		for (const k of ['recursive', 'includeExternal', 'enrich', 'openalexRefs']) {
			if (typeof o[k] !== 'boolean') {
				throw new Error(`${k} is ${o[k]} for ${JSON.stringify(data)}`);
			}
		}
	}
	// What it did know is still honoured; what it did not defaults off.
	const o = restoreOptions({ options: { recursive: true } });
	if (!o.recursive || o.includeExternal || o.enrich) throw new Error(JSON.stringify(o));
	// The network option is never entered by a default.
	if (restoreOptions({}).enrich) throw new Error('a restored tab defaulted into the lookup');
	if (restoreOptions({}).openalexRefs) throw new Error('a restored tab defaulted into asking OpenAlex');
});

check('an empty collection reports why, and offers the switch only when it helps', () => {
	const { emptyReason, collectionScope, selectionScope } = require_('./lib/graphTab.js');
	const withKids = n => collectionScope({
		libraryID: 1,
		getChildCollections: asIDs => Array(n).fill(asIDs ? 1 : {}),
	});

	// Something down there to include, and it is not included: worth offering.
	const offer = emptyReason(withKids(3), { recursive: false });
	if (offer.subcollections !== 3 || offer.recursive) throw new Error(JSON.stringify(offer));
	// Already recursive, or nothing below -- the page has nothing to offer, and
	// a button that would change nothing is worse than none.
	if (!emptyReason(withKids(3), { recursive: true }).recursive) throw new Error('lost recursive');
	if (emptyReason(withKids(0), { recursive: false }).subcollections !== 0) {
		throw new Error('counted a subcollection that is not there');
	}
	// A count that cannot be taken is a hint that cannot be offered, not a
	// build that fails.
	const throws = collectionScope({
		libraryID: 1,
		getChildCollections: () => { throw new Error('not loaded'); },
	});
	if (emptyReason(throws, { recursive: false }).subcollections !== 0) {
		throw new Error('a throwing collection did not fall back to zero');
	}

	// A selection has no subtree, so there is nothing to widen to and the
	// button must not appear -- even when the collection it was picked out of
	// has plenty of children. What it reports instead is how many rows came to
	// nothing, which is the only thing the card can honestly say.
	const picked = selectionScope(1, ['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC'], {
		libraryID: 1,
		getChildCollections: asIDs => Array(4).fill(asIDs ? 1 : {}),
	});
	const sel = emptyReason(picked, { recursive: true });
	if (!sel.selection) throw new Error('a selection did not say so');
	if (sel.subcollections !== 0) throw new Error('a selection offered subcollections');
	if (sel.recursive) throw new Error('a selection claimed to be recursive');
	if (sel.picked !== 3) throw new Error('picked: ' + sel.picked);
});

/* --- the quit/restore round trip -----------------------------------------
 *
 * The whole of tab persistence is a handshake with core: a tab has to still be
 * in the strip when Zotero.Session reads it, getState() has to carry enough to
 * rebuild it, and restoreState has to put it back. These drive that handshake
 * against a Zotero_Tabs faithful to the parts of tabs.js it touches.
 */

/** Enough of Zotero_Tabs for open/restore/load: the tab list, the hooks table,
 *  getState()'s serialisation, and add()'s inline select. */
function fakeTabs(element) {
	let self = {
		_tabs: [{ id: 'zotero-pane', type: 'library', title: 'My Library', data: { icon: 'collection' } }],
		_selectedID: 'zotero-pane',
		_ids: 1,
		// tabs.js ships hooks for its own types; the library one is what keeps
		// the destructure below from throwing on the first tab of every session.
		tabHooks: { restoreState: { library: async () => ({ itemID: null }) } },
		containers: new Map(),
		closed: [],

		add({ id, type, data, title, index, select, onClose }) {
			// tabs.js throws on an index below 1; the library tab owns index 0.
			if (index !== undefined && (!Number.isInteger(index) || index < 1)) {
				throw new Error('bad index ' + index);
			}
			id = id || 'tab-' + (++self._ids);
			let container = element('tab-content');
			container.id = id;
			self.containers.set(id, container);
			self._tabs.splice(index === undefined ? self._tabs.length : index, 0,
				{ id, type, title, data, onClose });
			// add() runs select() inline, which for an unloaded tab calls the
			// load hook before add() has returned.
			if (select) self.select(id);
			return { id, container };
		},

		select(id) {
			let tab = self._tabs.find(t => t.id === id);
			self._selectedID = id;
			let [contentType, state] = tab.type.split('-');
			if (state === 'unloaded') {
				tab.type = contentType + '-loading';
				let hook = self.tabHooks.load && self.tabHooks.load[contentType];
				if (hook) {
					self.loading = Promise.resolve(hook(tab, self._tabs.indexOf(tab), {}))
						.then(() => { tab.type = contentType; });
				}
			}
		},

		close(id) {
			let tab = self._tabs.find(t => t.id === id);
			if (!tab) return;
			self.closed.push(id);
			self._tabs = self._tabs.filter(t => t !== tab);
			// The container is destroyed with the tab; a re-add builds a new one.
			self.containers.delete(id);
			if (tab.onClose) tab.onClose();
		},

		// Private in tabs.js, and what unload() reads to re-add a tab where it
		// was. Modelled because the plugin transcribes that method.
		_getTab(id) {
			let tabIndex = self._tabs.findIndex(t => t.id === id);
			return { tab: self._tabs[tabIndex] || null, tabIndex };
		},

		getTabContent: id => self.containers.get(id) || null,

		setTabData(id, data) {
			let tab = self._tabs.find(t => t.id === id);
			Object.assign(tab.data, data);
		},

		// tabs.js getState(): what actually reaches session.json.
		getState() {
			return self._tabs.map((tab) => {
				let type = tab.type.replace(/-unloaded$/, '');
				let o = { type, title: tab.title, timeUnselected: tab.timeUnselected };
				if (tab.data) o.data = tab.data;
				if (tab.id === self._selectedID) o.selected = true;
				return o;
			});
		},

		// tabs.js restoreState(): a plain loop, and the destructure that makes a
		// throwing hook cost every LATER tab rather than its own.
		async restoreState(tabs) {
			for (let i = 0; i < tabs.length; i++) {
				let contentType = tabs[i].type === 'zotero-pane'
					? 'library' : tabs[i].type.split('-')[0];
				let hook = (self.tabHooks.restoreState && self.tabHooks.restoreState[contentType])
					|| (async () => {});
				let { itemID } = await hook(tabs[i], i);
				void itemID;
			}
		},
	};
	return self;
}

/** A main window with a tab strip, and the collection the graph is of. */
function fakeMainWindow() {
	const { made, win, element } = fakeWindow();
	win.Zotero_Tabs = fakeTabs(element);
	// The <link rel="localization"> Gecko's insertFTLIfNeeded() adds, and the one
	// selector that looks it up again.
	const links = () => made.filter(el => el.localName === 'link' && !el.removed);
	win.MozXULElement = {
		insertFTLIfNeeded(href) {
			if (links().some(l => l.getAttribute('href') === href)) return;
			const link = element('link');
			link.setAttribute('rel', 'localization');
			link.setAttribute('href', href);
		},
	};
	win.document.querySelector = (sel) => {
		const m = sel.match(/^link\[rel="localization"\]\[href="([^"]+)"\]$/);
		if (!m) throw new Error('fake querySelector does not know ' + sel);
		return links().find(l => l.getAttribute('rel') === 'localization' && l.getAttribute('href') === m[1]) || null;
	};
	return { made, win, element };
}

const CFG = { resRoot: 'zotero-citation-graph', pluginID: 'zotero-citation-graph@jajaho.dev', rootURI };
const COLLECTION = { key: 'ABCD1234', libraryID: 1, id: 7, name: 'Reading list' };

/** Zotero.Collections as restore() asks about it. */
function stubCollections(found = COLLECTION) {
	// Both forms, as Zotero.Collections has them: the sync one answers whenever
	// the library is loaded, which is the path restore actually takes.
	const lookup = (libraryID, key) => {
		if (!libraryID) throw new Error('Library ID not provided');
		return (found && found.libraryID === libraryID && found.key === key) ? found : false;
	};
	Zotero.Collections = {
		getByLibraryAndKey: lookup,
		getByLibraryAndKeyAsync: async (...a) => lookup(...a),
	};
}

/** Poll for something a chain of awaits elsewhere is about to make true. */
async function until(what, test, ms = 2000) {
	const start = Date.now();
	for (;;) {
		const got = test();
		if (got) return got;
		if (Date.now() - start > ms) throw new Error('never happened: ' + what);
		await new Promise(r => setTimeout(r, 2));
	}
}

/**
 * A graph tab with a page behind it, as far as chrome can tell.
 *
 * Opened through graphTab.open(), so it is a real entry in the module's own
 * registry; the window's DOMContentLoaded is delivered by hand, which is what
 * brings the bridge up and starts the first build; and the page is a recorder
 * -- every zg* call chrome makes lands in `calls`, and emit() raises a
 * 'zg-event' the way content/graph.js does. `absent` names bridge functions
 * this page does not have, for a chrome that must put up with an older page.
 *
 * Only for checkAlone(): the build it starts reads the shared Zotero stub
 * across every one of its awaits.
 */
async function fakeLiveTab({ collection, absent = [], answers = {} } = {}) {
	const graphTab = require_('./lib/graphTab.js');
	const { made, win, element } = fakeMainWindow();
	let loaded = null;
	win.addEventListener = (type, fn) => {
		if (type === 'DOMContentLoaded') loaded = fn;
	};
	await graphTab.open(win, collection, CFG);
	const browser = made.filter(el => el.localName === 'browser').pop();
	const tabID = win.Zotero_Tabs._tabs[win.Zotero_Tabs._tabs.length - 1].id;

	const calls = [];
	let toChrome = null;
	const page = new Proxy({}, {
		get: (target, name) => (typeof name !== 'string' || absent.includes(name) ? undefined : (text) => {
			// Status lines cross as bare text and everything else as JSON.
			let value = text;
			try {
				value = JSON.parse(text);
			}
			catch (e) { /* bare text */ }
			calls.push({ fn: name, value });
			// What the page answers, for the few calls whose answer chrome reads.
			return answers[name];
		}),
	});
	const doc = {};
	browser.contentWindow = {
		document: doc,
		wrappedJSObject: page,
		addEventListener: (type, fn) => {
			if (type === 'zg-event') toChrome = fn;
		},
	};
	loaded({ target: doc });
	await until('the bridge coming up', () => toChrome);

	const sent = fn => calls.filter(c => c.fn === fn).map(c => c.value);
	return {
		win, made, element, tabID, calls, sent,
		emit: msg => toChrome({ detail: JSON.stringify(msg) }),
		/** The payload that ends a build: the first one stamped 'done' after
		 *  `from` calls had already been made. */
		built: (from = 0) => until('a finished build', () => calls.slice(from)
			.filter(c => c.fn === 'zgSetData' && c.value.meta && c.value.meta.phase === 'done')
			.map(c => c.value)[0]),
	};
}

/**
 * A collection as the adapter lists it: getChildItems() and nothing else, with
 * `papers` being fakeZoteroItem()s. Carries COLLECTION's identity, so
 * stubCollections() finds it and a session entry naming ABCD1234 means it.
 */
function liveCollection(papers, over = {}) {
	return {
		...COLLECTION,
		getChildItems: () => papers,
		getChildCollections: () => [],
		...over,
	};
}

/**
 * The library a build reads: the items a paper's attachments are looked up
 * through, and the type table itemRecord() names a paper's type by.
 */
function stubLibrary(byID = {}) {
	Zotero.Items = {
		getAsync: async ids => ids.map(id => byID[id]).filter(Boolean),
		loadDataTypes: async () => {},
	};
	Zotero.ItemTypes = { getName: () => 'journalArticle', getLocalizedString: () => 'Journal Article' };
	Zotero.Prefs = { get: () => null, set: () => {} };
	// Core's name for the Quick Search mode, which the page's field wears.
	Zotero.getString = id => id;
}

/**
 * These four share one module-level tab registry (graphTab's open_/pending_)
 * and one Zotero stub, so they are chained rather than left to interleave at
 * their awaits: check() returns its run for exactly this.
 */
const restoreReady = (async () => {
	await l10nReady;
	// As core keeps a menu: under its plugin-namespaced id, which registerMenu()
	// returns and unregisterMenu() takes (pluginAPIBase.mjs). The bare menuID is
	// an unknown option there, logged and left alone.
	Zotero.MenuManager = {
		registerMenu(options) {
			const key = options.pluginID + '-' + options.menuID;
			if (MENU_KEYS.has(key)) return false;
			MENU_KEYS.add(key);
			MENUS.set(options.target, options);
			return key;
		},
		unregisterMenu(key) {
			if (MENU_KEYS.delete(key)) return true;
			MENU_UNKNOWN.push(key);
			return false;
		},
	};
	Zotero.getMainWindows = () => [];
	await require_('./lib/main.js').startup(CFG);
})();

/** target -> the MenuOptions startup() handed Zotero.MenuManager. */
const MENUS = new Map();
/** The keys Zotero.MenuManager holds, and every key it was asked to drop but did not hold. */
const MENU_KEYS = new Set();
const MENU_UNKNOWN = [];

/**
 * A menu entry, driven the way MenuManager drives it: a <menuitem> standing in
 * for the element, and the context object zoteroPane.js builds for that target.
 *
 * onShowing is handed the POPUP's popupshowing event -- ZoteroPane passes
 * MenuManager no event for these two menus, so the hook is a listener on the
 * popup, filtered to the popup itself -- and the row only as ctx.menuElem. An
 * entry that hides event.target hides Zotero's whole context menu, for good;
 * that is checked on every call.
 */
function fireMenu(target, ctx, win) {
	const options = MENUS.get(target);
	if (!options) throw new Error('nothing registered for ' + target);
	const entry = options.menus[0];
	const attrs = {};
	const el = {
		localName: 'menuitem',
		hidden: undefined,
		// The window as Gecko 153 (Zotero 11) offers it. There is deliberately no
		// ownerGlobal: that name is documentGlobal there and reads as undefined,
		// which is how the entries came to do nothing on the Zotero 11 beta.
		ownerDocument: { defaultView: win || {} },
		getAttribute: name => (name in attrs ? attrs[name] : null),
		setAttribute: (name, value) => { attrs[name] = value; },
	};
	const popup = {
		localName: 'menupopup',
		hidden: false,
		getAttribute: () => null,
		setAttribute: () => { throw new Error('an entry wrote an attribute onto the popup'); },
	};
	const showingCtx = Object.assign({ menuElem: el }, ctx);
	entry.onShowing({ target: popup, currentTarget: popup }, showingCtx);
	if (popup.hidden) throw new Error('an entry hid the context menu itself');
	return { el, attrs, command: () => entry.onCommand({ target: el }, showingCtx) };
}

/**
 * The item tree's entry: the same command as the collection tree's, pointed at
 * the papers that are selected instead of at a whole shelf.
 *
 * What it has to get right is which rows it will act on, because the item tree
 * hands over several things a citation graph cannot draw. Every reduction below
 * is one of them, and the menu hides itself when nothing is left rather than
 * opening a tab onto an empty canvas.
 */
check('the item menu offers a graph of the papers selected, and only of those', async () => {
	await restoreReady;
	const graphTab = require_('./lib/graphTab.js');
	const paper = (key, over) => Object.assign({
		key, libraryID: 1, deleted: false, parentItem: null, isRegularItem: () => true,
	}, over);
	const inCollection = { isCollection: () => true, isFeedsOrFeed: () => false, ref: COLLECTION };
	const inLibraryRoot = { isCollection: () => false, isFeedsOrFeed: () => false, ref: null };

	// The plain case: two papers picked out of a collection.
	const two = fireMenu('main/library/item', {
		collectionTreeRows: [inCollection],
		items: [paper('AAAAAAAA'), paper('BBBBBBBB')],
	});
	if (two.el.hidden) throw new Error('two papers were not offered a graph');
	// The same string as the collection entry, and the same fallback path for a
	// window whose Fluent bundle never resolved it.
	if (two.attrs.label !== 'View Citation Graph') throw new Error('label: ' + two.attrs.label);

	// One paper is enough: with outside refs on it is the honest question "what
	// does this cite", and openSelection() switches them on for exactly that.
	if (fireMenu('main/library/item', {
		collectionTreeRows: [inCollection], items: [paper('AAAAAAAA')],
	}).el.hidden) throw new Error('a single paper was refused');

	// Nothing selected, and nothing that is a paper: a note, an annotation, a
	// row in the trash. An entry that opened an empty canvas would be worse
	// than no entry.
	const hiddenFor = items => fireMenu('main/library/item', {
		collectionTreeRows: [inCollection], items,
	}).el.hidden;
	if (!hiddenFor([])) throw new Error('an empty selection was offered a graph');
	if (!hiddenFor([paper('NNNNNNNN', { isRegularItem: () => false })])) {
		throw new Error('a standalone note was offered a graph');
	}
	if (!hiddenFor([paper('DDDDDDDD', { deleted: true })])) {
		throw new Error('a trashed paper was offered a graph');
	}
	// A feed's items are not library items and have no attachments to read.
	if (!fireMenu('main/library/item', {
		collectionTreeRows: [{ isCollection: () => false, isFeedsOrFeed: () => true }],
		items: [paper('AAAAAAAA')],
	}).el.hidden) throw new Error('a feed was offered a graph');

	// An attachment or a note under an expanded item stands for its paper --
	// the rule Locate already goes by -- and a paper reached twice that way is
	// one node, not two.
	const opened = [];
	const realOpen = graphTab.openSelection;
	graphTab.openSelection = async (...args) => { opened.push(args); };
	try {
		const parent = paper('AAAAAAAA');
		fireMenu('main/library/item', {
			collectionTreeRows: [inCollection],
			items: [
				paper('PDFPDFPD', { isRegularItem: () => false, parentItem: parent }),
				parent,
				paper('BBBBBBBB'),
			],
		}, { name: 'the window' }).command();
		if (opened.length !== 1) throw new Error('opened ' + opened.length + ' tabs');
		const [win, libraryID, keys, anchor] = opened[0];
		if (win.name !== 'the window') throw new Error('opened in the wrong window');
		if (libraryID !== 1) throw new Error('libraryID: ' + libraryID);
		if (keys.join() !== 'AAAAAAAA,BBBBBBBB') throw new Error('keys: ' + keys.join());
		// Picked inside a collection, so the collection is kept as the anchor --
		// see lib/tabContext.js for what it is still the answer to.
		if (anchor !== COLLECTION) throw new Error('lost the collection it was picked in');

		// Picked in My Library, a saved search or a tag view: no anchor, and
		// inventing one would file an added paper somewhere nobody asked for.
		opened.length = 0;
		fireMenu('main/library/item', {
			collectionTreeRows: [inLibraryRoot], items: [paper('AAAAAAAA')],
		}, {}).command();
		if (opened[0][3] !== null) throw new Error('a loose selection invented an anchor');
	}
	finally {
		graphTab.openSelection = realOpen;
	}

	// And the collection entry still answers for a collection alone -- one row,
	// and a row that is a collection.
	if (fireMenu('main/library/collection', { collectionTreeRows: [inCollection] }).el.hidden) {
		throw new Error('the collection entry stopped offering a collection');
	}
	if (!fireMenu('main/library/collection', {
		collectionTreeRows: [inCollection, inCollection],
	}).el.hidden) throw new Error('the collection entry answered a multi-selection');
});

// --- failures the user started (#32) -----------------------------------------

/**
 * #26 was a menu entry that threw on its first line on the Zotero 11 beta, and
 * the only trace of it was in the error console: users could say no more than
 * "nothing happens". Both entries now hand a failure to report.failed(), with
 * the window the click came from -- which is where the notice goes up.
 *
 * Alone, because it puts a throwing graphTab.open() in place for the length of
 * an await, and other checks open real tabs through it.
 */
checkAlone('a menu entry whose graph fails to open says so, over the window it was clicked in', async () => {
	await restoreReady;
	const graphTab = require_('./lib/graphTab.js');
	const report = require_('./lib/report.js');
	const inCollection = { isCollection: () => true, isFeedsOrFeed: () => false, ref: COLLECTION };
	const paper = { key: 'AAAAAAAA', libraryID: 1, deleted: false, parentItem: null, isRegularItem: () => true };
	const told = [];
	const real = { open: graphTab.open, openSelection: graphTab.openSelection, failed: report.failed };
	// What 0.78.2 did on Gecko 153: the window was undefined, and the first
	// thing open() touched on it threw.
	graphTab.open = async () => { throw new Error('win is undefined'); };
	graphTab.openSelection = async () => { throw new Error('win is undefined'); };
	report.failed = (where, what, error) => { told.push({ where, what, error }); };
	try {
		const win = { name: 'the window' };
		fireMenu('main/library/collection', { collectionTreeRows: [inCollection] }, win).command();
		fireMenu('main/library/item', { collectionTreeRows: [inCollection], items: [paper] }, win).command();
		await until('both entries reported their failure', () => told.length >= 2);
		if (told.length !== 2) throw new Error('reported ' + told.length + ' times');
		for (const t of told) {
			if (t.where !== win) throw new Error('reported over ' + JSON.stringify(t.where) + ', not the menu\'s window');
			if (t.what !== 'failed-open') throw new Error('said ' + t.what);
			if (!/win is undefined/.test(t.error && t.error.message)) throw new Error('lost the error: ' + t.error);
		}

		// And a throw before there is any promise at all -- reading the row the
		// menu was opened on -- is the same click doing nothing.
		told.length = 0;
		const unreadable = {
			isFeedsOrFeed: () => false,
			isCollection: () => { throw new Error('row is gone'); },
		};
		fireMenu('main/library/item', { collectionTreeRows: [unreadable], items: [paper] }, win).command();
		if (told.length !== 1 || told[0].where !== win || !/row is gone/.test(told[0].error.message)) {
			throw new Error('a synchronous throw was not reported: ' + JSON.stringify(told.map(t => t.error && t.error.message)));
		}
	}
	finally {
		Object.assign(graphTab, { open: real.open, openSelection: real.openSelection });
		report.failed = real.failed;
	}
});

/**
 * report.failed() itself: always the log, then one notice -- over the window it
 * was given, on the surface it was given, or over the window behind a surface
 * that could not say it. And not the same notice twice in a row: an action that
 * fails on every slider tick is one failure to the person moving the slider.
 */
checkAlone('report.failed() logs, then tells the user once, where they are looking', async () => {
	await l10nReady;
	const report = require_('./lib/report.js');
	const logged = [];
	const toasts = [];
	const realLog = Zotero.logError;
	const realPW = Zotero.ProgressWindow;
	Zotero.logError = e => logged.push(e);
	Zotero.ProgressWindow = function (opts) {
		const toast = { opts, headline: null, lines: [], shown: false, closeIn: null };
		toasts.push(toast);
		this.changeHeadline = (text) => { toast.headline = text; };
		this.addDescription = (text) => { toast.lines.push(text); };
		this.show = () => { toast.shown = true; };
		this.startCloseTimer = (ms) => { toast.closeIn = ms; };
	};
	try {
		report.reset();
		const win = { openDialog() {}, closed: false };
		const said = report.failed(win, 'failed-open', new Error('win is undefined'));
		if (said !== 'Could not open the graph: win is undefined') throw new Error('said ' + said);
		if (logged.length !== 1 || logged[0].message !== 'win is undefined') throw new Error('not logged first');
		if (toasts.length !== 1) throw new Error(toasts.length + ' notices');
		const [toast] = toasts;
		if (toast.opts.window !== win) throw new Error('the notice was not over the menu\'s window');
		if (!toast.opts.closeOnClick || !toast.shown || !(toast.closeIn > 0)) throw new Error('not a notice that goes away: ' + JSON.stringify(toast));
		if (toast.headline !== 'Citation Graph') throw new Error('headline: ' + toast.headline);
		if (toast.lines.join() !== said) throw new Error('line: ' + toast.lines.join());

		// The same failure again straight away is the same notice, not a second.
		report.failed(win, 'failed-open', new Error('win is undefined'));
		if (toasts.length !== 1) throw new Error('the same failure stacked a second notice');
		if (logged.length !== 2) throw new Error('a repeat was not logged');
		// But only for a burst: tried again a few seconds later -- after the
		// notice was clicked away, say -- it is said again.
		const realClock = report.clock;
		const later = Date.now() + report.BURST_MS + 1;
		report.clock = () => later;
		try {
			report.failed(win, 'failed-open', new Error('win is undefined'));
		}
		finally {
			report.clock = realClock;
		}
		if (toasts.length !== 2) throw new Error('a retry after the burst was swallowed');
		toasts.pop();
		if (report.BURST_MS > 2000) throw new Error('the burst is ' + report.BURST_MS + 'ms, which swallows a retry');

		// No usable window -- #26 exactly -- leaves ProgressWindow to find the
		// main window itself, rather than handing it something to throw on.
		report.reset();
		report.failed(undefined, 'failed-open', new Error('x'));
		if ('window' in toasts[1].opts) throw new Error('handed ProgressWindow a window it cannot use');

		// A surface that can say it is the only place it is said.
		report.reset();
		const lines = [];
		report.failed({ win, say: t => { lines.push(t); return true; } }, 'failed-action', new Error('boom'));
		if (lines.join() !== 'That did not work: boom') throw new Error('surface: ' + lines.join());
		if (toasts.length !== 2) throw new Error('a failure said on the page also went up as a notice');

		// One that cannot -- a page that never loaded -- falls back to its window.
		report.failed({ win, say: () => false }, 'failed-page', new Error('graph page never published zgSetData'));
		if (toasts.length !== 3 || toasts[2].opts.window !== win) throw new Error('a failure nobody could see stayed unseen');

		// And nothing about telling can throw back into the catch it was called from.
		report.reset();
		Zotero.ProgressWindow = function () { throw new Error('no ProgressWindow'); };
		report.failed(win, 'failed-search', 'a string, not an Error');
		report.failed({ win, say: () => { throw new Error('page gone'); } }, 'failed-item', null);
	}
	finally {
		Zotero.logError = realLog;
		Zotero.ProgressWindow = realPW;
		report.reset();
	}
});

/**
 * Every catch in addon/lib and bootstrap.js that only logs, and why it only
 * logs.
 *
 * A catch that logs and says nothing is right for work nobody asked for at
 * that moment, and was wrong for #26, where it hid a menu entry that did
 * nothing. So each one left is listed here by file and enclosing function --
 * with how many that function has, and the reason they stay quiet; a new one
 * fails until it is either routed through report.failed() or listed here with
 * its own reason. An entry that no longer matches what is there fails too, so
 * the list cannot go stale.
 *
 * "Only logs" is a handler whose whole body is Zotero.logError() of what it
 * caught, give or take a `return` and comments, in any of the three places a
 * handler sits: `try {} catch (e) {}`, `.catch(handler)`, and
 * `.then(null, handler)`.
 */
const LOG_ONLY_CATCHES = [
	// Startup, shutdown and window lifecycle: nobody has clicked anything, and
	// a notice on every launch about a tab nobody asked for would be noise.
	{ file: 'bootstrap.js', fn: 'onMainWindowLoad', n: 1, reason: 'per-window setup as a window opens' },
	{ file: 'bootstrap.js', fn: 'onMainWindowUnload', n: 1, reason: 'per-window teardown as a window closes' },
	{ file: 'bootstrap.js', fn: 'shutdown', n: 1, reason: 'the plugin going away' },
	{ file: 'lib/main.js', fn: 'startup', n: 1, reason: 'Settings pane registration at startup' },
	{ file: 'lib/main.js', fn: 'shutdown', n: 1, reason: 'unregistering the menus as the plugin goes away' },
	{ file: 'lib/main.js', fn: 'restoreLate', n: 1, reason: 'tab restore at startup' },
	{ file: 'lib/prefsPane.js', fn: 'unregister', n: 1, reason: 'unregistering the Settings pane as the plugin goes away' },
	{ file: 'lib/graphTab.js', fn: 'restoreMissing', n: 1, reason: 'tab restore at startup, the same pass as restoreLate()' },
	{ file: 'lib/graphTab.js', fn: 'restorePass', n: 1, reason: 'reading session.json at startup' },
	{ file: 'lib/graphTab.js', fn: 'restore', n: 1, reason: 'core\'s session restore hook, at startup' },
	{ file: 'lib/graphTab.js', fn: 'dropEntry', n: 3, reason: 'teardown of a tab that has been closed: nobody is waiting on it' },
	{ file: 'lib/nodeMenu.js', fn: 'close', n: 1, reason: 'taking a menu down, which is going away either way' },
	// Work the user did not ask for at that moment, whose failure costs a
	// detail and not the thing asked for.
	{ file: 'lib/graphTab.js', fn: 'watchCollections', n: 3, reason: 'tab rename after a collection was renamed elsewhere, and the observer around it: a stale title is the whole cost' },
	{ file: 'lib/graphTab.js', fn: 'retitle', n: 2, reason: 'tab rename the build asked for: a stale count in the strip is the whole cost' },
	{ file: 'lib/graphTab.js', fn: 'watchChrome', n: 4, reason: 'following the colour scheme, the font size, the density and the API key pref; the builds a key resumes put their own failures on the status line' },
	{ file: 'lib/graphTab.js', fn: 'refocus', n: 1, reason: 'putting the keyboard focus back in the page: the tab works without it' },
	{ file: 'lib/graphTab.js', fn: 'saveTabData', n: 1, reason: 'persisting the tab\'s settings for the next session: the graph on screen is unaffected' },
	{ file: 'lib/graphTab.js', fn: 'setPref', n: 1, reason: 'remembering the add dialog\'s last tag for next time' },
	{ file: 'lib/graphTab.js', fn: 'emptyReason', n: 1, reason: 'a subcollection count for a hint: a hint not offered, not a failed build' },
	{ file: 'lib/graphTab.js', fn: 'scopeNames', n: 2, reason: 'collection names for a node: fewer names, not a failed build' },
	{ file: 'lib/graphTab.js', fn: 'heldByDoi', n: 1, reason: 'a library lookup that cannot be made answers "not held", and the add goes on and says how it went' },
	{ file: 'lib/graphTab.js', fn: 'addByDoi', n: 1, reason: 'the tag after an add: the paper is in the library either way, and the add reports itself on the status line' },
	{ file: 'lib/graphTab.js', fn: 'ask', n: 1, reason: 'a page function that threw: this is the call every failure is said through, so it cannot report through itself' },
	{ file: 'lib/searchPane.js', fn: 'refresh', n: 1, reason: 'the search re-run after a rebuild: the rebuild asked, and pressing Search again goes through report.failed()' },
	{ file: 'lib/addDialog.js', fn: 'open', n: 2, reason: 'watching for a tab switch to close the dialog: a dialog that cannot watch the tabs still works' },
	{ file: 'lib/metadataCache.js', fn: 'flush', n: 1, reason: 'a background cache write: the next build looks it up again' },
	{ file: 'lib/pdfLinkCache.js', fn: 'flush', n: 1, reason: 'a background cache write: the next build reads the PDFs again' },
	{ file: 'lib/zoteroAdapter.js', fn: 'collectionItems', n: 1, reason: 'subcollections that cannot be listed: the collection itself is still graphed' },
	{ file: 'lib/zoteroAdapter.js', fn: 'selectionItems', n: 1, reason: 'an item whose collections cannot be read is still graphed, without a colour' },
	{ file: 'lib/main.js', fn: 'graphableKeys', n: 1, reason: 'one row of a selection that cannot be read is left out of the menu, not a menu that throws while it is built' },
	{ file: 'lib/tabContext.js', fn: 'holds', n: 1, reason: 'answering core\'s "select this": a graph that cannot be asked hands the request back to core, which answers it' },
	{ file: 'lib/tabContext.js', fn: 'graphRow', n: 1, reason: 'the row core\'s menus read: core\'s own answer stands in, poorer and not wrong' },
	// Parts of core's UI that a Zotero might build differently, each of which
	// has a fallback that still works.
	{ file: 'lib/itemPane.js', fn: 'setBatchCollapsible', n: 1, reason: 'pinning the info section open while batch editing: the pane works without it' },
	{ file: 'lib/itemPane.js', fn: 'ensureMessage', n: 1, reason: 'core\'s message pane: a pane that cannot show a count still shows papers' },
	{ file: 'lib/itemPane.js', fn: 'ensureBatchPrompt', n: 1, reason: 'the batch-edit offer: its caller falls back to the plain count' },
	{ file: 'lib/itemPane.js', fn: 'ensureNote', n: 1, reason: 'the note editor: a pane that cannot show notes still shows papers' },
	{ file: 'lib/itemPane.js', fn: 'showFailure', n: 1, reason: 'the line that says a draw failed: answering false sends report.failed() on to the notice' },
	{ file: 'lib/splitPane.js', fn: 'changed', n: 1, reason: 'telling a listener the panel moved: the panel did move' },
	{ file: 'lib/splitPane.js', fn: 'collapsed', n: 1, reason: 'asking core whether the pane is collapsed: answered "no", which shows it' },
	{ file: 'lib/splitPane.js', fn: 'saveWidth', n: 1, reason: 'remembering the panel width for next time' },
];

/**
 * Where a handler only logs: the index of each one in `src`.
 *
 * Read by bracket-matching rather than by one regex, because the forms are
 * many and the bodies nest. Strings and comments are not parsed -- good
 * enough for this code base, and the self-check below says when it is not.
 */
function quietCatches(src) {
	const sites = [];
	const close = (from, open, shut) => {
		let depth = 1;
		let i = from;
		for (; i < src.length && depth; i++) {
			if (src[i] === open) depth++;
			else if (src[i] === shut) depth--;
		}
		return i - 1;
	};
	const onlyLogs = (body, v) => {
		const stmts = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
			.split(';').map(s => s.trim()).filter(Boolean);
		const logs = s => new RegExp('^Zotero\\.logError\\(\\s*' + v + '\\s*\\)$').test(s);
		return stmts.some(logs) && stmts.every(s => logs(s) || /^return\b/.test(s));
	};
	const handlerOnlyLogs = (h) => {
		h = h.trim();
		if (/^Zotero\.logError(?:\.bind\([\s\S]*\))?$/.test(h)) return true;
		let m = h.match(/^(?:async\s*)?\(?\s*(\w+)\s*\)?\s*=>\s*([\s\S]*)$/)
			|| h.match(/^(?:async\s+)?function\s*\w*\s*\(\s*(\w+)\s*\)\s*([\s\S]*)$/);
		if (!m) return false;
		let body = m[2].trim();
		if (body.startsWith('{') && body.endsWith('}')) return onlyLogs(body.slice(1, -1), m[1]);
		return onlyLogs(body, m[1]);
	};
	// Splits a call's arguments at its top-level commas.
	const args = (text) => {
		const out = [];
		let depth = 0;
		let start = 0;
		for (let i = 0; i < text.length; i++) {
			const c = text[i];
			if ('([{'.includes(c)) depth++;
			else if (')]}'.includes(c)) depth--;
			else if (c === ',' && depth === 0) {
				out.push(text.slice(start, i));
				start = i + 1;
			}
		}
		out.push(text.slice(start));
		return out;
	};

	for (const m of src.matchAll(/\bcatch\s*\(\s*(\w+)\s*\)\s*\{/g)) {
		const from = m.index + m[0].length;
		if (onlyLogs(src.slice(from, close(from, '{', '}')), m[1])) sites.push(m.index);
	}
	for (const m of src.matchAll(/\.(catch|then)\(/g)) {
		const from = m.index + m[0].length;
		const a = args(src.slice(from, close(from, '(', ')')));
		if (m[1] === 'catch' && a.length === 1 && handlerOnlyLogs(a[0])) sites.push(m.index);
		if (m[1] === 'then' && a.length === 2 && /^\s*(?:null|undefined)\s*$/.test(a[0]) && handlerOnlyLogs(a[1])) sites.push(m.index);
	}
	return sites.sort((x, y) => x - y);
}

/** The function or method a line is in: the nearest declaration above it at
 *  the top level or one tab in (an object literal's methods, as main.js has). */
function enclosingFunction(lines, at) {
	const decl = /^\t?(?:async\s+)?(?:function\s*\*?\s*)?(\w+)\s*\([^)]*\)\s*\{\s*$/;
	for (let i = at; i >= 0; i--) {
		const m = lines[i].match(decl);
		if (m && !['if', 'for', 'while', 'switch', 'catch', 'with'].includes(m[1])) return m[1];
	}
	return null;
}

check('every catch in addon/lib that only logs is one the list says may stay quiet', () => {
	// The scanner first, against the forms it is meant to see: a guard that
	// has gone blind passes everything.
	const quiet = [
		'p.catch(e => Zotero.logError(e));',
		'p.catch((err) => Zotero.logError(err));',
		'p.catch(e => { Zotero.logError(e); });',
		'p.catch(e => {\n\t// why\n\tZotero.logError(e);\n\treturn null;\n});',
		'p.catch(function (e) { Zotero.logError(e); });',
		'p.catch(Zotero.logError);',
		'p.catch(Zotero.logError.bind(Zotero));',
		'p\n\t\t.catch(e =>\n\t\t\tZotero.logError(e));',
		'p.then(null, e => Zotero.logError(e));',
		'p.then(undefined, (e) => { Zotero.logError(e); });',
		'try {\n\tgo();\n}\ncatch (e) {\n\tZotero.logError(e);\n}',
		'try { go(); } catch (e) { /* why */ Zotero.logError(e); return false; }',
	];
	for (const f of quiet) {
		if (quietCatches(f).length !== 1) throw new Error('the scanner misses ' + JSON.stringify(f));
	}
	const loud = [
		"p.catch(e => report.failed(win, 'failed-open', e));",
		'p.catch(e => { Zotero.logError(e); status(String(e)); });',
		'p.then(ok, e => Zotero.logError(e));',
		'try { go(); } catch (e) { /* going away anyway */ }',
		"try { go(); } catch (e) { report.failed(win, 'failed-open', e); }",
	];
	for (const f of loud) {
		if (quietCatches(f).length) throw new Error('the scanner sees a catch that does more than log: ' + JSON.stringify(f));
	}

	const files = fs.readdirSync(path.join(addonDir, 'lib')).filter(f => f.endsWith('.js')).sort()
		.map(f => 'lib/' + f).concat(['bootstrap.js']);
	const found = [];
	for (const file of files) {
		const src = fs.readFileSync(path.join(addonDir, file), 'utf8');
		const lines = src.split('\n');
		for (const at of quietCatches(src)) {
			const line = src.slice(0, at).split('\n').length - 1;
			found.push({ file, fn: enclosingFunction(lines, line), line: line + 1 });
		}
	}
	const problems = [];
	for (const site of found) {
		if (!LOG_ONLY_CATCHES.some(a => a.file === site.file && a.fn === site.fn)) {
			problems.push(`${site.file}:${site.line} in ${site.fn}() only logs -- route it through report.failed(), or list it with its reason`);
		}
	}
	for (const allowed of LOG_ONLY_CATCHES) {
		const n = found.filter(s => s.file === allowed.file && s.fn === allowed.fn).length;
		if (n !== allowed.n) problems.push(`${allowed.file} ${allowed.fn}(): listed with ${allowed.n}, found ${n}`);
		if (!allowed.reason) problems.push(`${allowed.file} ${allowed.fn}(): no reason given`);
	}
	if (problems.length) throw new Error(problems.length + ' problem(s): ' + problems.join('\n\t'));
});

const t1 = check('a graph tab is still in the strip when Zotero.Session reads it', async () => {
	await restoreReady;
	const graphTab = require_('./lib/graphTab.js');
	const main = require_('./lib/main.js');
	const { win } = fakeMainWindow();
	stubCollections();
	Zotero.Prefs = { get: () => null, set: () => {} };

	await graphTab.open(win, COLLECTION, CFG);
	if (!win.Zotero_Tabs._tabs.some(t => t.type === 'graph')) throw new Error('no graph tab was added');

	// Quitting Zotero. Session.save() reads the strip synchronously from the
	// quit-application-granted observer; the window unload runs around the same
	// point and used to close the tabs, so they could never be serialised.
	main.onMainWindowUnload(win);
	await main.shutdown(2);

	const saved = win.Zotero_Tabs.getState().find(t => t.type === 'graph');
	if (!saved) throw new Error('the graph tab never reached session.json');
	if (saved.data.collectionKey !== 'ABCD1234') throw new Error('no collection to restore from');
	if (win.Zotero_Tabs.closed.length) throw new Error('shutdown closed the tab: ' + win.Zotero_Tabs.closed);
});

const t2 = check('the plugin going away takes its tabs out of the session with it', async () => {
	await t1;
	const graphTab = require_('./lib/graphTab.js');
	const main = require_('./lib/main.js');
	const { win } = fakeMainWindow();
	stubCollections();
	Zotero.Prefs = { get: () => null, set: () => {} };
	Zotero.getMainWindows = () => [win];

	await graphTab.open(win, COLLECTION, CFG);
	// Anything but APP_SHUTDOWN: resource://zotero-citation-graph/ stops resolving under
	// a live page, and a 'graph' entry left in session.json meets a Zotero with
	// no restoreState.graph hook -- the tabs.js:611 destructure that aborts
	// restore for every tab after it.
	await main.shutdown(7);
	if (win.Zotero_Tabs.getState().some(t => /^graph/.test(t.type))) {
		throw new Error('a graph tab survived the plugin being removed');
	}
});

// Issue #34: disabling the plugin logged "MenuAPI: Can't remove unknown option"
// for both menus, and "Missing resource in locale ..." for its .ftl.
checkAlone('disabling the plugin takes out its menus, by the keys MenuManager gave, and its .ftl link', async () => {
	const main = require_('./lib/main.js');
	const { win } = fakeMainWindow();
	// What makes shutdown() count it as a main window to tear down.
	win.ZoteroPane = {};
	stubCollections();
	Zotero.Prefs = { get: () => null, set: () => {} };
	Zotero.getMainWindows = () => [win];
	const link ='link[rel="localization"][href="zotero-citation-graph.ftl"]';

	main.registerMenu();
	main.registerItemMenu();
	main.onMainWindowLoad(win);
	if (MENU_KEYS.size !== 2) throw new Error('expected 2 menus registered, got ' + [...MENU_KEYS]);
	if (!win.document.querySelector(link)) throw new Error('onMainWindowLoad added no .ftl link');
	const unknownBefore = MENU_UNKNOWN.length;

	await main.shutdown(4); // ADDON_DISABLE
	if (MENU_KEYS.size) throw new Error('menus left registered: ' + [...MENU_KEYS]);
	const unknown = MENU_UNKNOWN.slice(unknownBefore);
	if (unknown.length) throw new Error('asked to drop menus it never registered: ' + unknown);
	if (win.document.querySelector(link)) throw new Error('the .ftl link outlived the plugin');
});

const t3 = check('a restored graph tab comes back unloaded, in place, and builds on select', async () => {
	await t2;
	const main = require_('./lib/main.js');
	const { win } = fakeMainWindow();
	stubCollections();
	Zotero.Prefs = { get: () => null, set: () => {} };

	// Exactly what session.json holds, in the order tabs.js hands it over.
	const session = [
		{ type: 'library', title: 'My Library', data: { icon: 'collection' } },
		{ type: 'graph', title: 'Reading list — Citation Graph', selected: true,
			data: { collectionKey: 'ABCD1234', libraryID: 1, icon: 'zotero-citation-graph',
				options: { recursive: true, includeExternal: true, enrich: false } } },
	];

	main.onMainWindowLoad(win);
	const hooks = win.Zotero_Tabs.tabHooks;
	if (!hooks.restoreState || !hooks.restoreState.graph) throw new Error('no restoreState hook');
	if (!hooks.load || !hooks.load.graph) throw new Error('no load hook');

	await win.Zotero_Tabs.restoreState(session);

	const back = win.Zotero_Tabs._tabs.filter(t => /^graph/.test(t.type));
	if (back.length !== 1) throw new Error('restored ' + back.length + ' graph tabs');
	if (win.Zotero_Tabs._tabs.indexOf(back[0]) !== 1) throw new Error('restored out of place');
	// Selected in the session, so add() ran select() inline and the load hook
	// promoted it off 'unloaded'.
	await win.Zotero_Tabs.loading;
	if (back[0].type !== 'graph') throw new Error('a selected tab was left at ' + back[0].type);
	// Named from the live collection, not from the saved title.
	if (back[0].title !== 'Reading list — Citation Graph') throw new Error('title: ' + back[0].title);
	// And it is a real tab, with the page mounted into its container.
	const container = win.Zotero_Tabs.getTabContent(back[0].id);
	if (!container.children.some(c => c.className === 'zg-split')) {
		throw new Error('the load hook did not mount the graph');
	}
});

const t4 = check('a restore that ran before the plugin loaded is picked up at window load', async () => {
	await t3;
	const main = require_('./lib/main.js');
	const graphTab = require_('./lib/graphTab.js');
	const { win } = fakeMainWindow();
	stubCollections();
	Zotero.Prefs = { get: () => null, set: () => {} };

	// Zotero.Session's own objects, and the very ones restoreState() is handed:
	// that shared identity is what lets the hook and the late pass agree about
	// which entries are already spoken for.
	const entries = [
		{ type: 'library', title: 'My Library', data: {} },
		{ type: 'reader', title: 'A paper', data: { itemID: 5 } },
		{ type: 'graph', title: 'Reading list — Citation Graph',
			data: { collectionKey: 'ABCD1234', libraryID: 1, icon: 'zotero-citation-graph' } },
	];
	Zotero.Session = { state: { windows: [{ type: 'pane', tabs: entries }] } };
	win.Zotero_Tabs.tabHooks.restoreState.reader = async () => ({ itemID: null });

	// What the lifecycle log actually recorded: Zotero restores before the
	// plugin is loaded, so there is no graph hook, tabs.js:611 destructures the
	// default hook's undefined, and zoteroPane.js catches it around the loop.
	let threw = false;
	try {
		await win.Zotero_Tabs.restoreState(entries);
	}
	catch (e) {
		threw = true;
	}
	if (!threw) throw new Error('a missing hook is supposed to throw -- that is the bug');
	if (win.Zotero_Tabs._tabs.some(t => /^graph/.test(t.type))) {
		throw new Error('a graph tab appeared with no hook registered');
	}

	// Then the plugin loads. Only onMainWindowLoad is called -- waiting on the
	// pass IT started, rather than starting one here, is what makes this a check
	// of the wiring and not just of restoreMissing().
	main.onMainWindowLoad(win);
	await graphTab.restoreSettled();

	const back = win.Zotero_Tabs._tabs.filter(t => /^graph/.test(t.type));
	if (back.length !== 1) throw new Error('restored ' + back.length + ' graph tabs');
	if (back[0].data.collectionKey !== 'ABCD1234') throw new Error('restored the wrong collection');

	// And the hook firing late for an entry already claimed must not add a second.
	win.Zotero_Tabs.tabHooks.restoreState.graph = (tab, i) => graphTab.restore(win, tab, i);
	await win.Zotero_Tabs.restoreState(entries);
	if (win.Zotero_Tabs._tabs.filter(t => /^graph/.test(t.type)).length !== 1) {
		throw new Error('the two restore paths each added a tab');
	}
});

const t5 = check('a tab whose collection is gone drops without costing the tabs after it', async () => {
	await t4;
	const main = require_('./lib/main.js');
	const { win } = fakeMainWindow();
	// No collection answers to that key any more.
	stubCollections(null);
	Zotero.Prefs = { get: () => null, set: () => {} };

	main.onMainWindowLoad(win);
	let after = 0;
	win.Zotero_Tabs.tabHooks.restoreState.reader = async () => { after++; return { itemID: null }; };

	await win.Zotero_Tabs.restoreState([
		{ type: 'library', title: 'My Library', data: {} },
		{ type: 'graph', title: 'Graph: Gone', data: { collectionKey: 'DEAD0000', libraryID: 1 } },
		// A libraryID of 0 makes getIDFromLibraryAndKey throw rather than miss.
		{ type: 'graph', title: 'Graph: Broken', data: { collectionKey: 'ABCD1234', libraryID: 0 } },
		{ type: 'reader', title: 'A paper', data: { itemID: 5 } },
	]);

	if (win.Zotero_Tabs._tabs.some(t => /^graph/.test(t.type))) {
		throw new Error('a tab was restored for a collection that is gone');
	}
	// The whole point of not throwing: restoreState has no per-tab catch.
	if (after !== 1) throw new Error('the tab after the dropped ones never restored');
});

/**
 * A selection graph across a restart, which is a different bargain from a
 * collection's.
 *
 * A collection tab is unrestorable the moment its collection is gone: the tab
 * IS the graph of it. A selection names its own papers, so what kills it is
 * running out of THEM -- and an anchor collection that has since been deleted
 * costs it only the conveniences the anchor bought. In between is the case that
 * matters most: some of the papers are gone, and the tab comes back one paper
 * smaller rather than not at all.
 *
 * The dead key is dropped from the scope on the way in, so nothing goes on
 * asking for it at every rebuild, and saveTabData() writes the shortened list
 * back the first time anything else changes.
 */
const t6 = check('a selection tab restores its surviving papers, and dies only with the last', async () => {
	await t5;
	const main = require_('./lib/main.js');
	const graphTab = require_('./lib/graphTab.js');
	const { win } = fakeMainWindow();
	stubCollections();
	Zotero.Prefs = { get: () => null, set: () => {} };
	// AAAAAAAA and BBBBBBBB are still in the library; CCCCCCCC was deleted while
	// the tab was closed. getIDFromLibraryAndKey throws on a falsy library id
	// rather than missing, which is core's own behaviour and the reason every
	// call to it here is guarded.
	const live = { AAAAAAAA: 1, BBBBBBBB: 2 };
	Zotero.Items = {
		getIDFromLibraryAndKey: (libraryID, key) => {
			if (!libraryID) throw new Error('Library ID not provided');
			return libraryID === 1 && live[key] ? live[key] : false;
		},
	};

	main.onMainWindowLoad(win);
	let after = 0;
	win.Zotero_Tabs.tabHooks.restoreState.reader = async () => { after++; return { itemID: null }; };

	await win.Zotero_Tabs.restoreState([
		{ type: 'library', title: 'My Library', data: { icon: 'collection' } },
		{ type: 'graph', title: '2 items — Citation Graph', selected: true,
			data: { libraryID: 1, collectionKey: 'ABCD1234',
				itemKeys: ['AAAAAAAA', 'CCCCCCCC', 'BBBBBBBB'],
				icon: 'zotero-citation-graph',
				options: { recursive: false, includeExternal: true, enrich: false } } },
		// Every paper gone: nothing left to draw, and no collection to fall back
		// on -- a selection graph is not a graph of its anchor.
		{ type: 'graph', title: 'gone', data: { libraryID: 1, collectionKey: 'ABCD1234',
			itemKeys: ['CCCCCCCC'], icon: 'zotero-citation-graph' } },
		{ type: 'reader', title: 'A paper', data: { itemID: 5 } },
	]);

	const back = win.Zotero_Tabs._tabs.filter(t => /^graph/.test(t.type));
	if (back.length !== 1) throw new Error('restored ' + back.length + ' graph tabs');
	if (after !== 1) throw new Error('the tab after the dropped one never restored');

	await win.Zotero_Tabs.loading;
	// Two survivors, and the dead key is not among them. The title is the proof:
	// it is recomputed from the scope rather than read back off the session, and
	// the scope is what a rebuild will ask about -- so a title of three would
	// mean the tab was still carrying a paper that no longer exists.
	// Anchored, so the collection leads and the count follows it -- the tab
	// strip truncates from the right, and which shelf this is is the half worth
	// keeping.
	if (back[0].title !== 'Reading list · 2 items — Citation Graph') {
		throw new Error('title: ' + back[0].title);
	}
	// The anchor survives with it, which is what keeps "which collection is
	// open" answerable for a selection made inside one.
	if (graphTab.selectedCollection(back[0].id) !== COLLECTION) {
		throw new Error('the selection lost the collection it was made in');
	}
	if (graphTab.selectedLibraryID(back[0].id) !== 1) throw new Error('lost its library');
});

/**
 * Zotero loads the user's own library at startup and the others in their own
 * time. Until a library's items are in memory Zotero.Items.get() throws for
 * one of them -- it knows the id and has not loaded the object -- and
 * Collection.getChildItems() is that call. A graph tab restored from the last
 * session builds the moment it is selected, which for a group library is
 * routinely first: the listing threw, nothing caught it, and the tab sat at
 * "Loading collection…" until it was closed.
 */
checkAlone('a graph of a library whose items are not loaded yet waits for them', async () => {
	await l10nReady;
	const paper = fakeZoteroItem({ key: 'AAAAAAAA', id: 1, getAttachments: () => [], getCollections: () => [7] });
	stubLibrary({ 1: paper });
	stubCollections();
	let loaded = false;
	const waited = [];
	Zotero.Libraries = {
		get: id => ({
			libraryID: id,
			// Core's own: back at once when loaded, and loading otherwise.
			waitForDataLoad: async (type) => {
				waited.push(id + ':' + type);
				loaded = true;
			},
		}),
	};
	const collection = liveCollection([paper], {
		getChildItems: () => {
			if (!loaded) {
				const e = new Error('Item 1 not yet loaded');
				e.name = 'UnloadedDataException';
				throw e;
			}
			return [paper];
		},
	});

	const tab = await fakeLiveTab({ collection });
	const payload = await tab.built();
	if (waited.join() !== '1:item') throw new Error('waited for ' + (waited.join() || 'nothing'));
	if (payload.meta.failed) throw new Error('the build failed: ' + payload.meta.failed);
	if (payload.items.length !== 1 || payload.items[0].key !== 'AAAAAAAA') {
		throw new Error('the paper is not on the graph: ' + JSON.stringify(payload.items));
	}
});

/**
 * A page action that throws in chrome is said on that tab's status line, in
 * its error state -- not in a notice over the window, which is for failures
 * with no page to say them on, and not only in the error console, which is
 * where #26 went.
 */
checkAlone('a page action that fails says so on its tab\'s status line', async () => {
	await l10nReady;
	const paper = fakeZoteroItem({ key: 'AAAAAAAA', id: 1, getAttachments: () => [], getCollections: () => [7] });
	stubLibrary({ 1: paper });
	stubCollections();
	Zotero.Libraries = { get: () => ({ editable: true }) };
	const tab = await fakeLiveTab({ collection: liveCollection([paper]) });
	await tab.built();

	const realSearch = Zotero.Search;
	const realPW = Zotero.ProgressWindow;
	let notices = 0;
	Zotero.ProgressWindow = function () { notices++; throw new Error('no notice expected'); };
	Zotero.Search = function () { throw new Error('search index is gone'); };
	try {
		tab.emit({ type: 'quick-search', text: 'graphene', seq: 1 });
		const said = await until('the failure on the status line', () => tab.sent('zgSetError').pop());
		if (said !== 'That did not work: search index is gone') throw new Error('said ' + JSON.stringify(said));
		if (notices) throw new Error('a failure with a page to say it on also went up as a notice');
	}
	finally {
		Zotero.Search = realSearch;
		Zotero.ProgressWindow = realPW;
	}
});

/**
 * While a build's bar stands in for the status line, the line is hidden and a
 * failure written to it is a failure nobody sees -- until the build's own next
 * status writes over it. The page says so (zgSetError answers false), and the
 * failure goes up as a notice over the window instead.
 */
checkAlone('a page action that fails while a build is showing progress goes up as a notice', async () => {
	await l10nReady;
	const paper = fakeZoteroItem({ key: 'AAAAAAAA', id: 1, getAttachments: () => [], getCollections: () => [7] });
	stubLibrary({ 1: paper });
	stubCollections();
	Zotero.Libraries = { get: () => ({ editable: true }) };
	const tab = await fakeLiveTab({ collection: liveCollection([paper]), answers: { zgSetError: false } });
	await tab.built();

	const report = require_('./lib/report.js');
	const realSearch = Zotero.Search;
	const realPW = Zotero.ProgressWindow;
	const toasts = [];
	Zotero.ProgressWindow = function (opts) {
		const toast = { opts, lines: [] };
		toasts.push(toast);
		this.changeHeadline = () => {};
		this.addDescription = (text) => { toast.lines.push(text); };
		this.show = () => {};
		this.startCloseTimer = () => {};
	};
	Zotero.Search = function () { throw new Error('search index is gone'); };
	// A window ProgressWindow can open over, which the fake one is not.
	tab.win.openDialog = () => {};
	report.reset();
	try {
		tab.emit({ type: 'quick-search', text: 'graphene', seq: 1 });
		await until('the failure as a notice', () => toasts.length);
		if (toasts[0].opts.window !== tab.win) throw new Error('the notice was not over the tab\'s window');
		if (toasts[0].lines.join() !== 'That did not work: search index is gone') throw new Error('said ' + toasts[0].lines.join());
		if (!tab.sent('zgSetError').length) throw new Error('the page was not asked first');
	}
	finally {
		Zotero.Search = realSearch;
		Zotero.ProgressWindow = realPW;
		report.reset();
	}
});

/**
 * The page's half: zgSetError says whether the line can be seen, and a failure
 * comes off the line at the user's next action -- a red "That did not work"
 * left beside an action that then worked says the wrong thing about it. What
 * the page tells chrome on its own (settings saved, the pick restated on a
 * slider tick) is not an action, and leaves it up.
 */
check('a failure on the status line says whether it is seen, and goes at the next action', () => {
	const classes = new Set();
	const elStatus = {
		hidden: false,
		textContent: '',
		classList: {
			toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); },
			remove: (c) => { classes.delete(c); },
		},
	};
	const sent = [];
	const page = liftPage({
		functions: ['sayFailure', 'statusLine', 'endFailure', 'emit'],
		consts: ['PASSIVE_MESSAGES'],
		globals: {
			elStatus, hint: '', failure: null,
			window: { dispatchEvent: e => sent.push(JSON.parse(e.detail).type) },
			CustomEvent: class { constructor(type, init) { this.detail = init.detail; } },
		},
	});
	if (page.sayFailure('That did not work: boom') !== true) throw new Error('a visible line said it was not seen');
	if (!classes.has('failed') || elStatus.textContent !== 'That did not work: boom') throw new Error('not in its error state');

	page.emit({ type: 'view' });
	page.emit({ type: 'item-pane-show' });
	if (!classes.has('failed') || !elStatus.textContent) throw new Error('the page\'s own reports took the failure down');

	page.emit({ type: 'rebuild' });
	if (classes.has('failed') || elStatus.textContent) throw new Error('the next action left the failure up: ' + elStatus.textContent);
	if (sent.join() !== 'view,item-pane-show,rebuild') throw new Error('the messages themselves: ' + sent.join());

	// Behind a build's bar the line is hidden: said, and answered false.
	elStatus.hidden = true;
	if (page.sayFailure('That did not work: boom') !== false) throw new Error('a hidden line claimed to be seen');

	// And the hint, if one is waiting, is what an emptied line goes back to.
	elStatus.hidden = false;
	page.hint = 'Click a node to isolate it';
	page.sayFailure('That did not work: boom');
	page.emit({ type: 'export' });
	if (elStatus.textContent !== page.hint) throw new Error('an emptied line showed ' + JSON.stringify(elStatus.textContent));
});

checkAlone('a build that throws says why, and leaves the page a finished graph', async () => {
	await l10nReady;
	const paper = fakeZoteroItem({ key: 'AAAAAAAA', id: 1, getAttachments: () => [], getCollections: () => [7] });
	stubLibrary({ 1: paper });
	stubCollections();
	Zotero.Libraries = { get: () => ({ editable: true }) };
	let broken = true;
	const collection = liveCollection([paper], {
		getChildItems: () => {
			if (broken) throw new Error('disk on fire');
			return [paper];
		},
	});

	const tab = await fakeLiveTab({ collection });
	// runBuild() had a finally and no catch: the rejection was logged two frames
	// up, the status line stayed on the phase that threw, and the page went on
	// waiting for a payload that was never coming.
	const payload = await tab.built();
	if (payload.meta.failed !== 'disk on fire') throw new Error('meta: ' + JSON.stringify(payload.meta));
	if (payload.items.length || payload.edges.length) throw new Error('a failed first build drew something');
	// In the line's error state, as every failure the user started is (#32).
	const said = tab.sent('zgSetError').pop();
	if (!/disk on fire/.test(said) || !/^Could not build/.test(said)) throw new Error('the status line said: ' + said);

	// And the tab is let go of: the next build is an ordinary one.
	broken = false;
	const from = tab.calls.length;
	tab.emit({ type: 'rebuild', options: {} });
	const again = await tab.built(from);
	if (again.meta.failed || again.items.length !== 1) throw new Error('the rebuild after a failure: ' + JSON.stringify(again.meta));
	if (tab.calls.slice(from).filter(c => c.fn === 'zgSetStatus').pop().value !== '') {
		throw new Error('the failure was still on the status line after a good build');
	}
});

/**
 * The last finished build is not the tab's any more once another has started.
 * adoptAdded() folds a new paper into `entry.built`, and that was still the
 * build being replaced: the paper was written into a graph on its way out, and
 * the build replacing it -- which had listed the collection before the add --
 * put the ghost straight back.
 */
checkAlone('a paper added while a rebuild runs is listed by a build, not folded into the old one', async () => {
	await l10nReady;
	const addDialog = require_('./lib/addDialog.js');
	const citing = fakeZoteroItem({ key: 'AAAAAAAA', id: 1, getAttachments: () => [], getCollections: () => [7] });
	const added = fakeZoteroItem({
		key: 'BBBBBBBB', id: 2, getAttachments: () => [], getCollections: () => [7],
		getDisplayTitle: () => 'The work they all cite',
	});
	stubLibrary({ 1: citing, 2: added });
	stubCollections();
	Zotero.Libraries = { get: () => MY_LIBRARY };
	const papers = [citing];
	let gate = null;
	const collection = liveCollection(papers, {
		// The first thing a listing awaits, and so where a rebuild can be held.
		loadDataType: () => gate,
	});
	const tab = await fakeLiveTab({ collection });
	await tab.built();

	let release;
	gate = new Promise((r) => {
		release = r;
	});
	const from = tab.calls.length;
	tab.emit({ type: 'rebuild', options: {} });
	await until('the rebuild reaching its listing', () => tab.calls.slice(from)
		.some(c => c.fn === 'zgSetStatus' && /^Loading/.test(c.value)));

	// Now the add, start to finish, while that rebuild is held at its listing.
	Zotero.Search = class {
		addCondition() {}

		async search() {
			return [];
		}
	};
	Zotero.Translate = {
		Search: class {
			setIdentifier() {}

			async getTranslators() {
				return [{}];
			}

			setTranslator() {}

			async translate() {
				// In the library, and in the collection the graph is of.
				papers.push(added);
				return [added];
			}
		},
	};
	Zotero.Utilities = {
		Internal: {
			createMenuForTarget: collectionMenuStub(tab.element, [
				{ target: MY_LIBRARY }, { target: READING_LIST },
			]),
		},
	};
	tab.emit({ type: 'add-item', doi: '10.5555/outside', title: 'The work they all cite' });
	const panel = await until('the add dialog', () => tab.made.find(el => el.id === addDialog.PANEL_ID && !el.removed));
	tab.made.find(el => el.localName === 'button' && el.textContent === 'Add'
		&& el.parent && el.parent.parent && el.parent.parent.parent === panel).fire('click');
	await until('the add reporting', () => tab.calls.slice(from)
		.some(c => c.fn === 'zgSetStatus' && /^Added /.test(c.value)));

	const folded = tab.calls.slice(from).find(c => c.fn === 'zgSetData' && c.value.meta.adopted);
	if (folded) throw new Error('the paper was folded into the build that was being replaced');
	release();
	const payload = await tab.built(from);
	if (!payload.items.some(i => i.key === 'BBBBBBBB')) {
		throw new Error('the build that followed does not list the added paper: '
			+ payload.items.map(i => i.key).join());
	}
});

checkAlone('a graph tab says which items it holds, a paper\'s note among them', async () => {
	await l10nReady;
	const graphTab = require_('./lib/graphTab.js');
	const paper = fakeZoteroItem({ key: 'AAAAAAAA', id: 1, getAttachments: () => [], getCollections: () => [7] });
	stubLibrary({ 1: paper });
	stubCollections();
	Zotero.Libraries = { get: () => ({ editable: true }) };
	const tab = await fakeLiveTab({ collection: liveCollection([paper]) });
	// Nothing is held before the first payload says what is on the graph.
	await tab.built();

	const library = { 1: paper, 2: { id: 2, parentItemID: 1 }, 3: { id: 3 } };
	Zotero.Items.get = id => library[id] || false;
	if (!graphTab.holdsItems(tab.tabID, [1])) throw new Error('a node is not held');
	// What Add Note ends in: core selecting the note it has just written.
	if (!graphTab.holdsItems(tab.tabID, [2])) throw new Error('a note on a node is not the graph\'s');
	if (graphTab.holdsItems(tab.tabID, [3])) throw new Error('a paper that is not on the graph is held');
	if (graphTab.holdsItems(tab.tabID, [1, 3])) throw new Error('one stranger in a set went unnoticed');
	if (graphTab.holdsItems(tab.tabID, [404])) throw new Error('an item that does not exist is held');
	if (graphTab.holdsItems(tab.tabID, [])) throw new Error('nothing at all is held');
	if (graphTab.holdsItems('tab-nothing', [1])) throw new Error('a tab with no graph holds a paper');
});

/* --- what a build says while it runs --------------------------------------
 *
 * The status line has always said how far a build is, in words. The page now
 * draws a bar from the same news, and offers to stop: chrome's half of that is
 * a second message beside every status line, a 'stop-build' it answers, and
 * the item type under the name Zotero shows for it.
 */

check('a paper carries its type under the name Zotero shows for it', () => {
	const { itemRecord } = require_('./lib/zoteroAdapter.js');
	// Given back at the end: other checks are waiting at awaits with their own.
	const found = Zotero.ItemTypes;
	try {
		Zotero.ItemTypes = {
			getName: () => 'conferencePaper',
			getLocalizedString: id => (id === 1 ? 'Konferenzbeitrag' : ''),
		};
		const rec = itemRecord(fakeZoteroItem());
		// The name is what the type filter is keyed on and what a saved view
		// holds; the label is for reading, and changes with Zotero's language.
		if (rec.itemType !== 'conferencePaper') throw new Error('itemType: ' + rec.itemType);
		if (rec.itemTypeName !== 'Konferenzbeitrag') throw new Error('itemTypeName: ' + rec.itemTypeName);
		// A type core will not label -- a custom one with nothing registered
		// throws -- is no label, which the page reads as "show the name".
		Zotero.ItemTypes = {
			getName: () => 'conferencePaper',
			getLocalizedString: () => {
				throw new Error('Label not available for custom field 10001');
			},
		};
		if (itemRecord(fakeZoteroItem()).itemTypeName !== null) throw new Error('an unlabelled type was given a label');
		Zotero.ItemTypes = { getName: () => 'conferencePaper' };
		if (itemRecord(fakeZoteroItem()).itemTypeName !== null) throw new Error('a Zotero with no labels threw');
	}
	finally {
		Zotero.ItemTypes = found;
	}
});

checkAlone('a build reports each phase as a place on a bar, beside the status line', async () => {
	await l10nReady;
	const papers = [
		fakeZoteroItem({ key: 'AAAAAAAA', id: 1, getAttachments: () => [], getCollections: () => [7] }),
		fakeZoteroItem({
			key: 'BBBBBBBB', id: 2, getAttachments: () => [], getCollections: () => [7],
			getField: name => ({ title: 'Another paper entirely', DOI: '10.5555/another' }[name] || ''),
		}),
	];
	stubLibrary({ 1: papers[0], 2: papers[1] });
	stubCollections();
	Zotero.Libraries = { get: () => ({ editable: true }) };
	const tab = await fakeLiveTab({ collection: liveCollection(papers) });
	const payload = await tab.built();
	await until('the bar coming down', () => tab.sent('zgSetProgress').pop() === null);
	if (payload.items[0].itemTypeName !== 'Journal Article') {
		throw new Error('the payload does not name the type: ' + JSON.stringify(payload.items[0].itemTypeName));
	}

	// Three phases with nothing switched on. Each opens with nothing counted,
	// and the text phase counts across its three strategies as ONE run: each of
	// them reports the same two papers from nothing, and a bar drawn from that
	// would fill three times.
	// Every report names all three, the first one included: the page sizes
	// its card for the longest label before the phase that has it arrives.
	const labels = ['Loading collection…', 'Reading indexed text…', 'Scanning PDFs…'];
	const want = [
		{ text: 'Loading collection…', done: null, total: null, step: 1, steps: 3, labels },
		{ text: 'Reading indexed text…', done: null, total: null, step: 2, steps: 3, labels },
		{ text: 'Reading indexed text…', done: 1, total: 6, step: 2, steps: 3, labels },
		{ text: 'Scanning PDFs…', done: null, total: null, step: 3, steps: 3, labels },
		{ text: 'Scanning PDFs…', done: 1, total: 2, step: 3, steps: 3, labels },
		null,
	];
	const got = tab.sent('zgSetProgress');
	if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error('progress: ' + JSON.stringify(got));
	// And the status line says what it always said, in the order it said it.
	const said = tab.sent('zgSetStatus');
	const lines = ['Loading collection…', 'Reading indexed text…', 'Reading indexed text… 1/2 (text-doi)',
		'Scanning PDFs…', 'Scanning PDFs for DOI links… 1/2', ''];
	if (JSON.stringify(said) !== JSON.stringify(lines)) throw new Error('status: ' + JSON.stringify(said));

	// The lookup switched on over a finished graph is a pass of one phase.
	const from = tab.calls.length;
	tab.emit({ type: 'lookup', fresh: false });
	await tab.built(from);
	await until('the lookup\u2019s bar coming down', () => {
		const sent = tab.calls.slice(from).filter(c => c.fn === 'zgSetProgress').map(c => c.value);
		return sent.length > 1 && sent[sent.length - 1] === null && sent;
	});
	const lookup = tab.calls.slice(from).filter(c => c.fn === 'zgSetProgress').map(c => c.value);
	if (JSON.stringify(lookup[0]) !== JSON.stringify({ text: 'Looking up works…', done: null, total: null, step: 1, steps: 1, labels: ['Looking up works…'] })) {
		throw new Error('lookup progress: ' + JSON.stringify(lookup));
	}

	// A page from before any of this has no zgSetProgress, and must not notice.
	stubLibrary({ 1: papers[0], 2: papers[1] });
	const old = await fakeLiveTab({ collection: liveCollection(papers), absent: ['zgSetProgress'] });
	const built = await old.built();
	if (built.items.length !== 2 || built.meta.failed) throw new Error('a page with no progress bar failed to build');
	if (old.sent('zgSetProgress').length) throw new Error('the recorder is broken: it heard a call it does not have');
});

checkAlone('Stop ends the build that is running and leaves the page a finished graph', async () => {
	await l10nReady;
	const paper = fakeZoteroItem({ key: 'AAAAAAAA', id: 1, getAttachments: () => [], getCollections: () => [7] });
	stubLibrary({ 1: paper });
	stubCollections();
	Zotero.Libraries = { get: () => ({ editable: true }) };
	const tab = await fakeLiveTab({ collection: liveCollection([paper]) });
	await tab.built();
	await until('the first build letting go', () => tab.sent('zgSetProgress').pop() === null);

	// Nothing running: a late press is not an instruction to do anything.
	let from = tab.calls.length;
	tab.emit({ type: 'stop-build' });
	await new Promise(r => setTimeout(r, 5));
	if (tab.calls.length !== from) throw new Error('Stop with nothing running did ' + JSON.stringify(tab.calls.slice(from)));

	// A rebuild, held where the text phase asks for the paper's attachments:
	// past the first payload, which is the nodes with no edge among them.
	let release;
	const gate = new Promise((r) => {
		release = r;
	});
	Zotero.Items.getAsync = async () => {
		await gate;
		return [];
	};
	from = tab.calls.length;
	tab.emit({ type: 'rebuild', options: {} });
	await until('the rebuild reaching its text phase', () => tab.calls.slice(from)
		.some(c => c.fn === 'zgSetProgress' && c.value && c.value.step === 2));
	const partial = tab.calls.slice(from).filter(c => c.fn === 'zgSetData').pop().value;
	if (partial.meta.phase !== 'items') throw new Error('held at the wrong place: ' + partial.meta.phase);

	tab.emit({ type: 'stop-build' });
	const after = tab.calls.slice(from);
	// The page reads any phase but 'done' as work in flight. So what it holds
	// is sent again as a finished graph, and says it is not the whole of one.
	const settled = after.filter(c => c.fn === 'zgSetData').pop().value;
	if (settled.meta.phase !== 'done' || settled.meta.stopped !== true) {
		throw new Error('the page was left waiting: ' + JSON.stringify(settled.meta));
	}
	if (settled.items.length !== 1 || settled.items[0].key !== 'AAAAAAAA') throw new Error('Stop threw the graph away');
	if (after.filter(c => c.fn === 'zgSetProgress').pop().value !== null) throw new Error('the bar was left up');
	if (after.filter(c => c.fn === 'zgSetStatus').pop().value !== '') throw new Error('the status line was left on the phase');

	// The build that was stopped finds out at its next look, and says nothing.
	const quiet = tab.calls.length;
	release();
	await new Promise(r => setTimeout(r, 20));
	if (tab.calls.length !== quiet) {
		throw new Error('a stopped build went on talking: ' + JSON.stringify(tab.calls.slice(quiet).map(c => c.fn)));
	}

	// And the tab is free: Rebuild builds, start to finish, with no mark on it.
	stubLibrary({ 1: paper });
	from = tab.calls.length;
	tab.emit({ type: 'rebuild', options: {} });
	const again = await tab.built(from);
	if (again.meta.stopped || again.meta.failed || again.items.length !== 1) {
		throw new Error('the build after a stop: ' + JSON.stringify(again.meta));
	}
});

check('a selection graph is titled by its count, anchored or not', () => {
	const { tabTitle, selectionScope, collectionScope } = require_('./lib/graphTab.js');
	const collection = { key: 'ABCD1234', libraryID: 1, name: 'Reading list' };
	// Without the strings -- restore runs on a timeline of Zotero's choosing and
	// is not guaranteed to be after startup -- every form still says something
	// better than the bare message id.
	const loose = tabTitle(selectionScope(1, ['AAAAAAAA', 'BBBBBBBB'], null));
	if (!/2/.test(loose) || /tab-title/.test(loose)) throw new Error('loose: ' + loose);
	const anchored = tabTitle(selectionScope(1, ['AAAAAAAA'], collection));
	if (!/Reading list/.test(anchored) || /tab-title/.test(anchored)) {
		throw new Error('anchored: ' + anchored);
	}
	// The count can be overridden by what the build actually found, since rows
	// that were notes never became papers.
	if (!/7/.test(tabTitle(selectionScope(1, ['AAAAAAAA'], null), 7))) {
		throw new Error('the built count did not reach the title');
	}
	if (!/Reading list/.test(tabTitle(collectionScope(collection)))) {
		throw new Error('a collection tab lost its name');
	}
});

check('scanUriAnnotations reads links packed into compressed object streams', () => {
	const zlib = require('zlib');
	const { scanUriAnnotations } = require_('./lib/zoteroAdapter.js');
	const latin1 = str => Buffer.from(str, 'latin1');
	// A PDF 1.5+ writer's layout: the link annotations live only inside
	// FlateDecoded object streams, so the raw bytes never spell out a /URI.
	const packed = zlib.deflateSync(latin1(
		'<</Type/Annot/Subtype/Link/A<</URI(https://doi.org/10.1038/nature12373)>>>>'));
	const linked = zlib.deflateSync(latin1(
		'<</Type/Annot/Subtype/Link/A<</URI(https://doi.org/10.1103/PhysRevX.5.041037)>>>>'));
	// A compressed stream that is not an object stream: never inflated, even
	// when it happens to spell out a /URI.
	const image = zlib.deflateSync(latin1('/URI(https://example.org/not-an-annotation)'));
	const bytes = new Uint8Array(Buffer.concat([
		// A direct /Length, and the CRLF a writer puts before "endstream".
		latin1('%PDF-1.7\n5 0 obj\n<</Type /ObjStm /N 1 /First 4 /Length ' + packed.length
			+ ' /Filter /FlateDecode>>\nstream\r\n'),
		packed,
		latin1('\r\nendstream\nendobj\n6 0 obj<</Subtype/Image/Length ' + image.length
			+ '/Filter/FlateDecode>>stream\n'),
		image,
		// An object stream that will not inflate, which must cost its own
		// links and not the scan.
		latin1('\nendstream\nendobj\n7 0 obj<</Type/ObjStm/Filter/FlateDecode>>stream\n'
			+ 'not zlib at all\nendstream\nendobj\n'),
		// An indirect /Length, which says nothing here: the data ends at
		// "endstream", less its end-of-line.
		latin1('8 0 obj<</Type/ObjStm/N 1/First 4/Length 9 0 R/Filter/FlateDecode>>stream\n'),
		linked,
		latin1('\nendstream\nendobj\n'),
	]));
	// As strict as pako, which is what inflates these in Zotero: a byte past
	// the compressed data is a second stream to it, and a broken one. zlib
	// forgives that, so on its own it would pass a scan that cut the span wrong.
	const exact = [packed, linked];
	const tried = [];
	const inflate = (b) => {
		tried.push(b.length);
		if (!exact.some(k => Buffer.compare(Buffer.from(b), k) === 0)) {
			throw new Error('not exactly one compressed stream');
		}
		return new Uint8Array(zlib.inflateSync(b));
	};
	const got = scanUriAnnotations(bytes, inflate).sort();
	const want = [
		'https://doi.org/10.1038/nature12373',
		'https://doi.org/10.1103/PhysRevX.5.041037',
	];
	if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error('got ' + JSON.stringify(got));
	if (tried.length !== 3) throw new Error('inflated ' + tried.length + ' streams, expected the 3 object streams');
	// Without an inflater the scan is what it always was -- which found nothing
	// here, and left a paper like this one with no edge of any kind.
	if (scanUriAnnotations(bytes).length) throw new Error('the raw scan should not see a packed link');
});

check('ZoteroAdapter implements the whole adapter contract', () => {
	const { ZoteroAdapter } = require_('./lib/zoteroAdapter.js');
	// The four methods every strategy is allowed to call. If one is renamed here
	// but not in localSqlite.js, the two hosts have silently diverged.
	for (const m of ['listItems', 'getAttachments', 'getAttachmentText', 'getPdfLinkUris']) {
		if (typeof ZoteroAdapter.prototype[m] !== 'function') throw new Error('missing ' + m);
	}
	const node = fs.readFileSync(path.join(addonDir, 'citation-graph/adapters/localSqlite.js'), 'utf8');
	for (const m of ['listItems', 'getAttachments', 'getAttachmentText', 'getPdfLinkUris']) {
		if (!node.includes('async ' + m + '(')) throw new Error('localSqlite lost ' + m);
	}
});

check('bytesToBinaryString maps every byte 1:1 across chunk boundaries', () => {
	const { bytesToBinaryString } = require_('./lib/zoteroAdapter.js');
	// 0x8000 is the chunk size, so this spans several chunks and lands a byte in
	// the 0x80-0x9F range -- exactly where TextDecoder('latin1') would corrupt it.
	const bytes = new Uint8Array(0x8000 * 2 + 7);
	for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
	const s = bytesToBinaryString(bytes);
	if (s.length !== bytes.length) throw new Error('length ' + s.length + ' != ' + bytes.length);
	for (let i = 0; i < bytes.length; i++) {
		if (s.charCodeAt(i) !== bytes[i]) {
			throw new Error('byte ' + i + ': ' + s.charCodeAt(i) + ' != ' + bytes[i]);
		}
	}
	// And the specific failure mode, stated outright.
	const ctrl = bytesToBinaryString(new Uint8Array([0x80, 0x9F]));
	if (ctrl.charCodeAt(0) !== 0x80 || ctrl.charCodeAt(1) !== 0x9F) {
		throw new Error('0x80-0x9F remapped to ' + ctrl.charCodeAt(0) + ',' + ctrl.charCodeAt(1)
			+ " -- windows-1252 would give 8364,376");
	}
});

check('scanUriAnnotations matches the Node adapter on the same bytes', () => {
	const { scanUriAnnotations, bytesToBinaryString } = require_('./lib/zoteroAdapter.js');
	const pdf = '%PDF-1.7\n'
		+ '5 0 obj<</Type/Annot/Subtype/Link/A<</URI(https://doi.org/10.1038/nature12373)>>>>endobj\n'
		+ '6 0 obj<</A<</URI(https://doi.org/10.1103/PhysRevX.5.041037)>>>>endobj\n'
		// An escaped paren inside the string, plus a high byte in the padding.
		+ '7 0 obj<</A<</URI(https://example.org/a\\(b\\))>>>>endobj\n'
		+ 'ÿ trailing binary padding\n';
	const bytes = Uint8Array.from([...pdf].map(c => c.charCodeAt(0) & 0xff));
	const got = scanUriAnnotations(bytes).sort();
	const want = [
		'https://doi.org/10.1038/nature12373',
		'https://doi.org/10.1103/PhysRevX.5.041037',
		'https://example.org/a(b)',
	].sort();
	if (JSON.stringify(got) !== JSON.stringify(want)) {
		throw new Error('got ' + JSON.stringify(got));
	}
	// The Node adapter's own regex, applied to the same string, must agree --
	// that equality is what makes the CLI a valid cross-check of the plugin.
	const nodeRe = /\/URI\s*\(((?:[^()\\]|\\[\s\S])*)\)/g;
	const viaNode = [];
	let m;
	const s = bytesToBinaryString(bytes);
	while ((m = nodeRe.exec(s))) viaNode.push(m[1].replace(/\\([()\\])/g, '$1'));
	if (JSON.stringify(viaNode.sort()) !== JSON.stringify(want)) {
		throw new Error('adapters disagree: ' + JSON.stringify(viaNode));
	}
});

check('mergeEdges keeps max confidence and the union of provenance', () => {
	const { mergeEdges } = require_('./lib/graphTab.js');
	const out = mergeEdges(
		[{ from: 'A', to: 'B', confidence: 0.4, via: ['title-match'], evidence: [{ via: 'title-match' }] }],
		[{ from: 'A', to: 'B', confidence: 0.95, via: ['pdf-links'], evidence: [{ via: 'pdf-links', doi: '10.1/x' }] },
			{ from: 'B', to: 'C', confidence: 0.95, via: ['pdf-links'], evidence: [] }]
	);
	if (out.length !== 2) throw new Error('expected 2 edges, got ' + out.length);
	const ab = out.find(e => e.from === 'A' && e.to === 'B');
	if (ab.confidence !== 0.95) throw new Error('confidence ' + ab.confidence);
	if (JSON.stringify(ab.via.sort()) !== JSON.stringify(['pdf-links', 'title-match'])) {
		throw new Error('via ' + JSON.stringify(ab.via));
	}
	if (ab.evidence.length !== 2) throw new Error('evidence dropped');
	// Direction must survive: A->B and B->A are different edges.
	const one = mergeEdges([{ from: 'A', to: 'B', confidence: 0.5, via: ['x'] }],
		[{ from: 'B', to: 'A', confidence: 0.5, via: ['x'] }]);
	if (one.length !== 2) throw new Error('direction collapsed');
});

// --- node links (content/nodeLinks.js) --------------------------------------

/** Same trick as loadScale(): evaluate the content-page script as a browser would. */
function loadLinks() {
	const src = fs.readFileSync(path.join(addonDir, 'content/nodeLinks.js'), 'utf8');
	const ctx = {};
	vm.createContext(ctx);
	vm.runInContext(src, ctx, { filename: 'nodeLinks.js' });
	if (!ctx.ZGLinks) throw new Error('nodeLinks.js did not publish ZGLinks');
	return ctx.ZGLinks;
}

check('the content page and core agree on what a DOI is', () => {
	// nodeLinks.js copies normDoi() because the content page has no module
	// loader and cannot require the core one. This is the test that keeps the
	// copy honest -- without it the two would drift silently, and the graph
	// would offer to open a DOI the builder never made a node for.
	const L = loadLinks();
	const { normDoi } = require_('./citation-graph/core/normalize.js');
	const cases = [
		'10.1038/nature12373',
		'  10.1038/NATURE12373  ',
		'https://doi.org/10.1038/nature12373',
		'http://dx.doi.org/10.1038/nature12373',
		'doi: 10.1038/nature12373',
		'10.1038/nature12373.',
		'10.1038/nature12373)',
		'10.1/x',           // registrant too short
		'nature12373',      // not a DOI at all
		'', null, undefined,
		// The three steps the copy went without for a while. Each of these is a
		// DOI the builder keyed a node with one way and the page spelled another.
		'10.1061/(asce)0733-9399(2004)130:8(951)',            // its own closing bracket
		'(10.1016/0017-9310(69)90011-8).',                    // not a DOI: opens with the sentence's
		'10.1016/0017-9310(69)90011-8).',                     // its own bracket, then the sentence's
		'https://doi.org/10.1016/0017-9310%2869%2990011-8',   // a link, so percent-encoded
		'https://doi.org/10.1002/1521-396x%28200009%29181:1%3C99::aid-pssa99%3E3.0.co;2-5',
		'10.3389/fncom.2013.00137/full',                      // a publisher's URL tail
		'https://doi.org/10.3389/fncom.2013.00137/abstract.',
		'10.1234/abc%zz',                                     // a malformed escape is left alone
	];
	for (const raw of cases) {
		if (L.normDoi(raw) !== normDoi(raw)) {
			throw new Error(JSON.stringify(raw) + ': ' + L.normDoi(raw) + ' vs ' + normDoi(raw));
		}
	}
	// Agreement alone would also hold if both were wrong the same way, so the
	// three spelled out: what the node's menu opens is the DOI that resolves.
	const asce = '10.1061/(asce)0733-9399(2004)130:8(951)';
	if (L.normDoi(asce) !== asce) throw new Error('cut a DOI at its own bracket: ' + L.normDoi(asce));
	if (L.doiUrl(asce) !== 'https://doi.org/' + asce) throw new Error(L.doiUrl(asce));
	if (L.normDoi('https://doi.org/10.1016/0017-9310%2869%2990011-8') !== '10.1016/0017-9310(69)90011-8') {
		throw new Error('an encoded link kept its escapes');
	}
	if (L.normDoi('10.3389/fncom.2013.00137/full') !== '10.3389/fncom.2013.00137') {
		throw new Error('a URL tail stayed on the DOI');
	}
});

check('a DOI URL survives the characters that would truncate it', () => {
	const L = loadLinks();
	// encodeURI leaves '#' and '?' alone, and both occur inside real DOIs --
	// unescaped, the first turns the rest of the DOI into a fragment and the
	// second into a query string, and doi.org resolves neither.
	if (L.doiUrl('10.1002/(sici)1099-1097#x') !== 'https://doi.org/10.1002/(sici)1099-1097%23x') {
		throw new Error(L.doiUrl('10.1002/(sici)1099-1097#x'));
	}
	if (L.doiUrl('10.1234/ab?cd') !== 'https://doi.org/10.1234/ab%3Fcd') {
		throw new Error(L.doiUrl('10.1234/ab?cd'));
	}
	// The slash separating prefix from suffix is structure, not a character to
	// escape: %2F would not resolve.
	if (L.doiUrl('10.1038/nature12373') !== 'https://doi.org/10.1038/nature12373') {
		throw new Error(L.doiUrl('10.1038/nature12373'));
	}
	if (L.doiUrl('not a doi') !== null) throw new Error('accepted a non-DOI');
});

check('only a web URL is ever handed to the browser launcher', () => {
	const L = loadLinks();
	// The url field is free text. A local path or a zotero:// link in it must
	// fall through to the DOI rather than reach Zotero.launchURL().
	if (L.itemUrl({ url: 'https://example.org/a', doi: '10.1038/nature12373' })
		!== 'https://example.org/a') {
		throw new Error('the url field should win when it is a web URL');
	}
	if (L.itemUrl({ url: 'file:///C:/papers/a.pdf', doi: '10.1038/nature12373' })
		!== 'https://doi.org/10.1038/nature12373') {
		throw new Error('a file: url was not rejected');
	}
	if (L.itemUrl({ url: 'javascript:alert(1)', doi: null }) !== null) {
		throw new Error('a javascript: url survived');
	}
	if (L.itemUrl({}) !== null) throw new Error('an item with neither should offer nothing');
});

check('an outside reference resolves through whichever namespace keyed it', () => {
	const L = loadLinks();
	const { EXTERNAL_NS } = require_('./citation-graph/core/types.js');
	if (L.externalUrl('doi', '10.1038/nature12373') !== 'https://doi.org/10.1038/nature12373') {
		throw new Error('doi');
	}
	if (L.externalUrl('arxiv', '1303.3629') !== 'https://arxiv.org/abs/1303.3629') {
		throw new Error('arxiv');
	}
	// Every namespace the builder can key an external node with must have a
	// DECIDED answer here -- a URL, or a deliberate null. The rule used to be
	// "must resolve to something", on the reasoning that anything else leaves
	// the menu offering a dead entry. `ref` is the case that sharpened it: its
	// id is a slug of a parsed title, so there is no address to send anyone to,
	// and inventing one would open a 404 in the user's browser. ghostMenu()
	// reads the null and disables the entry, which is the honest answer and the
	// one the original concern actually asked for.
	const sample = { doi: '10.1038/nature12373', arxiv: '1303.3629', openalex: 'W123' };
	const addressless = new Set(['ref']);
	for (const ns of EXTERNAL_NS) {
		if (addressless.has(ns)) {
			if (L.externalUrl(ns, 'some-parsed-title-slug') !== null) {
				throw new Error('invented a URL for the addressless namespace ' + ns);
			}
			continue;
		}
		if (!sample[ns]) throw new Error('new namespace ' + ns + ' has no sample id here');
		if (!L.externalUrl(ns, sample[ns])) throw new Error('no URL for namespace ' + ns);
	}
	if (L.externalUrl('pmid', '12345') !== null) throw new Error('invented a URL for an unknown ns');
});

// --- filter masks (content/nodeFilters.js) ----------------------------------

/** Same trick as loadScale(): evaluate the content-page script as a browser would. */
function loadFilters() {
	const src = fs.readFileSync(path.join(addonDir, 'content/nodeFilters.js'), 'utf8');
	const ctx = {};
	vm.createContext(ctx);
	vm.runInContext(src, ctx, { filename: 'nodeFilters.js' });
	if (!ctx.ZGFilters) throw new Error('nodeFilters.js did not publish ZGFilters');
	return ctx.ZGFilters;
}

/** A small library with the shapes that actually break things: a second-position
 *  author, an item in two collections, and one with no venue at all. */
function library(F) {
	return [
		{
			creators: ['Kucsko', 'Maurer'], year: 2013, itemType: 'journalArticle',
			publication: 'Nature', collections: ['Quantum'], title: 'Nanometre-scale thermometry',
		},
		{
			creators: ['Maurer', 'Kucsko'], year: 2012, itemType: 'journalArticle',
			publication: 'Science', collections: ['Quantum', 'Sensing'], title: 'Room-temperature memory',
		},
		{
			creators: ['Socrates'], year: 1999, itemType: 'book',
			publication: null, collections: ['Philosophy'], title: 'Tales of the Republic',
		},
	].map(F.facets);
}

const hits = (F, lib, ...texts) => lib
	.map((f, i) => (F.matchesAll(texts.map(F.parse), f) ? i : -1))
	.filter((i) => i >= 0);

check('a filter matches every author, not just the one on the label', () => {
	const F = loadFilters();
	const lib = library(F);
	// The node label is "Kucsko2013" for one of these and "Maurer2012" for the
	// other. Matching only the first creator -- which is what the colour-by-author
	// mode does -- would make author:Kucsko miss the paper he is second on.
	const both = hits(F, lib, 'author:Kucsko');
	if (both.length !== 2) throw new Error('second-position author missed: ' + both);
	if (hits(F, lib, 'collection:Sensing').join() !== '1') throw new Error('second collection missed');
});

check('a tag is a facet like any other, and every tag on an item counts', () => {
	const F = loadFilters();
	// Its own fixture rather than library(): tags would change what the bare-term
	// and completion-ranking checks are looking at, and those are about something
	// else.
	const lib = [
		{ creators: ['Kucsko'], year: 2013, tags: ['magnetometry', 'to read'], title: 'A' },
		{ creators: ['Maurer'], year: 2012, tags: ['to read'], title: 'B' },
		{ creators: ['Socrates'], year: 1999, tags: [], title: 'C' },
	].map(F.facets);
	// An item's tags are a list, so a mask has to find the one whose SECOND tag
	// it is -- the same shape that makes author:Kucsko work on a second author.
	if (hits(F, lib, 'tag:"to read"').join() !== '0,1') throw new Error('second tag missed');
	if (hits(F, lib, 'tag:magnetometry').join() !== '0') throw new Error('scoped tag');
	// And a bare term reaches tags, which is what makes a tag findable by someone
	// who does not know it is a tag rather than a collection.
	if (hits(F, lib, 'magnetometry').join() !== '0') throw new Error('bare term missed tags');
	// An untagged item is simply not matched, not an error.
	if (hits(F, lib, 'tag:anything').length) throw new Error('untagged item matched');
	// Offered as completions, commonest first, like every other facet's values.
	const offered = F.suggest('tag:', lib, 12).filter(s => s.kind === 'value').map(s => s.label);
	if (offered.join() !== 'to read,magnetometry') throw new Error('tag completions: ' + offered);
});

check('stacking filters can only narrow, never widen', () => {
	const F = loadFilters();
	const lib = library(F);
	const one = hits(F, lib, 'author:Kucsko');
	const two = hits(F, lib, 'author:Kucsko', 'publication:Nature');
	const three = hits(F, lib, 'author:Kucsko', 'publication:Nature', 'year:2013');
	if (!two.every((i) => one.includes(i))) throw new Error('a second mask let something back in');
	if (!three.every((i) => two.includes(i))) throw new Error('a third mask let something back in');
	if (two.join() !== '0' || three.join() !== '0') throw new Error(two + ' / ' + three);
	// Masks that cannot both hold leave nothing, rather than falling back to OR.
	if (hits(F, lib, 'author:Socrates', 'publication:Nature').length) {
		throw new Error('contradictory masks behaved as a union');
	}
});

check('a bare term searches every facet at once', () => {
	const F = loadFilters();
	const lib = library(F);
	// The reason bare terms exist: nobody knows, or should have to know, which
	// field "Tales" or "Quantum" lives in.
	if (hits(F, lib, 'Tales').join() !== '2') throw new Error('title not searched');
	if (hits(F, lib, 'Quantum').join() !== '0,1') throw new Error('collection not searched');
	if (hits(F, lib, 'Socrates').join() !== '2') throw new Error('creator not searched');
	if (hits(F, lib, 'nature').join() !== '0') throw new Error('publication not searched, or case-sensitive');
});

check('year takes comparisons and ranges, and a prefix still means a decade', () => {
	const F = loadFilters();
	const lib = library(F); // 2013, 2012, 1999
	if (hits(F, lib, 'year:2013').join() !== '0') throw new Error('exact year');
	if (hits(F, lib, 'year:>2012').join() !== '0') throw new Error('> is exclusive');
	if (hits(F, lib, 'year:>=2012').join() !== '0,1') throw new Error('>= is inclusive');
	if (hits(F, lib, 'year:<2000').join() !== '2') throw new Error('< is exclusive');
	if (hits(F, lib, 'year:2012-2013').join() !== '0,1') throw new Error('range');
	if (hits(F, lib, 'year:2013-2012').join() !== '0,1') throw new Error('a backwards range should still be a range');
	// Three digits is not a year, so it falls through to a text match and
	// "year:201" keeps meaning the 2010s -- which is the useful reading.
	if (hits(F, lib, 'year:201').join() !== '0,1') throw new Error('prefix should mean a decade');
	if (F.parseYear('201') !== null) throw new Error('three digits parsed as a year');
});

check('an unknown prefix is a search term, not a syntax error', () => {
	const F = loadFilters();
	// DOIs, times and "Vol 3: something" all contain colons. Rejecting them, or
	// silently dropping the half before the colon, would both be wrong.
	const f = F.parse('10.1038:x');
	if (f.field !== null || f.terms[0].value !== '10.1038:x') throw new Error(JSON.stringify(f));
});

check('completions come from the survivors, so one can never empty the graph', () => {
	const F = loadFilters();
	const lib = library(F);
	// The narrowing tree: once Socrates is masked in, no completion may offer a
	// value that only his co-less papers have -- picking one would leave zero
	// nodes on screen, which is exactly the dead end the panel must not lead to.
	const survivors = lib.filter((f) => F.matches(F.parse('author:Socrates'), f));
	for (const s of F.suggest('', survivors)) {
		if (!s.term) continue;
		const picked = F.parse(F.spliceTerm('', s.field, s.term));
		const left = survivors.filter((f) => F.matches(picked, f));
		if (!left.length) throw new Error('offered a dead end: ' + s.label);
	}
	// And the counts have to be the survivors' counts, not the library's.
	const nature = F.suggest('Nature', lib).find((s) => s.kind === 'value');
	if (!nature || nature.count !== 1) throw new Error(JSON.stringify(nature));
});

check('completions rank by coverage and offer the fields before the values', () => {
	const F = loadFilters();
	const lib = library(F);
	const empty = F.suggest('', lib);
	if (empty[0].kind !== 'field' || empty[0].insert !== 'author: ') {
		throw new Error('an empty box should name the fields: ' + JSON.stringify(empty[0]));
	}
	// Within one field, the value covering the most items comes first.
	const authors = F.suggest('author:', lib).map((s) => s.label);
	if (authors[0] !== 'Kucsko' && authors[0] !== 'Maurer') throw new Error(authors.join());
	if (authors[authors.length - 1] !== 'Socrates') throw new Error(authors.join());
	// A half-typed field name is still a field name, not a value search.
	if (!F.suggest('pub', lib).some((s) => s.insert === 'publication: ')) {
		throw new Error('"pub" did not complete to publication:');
	}
});

check('a value row names its facet only while the search spans every facet', () => {
	const F = loadFilters();
	const lib = library(F);
	const bare = F.suggest('Nature', lib).filter((s) => s.kind === 'value');
	if (!bare.length || bare.some((s) => !s.facet)) throw new Error(JSON.stringify(bare));
	const scoped = F.suggest('author:', lib).filter((s) => s.kind === 'value');
	if (!scoped.length || scoped.some((s) => s.facet)) throw new Error(JSON.stringify(scoped));
});

check('the free-text row keeps its place however many values match', () => {
	const F = loadFilters();
	// Twenty authors with "an" in the name. "Anything containing this" is the
	// one row that takes all twenty at once, and it was appended after the
	// values and then cut off with the list: there exactly until it was needed.
	const lib = [];
	for (let i = 0; i < 20; i++) lib.push({ creators: ['Tanaka' + i], year: 2000 + i, title: 'T' + i });
	const facets = lib.map(F.facets);
	const rows = F.suggest('author: an', facets);
	if (rows.length !== 12) throw new Error('a full list is twelve rows, got ' + rows.length);
	const last = rows[rows.length - 1];
	if (last.kind !== 'free') throw new Error('the last row is ' + last.kind + ' ' + last.label);
	if (rows.filter((s) => s.kind === 'value').length !== 11) throw new Error('the values did not make room');
	// Taken, it is the mask it says it is: all twenty.
	const picked = F.parse(F.spliceTerm('author: an', last.field, last.term));
	if (facets.filter((f) => F.matches(picked, f)).length !== 20) throw new Error('the free row is not the substring');
	// With a smaller limit too -- the slot is one of the limit, not a thirteenth.
	const five = F.suggest('author: an', facets, 5);
	if (five.length !== 5 || five[4].kind !== 'free') throw new Error('limit 5: ' + five.map((s) => s.kind).join());
	// Where a value on the list already says what was typed there is no free
	// row, and its slot goes back to the values rather than standing empty.
	const exact = F.suggest('author: tanaka1', facets);
	if (exact.some((s) => s.kind === 'free')) throw new Error('offered the same thing twice');
	if (exact.length !== 11) throw new Error('Tanaka1 and Tanaka10-19 are eleven rows, got ' + exact.length);
	const crowded = lib.concat([{ creators: ['an'], year: 1990, title: 'X' }, { creators: ['an'], year: 1991, title: 'Y' }]).map(F.facets);
	const full = F.suggest('author: an', crowded);
	if (full.length !== 12 || full.some((s) => s.kind === 'free')) {
		throw new Error('a list with the typed value on it: ' + full.map((s) => s.kind).join());
	}
});

check('a picked completion pins the value where typed text stays a substring', () => {
	const F = loadFilters();
	const lib = library(F);
	// Typing "soc" has to find Socrates -- nobody types surnames in full. But a
	// value picked off the list means that value and not merely something
	// containing it, or "type: book" would drag in every bookSection.
	if (hits(F, lib, 'author:soc').join() !== '2') throw new Error('typed text should be a substring');
	const pinned = F.exact('author', 'Socrate');
	if (lib.some((f) => F.matches(pinned, f))) throw new Error('a pinned value matched a prefix');
	if (F.key(F.exact('author', 'Socrates')) === F.key(F.parse('author:Socrates'))) {
		throw new Error('pinned and typed filters share an identity, so both cannot be held');
	}
	// Case is not part of the identity: adding the same mask twice, once shouted,
	// must not stack two chips that do the same thing.
	if (F.key(F.exact('author', 'Socrates')) !== F.key(F.exact('author', 'SOCRATES'))) {
		throw new Error('identity is case-sensitive');
	}
});

check('several values in one mask widen it, where a second mask narrows', () => {
	const F = loadFilters();
	const lib = library(F);
	// The grammar in one test. Terms inside a mask OR; masks AND. Getting these
	// the same way round would make "publication: Nature, Science" mean nothing
	// at all, since no paper appears in two journals at once.
	const or = F.parse('publication: "Nature", "Science"');
	const passed = lib.filter((f) => F.matches(or, f)).length;
	if (passed !== 2) throw new Error('terms did not OR: ' + passed);
	// ...and adding a mask over the top still only takes away.
	const narrowed = lib.filter((f) => F.matchesAll([or, F.parse('year:2013')], f)).length;
	if (narrowed !== 1) throw new Error('a second mask did not narrow: ' + narrowed);
	// Order carries no meaning, so two spellings of one mask are one mask.
	if (F.key(F.parse('author: A, B')) !== F.key(F.parse('author: B, A'))) {
		throw new Error('term order changed a mask identity');
	}
	// A repeat inside a mask is a no-op, not a second term.
	if (F.parse('author: "A", "A"').terms.length !== 1) throw new Error('duplicate term kept');
});

check('a comma inside a value survives, and years mix with ranges', () => {
	const F = loadFilters();
	const lib = library(F);
	// "Ann. Phys., Lpz." is one journal. Splitting a term list without honouring
	// quotes would turn it into two masks-worth of nonsense, neither matching.
	if (F.splitTerms('"Ann. Phys., Lpz.", Nature').length !== 2) throw new Error('quoted comma split');
	const f = F.parse('publication: "Ann. Phys., Lpz.", Nature');
	if (f.terms.length !== 2 || f.terms[0].value !== 'Ann. Phys., Lpz.') {
		throw new Error(JSON.stringify(f));
	}
	const awkward = F.facets({ publication: 'Ann. Phys., Lpz.' });
	if (!F.matches(f, awkward)) throw new Error('the quoted value did not match its own journal');
	// ...and the value after it is still a term of its own, not part of it.
	if (lib.filter((x) => F.matches(f, x)).length !== 1) throw new Error('the term after a quoted one was lost');
	// One mask can hold a plain year and a span side by side: 2013, or 1990-2000.
	const mixed = F.parse('year: 2013, 1990-2000');
	if (mixed.terms.length !== 2) throw new Error(JSON.stringify(mixed));
	if (lib.filter((x) => F.matches(mixed, x)).length !== 2) throw new Error('mixed year terms');
});

check('a chip round-trips through the box it is edited in', () => {
	const F = loadFilters();
	// Chips are clickable and go back into the box as text, so toInput() and
	// parse() have to be exact inverses -- otherwise editing a chip would
	// quietly change what it masks. The awkward cases are all here: a pinned
	// value, a substring, a comma, a quote, and a range.
	for (const text of [
		'publication: "Nature", "Science"',
		'publication: "Ann. Phys., Lpz.", ~rev',
		'author: soc',
		'year: 2013, 1990-2000, >=2020, <=1899',
		'title: "He said ""hi"""',
		'tales',
		// Substrings the box would read its own way if they were written bare:
		// it trims the ends, takes a leading keyword for the field and reads a
		// year under year as a span. Each came back as a different mask.
		'title: ~" of the "',
		'~" soc"',
		'~"author: soc"',
		'~"Title : a subtitle"',
		'~"subfield: x"',
		'year: ~"2013"',
		'year: ~">2010", 1999',
		'year: ~"1990-2000"',
	]) {
		const f = F.parse(text);
		if (!f) throw new Error('did not parse: ' + text);
		const back = F.parse(F.toInput(f));
		if (!back || F.key(back) !== F.key(f)) {
			throw new Error(text + ' -> ' + F.toInput(f) + ' -> ' + JSON.stringify(back));
		}
	}
	// What needs no quoting gets none: a chip opened for editing reads as it
	// was typed, colon and all, as long as the colon is not a keyword's.
	for (const plain of ['tales', '10.1038:x', 'title: vol 3: the return', 'author: soc', 'publication: 2013']) {
		if (F.toInput(F.parse(plain)) !== plain) throw new Error(plain + ' -> ' + F.toInput(F.parse(plain)));
	}
	// The free-text completion is written by the same rule, so taking it does
	// not rescope the box to the field its own text happens to open with.
	const lib = library(F);
	const free = F.suggest('~"author: soc"', lib).find((s) => s.kind === 'free');
	if (!free) throw new Error('no free row for a quoted substring');
	const taken = F.parse(F.spliceTerm('~"author: soc"', free.field, free.term));
	if (!taken || taken.field !== null || taken.terms[0].value !== 'author: soc') {
		throw new Error('the free row rescoped the box: ' + JSON.stringify(taken));
	}
});

check('picking a value extends the mask being built rather than replacing it', () => {
	const F = loadFilters();
	const lib = library(F);
	// The panel commits the chip on the first pick and rewrites it on every one
	// after, so spliceTerm has to drop only the half-typed tail and leave a
	// trailing comma for the next value.
	let box = F.spliceTerm('publication:', 'publication', '"Nature"');
	box = F.spliceTerm(box, 'publication', '"Science"');
	if (box !== 'publication: "Nature", "Science", ') throw new Error(JSON.stringify(box));
	if (F.parse(box).terms.length !== 2) throw new Error('trailing comma became a term');
	// A half-typed tail is replaced, not kept alongside.
	if (F.spliceTerm('publication: "Nature", Sci', 'publication', '"Science"')
		!== 'publication: "Nature", "Science", ') {
		throw new Error(F.spliceTerm('publication: "Nature", Sci', 'publication', '"Science"'));
	}
	// Reaching for a value from another field rescopes the box: there is no way
	// to say "publication:X or author:Y" in one mask, and keeping the old field
	// would silently mask on the wrong one.
	if (F.spliceTerm('nat', 'author', '"Socrates"') !== 'author: "Socrates", ') {
		throw new Error(F.spliceTerm('nat', 'author', '"Socrates"'));
	}
	// Values already in the mask are not offered again -- a top row that does
	// nothing is worse than a shorter list.
	const after = F.suggest('publication: "Nature", ', lib).map((s) => s.label);
	if (after.includes('Nature')) throw new Error('offered a value already in the mask');
	if (!after.includes('Science')) throw new Error(after.join());
	// Past the first comma the field is settled, so field names stop being
	// offered -- "publication: Nature, author:" is not a thing that parses.
	if (F.suggest('publication: "Nature", a', lib).some((s) => s.insert)) {
		throw new Error('offered a field name mid-list');
	}
});

/**
 * An item type has two names. `journalArticle` is Zotero's id for it and what
 * a mask is keyed on; "Journal Article" -- "Zeitschriftenartikel" on a German
 * Zotero -- is what the library's own columns call it, and comes with the
 * payload. The page showed the id everywhere, in every language.
 *
 * So what is SHOWN is the name and what is KEPT is the id: a mask picked off
 * the list survives a change of language and a restart, and the reader never
 * sees a programmer's word. Matching answers to both, or the list would offer
 * a row that typing its own text could not find.
 */
check('an item type is shown and found by the name Zotero gives it, and kept by its id', () => {
	const F = loadFilters();
	const lib = library(F);
	const NAMES = { journalArticle: 'Zeitschriftenartikel', book: 'Buch' };
	F.setNamer((field, value) => (field === 'type' ? NAMES[value] : value));

	// The row says the name, and what it writes into the mask is still the id.
	const rows = F.suggest('type:', lib).filter(s => s.kind === 'value');
	if (rows.map(s => s.label).join() !== 'Zeitschriftenartikel,Buch') {
		throw new Error('the list names the types ' + rows.map(s => s.label).join());
	}
	if (rows[0].term !== '"journalArticle"') throw new Error('a picked type is kept as ' + rows[0].term);

	// Typed towards what the row says, the row is there; and towards the id,
	// which is what a mask from before the names were sent still spells.
	const typed = F.suggest('zeitsch', lib).filter(s => s.kind === 'value');
	if (typed.length !== 1 || typed[0].field !== 'type' || typed[0].count !== 2) {
		throw new Error('typing a type\'s name does not find it: ' + JSON.stringify(typed));
	}
	if (!F.suggest('type: journalA', lib).some(s => s.label === 'Zeitschriftenartikel')) {
		throw new Error('typing a type\'s id no longer finds it');
	}

	// The chip. A pinned value reads as it is called; a substring is the
	// reader's own text and reads as typed.
	const chip = F.describe(F.exact('type', 'journalArticle'));
	if (chip !== 'Item type: Zeitschriftenartikel') throw new Error('the chip reads ' + chip);
	if (F.describe(F.parse('type: zeit')) !== 'Item type: ~zeit') throw new Error('a substring chip was renamed');
	// And back in the box it is the id again, so the round trip holds.
	if (F.toInput(F.exact('type', 'journalArticle')) !== 'type: "journalArticle"') {
		throw new Error('an edited chip no longer round-trips: ' + F.toInput(F.exact('type', 'journalArticle')));
	}

	// Matching: the id, the name pinned, the name in part, and a bare term.
	if (hits(F, lib, 'type:"journalArticle"').join() !== '0,1') throw new Error('the id stopped matching');
	if (hits(F, lib, 'type:"Zeitschriftenartikel"').join() !== '0,1') throw new Error('the name does not match');
	if (hits(F, lib, 'type: zeitschrift').join() !== '0,1') throw new Error('part of the name does not match');
	if (hits(F, lib, 'buch').join() !== '2') throw new Error('a bare term does not reach the name');
	// Every other facet is its own name, and is untouched.
	if (hits(F, lib, 'publication:"Nature"').join() !== '0') throw new Error('another facet changed');

	// A payload with no names -- the benchmark's -- shows what it has.
	F.setNamer((field, value) => null);
	if (F.suggest('type:', lib).filter(s => s.kind === 'value')[0].label !== 'journalArticle') {
		throw new Error('a type with no name is not shown by its id');
	}
});

// --- coupling and communities (content/graphCluster.js) ---------------------

/** Same trick as loadScale(): evaluate the content-page script as a browser would. */
function loadCluster() {
	const src = fs.readFileSync(path.join(addonDir, 'content/graphCluster.js'), 'utf8');
	const ctx = {};
	vm.createContext(ctx);
	vm.runInContext(src, ctx, { filename: 'graphCluster.js' });
	if (!ctx.ZGCluster) throw new Error('graphCluster.js did not publish ZGCluster');
	return ctx.ZGCluster;
}

/**
 * Two subfields that never cite each other, one paper bridging them by a single
 * citation, and one that shares nothing with anybody.
 *
 * The shape is the whole argument for coupling: within each group the only
 * evidence of kinship is agreement about works the library does NOT hold, which
 * is exactly what the citation graph cannot show and what an offline build
 * produces most of.
 */
function couplingLibrary() {
	const items = [
		{ key: 'AAAA0001', title: 'Nanoscale magnetometry with nitrogen vacancy centres' },
		{ key: 'AAAA0002', title: 'Nitrogen vacancy magnetometry in diamond' },
		{ key: 'AAAA0003', title: 'Diamond magnetometry at the nanoscale' },
		{ key: 'BBBB0001', title: 'Surface code quantum error correction' },
		{ key: 'BBBB0002', title: 'Quantum error correction with the surface code' },
		{ key: 'BBBB0003', title: 'Fault tolerant error correction thresholds' },
		{ key: 'CCCC0001', title: 'An unrelated treatise on beekeeping' },
	];
	const e = (from, to) => ({ from, to });
	const edges = [
		e('AAAA0001', 'doi:nv1'), e('AAAA0001', 'doi:nv2'),
		e('AAAA0002', 'doi:nv1'), e('AAAA0002', 'doi:nv2'),
		e('AAAA0003', 'doi:nv1'), e('AAAA0003', 'doi:nv3'),
		e('BBBB0001', 'doi:qec1'), e('BBBB0001', 'doi:qec2'),
		e('BBBB0002', 'doi:qec1'), e('BBBB0002', 'doi:qec2'),
		e('BBBB0003', 'doi:qec2'), e('BBBB0003', 'doi:qec3'),
		e('BBBB0003', 'BBBB0001'),
		e('CCCC0001', 'doi:bees'),
	];
	return { items, edges };
}

check('coupling reads the agreement the citation graph cannot show', () => {
	const C = loadCluster();
	const { items, edges } = couplingLibrary();
	const { pairs } = C.coupling(edges, items.map(i => i.key));
	const w = (a, b) => {
		const p = pairs.find(x => (x.a === a && x.b === b) || (x.a === b && x.b === a));
		return p ? p.w : 0;
	};
	// Not one citation edge runs between these two, and they are still the
	// strongest pair in the library: same two references, nothing else.
	if (!(w('AAAA0001', 'AAAA0002') > 0.99)) throw new Error('identical bibliographies: ' + w('AAAA0001', 'AAAA0002'));
	if (!(w('AAAA0001', 'AAAA0003') > 0)) throw new Error('one shared reference missed');
	// And nothing couples across the two subfields.
	if (w('AAAA0001', 'BBBB0001')) throw new Error('coupled two papers sharing no reference');
	// A ghost is a first-class coupling target, so a pair can exist entirely on
	// works the collection does not hold.
	if (!pairs.length) throw new Error('no pairs at all');
});

check('a long bibliography does not couple a paper to everything', () => {
	const C = loadCluster();
	const edges = [];
	for (let i = 0; i < 40; i++) edges.push({ from: 'LONG0001', to: 'doi:r' + i });
	for (const key of ['SHRT0001', 'SHRT0002']) {
		edges.push({ from: key, to: 'doi:r0' });
		edges.push({ from: key, to: 'doi:r1' });
	}
	const { pairs } = C.coupling(edges, ['LONG0001', 'SHRT0001', 'SHRT0002']);
	const w = (a, b) => pairs.find(x => x.a === a && x.b === b).w;
	// Both short papers share their whole bibliography with each other and the
	// same two entries with the long one. Un-normalised, the long paper would
	// look equally close to both -- which is how one review ends up the centre
	// of every cluster it appears in.
	if (!(w('SHRT0001', 'SHRT0002') > 3 * w('LONG0001', 'SHRT0001'))) {
		throw new Error('cosine did not discount the long bibliography');
	}
});

check('a reference everybody cites couples nobody', () => {
	const C = loadCluster();
	const held = [];
	const edges = [];
	for (let i = 0; i < 8; i++) {
		const key = 'HELD000' + i;
		held.push(key);
		edges.push({ from: key, to: 'doi:everyone' });
	}
	edges.push({ from: 'HELD0000', to: 'doi:rare' });
	edges.push({ from: 'HELD0001', to: 'doi:rare' });
	const { pairs } = C.coupling(edges, held);
	// The field's universal citation says only that these are all papers in the
	// field. Left in, it would pair all 28 combinations into one blob and bury
	// the one agreement that means something.
	if (pairs.length !== 1) throw new Error('background reference coupled ' + pairs.length + ' pairs');
	if (pairs[0].a !== 'HELD0000' || pairs[0].b !== 'HELD0001') throw new Error('wrong pair survived');
});

/**
 * coupling() as it was first written: one "a b" string, and one map lookup, for
 * every two papers that share a reference. Kept here and only here, as the
 * statement of what the pairs ARE. The one in graphCluster.js counts the same
 * thing by number, and has to give this back to the last bit.
 */
function couplingByPairKey(edges, held, opts, C) {
	opts = opts || {};
	const direct = opts.direct == null ? C.DIRECT_WEIGHT : opts.direct;
	const maxShare = opts.maxShare == null ? C.MAX_SHARE : opts.maxShare;
	const inSet = new Set(held);
	const refs = new Map();
	const citers = new Map();
	const cites = [];
	for (const e of edges) {
		if (!e || !e.from || !e.to || e.from === e.to) continue;
		if (!inSet.has(e.from)) continue;
		let mine = refs.get(e.from);
		if (!mine) refs.set(e.from, mine = new Set());
		if (mine.has(e.to)) continue;
		mine.add(e.to);
		let c = citers.get(e.to);
		if (!c) citers.set(e.to, c = []);
		c.push(e.from);
		if (inSet.has(e.to)) cites.push(e);
	}
	const cap = Math.max(3, Math.floor(maxShare * refs.size));
	const shared = new Map();
	for (const work of [...citers.keys()].sort()) {
		let group = citers.get(work);
		if (group.length < 2 || group.length > cap) continue;
		group = group.slice().sort();
		for (let x = 0; x < group.length; x++) {
			for (let y = x + 1; y < group.length; y++) {
				const k = group[x] + ' ' + group[y];
				shared.set(k, (shared.get(k) || 0) + 1);
			}
		}
	}
	const pairs = new Map();
	shared.forEach((count, k) => {
		const ab = k.split(' ');
		pairs.set(k, { a: ab[0], b: ab[1], w: count / Math.sqrt(refs.get(ab[0]).size * refs.get(ab[1]).size) });
	});
	if (direct > 0) {
		for (const { from, to } of cites) {
			const lo = from < to ? from : to;
			const hi = from < to ? to : from;
			let p = pairs.get(lo + ' ' + hi);
			if (!p) pairs.set(lo + ' ' + hi, p = { a: lo, b: hi, w: 0 });
			if (!p.direct) { p.w += direct; p.direct = true; }
		}
	}
	const out = [...pairs.values()];
	out.sort((p, q) => (p.a < q.a ? -1 : p.a > q.a ? 1 : p.b < q.b ? -1 : p.b > q.b ? 1 : 0));
	return { pairs: out, refs };
}

/**
 * A collection with everything coupling has a rule about: subfields with their
 * own literature, a few references half the field cites, citations among the
 * held papers in both directions, held papers that are cited and cite nothing,
 * the same edge twice, a paper citing itself, and edges out of papers that are
 * not in the collection at all.
 */
function couplingStress(n, seed) {
	const r = mulberry32(seed);
	const key = i => 'K' + String(i).padStart(4, '0');
	const held = [];
	const edges = [];
	for (let i = 0; i < n; i++) held.push(key(i));
	for (let i = 0; i < n; i++) {
		// One in ten has no readable reference list: an endpoint by being cited only.
		if (i % 10 === 9) continue;
		const topic = i % 6;
		const m = 4 + Math.floor(r() * 24);
		for (let j = 0; j < m; j++) {
			const u = r();
			if (u < 0.12) edges.push({ from: key(i), to: key(Math.floor(r() * n)) });
			else if (u < 0.22) edges.push({ from: key(i), to: 'doi:10.1/common' + Math.floor(Math.pow(r(), 3) * 6) });
			else edges.push({ from: key(i), to: 'doi:10.' + topic + '/w' + Math.floor(Math.pow(r(), 2) * 40) });
		}
		if (r() < 0.2) edges.push({ from: key(i), to: key(i) });
		if (r() < 0.2 && edges.length) edges.push(Object.assign({}, edges[edges.length - 1]));
	}
	// A and B citing each other: one relation, not two.
	edges.push({ from: key(0), to: key(1) }, { from: key(1), to: key(0) });
	edges.push({ from: 'NOTHELD1', to: key(0) }, { from: 'NOTHELD1', to: 'doi:10.0/w0' });
	return { held, edges };
}

check('coupling counted by number gives the pairs it gave counted by key', () => {
	const C = loadCluster();
	const same = (what, edges, held, opts) => {
		const got = C.coupling(edges, held, opts);
		const want = couplingByPairKey(edges, held, opts, C);
		// The whole of it, order and weights included: Louvain visits pairs in
		// this order and a weight a bit apart can tip a paper into another
		// subfield, which would repaint a graph nobody touched.
		if (JSON.stringify(got.pairs) !== JSON.stringify(want.pairs)) {
			const at = got.pairs.findIndex((p, i) => JSON.stringify(p) !== JSON.stringify(want.pairs[i]));
			throw new Error(what + ': ' + got.pairs.length + ' pairs vs ' + want.pairs.length + ', first apart at ' + at
				+ ': ' + JSON.stringify(got.pairs[at]) + ' vs ' + JSON.stringify(want.pairs[at]));
		}
		const flat = refs => JSON.stringify([...refs].map(([k, v]) => [k, [...v]]));
		if (flat(got.refs) !== flat(want.refs)) throw new Error(what + ': refs differ');
		return got.pairs;
	};

	const lib = couplingLibrary();
	same('the two-subfield library', lib.edges, lib.items.map(i => i.key));

	const ctx = {};
	vm.createContext(ctx);
	vm.runInContext(fs.readFileSync(path.join(addonDir, 'content/bench/fixture.js'), 'utf8'), ctx, { filename: 'fixture.js' });
	const bench = ctx.ZGFixture.collection({ n: 300, seed: 3 });
	if (!same('the benchmark collection', bench.edges, bench.items.map(i => i.key)).length) {
		throw new Error('the benchmark collection couples nothing, so it compared nothing');
	}

	for (const seed of [1, 2, 3]) {
		const { held, edges } = couplingStress(240, seed);
		const pairs = same('stress ' + seed, edges, held);
		// The comparison is only worth something if every rule was in play.
		if (!pairs.some(p => p.direct && p.w > C.DIRECT_WEIGHT)) throw new Error('no pair both coupled and cited');
		if (!pairs.some(p => p.direct && p.w === C.DIRECT_WEIGHT)) throw new Error('no pair joined by a citation alone');
		if (!pairs.some(p => !p.direct)) throw new Error('no pair joined by coupling alone');
		if (!pairs.some(p => /9$/.test(p.a) || /9$/.test(p.b))) throw new Error('no paper without a reference list in a pair');
		same('stress ' + seed + ', no direct term', edges, held, { direct: 0 });
		same('stress ' + seed + ', a heavier one', edges, held, { direct: 1.5 });
		same('stress ' + seed + ', a tighter share', edges, held, { maxShare: 0.05 });
		same('stress ' + seed + ', held as a Set', edges, new Set(held));
		// And through to the answer the page draws.
		const items = held.map(k => ({ key: k, title: 'spin lattice ' + k }));
		const part = C.cluster(edges, items);
		if (part.count < 2 || part.of.size < held.length / 2) throw new Error('stress ' + seed + ' did not partition');
	}
});

check('coupling builds no string for a pair of papers', () => {
	// What made it slow was not the counting, which has to happen once for every
	// two papers sharing a reference, but what each count cost: a "keyA keyB"
	// string built and hashed. So this counts the strings. Two hundred papers
	// citing twenty works each out of a hundred is 78,000 agreements between
	// nearly every one of the 19,900 pairs, read from 4,000 edges -- and the
	// strings keyed into a map may not outnumber the edges.
	const ctx = {};
	vm.createContext(ctx);
	vm.runInContext('var keyed = 0; (function () { var set = Map.prototype.set;'
		+ ' Map.prototype.set = function (k, v) { if (typeof k === "string") keyed++; return set.call(this, k, v); }; }());', ctx);
	vm.runInContext(fs.readFileSync(path.join(addonDir, 'content/graphCluster.js'), 'utf8'), ctx, { filename: 'graphCluster.js' });
	const r = mulberry32(11);
	const held = [];
	const edges = [];
	for (let i = 0; i < 200; i++) {
		held.push('P' + String(i).padStart(3, '0'));
		const cited = new Set();
		while (cited.size < 20) cited.add(Math.floor(r() * 100));
		for (const w of cited) edges.push({ from: held[i], to: 'doi:10.1/w' + w });
	}
	const { pairs } = ctx.ZGCluster.coupling(edges, held);
	if (pairs.length < 10000) throw new Error('only ' + pairs.length + ' pairs: not the dense case this is about');
	if (ctx.keyed > edges.length) {
		throw new Error(ctx.keyed + ' strings keyed for ' + edges.length + ' edges and ' + pairs.length + ' pairs');
	}
});

check('the partition recovers subfields that never cite each other', () => {
	const C = loadCluster();
	const { items, edges } = couplingLibrary();
	const r = C.cluster(edges, items);
	const of = r.of;
	if (r.count !== 2) throw new Error('expected two subfields, got ' + r.count);
	if (of.get('AAAA0001') !== of.get('AAAA0003')) throw new Error('split a subfield');
	if (of.get('BBBB0001') !== of.get('BBBB0003')) throw new Error('split a subfield');
	if (of.get('AAAA0001') === of.get('BBBB0001')) throw new Error('merged both subfields');
	// A paper sharing no reference with anything has no subfield. Assigning it
	// one would be the graph inventing a claim about it.
	if (of.has('CCCC0001')) throw new Error('placed an uncoupled paper');
	if (r.unassigned !== 1) throw new Error('unassigned: ' + r.unassigned);
	// Below ~0.3 a partition is mostly the algorithm's own doing; this one is
	// two genuinely separate groups and has to score well clear of that.
	if (!(r.modularity > 0.3)) throw new Error('modularity ' + r.modularity.toFixed(3));
});

check('the same library partitions the same way however it arrives', () => {
	const C = loadCluster();
	const { items, edges } = couplingLibrary();
	const a = C.cluster(edges, items);
	// Louvain is order-sensitive by nature. Here that would show as a graph
	// repainting itself in different colours on a rebuild that changed nothing,
	// so the module sorts its way out of it -- and this is what says so.
	const b = C.cluster(edges.slice().reverse(), items.slice().reverse());
	for (const [key, label] of a.of) {
		if (b.of.get(key) !== label) throw new Error(key + ': ' + label + ' vs ' + b.of.get(key));
	}
	if (a.of.size !== b.of.size) throw new Error('different populations placed');
});

check('a cluster is named after what its members share', () => {
	const C = loadCluster();
	const { items, edges } = couplingLibrary();
	const of = C.cluster(edges, items).of;
	const nv = of.get('AAAA0001');
	const qec = of.get('BBBB0001');
	// The name has to come from the terms the cluster agrees on, not from any
	// one title -- and a phrase beats its own words when both say the same
	// thing, because "error correction" names a field and "correction" does not.
	if (!/magnetometry/.test(nv)) throw new Error('NV cluster named ' + nv);
	if (!/error correction/.test(qec)) throw new Error('QEC cluster named ' + qec);
	if (nv === qec) throw new Error('both clusters got one name');
});

check('two clusters never end up under one name', () => {
	const C = loadCluster();
	// Same title word for word in both groups, coupled to different literatures.
	const items = [];
	const edges = [];
	for (const [group, ref] of [['DDDD', 'doi:d'], ['EEEE', 'doi:e']]) {
		for (let i = 0; i < 3; i++) {
			const key = group + '000' + i;
			items.push({ key, title: 'Quantum sensing protocols' });
			edges.push({ from: key, to: ref + '1' });
			edges.push({ from: key, to: ref + '2' });
		}
	}
	const r = C.cluster(edges, items);
	if (r.count !== 2) throw new Error('expected two clusters, got ' + r.count);
	// One name for two clusters would be one colour and one legend row: the
	// screen would say they are the same group, and the filter mask naming that
	// value would select both.
	if (r.sizes.size !== 2) throw new Error('two clusters share a name: ' + [...r.sizes.keys()]);
});

// --- the gap list (content/graphGaps.js) ------------------------------------

/** Same trick as loadScale(): evaluate the content-page script as a browser would. */
function loadGaps() {
	const src = fs.readFileSync(path.join(addonDir, 'content/graphGaps.js'), 'utf8');
	const ctx = {};
	vm.createContext(ctx);
	vm.runInContext(src, ctx, { filename: 'graphGaps.js' });
	if (!ctx.ZGGaps) throw new Error('graphGaps.js did not publish ZGGaps');
	return ctx.ZGGaps;
}

check('a gap is ranked by how hard the library leans on it, not by fame', () => {
	const G = loadGaps();
	// The landmark everybody cites against the obscure thing four of your own
	// papers quietly depend on. Ranked on the local count alone the landmark
	// wins, and that is the one answer nobody needs: you know about it, and not
	// holding a famous paper is a decision rather than an oversight.
	const edges = [];
	for (let i = 0; i < 5; i++) edges.push({ from: 'HELD000' + i, to: 'doi:famous' });
	for (let i = 0; i < 4; i++) edges.push({ from: 'HELD000' + i, to: 'doi:obscure' });
	const externals = [
		{ key: 'doi:famous', ns: 'doi', id: '10.1/famous', citedByGlobal: 41000 },
		{ key: 'doi:obscure', ns: 'doi', id: '10.1/obscure', citedByGlobal: 90 },
	];
	const { rows } = G.rank(edges, externals);
	if (rows[0].key !== 'doi:obscure') throw new Error('fame won: ' + rows.map(r => r.key).join());
	// Discounted, never cancelled: enough local citers still beats any fame.
	for (let i = 5; i < 12; i++) edges.push({ from: 'HELD00' + i, to: 'doi:famous' });
	if (G.rank(edges, externals).rows[0].key !== 'doi:famous') {
		throw new Error('twelve citers should outrank four whatever the fame');
	}
});

check('with nothing looked up the ranking is plainly the local count', () => {
	const G = loadGaps();
	// No enrichment means no count to discount by, and the honest answer to the
	// question asked without one is "most cited here" -- not a silent reordering
	// by a number that is not there.
	const edges = [];
	for (let i = 0; i < 4; i++) edges.push({ from: 'HELD000' + i, to: 'doi:a' });
	for (let i = 0; i < 2; i++) edges.push({ from: 'HELD000' + i, to: 'doi:b' });
	const rows = G.rank(edges, [
		{ key: 'doi:b', ns: 'doi', id: '10.1/b' },
		{ key: 'doi:a', ns: 'doi', id: '10.1/a' },
	]).rows;
	if (rows.map(r => r.key).join() !== 'doi:a,doi:b') throw new Error(rows.map(r => r.key).join());
	// An unresolved count and a resolved zero are the same score by
	// construction; neither is allowed to read as the other's opposite.
	if (G.score(4, null) !== G.score(4, 0)) throw new Error('unresolved and zero diverged');
});

check('the citer count comes from the edges handed in, not the build total', () => {
	const G = loadGaps();
	// The build counted this over every strategy at full confidence. By the time
	// the list is drawn the user may have switched one off, and a row claiming
	// nine citers over a graph that now shows two is a row nobody can check.
	const edges = [
		{ from: 'HELD0001', to: 'doi:x' },
		{ from: 'HELD0002', to: 'doi:x' },
		// A duplicate pair must not count as a second citer.
		{ from: 'HELD0002', to: 'doi:x' },
	];
	const { rows } = G.rank(edges, [{ key: 'doi:x', ns: 'doi', id: '10.1/x', citedBy: 9 }]);
	if (rows[0].citedBy !== 2) throw new Error('citedBy ' + rows[0].citedBy);
	if (rows[0].citers.join() !== 'HELD0001,HELD0002') throw new Error(rows[0].citers.join());
});

check('single-citation noise stays out of the list', () => {
	const G = loadGaps();
	// 3,172 works are cited exactly once on the sample library, and a lone
	// harvested DOI is as likely to be a licence URL as a reference.
	const edges = [{ from: 'HELD0001', to: 'doi:once' }, { from: 'HELD0001', to: 'doi:twice' },
		{ from: 'HELD0002', to: 'doi:twice' }];
	const externals = [{ key: 'doi:once', ns: 'doi', id: '10.1/once' },
		{ key: 'doi:twice', ns: 'doi', id: '10.1/twice' }];
	const { rows, total } = G.rank(edges, externals);
	if (rows.length !== 1 || rows[0].key !== 'doi:twice') throw new Error('floor let noise through');
	if (total !== 1) throw new Error('total counts what the floor kept: ' + total);
	// And the floor is a choice, not a law -- the CLI and a future control can
	// ask for the tail.
	if (G.rank(edges, externals, { minCitedBy: 1 }).rows.length !== 2) throw new Error('floor not adjustable');
});

check('a gap says which subfield is leaning on it, or that several are', () => {
	const G = loadGaps();
	const clusterOf = new Map([
		['HELD0001', 'error correction'], ['HELD0002', 'error correction'],
		['HELD0003', 'magnetometry'],
	]);
	const edges = [
		{ from: 'HELD0001', to: 'doi:qec' }, { from: 'HELD0002', to: 'doi:qec' },
		{ from: 'HELD0001', to: 'doi:both' }, { from: 'HELD0003', to: 'doi:both' },
	];
	const externals = [{ key: 'doi:qec', ns: 'doi', id: '10.1/qec' },
		{ key: 'doi:both', ns: 'doi', id: '10.1/both' }];
	const by = new Map(G.rank(edges, externals, { clusterOf }).rows.map(r => [r.key, r.subfields]));
	// One subfield owning a gap is a hole in that subfield and can be named.
	if (by.get('doi:qec').top !== 'error correction') throw new Error(JSON.stringify(by.get('doi:qec')));
	// An even split is the collection's common ground, and claiming either half
	// owned it would be picking one at random.
	if (by.get('doi:both').top !== null) throw new Error('named an owner for a split gap');
	if (by.get('doi:both').spread !== 2) throw new Error('spread ' + by.get('doi:both').spread);
});

check('a work its source has no record of is left out of the gap list', () => {
	const G = loadGaps();
	// Four papers cite a deleted OpenAlex work. With no name it is a bare ID,
	// and with no fame to discount by it would top the list.
	const edges = [];
	for (let i = 0; i < 4; i++) edges.push({ from: 'HELD000' + i, to: 'openalex:W4285719527' });
	for (let i = 0; i < 3; i++) edges.push({ from: 'HELD000' + i, to: 'doi:real' });
	const r = G.rank(edges, [
		{ key: 'openalex:W4285719527', ns: 'openalex', id: 'W4285719527', gone: true },
		{ key: 'doi:real', ns: 'doi', id: '10.1/real', title: 'A real paper', citedByGlobal: 50 },
	]);
	if (r.rows.map(x => x.key).join() !== 'doi:real') throw new Error(r.rows.map(x => x.key).join());
	if (r.total !== 1) throw new Error('total counted a gone work: ' + r.total);
	// Not yet looked up is not gone: with the lookup off, a bare ID is listed.
	const off = G.rank(edges, [{ key: 'openalex:W4285719527', ns: 'openalex', id: 'W4285719527' }]);
	if (off.rows.length !== 1) throw new Error('an unlooked-up ID was dropped');
});

check('the list is capped but says what it is not showing', () => {
	const G = loadGaps();
	const edges = [];
	const externals = [];
	for (let i = 0; i < 40; i++) {
		const key = 'doi:g' + i;
		externals.push({ key, ns: 'doi', id: '10.1/g' + i });
		edges.push({ from: 'HELD0001', to: key }, { from: 'HELD0002', to: key });
	}
	const r = G.rank(edges, externals, { limit: 5 });
	if (r.rows.length !== 5) throw new Error('cap ignored');
	if (r.total !== 40) throw new Error('total should count every gap over the floor: ' + r.total);
	// Equal scores throughout, so only a stable tie-break keeps the same five at
	// the top between two renders of an unchanged library.
	const again = G.rank(edges.slice().reverse(), externals.slice().reverse(), { limit: 5 });
	if (r.rows.map(x => x.key).join() !== again.rows.map(x => x.key).join()) {
		throw new Error('order moved on reshuffled input');
	}
});

check('a row of the gap list carries the canvas\'s four gestures', async () => {
	const gapsPane = require_('./lib/gapsPane.js');
	const { made, win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-21');
	Zotero.Prefs = { get: () => 400, set: () => {} };

	let told = null;
	gapsPane.open(entry, on => {
		told = on;
	});
	const deck = made.find(el => el.localName === 'deck');
	const box = entry.itemPane.gaps.box;
	if (deck.selectedPanel !== box) throw new Error('opening did not show the list');
	if (told !== true) throw new Error('the page was never told the list was up');

	const sent = [];
	gapsPane.rows(entry, {
		rows: [
			{ key: 'doi:a', ns: 'doi', id: '10.1/a', citedBy: 3, citers: ['HELD1', 'HELD2', 'HELD3'] },
			{ key: 'doi:b', ns: 'doi', id: '10.1/b', citedBy: 2, citers: ['HELD1', 'HELD4'] },
		],
		total: 2,
	}, msg => sent.push(msg));
	const rows = box.querySelectorAll('.zg-gap-row');
	if (rows.length !== 2) throw new Error('rows drawn: ' + rows.length);

	// One click lights the row's ghost, two isolate it, and Ctrl (Cmd) on
	// either adds to what is lit rather than starting again -- the canvas's own
	// four, over the one node the row stands for. What each MEANS is the
	// page's; this end says which was made and which row made it, and nothing
	// else: the citers are the ghost's own neighbours and lighting them is what
	// isolating already does.
	rows[0].fire('click', {});
	rows[0].fire('dblclick', { ctrlKey: true });
	rows[1].fire('keydown', { key: 'Enter', preventDefault: () => {} });
	if (sent.length !== 3) throw new Error('messages: ' + JSON.stringify(sent));
	const [one, two, three] = sent;
	if (one.type !== 'gaps-focus' || one.key !== 'doi:a' || one.isolate || one.add) {
		throw new Error('a plain click: ' + JSON.stringify(one));
	}
	if ('citers' in one) throw new Error('a row is one node, not a set of them');
	if (!two.isolate || !two.add) throw new Error('Ctrl-double-click: ' + JSON.stringify(two));
	if (three.key !== 'doi:b' || three.isolate || three.add) {
		throw new Error('Enter is the click: ' + JSON.stringify(three));
	}

	// Which rows are lit is the page's answer, not this side's: it holds the
	// pick, and a ghost picked on the canvas lights its row from that end with
	// no click made in the list at all.
	gapsPane.marks(entry, { keys: ['doi:b'] });
	if (rows[0].classList.contains('lit')) throw new Error('an unlit row was marked');
	if (!rows[1].classList.contains('lit')) throw new Error('a lit row was not marked');
	// And a mark that has just appeared is scrolled to, since the row it lands
	// on can be below the fold of a list of twenty-five.
	if (!rows[1].scrolledIntoView) throw new Error('a newly marked row was left off screen');
	// A mark that was already there is not: nothing moved for the reader.
	rows[1].scrolledIntoView = null;
	gapsPane.marks(entry, { keys: ['doi:b'] });
	if (rows[1].scrolledIntoView) throw new Error('a standing mark scrolled the list again');
	// And the marks land again on the rows a redraw brings back.
	gapsPane.rows(entry, {
		rows: [{ key: 'doi:b', ns: 'doi', id: '10.1/b', citedBy: 2, citers: ['HELD1'] }],
		total: 1,
	}, () => {});
	const redrawn = box.querySelectorAll('.zg-gap-row');
	if (redrawn.length !== 1) throw new Error('a redraw left the old rows behind');
	if (!redrawn[0].classList.contains('lit')) throw new Error('the marks went out under a redraw');
});

check('nothing a selection does takes the deck out from under the gap list', async () => {
	const itemPane = require_('./lib/itemPane.js');
	const gapsPane = require_('./lib/gapsPane.js');
	const { made, win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-22');
	const paper = id => ({
		id, libraryID: 1, parentItem: false, deleted: false,
		isNote: () => false, isRegularItem: () => true,
	});
	const show = (ids, opts) => {
		Zotero.Items = itemsByID(paper);
		Zotero.Libraries = { get: () => ({ editable: true }) };
		Zotero.Prefs = { get: () => 400, set: () => {} };
		return itemPane.show(entry, ids, opts);
	};

	Zotero.Prefs = { get: () => 400, set: () => {} };
	gapsPane.open(entry, () => {});
	const deck = made.find(el => el.localName === 'deck');
	const box = entry.itemPane.gaps.box;

	// Every gesture made while this list is up moves the selection -- a row
	// picks its ghost, the same ghost clicked on the canvas picks it from the
	// other end, empty canvas clears the pick, a rebuild restates the count --
	// and unpinned, each of them would close the list. So none of them may.
	await show([11], {});
	const details = made.find(el => el.localName === 'item-details');
	if (deck.selectedPanel !== box) throw new Error('a selected paper closed the list');
	if (details.item.id !== 11) throw new Error('the paper was not drawn behind the list');

	// Including the empty selection a click on the canvas makes, which is the
	// one that closed the list every time the graph was given back.
	await show([], 27);
	const message = made.find(el => el.localName === 'item-message-pane');
	if (deck.selectedPanel !== box) throw new Error('clearing the selection closed the list');

	// Closing the list is what the pin was holding out for, and what comes up
	// is whatever the selection last became underneath it.
	gapsPane.close(entry);
	if (deck.selectedPanel !== message) throw new Error('closing did not hand back the selection');

	// Unpinned, the deck is core's again: a selection takes it as it always did.
	await show([12], {});
	if (deck.selectedPanel !== details) throw new Error('a closed list still holds the deck');
	if (details.item.id !== 12) throw new Error('the second paper never arrived');
});

check('closing the gap list hands back the page it was opened over', async () => {
	const itemPane = require_('./lib/itemPane.js');
	const gapsPane = require_('./lib/gapsPane.js');
	const { made, win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-23');
	const show = (ids, opts) => {
		Zotero.Items = itemsByID(id => ({ id, libraryID: 1, parentItem: false, deleted: false, isNote: () => false }));
		Zotero.Libraries = { get: () => ({ editable: true }) };
		Zotero.Prefs = { get: () => 400, set: () => {} };
		return itemPane.show(entry, ids, opts);
	};

	// Nothing picked, so the pane is saying how much there is to pick from.
	await show([], { inView: 27 });
	const deck = made.find(el => el.localName === 'deck');
	const message = made.find(el => el.localName === 'item-message-pane');
	if (deck.selectedPanel !== message) throw new Error('the pane did not open on the count');

	// The list opened and closed again with the selection left alone. Only a
	// page drawn WHILE the list was up used to be remembered, so this came back
	// on core's item pane -- whatever paper was last looked at, with none picked.
	gapsPane.open(entry, () => {});
	gapsPane.close(entry);
	if (deck.selectedPanel !== message) throw new Error('closing the list put a paper up that nobody picked');

	// And with a filter moved in between, which restates the count and nothing
	// else: still the count, and the new one.
	gapsPane.open(entry, () => {});
	await show([], { inView: 4 });
	if (deck.selectedPanel === message) throw new Error('a restated count closed the list');
	gapsPane.close(entry);
	if (deck.selectedPanel !== message) throw new Error('closing after a filter moved put a paper up');
	if (message.rendered.l10nArgs.count !== 4) throw new Error('the count behind the list went stale');
});

check('the gap list\'s close button says what it is, to the eye and to a reader', async () => {
	await l10nReady;
	const gapsPane = require_('./lib/gapsPane.js');
	const { made, win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-24');
	Zotero.Prefs = { get: () => 400, set: () => {} };
	gapsPane.open(entry, () => {});
	const box = entry.itemPane.gaps.box;
	const close = box.querySelector('.zg-gaps-close');
	if (!close) throw new Error('no close button');
	// It had a tooltip and nothing else: no label, no image, and a class no rule
	// was written for -- a button with nothing to draw.
	if (!/^chrome:\/\/zotero\/skin\/.+\.svg$/.test(close.getAttribute('image') || '')) {
		throw new Error('nothing to draw: image=' + close.getAttribute('image'));
	}
	// Zotero's icons paint with context-fill, which is nothing without these.
	if (!/fill/.test(close.style.props['-moz-context-properties'] || '') || !close.style.props.fill) {
		throw new Error('the icon has no colour to paint itself with');
	}
	if (close.getAttribute('aria-label') !== 'Close') throw new Error('no name: ' + close.getAttribute('aria-label'));
	if (close.getAttribute('label')) throw new Error('a label is printed beside the picture');
	const sheet = made.find(el => el.localName === 'style' && el.textContent.includes('.zg-gaps-head'));
	if (!sheet || !sheet.textContent.includes('.zg-gaps-close')) throw new Error('the class has no rule');
	// And it still closes.
	const deck = made.find(el => el.localName === 'deck');
	close.fire('command', {});
	if (deck.selectedPanel === box) throw new Error('the button did not close the list');
});

check('a gap payload that changes nothing leaves the rows on screen alone', async () => {
	const gapsPane = require_('./lib/gapsPane.js');
	const { win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-25');
	Zotero.Prefs = { get: () => 400, set: () => {} };
	gapsPane.open(entry, () => {});
	const box = entry.itemPane.gaps.box;
	const sent = [];
	const payload = (over = {}) => ({
		rows: [
			{ key: 'doi:a', ns: 'doi', id: '10.1/a', citedBy: 3, ...over },
			{ key: 'doi:b', ns: 'doi', id: '10.1/b', citedBy: 2 },
		],
		total: 2,
		lookup: true,
	});
	const draw = over => gapsPane.rows(entry, payload(over), msg => sent.push(msg));

	draw();
	const first = box.querySelectorAll('.zg-gap-row');
	gapsPane.marks(entry, { keys: ['doi:b'] });
	// The page pushes on every render, and most renders change nothing here.
	// Rebuilding twenty-five rows for each took the keyboard focus off whichever
	// row had it, and the reader's place in the list with it.
	draw();
	const again = box.querySelectorAll('.zg-gap-row');
	if (again.length !== 2 || again[0] !== first[0] || again[1] !== first[1]) {
		throw new Error('an unchanged list was rebuilt');
	}
	if (!again[1].classList.contains('lit')) throw new Error('the marks did not survive');

	// A payload that does say something else is drawn.
	draw({ citedBy: 4 });
	const changed = box.querySelectorAll('.zg-gap-row');
	if (changed[0] === first[0]) throw new Error('a changed list was left as it was');
	if (changed[0].querySelector('.zg-gap-count').textContent !== '4') throw new Error('the new count was not drawn');

	// The + is the one thing a row changes by itself: pressed, it waits. An add
	// that ends without a rebuild is answered with the very same rows, and that
	// payload is what has to give the button back.
	const plus = changed[0].querySelector('.zg-gap-add');
	plus.fire('command', { stopPropagation() {} });
	if (!plus.disabled || sent[0].type !== 'add-item') throw new Error('the + did not ask for the add');
	draw({ citedBy: 4 });
	const settled = box.querySelectorAll('.zg-gap-row')[0].querySelector('.zg-gap-add');
	if (settled.disabled) throw new Error('a row whose + was pressed stayed dead after the add settled');
});

/**
 * A popover shown and hidden through the `hidden` attribute is defeated by its
 * own `display:` rule: an author rule beats the UA stylesheet's

 * `[hidden] { display: none }`, so the element is simply always on screen and
 * the code that "hides" it sets an attribute nothing reads. #group shipped that
 * way once -- visible from the moment the tab opened, with a Done button that
 * did nothing -- and every other floating element in the page had already hit
 * it and grown the same one-line rule. Cheap to assert, invisible until it
 * bites, and it bites in the one place a test cannot look: the screen.
 */
check('nothing hidden by attribute is left visible by its own display rule', () => {
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const css = fs.readFileSync(path.join(addonDir, 'content/graph.css'), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '');

	// Everything the page hides: markup that starts hidden, plus whatever
	// graph.js assigns .hidden on, through the `let elFoo = el('foo')` handles.
	const ids = new Set();
	for (const m of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*\bhidden="hidden"/g)) ids.add(m[1]);
	for (const m of html.matchAll(/<[^>]*\bhidden="hidden"[^>]*\bid="([^"]+)"/g)) ids.add(m[1]);
	const byVar = new Map();
	for (const m of js.matchAll(/let (\w+) = el\('([^']+)'\)/g)) byVar.set(m[1], m[2]);
	for (const m of js.matchAll(/(\w+)\.hidden = /g)) {
		if (byVar.has(m[1])) ids.add(byVar.get(m[1]));
	}
	if (ids.size < 5) throw new Error('found only ' + ids.size + ' hidden elements; the scan is broken');

	// One pass over the sheet, collecting three things: which ids a rule names
	// directly and gives a display to, which ids are guarded against it, and --
	// because a display can reach an element without naming it -- which TAGS
	// and CLASSES any rule gives a display to. #recursive-label is the case
	// that wanted the third: it takes its display:flex from `.section label`,
	// so a scan looking only for a `#recursive-label { display }` rule would
	// have found nothing and passed while the control stayed on screen.
	// Both halves are collected the same way, because a display and the guard
	// that beats it can each reach an element by name, by tag or by class:
	// #empty-recursive is guarded by its own id, #pane-toggle by
	// `#bar > button[hidden]`, and #recursive-label takes its display from
	// `.section label` and needs a guard of its own. The last simple selector
	// is the part that has to match the element itself; everything before it is
	// context, and context is not checked -- an over-strict miss here is a rule
	// someone has to write, which is the safe direction.
	const give = { ids: new Set(), tags: new Set(), classes: new Set() };
	const guard = { ids: new Set(), tags: new Set(), classes: new Set() };
	for (const rule of css.split('}')) {
		const [selectors, body] = rule.split('{');
		if (!body) continue;
		if (!/(^|[^-\w])display\s*:/.test(body)) continue;
		const hides = /(^|[^-\w])display\s*:\s*none/.test(body);
		for (const sel of selectors.split(',').map(s => s.trim())) {
			const last = sel.split(/[\s>+~]+/).filter(Boolean).pop() || '';
			const qualified = /\[hidden\]/.test(last);
			// A rule that fires only while hidden and sets display:none IS the
			// guard; anything else is a display the guard has to beat.
			const into = qualified && hides ? guard : (qualified ? null : give);
			if (!into) continue;
			const bare = last.replace(/\[[^\]]*\]|:[\w-]+(\([^)]*\))?/g, '');
			const id = bare.match(/^#([\w-]+)$/);
			if (id) into.ids.add(id[1]);
			const tag = bare.match(/^([a-z][\w-]*)/);
			if (tag) into.tags.add(tag[1]);
			for (const c of bare.matchAll(/\.([\w-]+)/g)) into.classes.add(c[1]);
		}
	}

	// What each hidden element actually is, so a tag or class rule on either
	// side can be seen to reach it.
	const displayed = new Set();
	const guarded = new Set();
	for (const id of ids) {
		const open = html.match(new RegExp('<[a-z][\\w-]*\\b[^>]*\\bid="' + id + '"[^>]*>'));
		if (!open) continue;
		const tag = open[0].match(/^<([a-z][\w-]*)/)[1];
		const cls = open[0].match(/\bclass="([^"]*)"/);
		const classes = cls ? cls[1].split(/\s+/).filter(Boolean) : [];
		const reaches = set => set.ids.has(id) || set.tags.has(tag)
			|| classes.some(c => set.classes.has(c));
		if (reaches(give)) displayed.add(id);
		if (reaches(guard)) guarded.add(id);
	}

	const bad = [...displayed].filter(id => !guarded.has(id));
	if (bad.length) {
		throw new Error('#' + bad.join(', #') + ': something gives it a display but no '
			+ '#id[hidden] rule takes it away, so the hidden attribute will not hide it');
	}
});

/**
 * Zotero's --material-* border variables hold a whole shorthand -- panedivider
 * is "1px solid var(--color-panedivider)", not a colour -- so wrapping one in
 * another shorthand produces "1px solid 1px solid #dadada", which the parser
 * throws away. The rule then does nothing, silently, and a missing hairline is
 * exactly the kind of thing you stop seeing after the third look at a
 * screenshot. Both mistakes below shipped.
 */
check('a Zotero border variable is used as the shorthand it is', () => {
	// content/graph.css is on this list because the graph page carries copies
	// of these variables now: they are declared there rather than inherited,
	// which does not make the shorthand any less of a shorthand.
	for (const name of ['lib/splitPane.js', 'lib/itemPane.js', 'lib/gapsPane.js',
		'content/graph.css']) {
		const src = fs.readFileSync(path.join(addonDir, name), 'utf8')
			// Comments talk about the wrong version on purpose.
			.replace(/\/\*[\s\S]*?\*\//g, '');
		for (const m of src.matchAll(/([\w-]+)\s*:\s*([^;\n]*var\(--material-(?:panedivider|border-[\w-]+)\)[^;\n]*)/g)) {
			const [, prop, value] = m;
			if (/\d|solid|dashed|none/.test(value.replace(/var\([^)]*\)/g, ''))) {
				throw new Error(name + ': ' + prop + ' nests a border shorthand -- ' + value.trim());
			}
			if (!/^border(-(top|right|bottom|left))?$/.test(prop)) {
				throw new Error(name + ': ' + prop + ' is not a border, and the variable is one');
			}
		}
	}
});

/**
 * A forced colour scheme has to win in BOTH directions.
 *
 * The page follows the OS through a media query, but Zotero's own
 * View > Color Scheme override is not something a content document can see --
 * chrome resolves it and pushes the answer, and the page stamps
 * data-color-scheme. That only works if every media query is guarded with
 * :not([data-color-scheme]): without the guard an OS set to dark beats a window
 * explicitly told to be light, and forcing a scheme works one way only.
 *
 * The failure is silent -- the graph simply keeps the OS's colours -- which is
 * why it is worth a test rather than a look.
 */
check('a forced colour scheme outranks the OS, in both directions', () => {
	const css = fs.readFileSync(path.join(addonDir, 'content/graph.css'), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '');

	const queries = [...css.matchAll(
		/@media\s*\(prefers-color-scheme:\s*(\w+)\)\s*\{\s*([^{]*)\{/g)];
	if (!queries.length) throw new Error('no prefers-color-scheme query at all');
	for (const [, scheme, selector] of queries) {
		if (!selector.includes(':not([data-color-scheme])')) {
			throw new Error('the ' + scheme + ' media query selects "' + selector.trim()
				+ '", which a forced scheme cannot outrank');
		}
	}

	// And every scheme the media queries define has to be reachable by name,
	// or forcing it selects nothing and the page stays light.
	for (const [, scheme] of queries) {
		if (!css.includes(':root[data-color-scheme="' + scheme + '"]')) {
			throw new Error('no :root[data-color-scheme="' + scheme + '"] rule to force ' + scheme);
		}
	}
});

/**
 * The tokens colour what this page draws. What Gecko draws itself -- a
 * <select>, a number field's spinner, an unticked checkbox, a slider's track,
 * the scrollbar -- is painted from the `color-scheme` the element declares, and
 * the page declared none: in a dark Zotero the sidebar was dark text around
 * white menus. So every block that sets the palette also says which scheme it
 * is a palette for, down the same three-way shape the test above holds.
 */
check('the scheme the tokens are for reaches the controls Gecko draws', () => {
	const css = fs.readFileSync(path.join(addonDir, 'content/graph.css'), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '');
	// The declaration block of every rule that sets the page's background token.
	const palettes = [...css.matchAll(/([^{}]*)\{([^{}]*--color-background:\s*#[^{}]*)\}/g)]
		.map(m => ({ selector: m[1].trim(), body: m[2] }));
	if (palettes.length !== 3) throw new Error('expected the three palette blocks, found ' + palettes.length);
	for (const { selector, body } of palettes) {
		const said = body.match(/(?:^|[;\s])color-scheme:\s*(\w+)/);
		if (!said) throw new Error(selector + ' sets a palette and no color-scheme, so native controls keep the OS\'s');
		// #fff is the light background; anything else in here is the dark one.
		const want = /--color-background:\s*#fff\b/.test(body) ? 'light' : 'dark';
		if (said[1] !== want) throw new Error(selector + ' is a ' + want + ' palette declared ' + said[1]);
	}
});

/**
 * A slider's row: the name and the value on one line, the track full width
 * under them.
 *
 * It was one line of three, and the rule that sized the tracks listed them by
 * id -- five ids, written before the three energy sliders existed. Those three
 * took a range input's default width, their names wrapped to three lines, and
 * on a German panel the readout at the end of every row was cut off. So the row
 * is now found by what is in it, and this holds both halves: the rule exists,
 * and every slider in the markup is shaped the way the rule expects -- a name,
 * the input, the value last -- so the next one added is laid out too.
 */
check('a slider row is laid out by what is in it, not by a list of sliders', () => {
	const css = fs.readFileSync(path.join(addonDir, 'content/graph.css'), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '');
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8')
		.replace(/<!--[\s\S]*?-->/g, '');
	const rule = (sel) => {
		const at = css.indexOf(sel + ' {');
		if (at < 0) throw new Error('content/graph.css has no "' + sel + '" rule');
		return css.slice(at + sel.length, css.indexOf('}', at));
	};
	const ROW = '.section label:has(> input[type="range"])';
	if (!/display:\s*grid/.test(rule(ROW))) throw new Error('a slider row is not a grid');
	const track = rule(ROW + ' > input[type="range"]');
	if (!/grid-column:\s*1\s*\/\s*-1/.test(track) || !/width:\s*100%/.test(track)) {
		throw new Error('the track does not run the full width under its name: ' + track.trim());
	}
	if (!/grid-row:\s*1/.test(rule(ROW + ' > span:last-of-type'))) {
		throw new Error('the value is not on the name\'s line');
	}

	const sliders = [...html.matchAll(/<label\b[^>]*>\s*<span\b[^>]*>[^<]*<\/span>\s*<input id="([\w-]+)" type="range"[^>]*\/>\s*<span id="[\w-]+">[^<]*<\/span>\s*<\/label>/g)]
		.map(m => m[1]);
	const all = [...html.matchAll(/<input id="([\w-]+)" type="range"/g)].map(m => m[1]);
	if (all.length < 8) throw new Error('found only ' + all.length + ' sliders; the scan is broken');
	const odd = all.filter(id => !sliders.includes(id));
	if (odd.length) throw new Error('#' + odd.join(', #') + ': not a name, the slider and its value in one label');
	// And none of them is sized by name any more: a list is what went stale.
	const named = all.filter(id => new RegExp('#' + id + '(?![\\w-])').test(css));
	if (named.length) throw new Error('#' + named.join(', #') + ' still sized one by one in graph.css');
});

/**
 * Zotero's View > Density. Chrome reads the pref and the page stamps core's own
 * attribute on its root -- and no rule read it, so the library tightened and
 * the panel beside it did not. The sidebar's spacing is three lengths, and
 * compact has to make each of them smaller AND the rules have to use them.
 */
check('the compact density tightens the sidebar\'s rows', () => {
	const css = fs.readFileSync(path.join(addonDir, 'content/graph.css'), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '');
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	if (!js.includes("root.setAttribute('zoteroUIDensity', props.density)")) {
		throw new Error('the page no longer stamps the density it is told');
	}
	const block = (sel) => {
		const m = css.match(new RegExp('(?:^|\\})\\s*' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}'));
		if (!m) throw new Error('content/graph.css has no "' + sel + '" rule');
		return m[1];
	};
	const px = (body, name) => {
		const m = body.match(new RegExp(name + ':\\s*([\\d.]+)px'));
		if (!m) throw new Error(name + ' is not set in px');
		return Number(m[1]);
	};
	const base = block(':root');
	const compact = block(':root[zoteroUIDensity="compact"]');
	for (const name of ['--zg-gap-row', '--zg-gap-group', '--zg-pad-head']) {
		if (!(px(compact, name) < px(base, name))) throw new Error('compact does not tighten ' + name);
		const used = css.split('var(' + name + ')').length - 1;
		if (!used) throw new Error('nothing is spaced by ' + name + ', so the density changes nothing');
	}
});

/**
 * The icon table in THIRD-PARTY-NOTICES.md is a licence document, not a
 * comment: it is what says which file each shape came from, which is the whole
 * of how this plugin discharges the AGPL's attribution. It has drifted before
 * -- an icon retired from icons.js left its row behind, and the count in the
 * prose above disagreed with both.
 */
check('the icon notices name exactly the icons that ship', () => {
	const icons = new Set(loadIcons().names());
	const md = fs.readFileSync(path.join(addonDir, 'THIRD-PARTY-NOTICES.md'), 'utf8');

	const listed = new Set();
	for (const m of md.matchAll(/^\| `([\w-]+)` \| `(\d+\/universal\/[\w-]+\.svg)` \|$/gm)) {
		listed.add(m[1]);
	}
	// And the table under those, for the ones drawn here rather than copied.
	// Every icon has to be in one or the other: which of the two it is in is the
	// licence question, and an icon in neither is a shape with nothing on the
	// record about where it came from.
	const own = new Set();
	for (const m of md.matchAll(/^\| `([\w-]+)` \| original to this plugin \|$/gm)) {
		own.add(m[1]);
	}
	for (const n of own) {
		if (listed.has(n)) throw new Error(n + ' is claimed by both tables');
	}

	const missing = [...icons].filter(n => !listed.has(n) && !own.has(n)).sort();
	if (missing.length) throw new Error('shipped but not attributed: ' + missing.join(', '));
	const stale = [...listed, ...own].filter(n => !icons.has(n)).sort();
	if (stale.length) throw new Error('attributed but not shipped: ' + stale.join(', '));

	// The prose says how many were COPIED, in words, and that has to be the
	// number of rows in the first table. The ones drawn here are copied from
	// nothing and are counted by neither.
	const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven',
		'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen',
		'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
		'twenty-one', 'twenty-two', 'twenty-three', 'twenty-four', 'twenty-five'];
	const said = md.match(/path data of ([\w-]+) icons/);
	if (!said) throw new Error('the notices no longer say how many icons there are');
	if (WORDS[listed.size] !== said[1]) {
		throw new Error('the notices say ' + said[1] + ' icons; ' + listed.size + ' are copied');
	}
});

/**
 * The edge of a collapsed pane is one hairline, and there are two elements that
 * could draw it: the splitter, and the sidenav's border-inline-start -- which is
 * buried between the pane content and the sidenav until that content goes
 * visibility: collapse, and is then the panel's outer edge.
 *
 * Both ways of getting this wrong have shipped. Letting both draw gave a
 * doubled, visibly darker edge than the library's. Taking core's answer to that
 * -- its [state=collapsed] rules, which park the splitter's line at the far side
 * of 8-10px of splitter -- gave a strip of nothing beside the icons, because
 * core can afford that width only as the grab handle its collapse="after"
 * markup makes it, and this splitter is deliberately not one.
 *
 * So the sidenav draws it and the splitter gets out of the way: no border, and
 * margins that cancel --draggable-size off the same variable core uses, so the
 * density bump on a collapsed splitter cancels itself too.
 */
/**
 * CSS specificity, as the cascade counts it: [ids, classes+attributes+pseudos,
 * types]. `:not(X)` contributes X's own specificity rather than any of its own,
 * which is exactly the part that was miscounted here -- so it is expanded in
 * place before counting.
 */
function specificity(sel) {
	let flat = sel;
	// :not(...) / :is(...) contribute their argument's specificity.
	while (/:(?:not|is)\(/.test(flat)) {
		flat = flat.replace(/:(?:not|is)\(([^()]*)\)/g, '$1');
	}
	const ids = (flat.match(/#[\w-]+/g) || []).length;
	const classes = (flat.match(/\.[\w-]+/g) || []).length
		+ (flat.match(/\[[^\]]*\]/g) || []).length
		+ (flat.match(/:[\w-]+/g) || []).length;
	// Type selectors: bare identifiers not preceded by . # : [ or -
	const types = (flat.replace(/\[[^\]]*\]/g, ' ').match(/(^|[\s>+~])[a-zA-Z][\w-]*/g) || []).length;
	return [ids, classes, types];
}

function outranks(mine, theirs) {
	for (let i = 0; i < 3; i++) {
		if (mine[i] !== theirs[i]) return mine[i] > theirs[i];
	}
	return false;
}

/**
 * The collapse control is one control that changes documents.
 *
 * Open, it is the first .btn of core's <item-pane-sidenav>, drawn in chrome at
 * the top right of the tab. Away, the sidenav has gone with the pane and the
 * last button of the graph page's top bar stands in the same place, drawn in
 * content. Two stylesheets, no shared value, and a mismatch reads as the button
 * jumping sideways as you press it -- which is exactly what shipped, 4px left,
 * from writing the bar's padding as 8px on both ends.
 *
 * Core makes the two agree at 18px from the right-hand edge, and does it the
 * same way twice: 4px of padding plus half of a 28px button.
 *
 *   reader.css   .toolbar { padding-inline: 8px 4px }  .toolbar-button { width: 28px }
 *   zotero.css   item-pane-sidenav { padding: 6px 4px 0 }  .btn { width: 28px }
 *
 * And at 6px from the top, which is the sidenav's padding-top outright and the
 * toolbar's by arithmetic: a 28px button centred in 41px LESS ITS BORDER, which
 * is 40px, starts at 6. That subtraction is the whole of what box-sizing does
 * here -- reader.css declares border-box globally and this file does not, so a
 * 41px copied over without it is 42px tall and starts the button at 6.5, which
 * rounds down to a bar a pixel deep and an icon a pixel low. Both shipped.
 *
 * Nothing in this repository holds the second column of that table, so the
 * numbers are stated here as well as read.
 *
 * The start is core's too and is NOT the same number. Pulling it in to 4px, so
 * that the sidebar's toggle sat the same 18px from its edge as the item pane's
 * sits from the other, was tried and taken out again: a toolbar's left-hand end
 * reads as the start of a row, not as the mirror of its far end, and 8px is
 * where the rest of the application starts one.
 */
check('the collapse button does not move when it changes documents', () => {
	const css = fs.readFileSync(path.join(addonDir, 'content/graph.css'), 'utf8');

	// The declaration block of a rule, by its selector, comments stripped.
	const rule = (sel) => {
		const at = css.indexOf(sel + ' {');
		if (at < 0) throw new Error('content/graph.css no longer has a ' + sel + ' rule');
		return css.slice(at + sel.length, css.indexOf('}', at));
	};
	// The nth px number after a property name in a block.
	const px = (block, prop, nth) => {
		const at = block.indexOf(prop + ':');
		if (at < 0) throw new Error('no ' + prop + ' in ' + block.trim());
		const nums = block.slice(at + prop.length + 1, block.indexOf(';', at))
			.split(' ').filter(Boolean).map(v => parseFloat(v));
		// One value in a padding shorthand is both ends.
		const n = nth < nums.length ? nums[nth] : nums[0];
		if (!Number.isFinite(n)) throw new Error(prop + ' is not px numbers: ' + block.trim());
		return n;
	};

	// 4px + 28/2. Core's sidenav arrives at the same 18 from the same two parts.
	const SIDENAV_INSET = 4 + 28 / 2;
	const end = px(rule('#bar'), 'padding-inline', 1);
	const button = px(rule('#bar > button'), 'width', 0);
	const inset = end + button / 2;
	if (inset !== SIDENAV_INSET) {
		throw new Error('the button jumps ' + (inset - SIDENAV_INSET) + 'px sideways as the pane '
			+ 'opens: the bar puts its centre ' + inset + 'px from the edge and the sidenav it '
			+ 'hands over to puts its own at ' + SIDENAV_INSET + 'px');
	}

	// The start is core's too, and is NOT the same number -- see reader.css.
	if (px(rule('#bar'), 'padding-inline', 0) !== 8) {
		throw new Error('the sidebar toggle no longer starts where a toolbar starts');
	}

	// Vertically. 41px is core's number, but only border-box turns it into the
	// 40px of content that puts the button at the sidenav's 6px.
	const SIDENAV_TOP = 6;
	const bar = rule('#bar');
	if (!bar.includes('box-sizing: border-box')) {
		throw new Error('the bar is a pixel taller than the toolbar it was copied from: '
			+ 'reader.css declares box-sizing border-box for every element and this file '
			+ 'does not, so its 41px excludes the border-bottom instead of containing it');
	}
	const content = px(bar, 'height', 0) - 1;
	const top = (content - button) / 2;
	if (top !== SIDENAV_TOP) {
		throw new Error('the button drops ' + (top - SIDENAV_TOP) + 'px as the pane closes: '
			+ 'the bar starts it ' + top + 'px down and the sidenav it takes over from '
			+ 'starts its own at ' + SIDENAV_TOP + 'px');
	}
});
check('a collapsed panel leaves no edge and no strip', () => {
	const src = fs.readFileSync(path.join(addonDir, 'lib', 'splitPane.js'), 'utf8');
	const rule = /\n\t([^\n{]*\[state="collapsed"\][^\n{]*)\{([^}]*)\}/.exec(src);
	if (!rule) throw new Error('nothing styles the splitter of a collapsed pane');
	const selector = rule[1].trim();
	const body = rule[2].replace(/\/\*[\s\S]*?\*\//g, '');

	// The rule this one exists to beat, verbatim from Zotero's stylesheet. It
	// sets border-left and drops the negative margins, which is a hairline and
	// a protruding strip respectively -- both right for the library, where a
	// collapsed item pane leaves a sidenav for them to belong to, and both
	// wrong here, where the panel is gone and the graph runs to the edge.
	const CORE = 'splitter:not([orient=vertical])[substate=after][state=collapsed]';
	const mine = specificity(selector);
	const theirs = specificity(CORE);
	if (!outranks(mine, theirs)) {
		throw new Error('core\'s rule outranks this one, so every declaration in it is dead: '
			+ selector + ' is ' + mine.join(',') + ' against ' + theirs.join(',')
			+ '. The :not() argument counts toward the middle column, which is what was missed.');
	}

	// Core's [state=collapsed] rule sets border-left; there is no panel on the
	// far side of it any more, so the splitter must draw nothing.
	if (!/\bborder\s*:\s*0\b/.test(body)) {
		throw new Error('the splitter still draws an edge for a panel that is not there: ' + body.trim());
	}
	// And core drops the negative margins there, which is what turns
	// --draggable-size into real width. Both have to come back, and off the
	// variable rather than a number, or the density bump reopens the gap.
	for (const side of ['margin-left', 'margin-right']) {
		if (!new RegExp(side + '\\s*:').test(body)) {
			throw new Error('a collapsed splitter takes real width again: no ' + side);
		}
	}
	if (!/margin-left\s*:\s*calc\(1px - var\(--draggable-size\)\)/.test(body)) {
		throw new Error('the width is cancelled by a number, not by --draggable-size, '
			+ 'so a density change reopens the gap: ' + body.trim());
	}
});

/**
 * A flag has to take its press before the two layers underneath it do: d3-zoom
 * reads a left drag on the canvas as a pan, and force-graph raises a background
 * click on the way up that gives the whole graph back. Registered in the bubble
 * phase, or swallowing with anything short of stopImmediatePropagation -- which
 * is what it takes, force-graph's own listeners being on the container itself
 * and registered later -- the gesture is lost to the layer beneath and a flag
 * simply cannot be picked up. Nothing about that is visible in the source.
 */
check('a flag takes the press before the canvas does', () => {
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const after = (needle, n) => {
		const i = js.indexOf(needle);
		return i < 0 ? '' : js.slice(i, i + n);
	};
	for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
		if (!after("elGraph.addEventListener('" + type + "', ", 60).includes(', true)')) {
			throw new Error(type + ' is not taken on the container in the capture phase');
		}
	}
	// The compatibility mouse events are the same press arriving twice, and
	// d3-zoom listens for the second of them rather than the first.
	if (!after("['mousedown', 'mousemove', 'mouseup']", 140).includes('addEventListener(type, flagGuard, true)')) {
		throw new Error('the mouse events are not guarded while a flag is being dragged');
	}
	if (!after('function swallow(e) {', 140).includes('stopImmediatePropagation()')) {
		throw new Error('a swallowed press still reaches the listeners beside it');
	}
});

/**
 * Right-clicking a node mid-drag ends the drag and opens the menu, but the left
 * button is still down: the press that began the drag outlives the gesture it
 * started. force-graph raises its clicks from its own pointerup handler, gated
 * on a drag flag it dropped the moment the right button ended the gesture -- so
 * that release arrives as an ordinary click on whatever is under the pointer,
 * which dismisses the menu, isolates the node, and drops the hold keeping it
 * where the user put it. Moving onto the menu first was the only thing that
 * avoided it, by taking the release off the canvas, and no user should have to
 * know that.
 *
 * Nothing about the sequence is visible in the source, so what is asserted here
 * is that both clicks ask first, and that the flag they read has two ways out.
 */
check('the release that ends a right-clicked drag is not a click', () => {
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const after = (needle, n) => {
		const i = js.indexOf(needle);
		return i < 0 ? '' : js.slice(i, i + n);
	};
	// The node's click is a function of its own, handed to force-graph by name.
	if (!js.includes('fg.onNodeClick(nodeClicked);')) throw new Error('force-graph is not handed nodeClicked()');
	for (const handler of ['function nodeClicked(', 'fg.onBackgroundClick(']) {
		if (!after(handler, 120).includes('if (spentPress()) return;')) {
			throw new Error(handler + ') acts on the click that ends a right-clicked drag');
		}
	}
	// Marked where the menu opens, and only while the left button is still down.
	if (!after('menuPress = ', 40).includes('event.buttons & 1')) {
		throw new Error('the press is marked without checking that it is still held');
	}
	// A release that lands on the menu raises no click at all, so the flag needs
	// a second way out or it eats the next real one.
	if (!/function notePress\(e\) \{\s*menuPress = false;/.test(js)
		|| !js.includes("window.addEventListener('pointerdown', notePress, true);")) {
		throw new Error('a spent press with no click of its own is never cleared');
	}
});

/**
 * A double click on a node is three events the graph acts on: two clicks
 * force-graph raises for itself and the DOM dblclick that follows them. Left
 * alone the second click undoes what the first one did -- pickOnly() on the
 * node it just picked clears the pick -- so the gesture flashed a ring on and
 * straight back off on its way to isolating the neighbourhood.
 *
 * The fix leans on an ordering nothing in the source shows: force-graph raises
 * its clicks from a requestAnimationFrame scheduled in pointerup, and the
 * dblclick is dispatched in the same task as that pointerup, so the swallow can
 * still be armed from the dblclick handler and the disarm, scheduled a frame
 * later, always runs behind the click it is guarding.
 */
check('a double click rings the node once, not on and off again', () => {
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const after = (needle, n) => {
		const i = js.indexOf(needle);
		return i < 0 ? '' : js.slice(i, i + n);
	};
	if (!after('function nodeClicked(', 220).includes('if (spentDouble()) return;')) {
		throw new Error('the second click of a double click still picks, undoing the first');
	}
	// Armed before the isolate, which is what the ordering above buys.
	const dbl = after("elGraph.addEventListener('dblclick'", 260);
	if (dbl.indexOf('armDouble();') < 0 || dbl.indexOf('armDouble();') > dbl.indexOf('Isolate(')) {
		throw new Error('the dblclick handler does not arm the swallow before it isolates');
	}
	// One frame only: a double click force-graph raises no second click for
	// must not leave the next real one to be eaten.
	if (!after('function armDouble()', 140).includes('requestAnimationFrame')) {
		throw new Error('an armed swallow has no way out but the click it is waiting for');
	}
});

/**
 * The dblclick handler isolates whatever hoverNode says the pointer is over,
 * and force-graph only reports a hover when the object under the pointer
 * CHANGES. zgSetData() used to clear hoverNode on every payload, and the node
 * objects are reused across renders -- so for a pointer resting on a node,
 * nothing ever said so again. A double click after a build phase had landed
 * found no node, armed no swallow, and its two clicks picked the paper and
 * unpicked it. Seen in the real page: the pane was told [146] and then [].
 */
check('a payload does not forget the node the pointer is resting on', () => {
	const A = { id: 'A' };
	const B = { id: 'B' };
	const page = liftPage({ functions: ['keepHover'], globals: { hoverNode: A, drawnNodes: [A, B] } });
	page.keepHover();
	if (page.hoverNode !== A) throw new Error('a node that is still drawn stopped being the one hovered');
	// Masked out, or gone from the payload: force-graph will say what is there now.
	page.drawnNodes = [B];
	page.keepHover();
	if (page.hoverNode !== null) throw new Error('a node nobody draws is still the one hovered');
	// Replaced under its id -- a ghost adopted and back again -- is a different object.
	page.hoverNode = A;
	page.drawnNodes = [{ id: 'A' }, B];
	page.keepHover();
	if (page.hoverNode !== null) throw new Error('the hover outlived the object it was on');

	// Asked once the payload is drawn, and nothing clears it outright before that.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const body = js.slice(js.indexOf('window.zgSetData = function'), js.indexOf('function keepHover()'));
	if (/hoverNode = null/.test(body)) throw new Error('zgSetData() still forgets the hover on every payload');
	const at = body.indexOf('keepHover();');
	if (at < 0 || at < body.lastIndexOf('\t\trender();')) throw new Error('the hover is not checked against what render() drew');
});

/**
 * A row chosen out of the search list is a click on that node, reached from a
 * list: centre it, ring it, describe it in the pane. It isolated the paper as
 * well -- left over from when a click did -- so every search dimmed the rest of
 * the graph and replaced whatever neighbourhoods had been lit on purpose.
 */
check('going to a search result picks the paper and leaves the isolation alone', () => {
	let isolations = 0;
	let pick = null;
	let centred = null;
	const page = liftPage({
		functions: ['goTo', 'cameraTaken'],
		globals: {
			searchRows: [{ id: 'K1', x: 3, y: 4 }],
			fg: { centerAt: (x, y) => { centred = [x, y]; } },
			REFRAME_MS: 400,
			cameraTouched: false,
			paneEngaged: false,
			setIsolated: () => { isolations++; },
			setPicked: (ids) => { pick = [...ids]; },
			hideSearch: () => {},
			elSearch: { blur() {} },
		},
	});
	page.goTo(0);
	if (isolations) throw new Error('a search result was isolated, not just picked');
	if (!pick || pick.join() !== 'K1') throw new Error('the paper was not picked');
	if (!centred || centred[0] !== 3 || !page.paneEngaged) throw new Error('the paper was not centred and described');
	// Where to look is now the reader's choice, so the first fit leaves it be.
	if (!page.cameraTouched) throw new Error('going to a paper did not count as moving the camera');
});


/**
 * The graph's keys stand down inside a field that takes text, and that used to
 * mean any <input> -- which on this page is mostly checkboxes and sliders. One
 * of those keeps the focus from the moment it is clicked, so after any trip to
 * the sidebar Ctrl-A and P did nothing until something else had been clicked.
 */
check('a checkbox or a slider holding the focus does not swallow the keys the graph is worked with', () => {
	const page = liftPage({ functions: ['ownsKey'] });
	const input = type => ({ tagName: 'INPUT', type });
	for (const type of ['checkbox', 'range', 'radio', 'button']) {
		if (page.ownsKey(input(type), false) || page.ownsKey(input(type), true)) {
			throw new Error('a ' + type + ' input keeps keys it has no use for');
		}
	}
	// Anything typed into keeps all of them: P is a letter, Ctrl-A selects the text.
	for (const type of ['text', 'search', 'number', '']) {
		if (!page.ownsKey(input(type), false) || !page.ownsKey(input(type), true)) {
			throw new Error('a ' + (type || 'plain') + ' field lost its own keys to the graph');
		}
	}
	if (!page.ownsKey({ tagName: 'TEXTAREA' }, false)) throw new Error('a textarea lost its keys');
	if (!page.ownsKey({ tagName: 'DIV', isContentEditable: true }, true)) throw new Error('an editable region lost its keys');
	// A menu's bare letters are its type-ahead; it has no select-all to keep.
	if (!page.ownsKey({ tagName: 'SELECT' }, false)) throw new Error('P pins while a menu is choosing by letter');
	if (page.ownsKey({ tagName: 'SELECT' }, true)) throw new Error('a menu keeps Ctrl-A it has no use for');
	if (page.ownsKey({ tagName: 'CANVAS' }, false) || page.ownsKey(null, false)) throw new Error('the canvas is not a field');

	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	if (!js.includes('if (ownsKey(e.target, mod)) return;')) throw new Error('the key handler no longer asks ownsKey()');
});

/**
 * Two things the blur of a filter box got wrong, both a tick after the focus
 * left it.
 *
 * It ends the edit and rebuilds the chips -- and the box is editing from the
 * first value picked off the list, so that is the usual state. A press on the
 * ✕ of a chip blurred the box, the chips were rebuilt between the press and the
 * release, and no click was ever raised on a button that no longer existed: the
 * first press did nothing. And it closed the completion list, which is shared:
 * going from the panel's box to a group's opened the list there on focus, and
 * the first box's timer then closed it.
 */
check('leaving a filter box eats neither the click that took the focus nor the list of another box', () => {
	const make = () => ({
		children: [],
		listeners: {},
		classList: { add() {} },
		appendChild(c) { this.children.push(c); },
		addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
		setAttribute() {},
		focus() {},
	});
	const input = Object.assign(make(), { value: '' });
	const chips = make();
	Object.defineProperty(chips, 'textContent', { set() { chips.children = []; } });
	const timers = [];
	let hides = 0;
	const page = liftPage({
		functions: ['filterBox'],
		globals: {
			Filters: loadFilters(),
			document: { createElement: make },
			window: { setTimeout: fn => timers.push(fn) },
			t: id => id,
			chipHint: () => '',
			refreshSuggest: () => {},
			hideSuggest: () => { hides++; },
			suggestBox: null,
			suggestIndex: -1,
			elSuggest: { hidden: true },
		},
	});
	const box = page.filterBox({ input, chips, candidates: () => [], onChange: () => {} });
	input.value = 'author: Kucsko';
	box.commit();
	const chip = chips.children[0];
	if (!chip || chip.children.length !== 2) throw new Error('setup: no chip with a text and a ✕');

	// The press, on the ✕ and bubbling to the chip: the box must keep the focus.
	const press = { prevented: false, preventDefault() { this.prevented = true; } };
	for (const target of [chip.children[1], chip]) {
		for (const fn of target.listeners.mousedown || []) fn(press);
	}
	if (!press.prevented) throw new Error('a press on a chip takes the focus, and the blur rebuilds the chip under it');

	// Blurred for real, with the list by now another box's.
	page.suggestBox = { input: make() };
	input.listeners.blur[0]();
	timers.shift()();
	if (hides) throw new Error('the blur of one box closed the list another box had opened');
	if (input.value !== '') throw new Error('leaving the box no longer ends the edit');
	// Its own list still goes with it.
	page.suggestBox = box;
	input.listeners.blur[0]();
	timers.shift()();
	if (hides !== 1) throw new Error('the list outlived the focus of its own box');

	// And the ✕ itself. The press leaves the focus in the box now, so the click
	// is what leaves it -- or the list stays open over a mask that has gone.
	let left = 0;
	input.blur = () => { left++; };
	chips.children[0].children[1].listeners.click[0]();
	if (box.filters().length) throw new Error('the ✕ did not remove its mask');
	if (!left) throw new Error('the box kept the focus, and its list, after its mask was removed');
});

/**
 * Page functions and constants, lifted out of graph.js by name and run in a
 * context of their own -- applyScope()'s trick, for several at once. `globals`
 * stands in for the page-level state they read; a function declared here
 * becomes a property of the returned context, and so does anything they write
 * to a name `globals` gave them.
 */
function liftPage({ functions = [], consts = [], globals = {} }) {
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	let src = '';
	for (const name of consts) {
		const m = js.match(new RegExp('\\n\\t(const ' + name + ' = [^\\n]*;)'));
		if (!m) throw new Error('const ' + name + ' is no longer in graph.js under that name');
		src += m[1] + '\n';
	}
	for (const name of functions) {
		const m = js.match(new RegExp('\\n\\tfunction ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\t\\}\\n'));
		if (!m) throw new Error(name + '() is no longer in graph.js under that name');
		src += m[0] + '\n';
	}
	const ctx = Object.assign({}, globals);
	vm.createContext(ctx);
	vm.runInContext(src, ctx, { filename: 'graph.js (lifted)' });
	return ctx;
}

const COLLIDE_LIFT = {
	functions: ['collide', 'cellKey'],
	consts: ['COLLIDE_PAD', 'COLLIDE_PASSES', 'COLLIDE_GRID_QUANTILE', 'CELL_OFF', 'CELL_SPAN', 'COLLIDE_SLOP'],
};

/** 1500 papers sized by local citations, most cited by nobody, scattered over a
 *  square -- and, if asked, one landmark paper cited by 400 of them. */
function collideCrowd(hubAt) {
	let seed = 7;
	const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
	const nodes = [];
	for (let i = 0; i < 1500; i++) {
		const inDeg = Math.floor(Math.pow(rnd(), 6) * 12);
		nodes.push({ r: Math.sqrt(1 + 2 * inDeg) * 4, x: rnd() * 1200, y: rnd() * 1200, vx: 0, vy: 0 });
	}
	if (hubAt) nodes.push({ r: Math.sqrt(1 + 2 * 400) * 4, x: hubAt.x, y: hubAt.y, vx: 0, vy: 0 });
	return nodes;
}

/**
 * The grid is sized for the ordinary node, and the few too big for a cell
 * search it themselves -- so a pair with a big end is found by a different
 * path from a pair of two small ones, and a pair of two big ones by a third.
 * Missing any of them leaves circles inside each other, which is exactly the
 * thing this force exists to prevent. So every one is checked against brute
 * force: a hub landed in the middle of the crowd, a second big node on top of
 * it, run until nothing moves, and then every pair measured.
 */
check('the collision force leaves no two circles overlapping, a hub among them', () => {
	const page = liftPage(Object.assign({ globals: { collideBusy: false, nodeRadius: n => n.r } }, COLLIDE_LIFT));
	const nodes = collideCrowd({ x: 600, y: 600 });
	nodes.push({ r: 60, x: 640, y: 610, vx: 0, vy: 0 });
	const force = page.collide();
	force.initialize(nodes);
	for (let t = 0; t < 600; t++) {
		force(1);
		for (const n of nodes) {
			n.x += n.vx;
			n.y += n.vy;
			n.vx = 0;
			n.vy = 0;
		}
	}
	let worst = 0;
	let pair = '';
	for (let i = 0; i < nodes.length; i++) {
		for (let j = i + 1; j < nodes.length; j++) {
			const depth = nodes[i].r + nodes[j].r - Math.hypot(nodes[j].x - nodes[i].x, nodes[j].y - nodes[i].y);
			if (depth > worst) {
				worst = depth;
				pair = `r=${nodes[i].r.toFixed(1)} and r=${nodes[j].r.toFixed(1)}`;
			}
		}
	}
	if (worst > 0.5) throw new Error(`circles still ${worst.toFixed(2)} deep in each other (${pair})`);
});

/**
 * And a hub must not cost the whole crowd. The grid used to be sized for the
 * biggest node, so one paper cited by 400 widened every cell until each held a
 * neighbourhood, and a tick went from 4.8ms to 69ms. Work is counted rather
 * than timed -- reads of a node's position, which every pair test makes -- so
 * the answer is the same on every machine: the old grid did 21 times the work
 * with the hub parked in a far corner, the new one does 1.1 times.
 */
check('one landmark paper does not make the collision force quadratic', () => {
	const work = (hubAt) => {
		const page = liftPage(Object.assign({ globals: { collideBusy: false, nodeRadius: n => n.r } }, COLLIDE_LIFT));
		const nodes = collideCrowd(hubAt);
		let reads = 0;
		for (const n of nodes) {
			let x = n.x;
			Object.defineProperty(n, 'x', { get() { reads++; return x; }, set(v) { x = v; } });
		}
		const force = page.collide();
		force.initialize(nodes);
		force(1);
		return reads;
	};
	const plain = work(null);
	const hub = work({ x: 2000, y: 2000 });
	if (hub > 2 * plain) {
		throw new Error(`one hub multiplied the work by ${(hub / plain).toFixed(1)} (${plain} -> ${hub} reads)`);
	}
});

/**
 * force-graph finds what the pointer is over by giving every node and link a
 * colour of its own from a pool of 2^18, and empties the pool only when a
 * graphData() arrives with nothing in it already coloured. Nodes come back out
 * of nodeCache coloured, so the pool never empties -- and render() used to make
 * every link afresh, which spent a colour per link per render. About 130 moves
 * of the confidence slider ran it dry on the benchmark's graph: edges lost
 * their tooltips, and a paper just added could not be clicked at all.
 *
 * So a link is the same object every time its edge is drawn, and what is
 * asserted is that: same pair, same object, same colour; its fields kept
 * current; a node replaced under it let go of; and the signature that decides
 * whether force-graph is told anything still able to tell two edges apart
 * once d3 has turned their ends into node objects -- an object stringifies
 * the same whichever node it is.
 */
check('an edge is drawn by the same link object every render, so it keeps its hit colour', () => {
	const page = liftPage({
		functions: ['linkFor', 'endStale', 'pruneLinks', 'structureSig', 'endId'],
		consts: ['SIG_SEP'],
		globals: { linkCache: new Map(), linkCacheRaw: null, linkRender: 0, nodeCache: new Map(), raw: null },
	});
	const AB = { from: 'A', to: 'B', confidence: 0.9, doi: null };
	const AC = { from: 'A', to: 'C', confidence: 0.5, doi: '10.1/c' };
	page.raw = { edges: [AB, AC] };
	const render = () => {
		page.pruneLinks();
		page.linkRender++;
	};

	render();
	const first = page.linkFor(AB, ['text-doi']);
	// What force-graph and d3 do to it once it is drawn.
	const A = { id: 'A' };
	const B = { id: 'B' };
	page.nodeCache.set('A', A);
	page.nodeCache.set('B', B);
	first.source = A;
	first.target = B;
	first.__indexColor = '#000101';

	render();
	const again = page.linkFor(AB, ['text-doi', 'pdf-links']);
	if (again !== first) throw new Error('a second render made the link afresh');
	if (again.__indexColor !== '#000101') throw new Error('the link lost its hit colour');
	if (again.via.length !== 2) throw new Error('a reused link kept the old via list');
	if (again.source !== A) throw new Error('a live end was handed back as an id');
	// The same pair twice in one payload is two objects, not one counted twice.
	if (page.linkFor(AB, ['text-doi']) === first) throw new Error('one render handed out one link twice');

	// The node under an end replaced -- a ghost adopted and back again.
	render();
	page.nodeCache.set('A', { id: 'A' });
	if (page.linkFor(AB, ['text-doi']).source !== 'A') throw new Error('a link kept a node nobody draws');

	// Resolved ends still tell two edges apart.
	const C = { id: 'C' };
	const sig = page.structureSig([], [
		{ source: A, target: B, confidence: 0.9, via: ['x'], doi: null },
	]);
	const other = page.structureSig([], [
		{ source: A, target: C, confidence: 0.9, via: ['x'], doi: null },
	]);
	if (sig === other) throw new Error('the structure signature cannot see which node an edge ends at');

	// Hidden by a filter is kept; gone from the payload is forgotten.
	page.raw = { edges: [AC] };
	render();
	if (page.linkCache.has('A' + String.fromCharCode(1) + 'B')) throw new Error('an edge gone from the payload was kept');
});

/**
 * graphData re-anneals the whole layout, so it is for a change to what the
 * layout is made of: the nodes, and which of them each edge joins. The
 * signature that decides also signed what is DRAWN on an edge -- confidence,
 * strategies, DOI -- so a build phase that found a second strategy for edges
 * already on screen moved every node to change a colour, and in the static
 * mode blocked for a whole burst to do it. Those fields are rewritten on the
 * link force-graph already holds, which is all a repaint needs.
 */
check('a change that is only drawn on an edge does not re-anneal the layout', () => {
	const page = liftPage({
		functions: ['linkFor', 'endStale', 'pruneLinks', 'structureSig', 'endId'],
		consts: ['SIG_SEP'],
		globals: { linkCache: new Map(), linkCacheRaw: null, linkRender: 0, nodeCache: new Map(), raw: null },
	});
	const nodes = [{ id: 'A' }, { id: 'B' }, { id: 'C' }];
	const draw = (edges, ns = nodes) => {
		page.raw = { edges };
		page.pruneLinks();
		page.linkRender++;
		return page.structureSig(ns, edges.map(e => page.linkFor(e, e.via)));
	};
	const AB = (confidence, via, doi) => ({ from: 'A', to: 'B', confidence, via, doi: doi || null });
	const AC = { from: 'A', to: 'C', confidence: 0.9, via: ['text-doi'], doi: '10.1/c' };

	const first = draw([AB(0.5, ['title-match']), AC]);
	// A later phase: the same two edges, one of them better attested and with a DOI.
	const later = draw([AB(0.95, ['title-match', 'pdf-links'], '10.1/b'), AC]);
	if (later !== first) throw new Error('a second strategy for an edge already drawn re-anneals the graph');
	// And the link force-graph is left holding says what the payload now says.
	const held = page.linkCache.get('A' + String.fromCharCode(1) + 'B');
	if (held.confidence !== 0.95 || held.via.length !== 2 || held.doi !== '10.1/b') {
		throw new Error('the link that stays on screen kept what it used to say');
	}

	// What the layout IS made of still counts: an edge more, an edge fewer, a node more.
	if (draw([AB(0.5, ['title-match']), AC, { from: 'B', to: 'C', confidence: 0.9, via: ['text-doi'], doi: null }]) === first) {
		throw new Error('a new edge did not change the structure');
	}
	if (draw([AB(0.5, ['title-match'])]) === first) throw new Error('a lost edge did not change the structure');
	if (draw([AB(0.5, ['title-match']), AC], nodes.concat({ id: 'D' })) === first) throw new Error('a new node did not change the structure');

	// A pair the payload lists twice: the second link is a fresh object every
	// render, so force-graph would be left holding last render's. What is drawn
	// on that one still has to count.
	const twice = draw([AB(0.5, ['title-match']), AB(0.6, ['text-doi'])]);
	if (draw([AB(0.5, ['title-match']), AB(0.7, ['text-doi'])]) === twice) {
		throw new Error('the second link of a pair listed twice changed, and the old one was left on screen');
	}
});

/**
 * With the engine off a reheat is a burst: 150 ticks run back to back, 1.4 to
 * 2.6 seconds on 1,500 papers with the window answering nothing. Every step of
 * a force slider asked for one and got one, so dragging "edge pull" across its
 * travel froze the page a dozen times over to show a dozen layouts nobody was
 * waiting for. The burst now waits until the asking has stopped.
 */
check('a static layout strikes once for a slider dragged across its travel', () => {
	const timers = new Map();
	let nextId = 1;
	let strikes = 0;
	let reheats = 0;
	const data = { nodes: [{ id: 'A' }], links: [] };
	const fg = {
		graphData(v) {
			if (v === undefined) return data;
			strikes++;
			return fg;
		},
		d3ReheatSimulation() {
			reheats++;
			return fg;
		},
	};
	const page = liftPage({
		functions: ['reheat', 'strikeSoon', 'strikeSpent', 'strike'],
		consts: ['STRIKE_WAIT_MS'],
		globals: {
			fg,
			PERF: { physics: false },
			strikeTimer: null,
			window: {
				setTimeout: (fn, ms) => {
					const id = nextId++;
					timers.set(id, { fn, ms });
					return id;
				},
				clearTimeout: id => { timers.delete(id); },
			},
		},
	});
	const fire = () => {
		const [[id, t]] = [...timers];
		timers.delete(id);
		t.fn();
	};

	// Twelve steps of the thumb, each one through reheat().
	for (let i = 0; i < 12; i++) page.reheat();
	if (strikes) throw new Error('the layout struck ' + strikes + ' times while it was still being asked');
	if (timers.size !== 1) throw new Error(timers.size + ' bursts are waiting, not one');
	// A pause, not a frame: a frame is far shorter than a burst, and one burst a
	// frame is the same dozen queued behind one another.
	const wait = [...timers.values()][0].ms;
	if (!(wait >= 50)) throw new Error('the burst waits ' + wait + 'ms, which is no pause at all');
	fire();
	if (strikes !== 1) throw new Error('the pause came and the layout struck ' + strikes + ' times');

	// A new graph handed over in the meantime is that burst already.
	page.reheat();
	page.strikeSpent();
	if (timers.size) throw new Error('a burst is still owed after the graph was re-annealed anyway');
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	if (!/if \(movedStructure\) \{[^}]*strikeSpent\(\);\s*fg\.graphData\(\{ nodes, links \}\);/.test(js)) {
		throw new Error('a new graph does not answer the burst that was waiting');
	}

	// The engine switched back on before the pause was up: it has ticks to answer with.
	page.reheat();
	page.PERF.physics = true;
	fire();
	if (strikes !== 1) throw new Error('a burst struck a layout whose engine is running');
	// And with it running a reheat is immediate, as it always was.
	page.reheat();
	if (reheats !== 1 || timers.size) throw new Error('a running engine was made to wait for its reheat');
});

/**
 * force-graph runs its resize on every set of width or height, changed or not,
 * and the resize reallocates both of its canvases. render() asked for that on
 * every call -- every slider step, every build phase -- so remeasure() sets
 * only what moved, and everything that sizes the graph goes through it.
 */
check('the canvas is resized only when its size changed', () => {
	let sets = 0;
	const fg = { w: 800, h: 600 };
	fg.width = (v) => {
		if (v === undefined) return fg.w;
		sets++;
		fg.w = v;
		return fg;
	};
	fg.height = (v) => {
		if (v === undefined) return fg.h;
		sets++;
		fg.h = v;
		return fg;
	};
	const page = liftPage({ functions: ['remeasure'], globals: { fg, elGraph: { clientWidth: 800, clientHeight: 600 } } });
	page.remeasure();
	if (sets) throw new Error('an unchanged size was set ' + sets + ' times');
	page.elGraph.clientWidth = 820;
	page.remeasure();
	if (sets !== 1 || fg.w !== 820) throw new Error('a new width took ' + sets + ' sets');

	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const direct = js.match(/fg\.(width|height)\(elGraph/g);
	if (direct) throw new Error('graph.js still sizes the canvas around remeasure(): ' + direct.join(', '));
});

/**
 * A settle fixes every free node with fx/fy for a few ticks. force-graph's
 * drag start records whatever fx it finds as where the node "was" fixed, and
 * on release only clears an fx that was undefined -- so a press landing inside
 * a settle took the freeze for a pin, and once thaw() had dropped the node
 * from `frozen` nothing could tell it apart from one. Grabbing a second node
 * straight after dropping the first pinned it, every time. The press takes the
 * node out of the freeze before d3 can read it.
 */
check('pressing a node while a settle has the graph frozen does not pin it', () => {
	const frozenNode = { id: 'F', fx: 10, fy: 20 };
	const pinned = { id: 'P', fx: 1, fy: 2 };
	const page = liftPage({
		functions: ['notePress'],
		globals: {
			menuPress: true, pressNode: null, pressPinned: null, hoverNode: frozenNode,
			frozen: new Set([frozenNode]),
			isPinned: n => n.fx != null && !page.frozen.has(n),
		},
	});
	page.notePress({ button: 0 });
	if (frozenNode.fx !== undefined || page.frozen.has(frozenNode)) throw new Error('the pressed node is still frozen');
	if (page.pressNode !== frozenNode || page.pressPinned !== null) throw new Error('a frozen node was taken for a pin');
	// A real pin is the user's and stays.
	page.hoverNode = pinned;
	page.notePress({ button: 0 });
	if (pinned.fx !== 1 || page.pressPinned !== pinned) throw new Error('pressing a pinned node unpinned it');
});

/**
 * A shed runs on an alpha decay of its own and puts back the one it found when
 * it began. Begun while "keep moving" is holding the layout, that is the hold's
 * own: 0. Switching the hold off wrote the engine's decay back at once -- and
 * the shed, landing a few ticks later, wrote the 0 over it. With the hold off
 * nothing reads the decay again, so every later reheat ran at full energy until
 * the clock stopped it.
 */
check('switching the hold off inside a settle does not leave the layout unable to cool', () => {
	let decay = 0.0228;
	const fg = {
		d3AlphaDecay(v) {
			if (v === undefined) return decay;
			decay = v;
			return fg;
		},
		d3ReheatSimulation: () => fg,
		cooldownTime: () => fg,
		cooldownTicks: () => fg,
	};
	const nodes = [{ id: 'A', x: 0, y: 0 }, { id: 'B', x: 1, y: 1 }];
	const page = liftPage({
		functions: ['applyHold', 'holdValue', 'holdLevel', 'holdEnergy', 'shedTo', 'shedTicks', 'shed', 'thaw'],
		consts: ['SHED_DECAY', 'HOLD_SLOP'],
		globals: {
			fg, PERF: { physics: true }, elHold: { value: '0.05' }, elHoldValue: {}, word: () => 'off',
			drawnNodes: nodes, frozen: new Set(), shedLeft: 0, settleDecay: null, baseDecay: 0.0228,
			lastAlpha: 0.05, dragNode: null, holdForCollide: () => {}, applySettle: () => {},
		},
	});
	// A hold in force and at its level: the decay is pinned at 0.
	page.applyHold();
	page.holdEnergy();
	if (decay !== 0) throw new Error('setup: the hold did not pin the decay');
	// A node is dropped. The settle sheds, and notes the decay it will put back.
	page.shedTo(0.06);
	if (!page.shedLeft || decay !== 0.5) throw new Error('setup: no shed in flight');
	// The hold is switched off before the shed has landed.
	page.elHold.value = '0';
	page.applyHold();
	if (!page.shedLeft) throw new Error('the shed was cut short, and the graph let go at whatever alpha it had reached');
	while (page.shedLeft) page.shed();
	if (decay !== 0.0228) throw new Error('the hold is off and the layout was left on an alpha decay of ' + decay);
	if (page.frozen.size || nodes[0].fx !== undefined) throw new Error('the shed never let go of the graph');
});

/**
 * The even layout's forces are stiff, and at force-graph's own velocity decay
 * they rang: any reheat blew a settled graph apart before it cooled, and at the
 * top of the centre slider it diverged outright. Run here on d3's integration
 * and an exact many-body sum, with the page's own pull, charge, damping and
 * limit.
 */
check('a reheat does not blow the even layout apart, at any centre pull', () => {
	const nodes = [];
	const page = liftPage({
		functions: ['classic', 'charge', 'centerScale', 'centerPull', 'speedLimit', 'layoutDecay'],
		consts: ['PULL', 'CHARGE', 'CLASSIC', 'MAX_STEP', 'VELOCITY_DECAY', 'EVEN_DECAY'],
		globals: { elLayout: { value: 'even' }, elCenterPull: { value: '1' }, groupOf: new Map(), lastAlpha: null },
	});
	const pull = page.centerPull();
	const limit = page.speedLimit();
	// d3's own cooling: 300 ticks from 1 down to 0.001.
	const cool = 1 - Math.pow(0.001, 1 / 300);
	const anneal = () => {
		pull.initialize(nodes);
		limit.initialize(nodes);
		let peak = 0;
		for (let alpha = 1 - cool; alpha > 0.001; alpha *= 1 - cool) {
			const k = page.charge() * alpha;
			for (const a of nodes) {
				for (const b of nodes) {
					if (a === b) continue;
					const dx = b.x - a.x;
					const dy = b.y - a.y;
					let l = dx * dx + dy * dy;
					if (l < 1) l = Math.sqrt(l);
					a.vx += dx * k / l;
					a.vy += dy * k / l;
				}
			}
			pull(alpha);
			limit(alpha);
			let sum = 0;
			for (const n of nodes) {
				n.x += n.vx *= 1 - page.layoutDecay();
				n.y += n.vy *= 1 - page.layoutDecay();
				sum += n.vx * n.vx + n.vy * n.vy;
			}
			peak = Math.max(peak, Math.sqrt(sum / nodes.length));
		}
		return peak;
	};
	const add = (x, y) => nodes.push({ id: 'n' + nodes.length, x, y, vx: 0, vy: 0 });
	// Where d3 puts nodes that have no position yet.
	for (let i = 0; i < 60; i++) {
		const r = 10 * Math.sqrt(0.5 + i);
		const a = i * Math.PI * (3 - Math.sqrt(5));
		add(r * Math.cos(a), r * Math.sin(a));
	}
	const radius = () => Math.max(...nodes.map(n => Math.hypot(n.x, n.y)));
	const within = (what, got, most) => {
		if (!(got <= most)) throw new Error(what + ' moved the papers ' + got.toFixed(1) + ' units in a tick, over ' + most);
	};
	within('a first layout', anneal(), 10);
	const settled = radius();
	within('a reheat that changes nothing', anneal(), 2);
	add(nodes[0].x + 0.5, nodes[0].y);
	within('a paper added on top of another', anneal(), 4);
	for (const v of ['2', '3', '1']) {
		page.elCenterPull.value = v;
		within('centre pull at ' + v, anneal(), 10);
	}
	if (Math.abs(radius() / settled - 1) > 0.1) throw new Error('the layout came back a different size');
});

/**
 * pinnedByUser() discounts the node a press is carrying, because force-graph
 * fixes it from the moment the button goes down. Only the LEFT button does
 * that, and only its release clears the record -- but every press was
 * recorded. So a right click on a node left it "carried" for as long as the
 * native menu kept the pointer off the page, and "Pin node" picked from that
 * menu pinned a node with no badge and unboosted links. The same record
 * outlived a drag the right button ended, when the left one was let go over
 * the menu and its release never reached the page.
 */
check('a node pinned from the menu a right click opened counts as pinned at once', () => {
	const n = { id: 'N', x: 5, y: 6 };
	const page = liftPage({
		functions: ['notePress', 'pinnedByUser', 'isPinned'],
		globals: {
			menuPress: false, pressNode: null, pressPinned: null, dragNode: null, heldNode: null,
			hoverNode: n, frozen: new Set(),
		},
	});
	const fix = () => {
		n.fx = n.x;
		n.fy = n.y;
	};
	// The right click that opens the menu, then the row that pins.
	page.notePress({ button: 2 });
	if (page.pressNode !== null) throw new Error('a right press was recorded as carrying the node');
	fix();
	if (!page.pinnedByUser(n)) throw new Error('a node pinned from its menu is not counted as pinned');

	// The left button still is a carry: fixed by d3 on the press, not by the user.
	delete n.fx;
	delete n.fy;
	page.notePress({ button: 0 });
	fix();
	if (page.pinnedByUser(n)) throw new Error('a node merely pressed on wears a pin');

	// A right press inside a settle still takes the node out of the freeze: the
	// hold that follows is in fx/fy too, and thaw() would take it off.
	const frozenNode = { id: 'F', fx: 1, fy: 2 };
	page.frozen.add(frozenNode);
	page.hoverNode = frozenNode;
	page.notePress({ button: 2 });
	if (page.frozen.has(frozenNode) || frozenNode.fx !== undefined) throw new Error('a right-pressed node stayed frozen');

	// And the record ends with the drag, whichever button ended it.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const end = js.slice(js.indexOf('fg.onNodeDragEnd('), js.indexOf('fg.onBackgroundClick('));
	if (!/dragNode = null;[\s\S]*?pressNode = null;/.test(end)) {
		throw new Error('a drag the right button ended leaves the node recorded as carried');
	}
});

/**
 * The subfield partition is coupling plus Louvain over the whole collection,
 * keyed on the confidence slider -- and itemFacets() used to ask for it for
 * every item on every render, so each step of the slider re-ran it whether or
 * not anything was coloured or filtered by subfield. 17.5ms of a 21.9ms render
 * on the benchmark's graph. It is asked for now only when a facet is read.
 */
check('the subfield facet is only worked out when something reads it', () => {
	let asked = 0;
	const page = liftPage({
		functions: ['itemFacets', 'year'],
		globals: {
			Filters: loadFilters(),
			clusters: () => {
				asked++;
				return { of: new Map([['K1', 'Magnetometry']]) };
			},
		},
	});
	const f = page.itemFacets({ key: 'K1', title: 'A paper', creators: ['Kucsko'], date: '2013', tags: [] });
	if (asked) throw new Error('building the facets ran the partition');
	if (f.author[0] !== 'Kucsko' || f.year[0] !== '2013') throw new Error('the other facets went missing');
	if (!page.Filters.matches(page.Filters.parse('cluster: magneto'), f)) throw new Error('a subfield mask does not match');
	if (!page.Filters.matches(page.Filters.parse('magneto'), f)) throw new Error('a bare term does not reach the subfield');
	if (asked !== 1) throw new Error('reading the facet asked ' + asked + ' times, not once');
});

/**
 * The hit-test canvas is a graph of its own, and linkCanvasObject never
 * reaches it -- the branch drawEdge() had for it never ran once, so switching
 * edge tooltips off took nothing off it. linkPointerAreaPaint is the prop that
 * does, and has to be set both when the graph is built and when the switch
 * moves.
 */
check('switching edge tooltips off takes the edges off the hit-test canvas', () => {
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	if (!js.includes('.linkPointerAreaPaint(edgeHitArea())')) {
		throw new Error('the graph is built without a say in what the hit-test canvas draws for an edge');
	}
	const handler = js.slice(js.indexOf("elEdgeTips.addEventListener('change'"));
	if (!handler.slice(0, 400).includes('fg.linkPointerAreaPaint(edgeHitArea())')) {
		throw new Error('the edge tooltip switch does not reach the hit-test canvas');
	}
});

// --- localisation -----------------------------------------------------------

const Ftl = require(path.join(addonDir, 'content/ftl.js'));
const localeDir = path.join(addonDir, 'locale');
const FTL_NAME = 'zotero-citation-graph.ftl';
const PREFIX = 'zotero-citation-graph-';

function readLocale(code) {
	return fs.readFileSync(path.join(localeDir, code, FTL_NAME), 'utf8');
}

// Fluent's own two halves: the runtime the plugin ships, which ftl.js formats
// with, and the reference parser, which is test-only and reads the files with
// the grammar Zotero's own bundle reads them with.
const FluentRuntime = require(path.join(addonDir, 'content/vendor/fluent-bundle.js'));
const FluentSyntax = require(path.join(__dirname, 'vendor/fluent-syntax.js'));

function shippedLocales() {
	return fs.readdirSync(localeDir)
		.filter(d => fs.existsSync(path.join(localeDir, d, FTL_NAME)))
		.sort();
}

/**
 * What the reference parser could not read in `source`, one line per problem:
 * where, its error code and message, and the line itself. Empty for a file
 * Zotero's Fluent reads in full -- every Junk entry is a message Gecko logs a
 * parser error for and drops from the window's bundle (#27).
 */
function junkIn(source) {
	const lines = source.split('\n');
	const problems = [];
	for (const entry of FluentSyntax.parse(source, { withSpans: true }).body) {
		if (entry.type !== 'Junk') continue;
		for (const a of entry.annotations) {
			const at = (a.span || entry.span).start;
			const line = source.slice(0, at).split('\n').length;
			problems.push('line ' + line + ': ' + a.code + ' ' + a.message + '  | ' + lines[line - 1].trim());
		}
	}
	return problems;
}

/** The variables each en-US message uses, by full id, from the reference
 *  parser's tree -- attributes' included under their message. */
function variablesByMessage() {
	const out = new Map();
	class Vars extends FluentSyntax.Visitor {
		constructor() {
			super();
			this.names = new Set();
		}
		visitVariableReference(node) {
			this.names.add(node.id.name);
		}
	}
	for (const entry of FluentSyntax.parse(readLocale('en-US'), {}).body) {
		if (entry.type !== 'Message') continue;
		const v = new Vars();
		v.visit(entry);
		out.set(entry.id.name, [...v.names]);
	}
	return out;
}

check('the vendored Fluent files are the published builds, unmodified', () => {
	// Each starts with a header naming the package and the sha256 of the
	// package's own index.js; everything after it has to still be that file,
	// so an edit made here cannot pass for upstream code.
	for (const file of [path.join(addonDir, 'content/vendor/fluent-bundle.js'), path.join(__dirname, 'vendor/fluent-syntax.js')]) {
		const src = fs.readFileSync(file, 'utf8');
		const end = src.indexOf('\n */\n');
		const want = end < 0 ? null : src.slice(0, end).match(/sha256 of index\.js: ([0-9a-f]{64})/);
		if (!want) throw new Error(path.basename(file) + ' has no header recording its sha256');
		const got = require('crypto').createHash('sha256').update(src.slice(end + 5)).digest('hex');
		if (got !== want[1]) throw new Error(path.basename(file) + ' is ' + got + ', its header says ' + want[1]);
	}
});

check('ftl.js lists values and attributes, and formats them through Fluent', () => {
	const src = [
		'# a comment',
		'thing = plain',
		'',
		'other =',
		'    .label = An attribute',
		'wrapped = this one was too long',
		'    for a single line',
		'chip = Isolated: { $count ->',
		'        [one] { $count } paper',
		'       *[other] { $count } papers',
		'    } · depth { $depth }',
		'after = after',
	].join('\n');
	const m = Ftl.parse(src);
	if (m.thing !== 'plain') throw new Error('value: ' + JSON.stringify(m.thing));
	if (m['other.label'] !== 'An attribute') throw new Error('attribute: ' + JSON.stringify(m['other.label']));
	// A message that carries only attributes has no value of its own.
	if ('other' in m) throw new Error('listed an empty value for an attribute-only message');
	// A select's lines stay with it, as written.
	if (!/^Isolated: \{ \$count ->\n[\s\S]*\n {4}\} · depth \{ \$depth \}$/.test(m.chip)) throw new Error('select: ' + JSON.stringify(m.chip));
	if (m.after !== 'after') throw new Error('the next message was swallowed: ' + JSON.stringify(m.after));

	const b = Ftl.bundle(src, 'en-US', '');
	if (b.t('thing') !== 'plain') throw new Error('t: ' + b.t('thing'));
	if (b.t('other.label') !== 'An attribute' || !b.has('other.label')) throw new Error('attribute: ' + b.t('other.label'));
	if (b.has('other') || b.t('other') !== 'other') throw new Error('an attribute-only message reads as a value');
	if (b.t('no-such') !== 'no-such') throw new Error('a missing id: ' + b.t('no-such'));
	// Fluent keeps a wrapped line's break. No shipped string has one; the check
	// over every message below keeps it that way.
	if (b.t('wrapped') !== 'this one was too long\nfor a single line') throw new Error('wrapped: ' + JSON.stringify(b.t('wrapped')));
	const chip = n => b.t('chip', { count: n, depth: 2 });
	if (chip(1) !== 'Isolated: 1 paper · depth 2') throw new Error('one: ' + chip(1));
	if (chip(3) !== 'Isolated: 3 papers · depth 2') throw new Error('other: ' + chip(3));
	// format() reads parse()'s text as the bundle reads the file.
	if (Ftl.format(m.chip, { count: 1, depth: 2 }, 'en-US') !== chip(1)) throw new Error('format: ' + Ftl.format(m.chip, { count: 1, depth: 2 }, 'en-US'));
	// And the prefix is the file's, not the caller's.
	if (Ftl.bundle('zg-x = X', 'en-US', 'zg-').t('x') !== 'X') throw new Error('prefix');
});

check('ftl.js shows what it cannot fill, and reports it once per message', () => {
	const said = [];
	const b = Ftl.bundle([
		'sub = cited by { $count } here',
		'hole = a { $missing }b',
		'edge = { ", or " }',
		'func = { SOMEFUNC() }',
		'ref = see { nothing-here }',
	].join('\n'), 'en-US', '', e => said.push(e.message));
	if (b.t('sub', { count: 3 }) !== 'cited by 3 here') throw new Error('substitution: ' + b.t('sub', { count: 3 }));
	// No bidi isolation marks around what was filled in: a canvas draws them.
	if (/[\u2068\u2069]/.test(b.t('sub', { count: 3 }))) throw new Error('isolation marks');
	// A missing variable is a hole that names itself, not an empty string --
	// and null or undefined is missing too.
	if (b.t('hole', {}) !== 'a {$missing}b') throw new Error('missing variable: ' + b.t('hole', {}));
	if (b.t('hole', { missing: null }) !== 'a {$missing}b') throw new Error('null variable: ' + b.t('hole', { missing: null }));
	// Quoted literals are how a pattern keeps its edge whitespace.
	if (b.t('edge') !== ', or ') throw new Error('quoted literal: ' + JSON.stringify(b.t('edge')));
	// What cannot be resolved stays visible.
	if (b.t('func') !== '{SOMEFUNC()}') throw new Error('unknown function: ' + b.t('func'));
	if (b.t('ref') !== 'see {nothing-here}') throw new Error('unknown message: ' + b.t('ref'));
	// Sixty tooltips a second must not mean sixty reports.
	for (let i = 0; i < 5; i++) b.t('hole', {});
	const holes = said.filter(s => /\bhole\b/.test(s));
	if (holes.length !== 1 || !/Unknown variable: \$missing/.test(holes[0])) throw new Error(JSON.stringify(said));
	if (!said.some(s => /Unknown function: SOMEFUNC/.test(s))) throw new Error('the unknown function went unreported: ' + JSON.stringify(said));
	if (said.some(s => /\bsub\b|\bedge\b/.test(s))) throw new Error('reported a string that formatted cleanly: ' + JSON.stringify(said));
	// A reporter that throws does not take the string with it.
	const angry = Ftl.bundle('x = { $y }', 'en-US', '', () => { throw new Error('boom'); });
	if (angry.t('x') !== '{$y}') throw new Error('a throwing reporter: ' + angry.t('x'));
});

check('ftl.js picks plural variants by CLDR category, and prints numbers as written', () => {
	const sel = (variants) => ['p = { $n ->'].concat(variants.map(v => '    ' + v), ['}']).join('\n');
	const en = Ftl.bundle(sel(['[one] { $n } edge', '*[other] { $n } edges']), 'en-US', '');
	if (en.t('p', { n: 1 }) !== '1 edge') throw new Error('one: ' + en.t('p', { n: 1 }));
	if (en.t('p', { n: 4 }) !== '4 edges') throw new Error('other: ' + en.t('p', { n: 4 }));
	// A number passed as a string selects as the number does.
	if (en.t('p', { n: '1' }) !== '1 edge') throw new Error('"1": ' + en.t('p', { n: '1' }));
	// An exact key beats the category it would otherwise fall into.
	const z = Ftl.bundle(sel(['[0] none', '*[other] { $n } of them']), 'en-US', '');
	if (z.t('p', { n: 0 }) !== 'none') throw new Error('exact key: ' + z.t('p', { n: 0 }));
	if (z.t('p', { n: 2 }) !== '2 of them') throw new Error('default variant: ' + z.t('p', { n: 2 }));
	// Polish has a third form; the selector must be able to reach it.
	const pl = Ftl.bundle(sel(['[one] jedna', '[few] kilka', '*[other] wiele']), 'pl', '');
	const got = [1, 3, 5, 22].map(n => pl.t('p', { n })).join(' ');
	if (got !== 'jedna kilka wiele kilka') throw new Error('pl: ' + got);
	// A year is a number, and grouping would print 2.013; nor does a German
	// bundle turn the decimal point into a comma behind a caller's back.
	const de = Ftl.bundle('y = ab { $year }, { $x }, { $big }\nn = { NUMBER($n) }', 'de-DE', '');
	if (de.t('y', { year: 2013, x: 1234.5, big: 21000 }) !== 'ab 2013, 1234.5, 21000') throw new Error('as written: ' + de.t('y', { year: 2013, x: 1234.5, big: 21000 }));
	// A string that asks for the locale's number format gets it.
	if (de.t('n', { n: 21000 }) !== '21.000') throw new Error('NUMBER(): ' + de.t('n', { n: 21000 }));
});

check('the runtime and ftl.js load as plain page scripts, in graph.html\'s order', () => {
	// No module, no require: what the graph page has. ftl.js has to find the
	// runtime as window.FluentBundle and publish itself as window.ZGFtl.
	const ctx = vm.createContext({});
	ctx.window = ctx;
	for (const f of ['vendor/fluent-bundle.js', 'ftl.js']) {
		vm.runInContext(fs.readFileSync(path.join(addonDir, 'content', f), 'utf8'), ctx, { filename: f });
	}
	if (!ctx.ZGFtl || typeof ctx.ZGFtl.bundle !== 'function') throw new Error('no window.ZGFtl');
	const b = ctx.ZGFtl.bundle(readLocale('en-US'), 'en-US', PREFIX);
	if (b.t('stats-edges', { count: 1 }) !== '1 edge' || b.t('stats-edges', { count: 2 }) !== '2 edges') {
		throw new Error('the page formats ' + b.t('stats-edges', { count: 1 }));
	}
});

check('every shipped locale is declared in lib/l10n.js and vice versa', () => {
	const onDisk = shippedLocales();
	const src = fs.readFileSync(path.join(addonDir, 'lib/l10n.js'), 'utf8');
	const m = src.match(/const LOCALES = \[([^\]]*)\]/);
	if (!m) throw new Error('could not find LOCALES in lib/l10n.js');
	const declared = m[1].match(/'([^']+)'/g).map(s => s.slice(1, -1)).sort();
	if (JSON.stringify(onDisk) !== JSON.stringify(declared)) {
		throw new Error('on disk ' + JSON.stringify(onDisk) + ' vs declared ' + JSON.stringify(declared));
	}
});

/**
 * Zotero loads these files into its own Fluent bundle too, and Gecko logs a
 * parser error for every message its parser cannot read and drops it: the
 * one-line selects of #27 were 41 of them per window, while the plugin's own
 * reader took them happily. This is Fluent's reference parser over every
 * shipped locale, so the files are checked against the grammar itself.
 */
check('every shipped locale parses with Fluent\'s reference parser, with no Junk', () => {
	// The check can see what it is for: a one-line select is Junk.
	if (!junkIn('a = { $n -> [one] x *[other] y }\n').length) throw new Error('the reference parser took a one-line select');
	const problems = [];
	for (const code of shippedLocales()) {
		for (const p of junkIn(readLocale(code))) problems.push(code + ' ' + p);
	}
	if (problems.length) throw new Error(problems.length + ' problem(s):\n    ' + problems.join('\n    '));
});

check('the runtime, the reference parser and ftl.js find the same messages in every locale', () => {
	const keysOf = (id, hasValue, attrs) => (hasValue ? [id] : []).concat(attrs.map(a => id + '.' + a));
	for (const code of shippedLocales()) {
		const source = readLocale(code);
		const ref = FluentSyntax.parse(source, {}).body.filter(e => e.type === 'Message');
		const run = new FluentRuntime.FluentResource(source).body.filter(e => !e.id.startsWith('-'));
		// 310 when this was written; fewer than a hundred is a file that stopped
		// reading, not a smaller plugin.
		if (ref.length < 100) throw new Error(code + ': the reference parser found only ' + ref.length + ' messages');
		const refIds = ref.map(m => m.id.name).sort();
		const runIds = run.map(m => m.id).sort();
		if (JSON.stringify(refIds) !== JSON.stringify(runIds)) {
			throw new Error(code + ': reference ' + refIds.filter(id => !runIds.includes(id))
				+ ' / runtime ' + runIds.filter(id => !refIds.includes(id)));
		}
		// And down to the attributes, which is what ftl.js's own listing is
		// checked against: it is the one that is not a real parser.
		const refKeys = ref.flatMap(m => keysOf(m.id.name, !!m.value, m.attributes.map(a => a.id.name))).sort();
		const runKeys = run.flatMap(m => keysOf(m.id, m.value !== null, Object.keys(m.attributes))).sort();
		const listed = Object.keys(Ftl.parse(source)).sort();
		if (JSON.stringify(refKeys) !== JSON.stringify(runKeys)) throw new Error(code + ': the parsers disagree on attributes');
		if (JSON.stringify(listed) !== JSON.stringify(runKeys)) {
			throw new Error(code + ': ftl.js lists ' + listed.filter(k => !runKeys.includes(k))
				+ ' and misses ' + runKeys.filter(k => !listed.includes(k)));
		}
	}
});

check('every message in every locale formats cleanly for representative arguments', () => {
	// Each message gets the variables its en-US original uses, at counts that
	// reach every plural form English and German have and at counts large
	// enough for NUMBER() to group, and both platforms' $mod. Clean means: no formatting error, no line break, no isolation mark,
	// and format() over ftl.js's listing says what the bundle says.
	const vars = variablesByMessage();
	const problems = [];
	for (const code of shippedLocales()) {
		const source = readLocale(code);
		const listed = Ftl.parse(source);
		for (const mac of [false, true]) {
			const b = Ftl.bundle(source, code, PREFIX, e => problems.push(code + ': ' + e.message));
			b.shareModifier(mac);
			const mod = b.t(mac ? 'key-mod-mac' : 'key-mod');
			for (const key of Object.keys(listed)) {
				const id = key.slice(PREFIX.length);
				const names = vars.get(key.replace(/\..*$/, '')) || [];
				for (const n of [0, 1, 2, 5, 21, 1000, 1234, 21000]) {
					const args = Object.fromEntries(names.map(v => [v, n]));
					const out = b.t(id, args);
					if (out === id) problems.push(code + ': ' + key + ' did not format');
					if (/[\n\u2068\u2069]/.test(out)) problems.push(code + ': ' + key + ' says ' + JSON.stringify(out));
					const again = Ftl.format(listed[key], Object.assign({ mod }, args), code);
					if (again !== out) problems.push(code + ': ' + key + ' formats as ' + JSON.stringify(again) + ' from its listing, ' + JSON.stringify(out) + ' from the bundle');
				}
			}
		}
	}
	if (problems.length) throw new Error(problems.length + ' problem(s):\n    ' + [...new Set(problems)].slice(0, 40).join('\n    '));
});

/**
 * Counts reached the strings pre-formatted: toLocaleString(), in whatever
 * locale the runtime had, so a German "1.000" looked like the number one and
 * picked [one] -- "1.000 Zitation insgesamt" -- and NUMBER() had nothing it
 * could read. Callers now pass numbers, and the messages that want a large
 * count grouped say so with NUMBER(), in the bundle's own locale.
 */
check('large counts are grouped by NUMBER() in the strings\' locale, and pick the plural', () => {
	const en = pageStrings('en-US');
	const de = pageStrings('de-DE');
	const want = [
		[en('tooltip-citations-total', { count: 1234 }), '1,234 citations total'],
		[de('tooltip-citations-total', { count: 1234 }), '1.234 Zitationen insgesamt'],
		// A thousand is plural in German, however it is printed.
		[de('tooltip-citations-total', { count: 1000 }), '1.000 Zitationen insgesamt'],
		[de('tooltip-citations-total', { count: 1 }), '1 Zitation insgesamt'],
		[en('progress-count', { done: 1234, total: 21000 }), '1,234 / 21,000'],
		[de('progress-count', { done: 1234, total: 21000 }), '1.234 / 21.000'],
		[en('tooltip-cited-global', { count: 3904 }), '3,904 worldwide'],
		[de('tooltip-cited-global', { count: 3904 }), '3.904 weltweit'],
		[de('tooltip-cited-here', { count: 1000 }), 'Hier von 1.000 Einträgen zitiert'],
		// And a number the message does not ask to group stays as it is: a year.
		[en('chip-or-later', { year: 2013 }), 'is 2013 or later'],
		[de('stats-edges', { count: 21000 }), '21000 Kanten'],
	];
	for (const [got, expected] of want) {
		if (got !== expected) throw new Error(JSON.stringify(got) + ', not ' + JSON.stringify(expected));
	}

	// A string is a number only when it is plain digits. A grouped one is a
	// string -- "1.000" is a thousand in German and one in English, and
	// nothing here can tell which -- so it never selects [one].
	const sel = Ftl.bundle(['p = { $n ->', '    [one] one', '   *[other] many', '}'].join('\n'), 'de-DE', '', () => {});
	const picks = ['1', '1.000', '1,234', '1 000'].map(n => sel.t('p', { n })).join(' ');
	if (picks !== 'one many many many') throw new Error('picks: ' + picks);

	// No caller hands the strings a pre-formatted number any more.
	const sources = ['content/graph.js', 'content/nodeFilters.js', 'lib/gapsPane.js', 'lib/graphTab.js',
		'lib/itemPane.js', 'lib/splitPane.js', 'lib/addDialog.js', 'lib/main.js', 'lib/prefsPane.js', 'lib/exportFile.js'];
	for (const f of sources) {
		const src = fs.readFileSync(path.join(addonDir, f), 'utf8');
		for (const call of src.matchAll(/\b(?:t|tr|attr|word|l10n\.t)\((?:[^()]|\([^()]*\))*\)/g)) {
			if (/toLocaleString|NumberFormat/.test(call[0])) throw new Error(f + ': ' + call[0]);
		}
	}
});

check('every locale carries the same message list as en-US', () => {
	const base = Object.keys(Ftl.parse(readLocale('en-US'))).sort();
	const others = shippedLocales().filter(d => d !== 'en-US');
	for (const code of others) {
		const got = Object.keys(Ftl.parse(readLocale(code))).sort();
		const missing = base.filter(id => !got.includes(id));
		const extra = got.filter(id => !base.includes(id));
		if (missing.length || extra.length) {
			throw new Error(code + ': missing ' + JSON.stringify(missing)
				+ ', extra ' + JSON.stringify(extra));
		}
	}
});

check('every locale fills the same variables as en-US', () => {
	const vars = (pattern) => {
		const out = new Set();
		for (const m of pattern.matchAll(/\$([A-Za-z][\w-]*)/g)) out.add(m[1]);
		return [...out].sort().join(',');
	};
	const base = Ftl.parse(readLocale('en-US'));
	for (const code of fs.readdirSync(localeDir).filter(d => d !== 'en-US')) {
		const got = Ftl.parse(readLocale(code));
		for (const id of Object.keys(base)) {
			// A translation that drops a variable loses the number it was there
			// to show; one that invents a variable shows as {$name} on screen,
			// and logs an error for it.
			if (got[id] != null && vars(got[id]) !== vars(base[id])) {
				throw new Error(code + '/' + id + ': ' + JSON.stringify(vars(got[id]))
					+ ' vs ' + JSON.stringify(vars(base[id])));
			}
		}
	}
});

/**
 * Ids the source asks for by hand, and the families it builds at runtime.
 *
 * The families are the two places an id is assembled from a value rather than
 * written out -- the colour modes and the filter facets -- so they cannot be
 * found by reading the source and are listed here instead. The facet list is
 * FIELDS in nodeFilters.js, and the check below keeps the two in step.
 */
function referencedIds() {
	const ids = new Set();
	const files = [
		'content/graph.js', 'content/nodeFilters.js',
		'lib/graphTab.js', 'lib/itemPane.js', 'lib/splitPane.js',
		'lib/gapsPane.js',
		'lib/addDialog.js',
		'lib/main.js',
		'lib/prefsPane.js',
		'lib/exportFile.js',
		'lib/searchPane.js',
		'lib/report.js',
	].map(f => fs.readFileSync(path.join(addonDir, f), 'utf8'));

	const idLike = /'([a-z][a-z0-9]*(?:-[a-z0-9]+)+)'/g;
	for (const src of files) {
		// word() is t() with the markup's English standing in until the strings
		// land -- an id asked for by another name, and still asked for.
		for (const call of src.matchAll(/\b(?:t|tr|attr|word)\(([^)]*)\)/g)) {
			for (const s of call[1].matchAll(idLike)) ids.add(s[1]);
		}
		// So is report.failed(where, 'failed-...', e), which formats the id it
		// is given -- and whose `where` is often a call of its own, so the id is
		// read from the rest of the line rather than up to the first ')'.
		for (const call of src.matchAll(/\bfailed\([^\n]*?'([a-z][a-z0-9]*(?:-[a-z0-9]+)+)'/g)) {
			ids.add(call[1]);
		}
	}
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	for (const m of html.matchAll(/data-zg-(?:str|title|placeholder|aria-label)="([^"]+)"/g)) {
		ids.add(m[1]);
	}
	// The Settings pane is translated by Zotero's own Fluent, so its ids are
	// written out whole.
	const prefs = fs.readFileSync(path.join(addonDir, 'content/preferences.xhtml'), 'utf8');
	for (const m of prefs.matchAll(/data-l10n-id="zotero-citation-graph-([^"]+)"/g)) {
		ids.add(m[1]);
	}
	for (const mode of ['year', 'collection', 'cluster', 'author', 'publication', 'type']) {
		ids.add('color-by-' + mode);
	}
	// What { $mod } stands for. The bundle asks for one of them itself, by
	// platform: shareModifier() in content/ftl.js.
	ids.add('key-mod');
	ids.add('key-mod-mac');
	// Two per facet: the label on the chip, and the keyword the box parses.
	for (const f of ['author', 'year', 'tag', 'type', 'publication', 'collection', 'cluster', 'title']) {
		ids.add('field-' + f);
		ids.add('fieldkey-' + f);
	}
	return ids;
}

check('every id the source asks for exists in en-US', () => {
	const have = Object.keys(Ftl.parse(readLocale('en-US')));
	// Either as a message or as one carrying attributes: attr() asks for the
	// message by name and names the attribute separately.
	const known = new Set(have.concat(have.map(id => id.replace(/\.[\w-]+$/, ''))));
	const missing = [...referencedIds()].filter(id => !known.has(PREFIX + id)).sort();
	if (missing.length) throw new Error('not in the .ftl: ' + missing.join(', '));
});

check('en-US carries no message nothing asks for', () => {
	const have = Object.keys(Ftl.parse(readLocale('en-US')))
		// Attributes are addressed as "id.attribute"; the reference scan sees
		// only the message half, which attr() passes separately.
		.map(id => id.slice(PREFIX.length).replace(/\.[\w-]+$/, ''));
	const asked = referencedIds();
	const dead = [...new Set(have)].filter(id => !asked.has(id)).sort();
	if (dead.length) throw new Error('unreferenced: ' + dead.join(', '));
});

check('lib/l10n.js resolves a locale, formats, and hands the page its source', async () => {
	const l10n = require_('./lib/l10n.js');
	await l10nReady;
	if (l10n.t('rebuild') !== 'Rebuild') throw new Error('plain: ' + l10n.t('rebuild'));
	if (l10n.t('stats-edges', { count: 1 }) !== '1 edge') throw new Error('plural');
	if (l10n.attr('view-citation-graph', 'label') !== 'View Citation Graph') {
		throw new Error('attribute: ' + l10n.attr('view-citation-graph', 'label'));
	}
	// A missing id comes back as the id, so a typo is visible rather than blank.
	if (l10n.t('no-such-string') !== 'no-such-string') throw new Error('missing id');
	const forPage = l10n.contentBundle();
	if (forPage.locale !== 'en-US') throw new Error('locale: ' + forPage.locale);
	if (!forPage.source.includes('zotero-citation-graph-rebuild')) throw new Error('empty source');
});

/** t() over one locale's file, the way the page formats: the id back when the
 *  file has no such message, so a missing one is visible, and $mod shared as
 *  l10n.js shares it -- Ctrl, since these run as no Mac. */
function pageStrings(code) {
	const bundle = Ftl.bundle(readLocale(code), code, PREFIX);
	bundle.shareModifier(false);
	return (id, args) => bundle.t(id, args);
}

/** Just enough of an element for the page functions that build rows. */
function fakeElement(tag) {
	return {
		tag, children: [], listeners: {}, style: {}, text: '',
		appendChild(c) { this.children.push(c); return c; },
		addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
		set textContent(v) { this.text = String(v); this.children = []; },
		get textContent() { return this.text + this.children.map(c => c.textContent).join(''); },
	};
}

/**
 * A strategy's row said `pdf-links`. That is what the payload calls it, and
 * four of the six rows showed it -- beside two that had real names, because
 * those two are switches written in the markup. Each row now carries the
 * strategy's name and how many of the edges on screen it found, which is the
 * number that says what unticking it would cost.
 *
 * The names are per strategy and per locale, and the page only ever sees ids,
 * so this holds the list against the strategies the build actually ships.
 */
check('a strategy\'s row says what it is called and what it found', () => {
	// Every strategy the build ships, read off the modules that define them.
	const edgesDir = path.join(addonDir, 'citation-graph/edges');
	const shipped = [];
	for (const f of fs.readdirSync(edgesDir)) {
		const m = fs.readFileSync(path.join(edgesDir, f), 'utf8').match(/\n\tid: '([a-z-]+)',/);
		if (m) shipped.push(m[1]);
	}
	if (shipped.length < 6) throw new Error('found only ' + shipped.length + ' strategies; the scan is broken');

	for (const code of fs.readdirSync(localeDir)) {
		const page = liftPage({ functions: ['viaName'], globals: { t: pageStrings(code) } });
		for (const via of shipped) {
			const name = page.viaName(via);
			if (name === via || /^strategy-name-/.test(name)) {
				throw new Error(code + ' has no name for ' + via + ', so its row shows ' + name);
			}
		}
		// One nobody has heard of keeps the id the payload gave it.
		if (page.viaName('next-years') !== 'next-years') throw new Error('an unknown strategy lost its id');
	}

	// The rows themselves: named, strongest evidence first, counted.
	const elStrategies = fakeElement('div');
	const elOpenAlexCount = fakeElement('span');
	const page = liftPage({
		functions: ['listedVias', 'renderStrategyToggles', 'renderStrategyCounts', 'strategyCounts', 'viaName', 'viaHint', 'viaColor'],
		consts: ['VIA_RANK'],
		globals: {
			raw: { edges: [
				{ from: 'A', to: 'B', via: ['title-match', 'pdf-links'] },
				{ from: 'A', to: 'C', via: ['title-match'] },
				{ from: 'B', to: 'C', via: ['openalex', 'text-doi'] },
				{ from: 'C', to: 'D', via: ['locator-match'] },
			] },
			t: pageStrings('en-US'),
			document: { createElement: fakeElement },
			elStrategies, elOpenAlexCount,
			disabledVia: new Set(['title-match']), viaGen: 0, renderedVias: null, viaCounts: new Map(),
			render() {}, viewChanged() {},
		},
	});
	page.renderStrategyToggles();
	const rows = elStrategies.children;
	const cell = (row, cls) => row.children.find(c => c.className === cls);
	const names = rows.map(r => cell(r, 'via-name').textContent);
	// OpenAlex has its own switch above the list; the rest by strength, not by id.
	if (names.join() !== 'PDF links,DOIs in text,Journal locator,Title match') {
		throw new Error('the rows read ' + names.join());
	}

	// What render() hands over: the links on screen. `via` is the strategies
	// still switched on, `found` every one that found the edge -- so an edge an
	// unticked strategy shares with a ticked one still counts on both rows.
	page.renderStrategyCounts([
		{ via: ['pdf-links'], found: ['title-match', 'pdf-links'] },
		{ via: ['openalex', 'text-doi'], found: ['openalex', 'text-doi'] },
		{ via: ['locator-match'], found: ['locator-match'] },
	]);
	const counts = rows.map(r => cell(r, 'via-count').textContent);
	if (counts.join() !== '1,1,1,1') throw new Error('the rows count ' + counts.join());
	if (elOpenAlexCount.textContent !== '1') throw new Error('OpenAlex\'s switch counts ' + elOpenAlexCount.textContent);
	// Nothing of a strategy's on screen is a 0 on its row; OpenAlex's switch,
	// which is there whether or not it has run, says nothing instead.
	page.renderStrategyCounts([{ via: ['pdf-links'], found: ['pdf-links'] }]);
	if (cell(rows[3], 'via-count').textContent !== '0') throw new Error('an empty strategy shows no count');
	if (elOpenAlexCount.textContent !== '') throw new Error('OpenAlex is counted before it has found anything');

	// The same names off the canvas: an edge's tooltip and an exported figure.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const tip = liftPage({
		functions: ['edgeTooltip', 'viaName', 'escapeHtml'],
		globals: { t: pageStrings('en-US') },
	}).edgeTooltip({ via: ['pdf-links', 'title-match'], doi: '10.1/x' });
	if (tip !== 'PDF links, Title match — 10.1/x') throw new Error('an edge\'s tooltip reads ' + tip);
	if (!js.includes('label: viaName(v)')) throw new Error('an exported figure keys its edges by strategy id');
});

/**
 * The legend is the one thing in the panel that is read rather than set, and
 * it was at the very bottom of it: under the strategies and seven layout
 * sliders, below the fold of a 900px window. The order is the markup's, so the
 * markup is what is held -- along with the list graph.js wires the folds from,
 * which has to name a section for each.
 */
check('the key to the colours comes before the strategies and the physics', () => {
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8')
		.replace(/<!--[\s\S]*?-->/g, '');
	const order = [...html.matchAll(/<div class="section" id="sec-([\w-]+)">/g)].map(m => m[1]);
	if (order.join() !== 'items,display,strategies,physics,forces,energy') {
		throw new Error('the sections run ' + order.join(', '));
	}
	if (html.indexOf('id="legend"') > html.indexOf('id="sec-strategies"')) {
		throw new Error('the legend is no longer in the section that comes second');
	}
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const wired = js.match(/const SECTIONS = \[([^\]]*)\]/)[1].match(/'([^']+)'/g).map(s => s.slice(1, -1));
	if (wired.slice().sort().join() !== order.slice().sort().join()) {
		throw new Error('graph.js folds ' + wired.join(', ') + ' and the markup has ' + order.join(', '));
	}
	// And the threshold that only means something with outside references on
	// sits under that switch, a checkbox in.
	const css = fs.readFileSync(path.join(addonDir, 'content/graph.css'), 'utf8');
	if (!/#min-cites-label \{\s*margin-left: calc\(1em \+ 6px\);/.test(css)) {
		throw new Error('"Cited by" is not indented under the switch it depends on');
	}
	if (html.indexOf('id="min-cites-label"') < html.indexOf('id="include-external"')) {
		throw new Error('"Cited by" comes before the switch it depends on');
	}
});

/**
 * Colouring by item type: the colour hangs on the type's id, so the same
 * library is the same picture in every language, and the row beside the swatch
 * reads as Zotero names the type.
 */
check('the legend names an item type as Zotero does, and colours it by its id', () => {
	const asked = [];
	const page = liftPage({
		functions: ['keyLegend', 'colorKeys', 'colorKey', 'typeName'],
		consts: ['LEGEND_MAX'],
		globals: {
			colorMode: 'type',
			typeMemo: { raw: null, names: new Map() },
			raw: { items: [
				{ key: 'A', itemType: 'conferencePaper', itemTypeName: 'Konferenz-Paper' },
				{ key: 'B', itemType: 'conferencePaper', itemTypeName: 'Konferenz-Paper' },
				// No name: the benchmark's payload, or one built before they were sent.
				{ key: 'C', itemType: 'preprint' },
			] },
			keyColor: (key) => { asked.push(key); return '#000000'; },
			t: pageStrings('en-US'),
		},
	});
	const model = { mode: 'type', rows: [], more: null, shared: 0 };
	page.keyLegend(page.raw.items.map(it => ({ id: it.key, itemType: it.itemType })), model);
	const rows = model.rows.map(r => r.label + ' ' + r.count);
	if (rows.join() !== 'Konferenz-Paper 2,preprint 1') throw new Error('the legend reads ' + rows.join());
	if (asked.join() !== 'conferencePaper,preprint') throw new Error('the colours hang on ' + asked.join());
	// A new payload is a new set of names, not last one's.
	page.raw = { items: [{ key: 'A', itemType: 'conferencePaper', itemTypeName: 'Conference Paper' }] };
	if (page.typeName('conferencePaper') !== 'Conference Paper') throw new Error('the names outlived their payload');
});

/**
 * A node's tooltip was one line of everything on force-graph's own see-through
 * slab: the title, the counts, and then the same sentence about clicking, on
 * every hover, with no author and no venue though the payload has both. It is
 * a card now -- title; who, when, where; the two counts -- and it is markup,
 * so what is held here is as much that nothing from a library or off the
 * network reaches innerHTML unescaped as what the lines say.
 */
check('a node\'s tooltip is a card of what it is, who wrote it where, and how much it is cited', () => {
	const lift = (code) => liftPage({
		functions: ['itemTooltip', 'ghostTooltip', 'tipCard', 'tipCount', 'tipCounts', 'creatorList', 'escapeHtml'],
		globals: { t: pageStrings(code), isPinned: n => !!n.pin, ZGL10n: { locale: () => code } },
	});
	const page = lift('en-US');
	const grouped = '3,904';

	const held = page.itemTooltip({
		name: 'Spin <i>readout</i> & noise', creators: ['Mwangi'], year: 1992,
		publication: 'Physical Review Letters', inDeg: 5, citedByGlobal: 3904,
	});
	const want = '<div class="tip-title">Spin &lt;i&gt;readout&lt;/i&gt; &amp; noise</div>'
		+ '<div class="tip-meta">Mwangi · 1992 · Physical Review Letters</div>'
		+ '<div class="tip-counts"><b>5</b> papers here cite it · <b>' + grouped + '</b> worldwide</div>';
	if (held !== want) throw new Error('a paper\'s card reads ' + held);
	if (/click/i.test(held)) throw new Error('the gestures are still said on every hover');

	// A line with nothing to say is left out; a paper with only a title is one.
	const bare = page.itemTooltip({ name: 'T', creators: [], year: null, publication: null, inDeg: 0, citedByGlobal: null });
	if (bare !== '<div class="tip-title">T</div>') throw new Error('a bare paper\'s card reads ' + bare);
	// The sentence is the locale's and keeps its plural; the number is set apart.
	const counts = (n) => (page.itemTooltip(Object.assign({ name: 'T', creators: [] }, n)).match(/tip-counts">(.*)<\/div>$/) || [])[1];
	if (counts({ inDeg: 1 }) !== '<b>1</b> paper here cites it') throw new Error('one citer reads ' + counts({ inDeg: 1 }));
	// Nothing here cites it: said beside a worldwide count, where it is the point.
	if (counts({ inDeg: 0, citedByGlobal: 12 }) !== 'No paper here cites it · <b>12</b> worldwide') {
		throw new Error('an uncited paper reads ' + counts({ inDeg: 0, citedByGlobal: 12 }));
	}
	if (counts({ inDeg: 2, pin: true }) !== '<b>2</b> papers here cite it · pinned') throw new Error('a pin is not said');

	// An outside reference: the same card, saying first that it is one. Its
	// name may be all there is -- a DOI -- and its details come off the network.
	const ghost = page.ghostTooltip({
		name: '10.1/x<y', inDeg: 2,
		meta: { creators: ['A', 'B', 'C', 'D'], year: 2019, venue: 'Nature <b>', citedByGlobal: null },
	});
	const wantGhost = '<div class="tip-title">10.1/x&lt;y</div>'
		+ '<div class="tip-meta"><span class="tip-tag">Not in this graph</span> · A, B, C et al. · 2019 · Nature &lt;b&gt;</div>'
		+ '<div class="tip-counts"><b>2</b> papers here cite it</div>';
	if (ghost !== wantGhost) throw new Error('an outside reference\'s card reads ' + ghost);
	if (!page.ghostTooltip({ name: '10.1/x', inDeg: 1, meta: { title: 'A title' } }).startsWith('<div class="tip-title">A title</div>')) {
		throw new Error('a named outside reference is not headed by its title');
	}

	// Every locale's sentence has to keep the number where the page can find
	// it, grouped as that locale groups it -- by NUMBER() in the message.
	for (const code of fs.readdirSync(localeDir)) {
		const line = lift(code).itemTooltip({ name: 'T', creators: [], inDeg: 5, citedByGlobal: 3904 });
		const groupedHere = (3904).toLocaleString(code);
		if (!line.includes('<b>5</b>') || !line.includes('<b>' + groupedHere + '</b>')) {
			throw new Error(code + ': a count is not set apart in ' + line);
		}
	}

	// And the card itself. The library injects `.float-tooltip-kap` with a
	// see-through background after this sheet has loaded, so the rule here has
	// to outrank it, not merely follow it.
	const css = fs.readFileSync(path.join(addonDir, 'content/graph.css'), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '');
	const m = css.match(/\n([^\n{}]*\.float-tooltip-kap) \{([^}]*)\}/);
	if (!m) throw new Error('content/graph.css does not style the tooltip');
	if (!outranks(specificity(m[1]), specificity('.float-tooltip-kap'))) {
		throw new Error(m[1] + ' does not outrank the library\'s own rule');
	}
	for (const decl of ['background: var(--material-background)', 'border: var(--material-border)', 'font: inherit', 'max-width: 300px']) {
		if (!m[2].includes(decl)) throw new Error('the tooltip card has no "' + decl + '"');
	}
});

/**
 * What a click, a double click and a right click do, which the tooltip said on
 * every hover: now said once per profile, on the status line, when the first
 * graph is finished. Under whatever else the line has to say -- chrome clears
 * the line as a build ends, which is exactly when this is offered.
 */
check('the gestures are said once per profile, under whatever else the status line says', () => {
	const tab = (store, over) => {
		const timers = [];
		const page = liftPage({
			functions: ['offerHint', 'endHint'],
			consts: ['HINT_SEEN_KEY', 'HINT_MS'],
			globals: Object.assign({
				raw: { meta: { phase: 'done' } }, drawnNodes: [{}],
				hint: '', hintOffered: false, hintTimer: null,
				elStatus: { textContent: '' },
				t: pageStrings('en-US'),
				window: {
					localStorage: store,
					setTimeout: (fn) => { timers.push(fn); return timers.length; },
					clearTimeout() {},
				},
			}, over),
		});
		page.timers = timers;
		return page;
	};
	const profile = () => {
		const kept = new Map();
		return { getItem: k => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => { kept.set(k, String(v)); } };
	};
	const SAID = pageStrings('en-US')('hint-gestures');
	if (!/click/i.test(SAID) || SAID === 'hint-gestures') throw new Error('en-US has no hint to give');

	// Not while a build is landing, not for one that failed, not on an empty graph.
	const store = profile();
	let page = tab(store, { raw: { meta: { phase: 'text' } }, elStatus: { textContent: 'Scanning PDFs… 3/10' } });
	page.offerHint();
	if (page.hint || page.hintOffered) throw new Error('the hint was offered over a build still landing');
	page.raw = { meta: { phase: 'done', failed: 'boom' } };
	page.offerHint();
	page.raw = { meta: { phase: 'done' } };
	page.drawnNodes = [];
	page.offerHint();
	if (page.hint || page.hintOffered) throw new Error('the hint was offered with nothing to click on');

	// The first finished graph: kept beside the line while the line is busy...
	page.drawnNodes = [{}];
	page.offerHint();
	if (page.hint !== SAID) throw new Error('the first finished graph offered ' + JSON.stringify(page.hint));
	if (page.elStatus.textContent !== 'Scanning PDFs… 3/10') throw new Error('the hint overwrote a status');
	// ...which is what zgSetStatus shows when chrome clears the line.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	if (!/window\.zgSetStatus = function \(text\) \{[^}]*elStatus\.textContent = text \|\| hint \|\| '';\s*\};/.test(js)) {
		throw new Error('a cleared status line no longer shows the hint that is waiting under it');
	}
	// It goes when its time is up, and takes only itself off the line.
	page.elStatus.textContent = SAID;
	page.timers[0]();
	if (page.hint || page.elStatus.textContent) throw new Error('the hint outstayed its time');

	// On an idle line it is simply shown; a status that arrived in the
	// meantime is not what the timer clears.
	page = tab(profile());
	page.offerHint();
	if (page.elStatus.textContent !== SAID) throw new Error('an idle line does not show the hint');
	page.elStatus.textContent = 'Looking up works…';
	page.endHint();
	if (page.elStatus.textContent !== 'Looking up works…') throw new Error('ending the hint cleared a status');

	// The next tab of the same profile has nothing to say.
	page = tab(store);
	page.offerHint();
	if (page.hint) throw new Error('the same profile was told twice');

	// No storage at all: once per tab is the most that can be kept.
	const denied = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
	page = tab(denied);
	page.offerHint();
	if (page.hint !== SAID) throw new Error('a page without storage never says it');
	page.endHint();
	page.offerHint();
	if (page.hint) throw new Error('a page without storage says it on every payload');
});

/**
 * Nothing framed a graph but the reframe button: fifteen hundred papers opened
 * running off every edge of the window. The first FINISHED graph of a tab is
 * now fitted when its layout comes to rest -- once, and not at all if the
 * reader has already moved the camera, because from then on it is theirs.
 */
check('the first finished graph is fitted once, and never over the reader\'s own view', () => {
	let fits = 0;
	const tab = (over) => liftPage({
		functions: ['firstFit', 'cameraTaken', 'reframeAsked', 'engineTicked', 'engineStopped'],
		globals: Object.assign({
			fg: {}, raw: { meta: { phase: 'done' } }, drawnNodes: [{}],
			fitSpent: false, cameraTouched: false, engineLive: false, engineDue: false,
			reframe: () => { fits++; }, shed() {}, thaw() {}, repaint() {},
		}, over),
	});
	const rest = (page) => { page.engineTicked(); page.engineStopped(); };

	// A build lands in phases, and each one's layout comes to rest: no fit
	// until the graph is whole, then one, then never again.
	let page = tab({ raw: { meta: { phase: 'text' } } });
	rest(page);
	if (fits || page.fitSpent) throw new Error('a graph still being built was fitted');
	page.raw = { meta: { phase: 'done' } };
	rest(page);
	if (fits !== 1) throw new Error('the first finished graph was fitted ' + fits + ' times');
	page.raw = { meta: { phase: 'done' } };
	rest(page);
	rest(page);
	if (fits !== 1) throw new Error('a later payload moved the camera again');

	// The reader got there first: a wheel, a drag, a search result.
	fits = 0;
	page = tab();
	page.cameraTaken();
	rest(page);
	if (fits) throw new Error('the fit overrode a view the reader had chosen');
	if (!page.fitSpent) throw new Error('the forfeited fit is still owed');

	// The button is theirs too: it fits because they asked, and that is the end of it.
	page = tab();
	page.reframeAsked();
	if (fits !== 1 || !page.cameraTouched) throw new Error('the reframe button is not the reader\'s own');
	rest(page);
	if (fits !== 1) throw new Error('the graph was fitted again after the reader had framed it');

	// Nothing drawn is nothing to frame, and the fit is kept for what arrives.
	fits = 0;
	page = tab({ drawnNodes: [] });
	rest(page);
	if (fits || page.fitSpent) throw new Error('an empty graph spent the fit');

	// The wiring the lifted functions cannot show: who tells the page the
	// camera was taken, and the payload that lands on a layout already at rest.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	for (const [what, needle] of [
		['a wheel over the canvas', "elGraph.addEventListener('wheel', cameraTaken,"],
		['a drag of the canvas', '.onZoom(() => { if (canvasHeld) cameraTaken(); })'],
		['the reframe button', "elReframe.addEventListener('click', reframeAsked)"],
		['the canvas menu\'s reframe', 'run: reframeAsked,'],
		['a finished payload on a resting layout', 'if (!engineLive && !engineDue) firstFit();'],
		['an update that sets the layout going', 'if (movedStructure || movedRadii) engineDue = true;'],
	]) {
		if (!js.includes(needle)) throw new Error(what + ' is no longer wired to the first fit');
	}
});

/**
 * The other way a canvas comes to be blank: there are papers, and the filters
 * leave none of them. It was simply white, with "0 / 160 items" in the
 * sidebar's footer the only word on why. The empty card now says which filters
 * did it -- each chip as it reads in the panel -- and carries the way out.
 */
check('a graph the filters emptied says which filters did it, and offers the way out', () => {
	const card = (code, over) => {
		const els = {};
		for (const id of ['elEmpty', 'elEmptyTitle', 'elEmptyBody', 'elEmptySub', 'elEmptyRecursive', 'elEmptyClear']) {
			els[id] = { hidden: true, textContent: '' };
		}
		const page = liftPage({
			functions: ['renderEmpty', 'maskNames', 'clearFilters'],
			globals: Object.assign(els, {
				raw: { items: Array(160).fill({}), meta: { phase: 'done' } },
				panelBox: {
					stack: [{ said: 'Author: ~zzz' }],
					filters() { return this.stack; },
					load(fs_) { this.stack = fs_.slice(); },
				},
				Filters: { describe: f => f.said },
				advMatch: null,
				closed: [], renders: 0, saves: 0, hints: 0,
				t: pageStrings(code),
			}, over),
		});
		page.advanced = (what) => { page.closed.push(what); };
		page.render = () => { page.renders++; };
		page.viewChanged = () => { page.saves++; };
		page.endHint = () => { page.hints++; };
		return page;
	};

	// Papers on screen: no card, whatever masks are down.
	let page = card('en-US');
	page.renderEmpty(61);
	if (!page.elEmpty.hidden) throw new Error('a filter that leaves papers put the card up');

	// None left: the card, naming the mask as its chip reads, with its own button.
	page.renderEmpty(0);
	if (page.elEmpty.hidden) throw new Error('a graph the filters emptied is still a blank canvas');
	if (page.elEmptyTitle.textContent !== 'No papers match these filters') throw new Error('title: ' + page.elEmptyTitle.textContent);
	if (page.elEmptyBody.textContent !== 'All 160 papers are hidden by the filter “Author: ~zzz”.') {
		throw new Error('body: ' + page.elEmptyBody.textContent);
	}
	if (page.elEmptyClear.hidden) throw new Error('the card has no way out on it');
	if (!page.elEmptyRecursive.hidden || !page.elEmptySub.hidden) throw new Error('the card still offers subcollections');
	if (!page.hints) throw new Error('the gesture hint was left up over a canvas with nothing to click');

	// Every mask is named, and one paper is not "all 1 papers".
	page.panelBox.stack.push({ said: 'Year: 1800' });
	page.renderEmpty(0);
	if (!page.elEmptyBody.textContent.endsWith('hidden by the filters “Author: ~zzz”, “Year: 1800”.')) {
		throw new Error('two masks: ' + page.elEmptyBody.textContent);
	}
	page.raw = { items: [{}], meta: { phase: 'text' } };
	page.renderEmpty(0);
	if (!page.elEmptyBody.textContent.startsWith('The only paper here is hidden by')) throw new Error('one paper: ' + page.elEmptyBody.textContent);

	// An Advanced Search is a mask too, written in core's editor.
	page = card('en-US', { advMatch: new Set() });
	page.panelBox.stack = [];
	page.renderEmpty(0);
	if (page.elEmpty.hidden || !page.elEmptyBody.textContent.includes('“Advanced Search”')) {
		throw new Error('an Advanced Search that matches nothing: ' + page.elEmptyBody.textContent);
	}

	// A first payload with no papers in it yet is not a filtered graph, and a
	// collection that IS empty keeps its own card and its own button.
	page = card('en-US', { raw: { items: [], meta: { phase: 'links' } } });
	page.renderEmpty(0);
	if (!page.elEmpty.hidden) throw new Error('a payload with no papers yet was called filtered');
	page = card('en-US', { raw: { items: [], meta: { phase: 'done', empty: { subcollections: 2, recursive: false } } } });
	page.renderEmpty(0);
	if (page.elEmpty.hidden || page.elEmptyTitle.textContent !== 'Nothing to graph') throw new Error('the empty collection lost its card');
	if (!page.elEmptyClear.hidden || page.elEmptyRecursive.hidden) throw new Error('the empty collection got the wrong button');

	// The way out: through the box, once, drawn and saved -- and the Advanced
	// Search closed only if there is one.
	page = card('en-US');
	page.clearFilters();
	if (page.panelBox.stack.length) throw new Error('Clear filters left a mask down');
	if (page.renders !== 1 || page.saves !== 1) throw new Error('cleared, but not drawn and saved once: ' + page.renders + '/' + page.saves);
	if (page.closed.length) throw new Error('Clear filters closed an Advanced Search that was not open');
	page = card('en-US', { advMatch: new Set([1]) });
	page.clearFilters();
	if (page.closed.join() !== 'close') throw new Error('Clear filters left the Advanced Search narrowing');

	// Every locale says it with the count and the names in it.
	for (const code of fs.readdirSync(localeDir)) {
		page = card(code);
		page.renderEmpty(0);
		const body = page.elEmptyBody.textContent;
		if (!body.includes('160') || !body.includes('Author: ~zzz') || /[{}]|empty-filter/.test(body + page.elEmptyTitle.textContent)) {
			throw new Error(code + ': ' + page.elEmptyTitle.textContent + ' / ' + body);
		}
	}

	// The markup and the wiring the lifted functions cannot show.
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const css = fs.readFileSync(path.join(addonDir, 'content/graph.css'), 'utf8');
	const box = html.slice(html.indexOf('<div id="empty"'), html.indexOf('<div id="status"'));
	if (!/<button id="empty-clear" type="button" hidden="hidden" data-zg-str="empty-filter-clear">/.test(box)) {
		throw new Error('#empty has no Clear filters button, or it does not start hidden');
	}
	// The card says one of two things, so l10n.js must not write either over it.
	if (/id="empty-(title|body)"[^>]*data-zg-str/.test(box)) throw new Error('the card\'s words are still pinned to the empty collection\'s');
	if (!js.includes('renderEmpty(held.length);')) throw new Error('render() no longer tells the card how many papers passed the masks');
	if (!js.includes("elEmptyClear.addEventListener('click', clearFilters);")) throw new Error('Clear filters is not wired');
	// The card lets the pointer through to the canvas; its button must not.
	const rules = [...css.matchAll(/\n#empty-clear \{([^}]*)\}/g)].map(m => m[1]).join('\n');
	if (!rules.includes('pointer-events: auto')) throw new Error('Clear filters cannot be clicked: #empty takes no pointer events');
});

/**
 * A build on a large library runs for minutes and said so in one line of text
 * -- "Scanning PDFs for DOI links… 37/160" -- with the counts printed and
 * nothing drawn from them, and no way to stop it. Chrome now sends the same
 * news as { text, done, total, step, steps } (lib/graphTab.js progressFor) and
 * the page draws it: the phase out of how many, the count, a bar, and Stop.
 *
 * Since 0.78.2 the card is one size for the whole of a build. It was as wide
 * as what it said, so it grew and shrank about its middle with every longer
 * label and every count that gained a digit. Chrome now sends `labels`, every
 * phase's label, and the page lays the card out round the longest of them and
 * the longest count there is room for, reads that width once and holds it.
 */
check('a build in flight is drawn as a place on a bar, with a button that stops it', () => {
	const bar = (code) => {
		const attrs = {};
		const classes = new Set();
		const played = [];
		let label = '';
		// The card as a thing with a width: as wide as its widest line of
		// room, unless a width is set on it, and nothing at all when it is
		// not laid out. `measured` counts the times it was asked.
		const room = { textContent: '' };
		const card = {
			hidden: true,
			laidOut: true,
			measured: 0,
			style: { width: '' },
			getBoundingClientRect() {
				this.measured++;
				if (!this.laidOut) return { width: 0 };
				if (this.style.width) return { width: parseFloat(this.style.width) };
				return { width: 100.4 + 6 * Math.max(label.length, ...room.textContent.split('\n').map(s => s.length)) };
			},
		};
		const page = liftPage({
			functions: ['holdProgressSize', 'showProgress'],
			globals: {
				COUNT_ROOM: 88888,
				progressHeld: null,
				elProgress: card,
				elProgressRoom: room,
				elProgressCountRoom: { textContent: '' },
				elStatus: { hidden: false, textContent: 'Scanning PDFs for DOI links… 37/160' },
				elProgressText: {
					writes: 0,
					get textContent() { return label; },
					set textContent(v) { label = v; this.writes++; },
				},
				elProgressCount: { textContent: '' },
				elProgressStop: { disabled: true },
				elProgressBar: {
					attrs,
					classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); } },
					setAttribute(k, v) { attrs[k] = v; },
					removeAttribute(k) { delete attrs[k]; },
				},
				elProgressFill: { style: { width: '' } },
				// The scenes beside the bar are the next check's; here it is
				// enough that every report says whether the bar is up.
				played,
				playScenes(on) { played.push(on); },
				t: pageStrings(code || 'en-US'),
			},
		});
		page.classes = classes;
		return page;
	};

	// A counted report: which phase of how many, how far, and the bar at it.
	let page = bar();
	page.showProgress({ text: 'Scanning PDFs for DOI links…', done: 37, total: 160, step: 2, steps: 4 });
	if (page.elProgress.hidden) throw new Error('a build in flight shows no bar');
	if (!page.elStatus.hidden) throw new Error('the status line says the same thing beside the bar');
	if (page.elProgressText.textContent !== 'Step 2 of 4 · Scanning PDFs for DOI links') throw new Error('label: ' + page.elProgressText.textContent);
	if (page.elProgressCount.textContent !== '37 / 160') throw new Error('count: ' + page.elProgressCount.textContent);
	if (page.elProgressFill.style.width !== '23%') throw new Error('the bar is at ' + page.elProgressFill.style.width);
	if (page.elProgressBar.attrs['aria-valuenow'] !== '23' || page.elProgressBar.attrs['aria-valuetext'] !== '37 / 160') {
		throw new Error('the bar does not say where it is: ' + JSON.stringify(page.elProgressBar.attrs));
	}
	if (page.classes.has('indeterminate')) throw new Error('a counted phase is drawn as one that cannot count');
	if (page.elProgressStop.disabled) throw new Error('Stop is dead while a build reports');

	// The label is the live part: the next count must not write it again.
	page.showProgress({ text: 'Scanning PDFs for DOI links…', done: 52, total: 160, step: 2, steps: 4 });
	if (page.elProgressText.writes !== 1) throw new Error('the label was rewritten for a count, and would be read out again');
	if (page.elProgressFill.style.width !== '33%') throw new Error('the bar did not move: ' + page.elProgressFill.style.width);

	// A phase's first report counts nothing: no place on the bar, no numbers,
	// and the ellipsis is all there is to say work is going on.
	page.showProgress({ text: 'Looking up works…', done: null, total: null, step: 4, steps: 4 });
	if (page.elProgressText.textContent !== 'Step 4 of 4 · Looking up works…') throw new Error('label: ' + page.elProgressText.textContent);
	if (page.elProgressCount.textContent !== '' || page.elProgressFill.style.width !== '') throw new Error('an uncounted phase kept the last one\'s place');
	if (!page.classes.has('indeterminate') || 'aria-valuenow' in page.elProgressBar.attrs) {
		throw new Error('an uncounted phase claims a place on the bar');
	}
	// A total of nothing is not a count either, and done never passes total.
	page.showProgress({ text: 'x', done: 0, total: 0, step: 1, steps: 3 });
	if (!page.classes.has('indeterminate')) throw new Error('0 of 0 was drawn as a place');
	page.showProgress({ text: 'x', done: 9, total: 4, step: 1, steps: 3 });
	if (page.elProgressFill.style.width !== '100%' || page.elProgressCount.textContent !== '4 / 4') throw new Error('past the end: ' + page.elProgressCount.textContent);

	// A lookup toggled on its own is one phase, and is not "Step 1 of 1".
	page.showProgress({ text: 'Looking up works…', done: 3, total: 12, step: 1, steps: 1 });
	if (page.elProgressText.textContent !== 'Looking up works') throw new Error('one phase: ' + page.elProgressText.textContent);

	// null ends it, however the build ended, and the line is back.
	page.elProgressStop.disabled = true;
	page.showProgress(null);
	if (!page.elProgress.hidden || page.elStatus.hidden) throw new Error('the bar outlived its build');
	if (page.elProgressStop.disabled) throw new Error('Stop stayed dead for the next build');
	// The scenes are told with the bar: on for every report, off with the null.
	if (page.played.join() !== 'true,true,true,true,true,true,false') throw new Error('the scenes were told ' + page.played.join());

	// Every locale can say the phase.
	for (const code of fs.readdirSync(localeDir)) {
		page = bar(code);
		page.showProgress({ text: 'T', done: 1, total: 2, step: 2, steps: 4 });
		const said = page.elProgressText.textContent;
		if (!/2.*4.*T/.test(said) || /[{}]|progress-/.test(said + page.elProgressCount.textContent)) throw new Error(code + ': ' + said);
		// And the room for a count is a count, in that locale's own digits.
		const wide = page.elProgressCountRoom.textContent;
		if (!/8.?8.?8.?8.?8.*8.?8.?8.?8.?8/.test(wide) || /[{}]|progress-/.test(wide)) throw new Error(code + ' makes room for the count "' + wide + '"');
	}

	// The card is sized once, when it comes up, for every phase the build has
	// -- not for the first, which is the shortest thing a build says.
	const phases = ['Loading…', 'Scanning PDFs for DOI links…', 'Looking up works…'];
	const report = (step, done, total, labels = phases) => ({ text: labels[step - 1], done, total, step, steps: labels.length, labels });
	const wide = (text) => Math.ceil(100.4 + 6 * text.length) + 'px';
	page = bar();
	page.showProgress(report(1, null, null));
	if (page.elProgressRoom.textContent !== 'Step 1 of 3 · Loading…\nStep 2 of 3 · Scanning PDFs for DOI links…\nStep 3 of 3 · Looking up works…') {
		throw new Error('the room for the label is ' + JSON.stringify(page.elProgressRoom.textContent));
	}
	const held = page.elProgress.style.width;
	if (held !== wide('Step 2 of 3 · Scanning PDFs for DOI links…')) {
		throw new Error('the card came up ' + held + ' wide, which is not its widest step in whole pixels');
	}
	// Held: through a longer label, a count, and a count nobody made room for.
	page.showProgress(report(2, null, null));
	page.showProgress(report(2, 37, 160));
	page.showProgress(report(3, 1234567, 7654321));
	if (page.elProgress.style.width !== held || page.elProgress.measured !== 1) {
		throw new Error('the card was sized again in the middle of a build: ' + page.elProgress.style.width + ' after ' + page.elProgress.measured + ' looks');
	}
	// The next build is another card: sized again, and from its own width --
	// the last build's is taken off before it is read.
	page.showProgress(null);
	page.showProgress(report(1, null, null, ['Looking up works…']));
	if (page.elProgressRoom.textContent !== 'Looking up works…') throw new Error('one phase is "Step 1 of 1" in the room: ' + page.elProgressRoom.textContent);
	if (page.elProgress.style.width !== wide('Looking up works…')) {
		throw new Error('the second build kept the first one\'s width: ' + page.elProgress.style.width);
	}
	// A second build begun under a card that is still up has other phases,
	// and is sized for them.
	page.showProgress(report(1, null, null));
	if (page.elProgress.style.width !== held) throw new Error('other phases under the same card were not sized for: ' + page.elProgress.style.width);
	// A card that is not laid out has no width: nothing is set, and it is
	// tried again at the next report, and held from then.
	page = bar();
	page.elProgress.laidOut = false;
	page.showProgress(report(1, null, null));
	if (page.elProgress.style.width !== '') throw new Error('a card with no width was held at ' + page.elProgress.style.width);
	page.elProgress.laidOut = true;
	page.showProgress(report(1, null, null));
	page.showProgress(report(2, 1, 2));
	if (page.elProgress.style.width !== held || page.elProgress.measured !== 2) throw new Error('a card laid out late was not sized once it was');
	// A report with no labels -- another version's chrome -- is sized for
	// the one it has, once.
	page = bar();
	page.showProgress({ text: 'Looking up works…', done: null, total: null, step: 1, steps: 1 });
	page.showProgress({ text: 'Looking up works, and then some…', done: 1, total: 2, step: 1, steps: 1 });
	if (page.elProgress.measured !== 1 || page.elProgress.style.width !== wide('Looking up works…')) {
		throw new Error('a report with no labels: ' + page.elProgress.style.width + ' after ' + page.elProgress.measured + ' looks');
	}

	// The bridge, Stop, and what a stopped graph says of itself.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	if (!/window\.zgSetProgress = function \(json\) \{[^}]*JSON\.parse\(json\)[\s\S]{0,80}?showProgress\(p\);\s*\};/.test(js)) {
		throw new Error('window.zgSetProgress no longer parses what chrome sends and draws it');
	}
	const stop = (js.match(/elProgressStop\.addEventListener\('click', \(\) => \{([^}]*\{[^}]*\}[^}]*)\}\);/) || [])[1] || '';
	if (!stop.includes("emit({ type: 'stop-build' })")) throw new Error('Stop does not ask chrome to stop the build');
	if (!stop.includes('elProgressStop.disabled = true')) throw new Error('Stop can be pressed again before it is answered');
	if (!fs.readFileSync(path.join(addonDir, 'lib/graphTab.js'), 'utf8').includes("case 'stop-build':")) {
		throw new Error('chrome no longer answers the message Stop sends');
	}
	if (!/else if \(raw\.meta && raw\.meta\.stopped\) stats\.push\(t\('stats-stopped'\)\);/.test(js)) {
		throw new Error('a graph stopped short no longer says so on the stats line');
	}

	// And the markup: a progress bar named by its label, and only the label live.
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	const at = html.indexOf('<div id="progress" hidden="hidden">');
	if (at < 0) throw new Error('#progress is gone, or does not start hidden');
	const pill = html.slice(at, html.indexOf('\n\t\t\t</div>', at));
	for (const [what, needle] of [
		['a live label', '<span id="progress-text" aria-live="polite">'],
		['a count that is not read out five times a second', '<span id="progress-count"></span>'],
		['room for the widest label, which is not read out', '<span id="progress-room" aria-hidden="true"></span>'],
		['room for the widest count, which is not read out', '<span id="progress-count-room" aria-hidden="true"></span>'],
		['a Stop button', '<button id="progress-stop" type="button" data-zg-str="progress-stop"'],
		['a bar that is a progressbar named by the label', 'id="progress-bar" role="progressbar" aria-labelledby="progress-text"'],
	]) {
		if (!pill.includes(needle)) throw new Error('#progress has lost ' + what);
	}
});

/**
 * A build that runs for minutes had a bar and nothing else that moved. Beside
 * the phase there is now a small scene, and under it a line of its own --
 * "DOIng laundry…" beside a washing machine -- one of eleven at a time (seven
 * until 0.78.1).
 *
 * What is held: the turns (every scene once a round, none twice running, one
 * timer however many reports arrive), that a scene and its line are a pair in
 * the markup and in every locale, that neither is read out, and that a reader
 * who asked for no motion gets none.
 *
 * And, since 0.77.3, that a scene has one figure in it doing what its line
 * says -- all but the washing machine, which was asked to be left to itself
 * -- and, since 0.77.5, that the figure is seen from behind and its arm is a
 * tube and not a line.
 *
 * The card's size is not held. 0.77.1 held that its type was 1.6 times the
 * page's, and that was the mistake.
 */
check('a build is watched by one scene at a time, each with a line of its own', () => {
	const stage = () => {
		const make = () => {
			const classes = new Set();
			return { classes, classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); } } };
		};
		const timers = [];
		const page = liftPage({
			functions: ['sceneOrder', 'nextScene', 'playScenes'],
			consts: ['SCENE_MS'],
			globals: {
				elScenes: [0, 1, 2, 3, 4, 5, 6].map(make),
				elSceneLines: [0, 1, 2, 3, 4, 5, 6].map(make),
				sceneTimer: null, sceneQueue: [], sceneOn: -1,
				Math,
				window: {
					setInterval(fn, ms) { timers.push({ fn, ms }); return timers.length; },
					clearInterval(id) { timers[id - 1] = null; },
				},
			},
		});
		page.timers = timers;
		page.shown = () => page.elScenes.map((s, i) => (s.classes.has('on') ? i : -1)).filter(i => i >= 0);
		page.said = () => page.elSceneLines.map((s, i) => (s.classes.has('on') ? i : -1)).filter(i => i >= 0);
		return page;
	};

	// A round is every scene once, and never opens on the scene already up.
	let seed = 11;
	const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
	let page = stage();
	for (let last = -1; last < 7; last++) {
		for (let n = 0; n < 50; n++) {
			const order = page.sceneOrder(7, last, rnd);
			if (order.slice().sort().join() !== '0,1,2,3,4,5,6') throw new Error('a round of ' + order.join());
			if (order[0] === last) throw new Error('a round opened on the scene it followed: ' + order.join());
		}
	}
	// Shuffled, not dealt in the markup's order every time.
	const firsts = new Set();
	for (let n = 0; n < 50; n++) firsts.add(page.sceneOrder(7, -1, rnd)[0]);
	if (firsts.size < 4) throw new Error('fifty rounds opened on only ' + firsts.size + ' scenes');
	if (page.sceneOrder(1, 0, rnd).join() !== '0' || page.sceneOrder(0, -1, rnd).length) throw new Error('one scene, or none, is not a round');

	// The bar goes up: one scene and its own line, and one timer -- however
	// many reports follow, which is five a second.
	page.playScenes(true);
	const first = page.shown();
	if (first.length !== 1 || page.said().join() !== first.join()) throw new Error('on show: ' + first.join() + ', said: ' + page.said().join());
	for (let n = 0; n < 20; n++) page.playScenes(true);
	if (page.timers.length !== 1 || page.shown().join() !== first.join()) throw new Error('a report restarted the scenes');
	if (page.timers[0].ms !== 5000) throw new Error('a scene is given ' + page.timers[0].ms + 'ms');

	// Two rounds of turns: one on show at a time, each once a round, and the
	// second round does not open on the scene the first closed with.
	const seen = [first[0]];
	for (let n = 0; n < 13; n++) {
		page.timers[0].fn();
		const now = page.shown();
		if (now.length !== 1 || page.said().join() !== now.join()) throw new Error('turn ' + n + ' shows ' + now.join() + ' and says ' + page.said().join());
		seen.push(now[0]);
	}
	for (const round of [seen.slice(0, 7), seen.slice(7)]) {
		if (round.slice().sort().join() !== '0,1,2,3,4,5,6') throw new Error('a round on screen: ' + round.join());
	}
	if (seen[6] === seen[7]) throw new Error('the same scene twice running');

	// The bar comes down: the timer goes, and going twice is nothing. The next
	// build opens on another scene than the one this one closed with.
	page.playScenes(false);
	page.playScenes(false);
	if (page.timers[0] !== null || page.sceneTimer !== null) throw new Error('the scenes go on turning behind a hidden bar');
	const closed = page.shown()[0];
	page.playScenes(true);
	if (page.timers.length !== 2 || page.shown().length !== 1 || page.shown()[0] === closed) {
		throw new Error('the next build opened on ' + page.shown().join() + ' after ' + closed);
	}

	// A page with no scenes in it -- the markup of another version -- still
	// draws its bar.
	page = stage();
	page.elScenes = [];
	page.elSceneLines = [];
	page.playScenes(true);
	page.timers[0].fn();
	page.playScenes(false);

	// The markup: as many lines as scenes, each line a message of its own, and
	// none of it read out.
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
	const between = (open) => {
		const at = html.indexOf(open);
		if (at < 0) throw new Error(open + ' is gone, or is read out');
		return html.slice(at, html.indexOf('\n\t\t\t\t</div>', at));
	};
	const scenes = [...between('<div id="progress-stage" aria-hidden="true">').matchAll(/<svg class="scene scene-([a-z]+)" viewBox="0 0 32 32">/g)].map(m => m[1]);
	const lines = [...between('<div id="progress-lines" aria-hidden="true">').matchAll(/<span data-zg-str="(scene-[a-z]+)">([^<]+)<\/span>/g)];
	if (scenes.length < 2 || new Set(scenes).size !== scenes.length) throw new Error('the scenes are ' + scenes.join());
	if (lines.length !== scenes.length) throw new Error(scenes.length + ' scenes and ' + lines.length + ' lines');
	if (new Set(lines.map(m => m[1])).size !== lines.length) throw new Error('two scenes say the same line');
	// Somebody is in the picture, seen from behind: one figure a scene, a head
	// and an arm, and the arm a tube -- the same path twice, the wide stroke
	// and the narrow one over it. Seen from behind, so nothing has an eye;
	// and the washing machine has nobody.
	const stageHtml = between('<div id="progress-stage" aria-hidden="true">');
	const drawn = stageHtml.split(/(?=<svg class="scene )/).slice(1);
	if (drawn.length !== scenes.length) throw new Error('the stage holds ' + drawn.length + ' drawings for ' + scenes.length + ' scenes');
	if (!scenes.includes('wash')) throw new Error('the washing machine is gone');
	if (/class="[^"]*\beye\b/.test(stageHtml)) throw new Error('something in the stage has an eye, and nobody there is facing us');
	drawn.forEach((svg, i) => {
		const people = svg.split('<g class="person">');
		const want = scenes[i] === 'wash' ? 0 : 1;
		if (people.length - 1 !== want) throw new Error('scene-' + scenes[i] + ' has ' + (people.length - 1) + ' figures in it, not ' + want);
		const outer = [...svg.matchAll(/<path class="limb" d="([^"]+)"\/>/g)].map(m => m[1]);
		const inner = [...svg.matchAll(/<path class="limb-in" d="([^"]+)"\/>/g)].map(m => m[1]);
		if (outer.join('|') !== inner.join('|')) throw new Error('an arm in scene-' + scenes[i] + ' is not the same path twice');
		if (!want) {
			if (outer.length) throw new Error('scene-' + scenes[i] + ' has an arm and nobody');
			return;
		}
		if (!/<circle class="paper head"/.test(people[1])) throw new Error('the figure in scene-' + scenes[i] + ' has no head');
		if (outer.length !== 1 || !people[1].includes('<path class="limb-in" d="' + outer[0] + '"/>')) {
			throw new Error('the figure in scene-' + scenes[i] + ' has ' + outer.length + ' arms of its own, not one');
		}
	});
	// One globe, and one clip for it: an id is the page's, not the scene's.
	if ((stageHtml.match(/<clipPath id="/g) || []).length !== (stageHtml.match(/clip-path="url\(#/g) || []).length) {
		throw new Error('a clip in the stage is defined and not used, or used and not defined');
	}
	// The English in the markup is the fallback, and is en-US's own; every
	// locale has a line for each, and no two of them the same.
	for (const code of fs.readdirSync(localeDir)) {
		const t = pageStrings(code);
		const said = lines.map(m => t(m[1]));
		if (said.some(s => /^scene-/.test(s) || !s.trim())) throw new Error(code + ' has no line for a scene: ' + said.join(' | '));
		if (new Set(said).size !== said.length) throw new Error(code + ' says one line for two scenes');
		if (code === 'en-US' && said.join('|') !== lines.map(m => m[2]).join('|')) throw new Error('the markup\'s English is not en-US\'s: ' + said.join(' | '));
	}

	// The stylesheet: a scene off show is not laid out at all, so its
	// animations do not run; every scene class in the markup is animated; and
	// none of them moves for a reader who asked for stillness.
	const css = fs.readFileSync(path.join(addonDir, 'content/graph.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
	const rule = (sel) => {
		const m = css.match(new RegExp('\\n' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' \\{([^}]*)\\}'));
		if (!m) throw new Error('content/graph.css has no "' + sel + '" rule');
		return m[1];
	};
	if (!/display: none;/.test(rule('#progress-stage > .scene'))) throw new Error('a scene off show is still laid out, and still animating');
	if (!/display: block;/.test(rule('#progress-stage > .scene.on'))) throw new Error('the scene on show is not shown');
	if (!/visibility: hidden;/.test(rule('#progress-lines > span')) || !/visibility: visible;/.test(rule('#progress-lines > span.on'))) {
		throw new Error('the lines are not shown one at a time');
	}
	for (const name of scenes) {
		if (!new RegExp('\\n\\.scene-' + name + ' [^{]*\\{[^}]*animation').test(css)) throw new Error('scene-' + name + ' does not move');
	}
	const still = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
	if (!/#progress-stage > \.scene,\s*#progress-stage > \.scene \*,\s*#progress-lines > span \{\s*animation: none !important;/.test(still)) {
		throw new Error('the scenes move for a reader who asked for no motion');
	}
	// Newton is the man in his picture and is known by his wig, which is over
	// his head and nods with it; and the apple is drawn where it lands, so a
	// reader with no motion has it on his head and not nowhere.
	const newton = drawn[scenes.indexOf('newton')] || '';
	if (!/<g class="nod">\s*<circle class="paper head"[^>]*\/>\s*<path class="paper wig"/.test(newton)) {
		throw new Error('Newton has no wig over his head, or it does not nod with it');
	}
	if (!/<g class="toss"><g class="lob">/.test(newton) || !/class="bonk"/.test(newton)) throw new Error('nothing is thrown at Newton');
	if (/\.scene-newton[^{]*\{\s*opacity: 0;/.test(still)) throw new Error('with no motion the apple is not in the picture');
	// A stitch of the seam is shown by its own keyframes: nine stitches, and
	// no two on the same ones, or two would go in at once.
	const stitches = [...stageHtml.matchAll(/<path class="st (st\d+)"/g)].map(m => m[1]);
	const sewn = new Set(stitches.map(st => (css.match(new RegExp('\\.scene-stitch \\.' + st + ' \\{ animation-name: (zg-stitch-\\d+); \\}')) || [])[1] || 'zg-stitch-1'));
	if (stitches.length !== 9 || new Set(stitches).size !== 9 || sewn.size !== 9) {
		throw new Error('the seam has ' + stitches.length + ' stitches on ' + sewn.size + ' sets of keyframes');
	}
	// Every animation the scenes name is defined, or the scene stands still.
	for (const m of css.matchAll(/animation(?:-name)?: (zg-[a-z0-9-]+)/g)) {
		if (!css.includes('@keyframes ' + m[1] + ' {')) throw new Error('no @keyframes ' + m[1]);
	}
});

/**
 * "What's missing?" and the two exports were entries on a menu only a right
 * click on EMPTY canvas raises, and an isolation had nothing on screen to say
 * it was one or how to leave it. The bar now carries all three -- and the two
 * buttons are the menu's own entries, not copies of them.
 */
check('the bar offers what the canvas menu offers, and says when the graph is isolated', () => {
	const bar = (code, over) => {
		const button = () => ({
			attrs: {}, title: '',
			setAttribute(k, v) { this.attrs[k] = v; },
		});
		const page = liftPage({
			functions: ['gapsEntry', 'toggleGaps', 'syncGapsButton', 'exportEntries', 'isoChip', 'syncIsoChip', 'menuFrom'],
			globals: Object.assign({
				gapsOpen: false, opened: 0, shut: 0, exported: [],
				isolated: new Set(), isolateDepth: 1,
				fg: { graphData: () => ({ nodes: [{}] }) },
				menuFor: null,
				elGapsToggle: button(), elExportMenu: button(),
				elIsoChip: { hidden: true }, elIsoChipText: { textContent: '', title: '' },
				ZGL10n: { loaded: () => true },
				t: pageStrings(code || 'en-US'),
			}, over),
		});
		page.openGaps = () => { page.opened++; page.gapsOpen = true; };
		page.closeGaps = () => { page.shut++; page.gapsOpen = false; };
		page.exportGraph = (format) => { page.exported.push(format); };
		return page;
	};

	// One entry for the menu and the button, and it is a switch.
	let page = bar();
	let entry = page.gapsEntry();
	if (entry.label !== "What's missing?" || entry.icon !== 'gaps') throw new Error('closed: ' + JSON.stringify(entry));
	if (entry.run !== page.toggleGaps) throw new Error('the menu\'s entry and the bar\'s button do not share an action');
	entry.run();
	if (page.opened !== 1 || page.shut) throw new Error('the entry did not open the list');
	entry = page.gapsEntry();
	if (entry.label !== "Hide what's missing" || entry.icon !== 'hide') throw new Error('open: ' + JSON.stringify(entry));
	// The button says what the entry says, to the eye and to a reader.
	page.syncGapsButton();
	if (page.elGapsToggle.title !== "Hide what's missing" || page.elGapsToggle.attrs['aria-label'] !== "Hide what's missing") {
		throw new Error('the button still reads ' + JSON.stringify(page.elGapsToggle.title));
	}
	page.toggleGaps();
	if (page.shut !== 1) throw new Error('a second press did not close the list');
	// Before the strings land the markup's English stays.
	page = bar('en-US', { ZGL10n: { loaded: () => false }, t: id => id });
	page.syncGapsButton();
	if (page.elGapsToggle.title) throw new Error('the button was named by a message id: ' + page.elGapsToggle.title);

	// The two exports: off with nothing to save, and each its own format.
	page = bar();
	let ex = page.exportEntries();
	if (ex.length !== 2 || ex.some(e => e.disabled || e.icon !== 'export')) throw new Error('exports: ' + JSON.stringify(ex));
	ex[0].run();
	ex[1].run();
	if (page.exported.join() !== 'svg,graphml') throw new Error('exported ' + page.exported.join());
	for (const fg of [null, { graphData: () => ({ nodes: [] }) }]) {
		if (!bar('en-US', { fg }).exportEntries().every(e => e.disabled)) throw new Error('an empty canvas offers an export');
	}

	// The menu's opener says so while it is one.
	page = bar();
	page.menuFrom(page.elExportMenu);
	if (page.elExportMenu.attrs['aria-expanded'] !== 'true') throw new Error('Export does not say its menu is open');
	page.menuFrom(null);
	if (page.elExportMenu.attrs['aria-expanded'] !== 'false' || page.menuFor) throw new Error('Export still says its menu is open');

	// The chip: only while something is isolated, counting what was isolated.
	page = bar();
	page.syncIsoChip();
	if (!page.elIsoChip.hidden) throw new Error('a chip with nothing isolated');
	page.isolated = new Set(['A']);
	page.syncIsoChip();
	if (page.elIsoChip.hidden || page.elIsoChipText.textContent !== 'Isolated: 1 paper · depth 1') {
		throw new Error('one: ' + page.elIsoChipText.textContent);
	}
	page.isolated = new Set(['A', 'B', 'C']);
	page.isolateDepth = 2;
	page.syncIsoChip();
	if (page.elIsoChipText.textContent !== 'Isolated: 3 papers · depth 2' || page.elIsoChipText.title !== page.elIsoChipText.textContent) {
		throw new Error('three: ' + page.elIsoChipText.textContent);
	}
	page.isolated = new Set();
	page.syncIsoChip();
	if (!page.elIsoChip.hidden) throw new Error('the chip outlived the isolation');
	for (const code of fs.readdirSync(localeDir)) {
		const said = bar(code, { isolated: new Set(['A', 'B']), isolateDepth: 3 }).isoChip();
		if (!/2.*3/.test(said) || /[{}]|isolation-chip/.test(said)) throw new Error(code + ': ' + said);
	}

	// What only the source can show: the same entries in the menu, the buttons'
	// own listeners, and every place an isolation changes.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const body = (name) => {
		const from = js.indexOf('\n\tfunction ' + name + '(');
		if (from < 0) throw new Error(name + '() is gone');
		return js.slice(from, js.indexOf('\n\t}\n', from));
	};
	const menu = body('showCanvasMenu');
	if (!menu.includes('gapsEntry()') || !menu.includes('exportEntries()')) {
		throw new Error('the canvas menu builds its own copy of an entry the bar also offers');
	}
	for (const [what, needle] of [
		['"What\'s missing?" in the bar', "elGapsToggle.addEventListener('click', toggleGaps);"],
		['Export\'s menu', 'openMenu(exportEntries(), null, elExportMenu);'],
		['a second press on Export closing its menu', 'if (e.detail && menuShut === elExportMenu) {'],
		['the press that closes the menu being told from one that opens it', 'if (menuFor && menuFor.contains(e.target)) menuShut = menuFor;'],
		['the chip\'s ✕', "elIsoChipClear.addEventListener('click', clearIsolated);"],
	]) {
		if (!js.includes(needle)) throw new Error(what + ' is no longer wired');
	}
	for (const fn of ['openGaps', 'closeGaps']) {
		if (!body(fn).includes('syncGapsButton();')) throw new Error(fn + '() leaves the bar\'s button saying the opposite');
	}
	if (!/window\.zgGapsShowing = function \(json\) \{[^]*?syncGapsButton\(\);[^]*?\n\t\};/.test(js)) {
		throw new Error('the list closed from chrome leaves the button saying it is open');
	}
	for (const fn of ['setIsolated', 'applyIsolateDepth']) {
		if (!body(fn).includes('syncIsoChip();')) throw new Error(fn + '() leaves the chip saying what was true before');
	}
	if (!body('render').includes('if (isolated.size !== focus) syncIsoChip();')) {
		throw new Error('a filter that takes an isolated paper off screen leaves the chip counting it');
	}
	if (!body('hideMenu').includes('menuFrom(null);')) throw new Error('a closed menu leaves its button saying it is open');

	// In the bar, after the camera's button and before the room the bar gives up.
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	const order = ['id="reframe"', 'class="divider"', 'id="gaps-toggle"', 'id="export-menu"', 'id="iso-chip" hidden="hidden"', 'id="iso-chip-clear"', 'id="bar-spacer"'];
	let at = html.indexOf('id="reframe"');
	for (const needle of order) {
		const next = html.indexOf(needle, at);
		if (next < 0) throw new Error('the bar has no ' + needle + ' where it belongs, after ' + html.slice(at, at + 20));
		at = next + 1;
	}
	if (!/<button id="export-menu" type="button" aria-haspopup="menu" aria-expanded="false"/.test(html)) {
		throw new Error('Export does not say it opens a menu');
	}
});

/**
 * A <canvas> is a hole in the page to anything that reads one out, and the
 * status line changed without a word to a reader who could not see it change.
 * The canvas now says that it is the graph and how much is on it -- the stats
 * line, kept in step -- and the status line is a live region.
 */
check('the canvas says what it is, and the status line says its news aloud', () => {
	const tab = (code, canvas) => liftPage({
		functions: ['describeCanvas'],
		globals: {
			elGraph: { querySelector: sel => (sel === 'canvas' ? canvas : null) },
			t: pageStrings(code),
		},
	});
	const fake = () => ({
		attrs: {}, writes: 0,
		getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
		setAttribute(k, v) { this.attrs[k] = v; this.writes++; },
	});

	// Before force-graph has made one there is nothing to name, and no throw.
	tab('en-US', null).describeCanvas('0 / 0 items');

	const canvas = fake();
	const page = tab('en-US', canvas);
	page.describeCanvas('160 / 160 items · 21 outside (10 named) · 308 edges');
	if (canvas.attrs.role !== 'img') throw new Error('the canvas has no role: ' + canvas.attrs.role);
	if (canvas.attrs['aria-label'] !== 'Citation graph: 160 / 160 items · 21 outside (10 named) · 308 edges') {
		throw new Error('the canvas is called ' + JSON.stringify(canvas.attrs['aria-label']));
	}
	// render() comes through on every step of a slider: written only on change.
	const wrote = canvas.writes;
	page.describeCanvas('160 / 160 items · 21 outside (10 named) · 308 edges');
	if (canvas.writes !== wrote) throw new Error('the same name was written again');
	page.describeCanvas('61 / 160 items · 62 edges');
	if (canvas.attrs['aria-label'] !== 'Citation graph: 61 / 160 items · 62 edges') throw new Error('the name did not follow the graph');

	for (const code of fs.readdirSync(localeDir)) {
		const c = fake();
		tab(code, c).describeCanvas('S');
		if (!/S$/.test(c.attrs['aria-label']) || c.attrs['aria-label'] === 'S' || /[{}]|canvas-label/.test(c.attrs['aria-label'])) {
			throw new Error(code + ': ' + c.attrs['aria-label']);
		}
	}

	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	if (!js.includes('describeCanvas(elStats.textContent);')) throw new Error('render() no longer keeps the canvas\'s name in step with the stats line');
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	if (!/<div id="status" role="status" aria-live="polite"/.test(html)) throw new Error('#status is not a live region');
});

/**
 * The bar's new controls, without a pointer. Each is a <button>, which is most
 * of it -- Tab reaches one and Enter presses it. The rest is Export's menu:
 * the focus goes into it, the arrows move along it, Escape and Tab leave it,
 * and the focus goes back to the button it hung from, not to the top of the
 * page.
 */
check('a menu opened from the bar is worked from the keyboard, and gives the focus back', () => {
	const menu = (over) => {
		const entry = (name, disabled) => ({ name, disabled: !!disabled, focus() { doc.activeElement = this; } });
		const doc = { activeElement: null };
		const rows = [entry('svg'), entry('off', true), entry('graphml')];
		const button = { attrs: {}, focused: 0, setAttribute(k, v) { this.attrs[k] = v; }, focus() { this.focused++; doc.activeElement = this; } };
		const page = liftPage({
			functions: ['focusMenuItem', 'hideMenu', 'menuFrom'],
			globals: Object.assign({
				document: doc,
				elMenu: {
					hidden: false,
					contains: el => rows.includes(el),
					querySelectorAll: (sel) => {
						if (sel !== '.menu-item:not([disabled])') throw new Error('asked the menu for ' + sel);
						return rows.filter(r => !r.disabled);
					},
				},
				menuFor: null, nativeOpen: false, released: 0,
				emit() {},
			}, over),
		});
		page.release = () => { page.released++; };
		return { page, doc, rows, button };
	};
	const at = m => (m.doc.activeElement ? m.doc.activeElement.name || 'button' : null);

	// In, on the first entry that can be picked; the arrows go round, past the
	// one that cannot.
	let m = menu();
	m.page.focusMenuItem(0);
	if (at(m) !== 'svg') throw new Error('the focus went to ' + at(m));
	m.page.focusMenuItem(0, 1);
	if (at(m) !== 'graphml') throw new Error('Down stopped on an entry that is off: ' + at(m));
	m.page.focusMenuItem(0, 1);
	if (at(m) !== 'svg') throw new Error('Down does not go round: ' + at(m));
	m.page.focusMenuItem(0, -1);
	if (at(m) !== 'graphml') throw new Error('Up does not go round: ' + at(m));
	m.page.focusMenuItem(-1);
	if (at(m) !== 'graphml') throw new Error('End: ' + at(m));
	// From outside the menu an arrow starts at the near end.
	m.doc.activeElement = null;
	m.page.focusMenuItem(0, -1);
	if (at(m) !== 'graphml') throw new Error('Up from outside: ' + at(m));

	// Closed with the focus in it: the button it hung from gets the focus back
	// and stops saying it has a menu open.
	m = menu();
	m.page.menuFrom(m.button);
	m.page.focusMenuItem(0);
	m.page.hideMenu();
	if (!m.page.elMenu.hidden) throw new Error('the menu is still up');
	if (m.button.focused !== 1 || at(m) !== 'button') throw new Error('the focus was dropped with the menu');
	if (m.button.attrs['aria-expanded'] !== 'false') throw new Error('the button still says its menu is open');
	if (!m.page.released) throw new Error('the node a menu held was not given back');
	// Closed with the focus somewhere else -- a click on the canvas -- it stays there.
	m = menu();
	m.page.menuFrom(m.button);
	m.page.hideMenu();
	if (m.button.focused) throw new Error('closing a menu took the focus from where the reader had put it');
	// A menu raised at the pointer hangs from nothing.
	m = menu();
	m.page.focusMenuItem(0);
	m.page.hideMenu();
	if (m.button.focused) throw new Error('a right-click menu handed the focus to a button');

	// The wiring: in on open, the keys, and what the menu and its rows are.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	if (!js.includes('if (opener) focusMenuItem(0);')) throw new Error('a menu opened from a button leaves the focus on the button');
	const keys = js.slice(js.indexOf("elMenu.addEventListener('keydown'"));
	const handler = keys.slice(0, keys.indexOf('\n\t});'));
	for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Tab']) {
		if (!handler.includes("'" + key + "'")) throw new Error('the menu does not answer ' + key);
	}
	if (!/else if \(e\.key === 'Tab'\) hideMenu\(\);/.test(handler)) throw new Error('Tab leaves the menu open behind it');
	if (!/<div id="menu" role="menu" hidden="hidden">/.test(html)) throw new Error('#menu does not say it is a menu');
	if (!js.includes("b.setAttribute('role', 'menuitem');")) throw new Error('a menu\'s rows do not say they are its items');

	// And the focus can be seen. These are plain buttons drawn by this
	// stylesheet; the ring is the browser's, so no rule of theirs may take the
	// outline away without putting a ring of its own in its place.
	const css = fs.readFileSync(path.join(addonDir, 'content/graph.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
	for (const m2 of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
		const sel = m2[1].trim();
		if (!/#gaps-toggle|#export-menu|#iso-chip-clear|#progress-stop|#empty-clear|\.menu-item|#bar > button/.test(sel)) continue;
		if (/outline(-style)?:\s*(none|0)\b/.test(m2[2]) && !/box-shadow:/.test(m2[2])) {
			throw new Error(sel + ' takes the focus ring off and draws none');
		}
	}
	// Each of them a real button, in the order Tab walks the bar.
	for (const id of ['gaps-toggle', 'export-menu', 'iso-chip-clear', 'progress-stop', 'empty-clear']) {
		if (!new RegExp('<button id="' + id + '" type="button"').test(html)) throw new Error('#' + id + ' is not a button');
		if (new RegExp('<button id="' + id + '"[^>]*tabindex="-1"').test(html)) throw new Error('#' + id + ' is taken out of the Tab order');
	}
});

/**
 * Autobuild draws one line, and the line is control versus button.
 *
 * With the switch off the graph must not change until Rebuild is pressed, so
 * every control that would spend a build on its own has to go through
 * requestRebuild(), which is where the switch is read. The
 * buttons must NOT: Rebuild itself, "what's missing?" and the empty card's
 * "include subcollections" are each someone asking for the thing now, and one
 * of them gated is a card that opens empty or a button that looks broken.
 *
 * Cheap to assert and invisible until it bites: a new scope checkbox wired
 * straight to rebuildNow() would quietly rebuild under a user who had switched
 * that off, and nothing on screen would say which control did it.
 */
check('autobuild gates the controls that build by themselves, and no button', () => {
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');

	// The switch stands with the button it stands in for, so the two are read
	// as one question.
	const at = html.indexOf('<div id="foot-actions">');
	if (at < 0) throw new Error('#foot-actions is gone from the panel foot');
	const foot = html.slice(at, html.indexOf('</div>', html.indexOf('</label>', at)));
	if (!foot.includes('<input id="autobuild" type="checkbox" checked="checked"/>')) {
		throw new Error('#autobuild is not in the foot, or no longer starts on');
	}
	if (!foot.includes('id="rebuild"')) throw new Error('#rebuild left the foot');

	// The gate, an early return that sends nothing.
	for (const fn of ['requestRebuild', 'requestCounts']) {
		const from = js.indexOf('function ' + fn + '() {');
		if (from < 0) throw new Error(fn + '() is gone');
		// One tab in is where a function of the page's IIFE closes; every brace
		// inside its body is deeper than that.
		const body = js.slice(from, js.indexOf('\n\t}', from));
		if (!body.includes('!elAutobuild.checked')) {
			throw new Error(fn + '() no longer reads the switch');
		}
	}

	// The controls that state something, through the gate.
	for (const [handle, fn] of [
		['elRecursive', 'requestRebuild'],
		['elIncludeExternal', 'requestRebuild'],
		['elOpenAlexRefs', 'requestRebuild'],
		['elRefStrings', 'requestRebuild'],
	]) {
		if (!js.includes(handle + ".addEventListener('change', " + fn + ');')) {
			throw new Error(handle + ' no longer goes through ' + fn + '()');
		}
	}

	// And the buttons, past it.
	if (!js.includes("elRebuild.addEventListener('click', rebuildNow);")) {
		throw new Error('the Rebuild button no longer builds unconditionally');
	}
	if (!js.includes("elEnrich.addEventListener('click', () => queryPressed(elEnrich, false));")
		|| !js.includes("elEnrichAgain.addEventListener('click', () => queryPressed(elEnrichAgain, true));")) {
		throw new Error('the query buttons are not wired');
	}
	// The two that tick a prerequisite on their way: the gap list, which has
	// nothing to list without outside refs, and the empty card.
	for (const [name, tick] of [
		['the gap list', 'elIncludeExternal.checked = true;'],
		['the empty card', 'elRecursive.checked = true;'],
	]) {
		const after = js.slice(js.indexOf(tick) + tick.length);
		if (!after.slice(0, 400).includes('rebuildNow();')) {
			throw new Error(name + ' no longer builds past the switch');
		}
	}
});

/**
 * The other half of the switch: a box moved with Autobuild off is an order for
 * the NEXT build, and must change nothing about the graph on screen.
 *
 * It did, because what is drawn asked the boxes rather than the payload.
 * Unticking Outside refs took every ghost off the canvas at the next repaint
 * -- in the real page the stats line went from "21 outside (10 named) · 308
 * edges" to "217 edges" on a move of the confidence slider, with no rebuild
 * sent -- and greyed "Cited by" over ghosts that were still there. Unticking
 * the lookup resized the graph out of "global citations". And "what is
 * missing" opened an empty list beside a box already ticked for a build that
 * had not run.
 */
check('with Autobuild off, a scope box not built yet changes nothing on screen', () => {
	const label = () => ({ classList: { off: null, toggle(name, on) { this.off = on; } } });
	const labels = { 'min-cites-label': label(), 'hide-ghost-names-label': label() };
	const sent = [];
	let rebuilds = 0;
	const page = liftPage({
		functions: ['builtWith', 'queried', 'syncEnabled', 'renderGaps', 'openGaps'],
		globals: {
			syncQueryButton: () => {},
			raw: { options: { includeExternal: true, enrich: true }, external: [], meta: { phase: 'done' } },
			elIncludeExternal: { checked: false },
			enrich: true,
			countsDue: false,
			elMinCites: { disabled: false },
			elHideGhostNames: { disabled: false },
			elSizeBy: { value: 'global' },
			el: id => labels[id],
			pending: true,
			gapsOpen: false,
			gapRows: [],
			Gaps: { rank: () => ({ rows: [], total: 0 }) },
			believedEdges: () => [],
			clusters: () => ({ of: new Map() }),
			markGaps: () => {},
			syncGapsButton: () => {},
			emit: msg => sent.push(msg),
			rebuildNow: () => { rebuilds++; },
		},
	});

	// Built with outside refs and queried; the box unticked for the next build.
	page.syncEnabled();
	if (page.elMinCites.disabled || page.elHideGhostNames.disabled || labels['min-cites-label'].classList.off) {
		throw new Error('the controls over the ghosts went dead while the ghosts are still drawn');
	}
	if (page.elSizeBy.value !== 'global') throw new Error('a queried graph lost the sizing it has counts for');
	page.openGaps();
	if (rebuilds) throw new Error('"what\'s missing?" rebuilt a graph that already has its outside references');
	if (page.elIncludeExternal.checked) throw new Error('"what\'s missing?" overruled a box set for the next build');
	const rows = sent.find(m => m.type === 'gaps-rows');
	if (!rows || rows.lookup !== true) throw new Error('the list disowned the counts it was ranked with');

	// Built without either; the box ticked for the next build, the query in flight.
	page.raw = { options: { includeExternal: false, enrich: false }, external: [], meta: { phase: 'done' } };
	page.elIncludeExternal.checked = true;
	page.enrich = true;
	page.syncEnabled();
	if (!page.elMinCites.disabled) throw new Error('"Cited by" is live with no ghost on screen to count');
	// The mode just picked survives the wait for its counts, as it always did.
	if (page.elSizeBy.value !== 'global') throw new Error('a lookup on its way lost the sizing that asked for it');
	sent.length = 0;
	page.openGaps();
	if (rebuilds !== 1) throw new Error('"what\'s missing?" opened an empty list beside a build that was never run');
	if (sent.find(m => m.type === 'gaps-rows').lookup !== false) throw new Error('the list claimed counts nobody fetched');

	// The same boxes with nothing pending is a build already on its way: Autobuild
	// is on and sent it. Not asked for twice.
	page.pending = false;
	page.openGaps();
	if (rebuilds !== 1) throw new Error('a build already running was asked for again');

	// Neither built nor asked for: tick the box and build, as before.
	page.elIncludeExternal.checked = false;
	page.enrich = false;
	page.syncEnabled();
	if (page.elSizeBy.value !== 'here') throw new Error('sizing by counts nobody has or wants');
	page.openGaps();
	if (rebuilds !== 2 || !page.elIncludeExternal.checked) throw new Error('"what\'s missing?" no longer asks for outside references');

	// A payload from before options were stamped: the box is the only record.
	page.raw = { external: [] };
	if (page.builtWith('includeExternal', { checked: true }) !== true) throw new Error('no options, and the box was not believed');

	// And the canvas itself, which nothing here can run.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	if (!js.includes("let showGhosts = builtWith('includeExternal', elIncludeExternal)")) {
		throw new Error('render() decides whether to draw outside references by the box');
	}
});

/**
 * The item pane's toggle is on the bar before anything has been clicked.
 *
 * It shipped hidden until the panel existed, on the reasoning that the pane
 * describes the node you clicked -- which left a freshly opened graph tab with
 * no way to ask for the pane at all, where the library tab has its item pane
 * beside the list from the start. The pane has an answer for an empty pick
 * (core's "N items in this view"), so the press means the same thing before the
 * first click as after it, and it carries the pick so that chrome can build the
 * panel from it. Three parts, and the button is useless without any one of them.
 */
check('the bar offers the item pane before a node has been clicked', () => {
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const chrome = fs.readFileSync(path.join(addonDir, 'lib/graphTab.js'), 'utf8');

	const button = html.match(/<button id="pane-toggle"[^>]*>/);
	if (!button) throw new Error('#pane-toggle is not in the bar at all');
	if (button[0].includes('hidden')) throw new Error('#pane-toggle starts hidden again');

	// Hidden by exactly one fact -- the panel being on screen. Whether the panel
	// had ever been built used to be the other half of it.
	const setter = js.match(/function setPaneOpen\([^)]*\) \{([^}]*)\}/);
	if (!setter) throw new Error('setPaneOpen has been renamed; this check is stale');
	if (!/elPaneToggle\.hidden = on;/.test(setter[1])) {
		throw new Error('the toggle is hidden by something other than the pane being open');
	}

	// The press carries the pick, because it may be what builds the pane.
	if (!/type: 'item-pane-toggle', itemIDs:/.test(js)) {
		throw new Error('the press does not carry the selection to build the pane from');
	}
	// And chrome builds one when there is none, rather than dropping the press.
	const handler = chrome.match(/case 'item-pane-toggle': \{[\s\S]*?\n\t\t\}/);
	if (!handler) throw new Error('no item-pane-toggle case; this check is stale');
	if (!/itemPane\.show\(/.test(handler[0])) {
		throw new Error('a press with no panel yet has nothing to build one');
	}
});

check('the page loads its string modules before anything that draws', () => {
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	const order = [...html.matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);
	for (const [before, after] of [['vendor/fluent-bundle.js', 'ftl.js'], ['ftl.js', 'l10n.js'], ['l10n.js', 'graph.js'],
		['l10n.js', 'nodeFilters.js']]) {
		if (order.indexOf(before) < 0 || order.indexOf(after) < 0) {
			throw new Error('missing script: ' + before + ' or ' + after);
		}
		if (order.indexOf(before) > order.indexOf(after)) {
			throw new Error(before + ' must be loaded before ' + after);
		}
	}
});

check('icons.js is loaded before the menu that draws from it', () => {
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	const order = [...html.matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);
	if (order.indexOf('icons.js') < 0) throw new Error('icons.js is not loaded at all');
	if (order.indexOf('icons.js') > order.indexOf('graph.js')) {
		throw new Error('icons.js must be loaded before graph.js');
	}
});

/** Same trick as loadFilters(), with just enough of a document for svg() to
 *  build into: FakeElement already keeps attributes and children. */
function loadIcons() {
	const src = fs.readFileSync(path.join(addonDir, 'content/icons.js'), 'utf8');
	const made = [];
	const ctx = {
		window: {
			document: { createElementNS: (ns, name) => new FakeElement(name, made) },
		},
	};
	vm.createContext(ctx);
	vm.runInContext(src, ctx, { filename: 'icons.js' });
	if (!ctx.window.ZGIcons) throw new Error('icons.js did not publish ZGIcons');
	return ctx.window.ZGIcons;
}

/**
 * Every menu entry names an icon, and every name it gives resolves.
 *
 * A missing icon is deliberately not a visible failure -- svg() draws an empty
 * box of the right width, so that one renamed icon cannot leave a column of
 * labels half-indented -- which means it would ship as a blank space beside one
 * entry and nothing would say so. Hence reading the entries out of the source:
 * they are object literals built in five separate places, and the one thing
 * they all have is an icon directly above a label.
 *
 * The entries a held node gets are Zotero's own menu now, so only the outside
 * reference's two, the canvas's three, a flag's two and the three shared by
 * both node menus are built here. The last four cross to chrome as data rather
 * than being drawn on the page -- see lib/nodeMenu.js -- but they still name an
 * icon, and a name nothing can draw is as blank there as it is here.
 */
check('every menu entry names an icon that icons.js can draw', () => {
	const src = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const icons = loadIcons();
	const entries = [...src.matchAll(/\n\t+(?:icon: (.*?),\r?\n\t+)?label: t\(/g)];
	if (entries.length < 10) {
		throw new Error('found only ' + entries.length + ' entries; the scan is broken');
	}
	const bad = [];
	for (const [, icon] of entries) {
		if (icon == null) {
			bad.push('(an entry with no icon at all)');
			continue;
		}
		// A plain name, or a ternary between two of them.
		const names = [...icon.matchAll(/'([^']+)'/g)].map(m => m[1]);
		if (!names.length) throw new Error('could not read an icon name out of: ' + icon);
		for (const n of names) if (!icons.has(n)) bad.push(n);
	}
	if (bad.length) throw new Error('no such icon: ' + bad.join(', '));
});

/**
 * The icons are Zotero's own files, copied in rather than referenced, because
 * chrome:// is out of reach from a content docshell. What goes wrong in copying
 * is a path that lost a character on the way -- which draws a subtly wrong
 * shape rather than nothing at all -- and a fill that was left as Zotero wrote
 * it: `context-fill` means something to a chrome image loader and nothing
 * whatsoever here, so an icon carrying it would render invisible.
 */
check('every icon is a drawable path that paints in the menu colour', () => {
	// Comments stripped first: both names below appear in them, to say why the
	// thing they name is gone.
	const src = fs.readFileSync(path.join(addonDir, 'content/icons.js'), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/^\s*\/\/.*$/gm, '');
	if (/context-fill/.test(src)) {
		throw new Error('context-fill does not resolve in a content page; use currentColor');
	}
	// Zotero wraps several of these in a clipPath whose id would be the same in
	// every copy, and two of them inlined into one document is one clip too many.
	if (/clip-path|clipPath/.test(src)) throw new Error('a clipPath id would collide');

	const icons = loadIcons();
	if (icons.names().length < 10) throw new Error('only ' + icons.names().length + ' icons');
	for (const name of icons.names()) {
		const svg = icons.svg(name);
		// Zotero's own grids: 16 and 20 for most, 8 for the small chevrons such
		// as the quick search field's dropmarker.
		if (!/^0 0 (8|16|20) (8|16|20)$/.test(svg.getAttribute('viewBox'))) {
			throw new Error(name + ': viewBox ' + svg.getAttribute('viewBox'));
		}
		if (svg.getAttribute('fill') !== 'currentColor') {
			throw new Error(name + ': fill is ' + svg.getAttribute('fill'));
		}
		const paths = svg.children.filter(c => c.localName === 'path');
		if (!paths.length) throw new Error(name + ': no paths');
		for (const p of paths) {
			const d = p.getAttribute('d');
			if (!/^M/.test(d)) throw new Error(name + ': a path does not start with a moveto');
			if (!/Z$/.test(d)) throw new Error(name + ': a path is left open');
			// Commands, coordinates and separators. eE and + are in there because
			// a couple of these carry a coordinate in scientific notation, which
			// is a number SVG accepts and Figma evidently exports.
			if (/[^MmLlHhVvCcSsQqTtAaZzeE0-9.+\-, ]/.test(d)) {
				throw new Error(name + ': path data holds something that is not path data');
			}
		}
	}
	// An unknown name is a box of the right size and nothing in it, which is
	// what keeps a renamed icon from shifting the labels around it.
	const blank = icons.svg('no-such-icon');
	if (blank.getAttribute('viewBox') !== '0 0 16 16') throw new Error('blank has no box');
	if (blank.children.length) throw new Error('blank drew something');
});

// --- localised filter keywords ----------------------------------------------

/** ZGFilters with a locale's real .ftl behind its translator, which is the
 *  arrangement on the page: chrome hands over the source, graph.js installs t(). */
function filtersIn(code) {
	const F = loadFilters();
	const bundle = Ftl.bundle(readLocale(code), code, PREFIX);
	F.setTranslator((id, args) => bundle.t(id, args));
	return F;
}

const FACETS = ['author', 'year', 'tag', 'type', 'publication', 'collection', 'cluster', 'title'];

check('the facet list the .ftl is checked against is the one in the source', () => {
	// referencedIds() writes the facets out by hand, because they are assembled
	// from values at runtime and cannot be found by reading the source. That
	// list going stale would quietly drop a whole facet's two messages out of
	// the check that they exist at all.
	const src = fs.readFileSync(path.join(addonDir, 'content/nodeFilters.js'), 'utf8');
	const table = src.match(/var FIELDS = \[([\s\S]*?)\];/);
	if (!table) throw new Error('could not find FIELDS in nodeFilters.js');
	const real = [...table[1].matchAll(/name: '([^']+)'/g)].map(m => m[1]).sort();
	const scanned = [...referencedIds()]
		.filter(id => id.startsWith('fieldkey-'))
		.map(id => id.slice('fieldkey-'.length))
		.sort();
	if (JSON.stringify(real) !== JSON.stringify(scanned)) {
		throw new Error('FIELDS ' + JSON.stringify(real) + ' vs scanned ' + JSON.stringify(scanned));
	}
	if (JSON.stringify(real) !== JSON.stringify([...FACETS].sort())) {
		throw new Error('FIELDS ' + JSON.stringify(real) + ' vs this file ' + JSON.stringify(FACETS));
	}
});

check('a keyword is one parseable word, and no two facets claim the same one', () => {
	for (const code of fs.readdirSync(localeDir)) {
		if (!fs.existsSync(path.join(localeDir, code, FTL_NAME))) continue;
		const bundle = Ftl.bundle(readLocale(code), code, PREFIX);
		const seen = new Map();
		for (const f of FACETS) {
			const key = bundle.t('fieldkey-' + f);
			// Everything up to the first colon is the field name, so a keyword
			// with a space or a colon in it authors a mask nothing can read back.
			if (!/^[^\s:]+$/.test(key)) throw new Error(code + '/' + f + ': ' + JSON.stringify(key));
			// Case is the locale's to choose -- German capitalises its nouns --
			// so every comparison from here down folds it, exactly as the box
			// does when it reads what was typed.
			const fold = key.toLowerCase();
			if (seen.has(fold)) {
				throw new Error(code + ': ' + key + ' is both ' + seen.get(fold) + ' and ' + f);
			}
			seen.set(fold, f);
			// A keyword that is some other facet's own name would be unreachable:
			// the names stay accepted in every locale, and they are matched first.
			if (fold !== f && FACETS.includes(fold)) {
				throw new Error(code + '/' + f + ": " + key + " is another facet's own name");
			}
		}
	}
});

check('a translated keyword scopes the box, and the English one still does', () => {
	const F = filtersIn('de-DE');
	// The German panel says "Autor" on the chip and offers "autor:" in the
	// completion list, so "autor:" is what a German user types. It used to parse
	// as a bare substring search for the literal text "autor: Kucsko", which
	// matched nothing and said nothing about why.
	const de = F.parse('autor: Kucsko');
	if (!de || de.field !== 'author') throw new Error('autor: -> ' + JSON.stringify(de));
	// Resolved to the facet's own name and not the German word: facets() keys on
	// that name, so no locale may reach past here.
	if (F.parse('teilgebiet: x').field !== 'cluster') throw new Error('teilgebiet:');
	if (F.parse('art: book').field !== 'type') throw new Error('art:');
	if (F.parse('schlagwort: x').field !== 'tag') throw new Error('schlagwort:');
	// And the English keywords keep working, so a mask written under one
	// language still opens under another.
	if (F.parse('author: Kucsko').field !== 'author') throw new Error('author: stopped working');
	// A prefix that is neither is still a search term, not a syntax error.
	if (F.parse('10.1038:x').field !== null) throw new Error('invented a field for a DOI');
});

check('every en-US keyword scopes the box under every language', () => {
	// "The English one still does" was true of seven facets out of eight: the
	// box answered to a facet's own name, and the subfield facet is `cluster`
	// in the source and "subfield:" on an English panel. So the word English
	// documentation and screenshots spell it with was a bare search for the
	// text "subfield: x" on a German one, which matches nothing.
	const en = Ftl.bundle(readLocale('en-US'), 'en-US', PREFIX);
	for (const code of fs.readdirSync(localeDir)) {
		if (!fs.existsSync(path.join(localeDir, code, FTL_NAME))) continue;
		const F = filtersIn(code);
		for (const f of FACETS) {
			const key = en.t('fieldkey-' + f);
			if (F.fieldFor(key) !== f) throw new Error(code + ': ' + key + ': -> ' + F.fieldFor(key));
			const mask = F.parse(key.toUpperCase() + ': x');
			if (!mask || mask.field !== f) throw new Error(code + ': ' + key + ': does not scope the box');
		}
	}
	// And with no bundle at all, which is how every other filter check runs.
	if (loadFilters().parse('subfield: x').field !== 'cluster') throw new Error('subfield: needs a translator');
	// A German chip still goes back into the box in German.
	const de = filtersIn('de-DE');
	if (de.toInput(de.parse('subfield: x')) !== 'Teilgebiet: x') throw new Error(de.toInput(de.parse('subfield: x')));
	if (de.toInput(de.parse('~"subfield: x"')) !== '~"subfield: x"') throw new Error('an English keyword in a substring was left bare');
});

check('a chip round-trips through the box in the language it is shown in', () => {
	const F = filtersIn('de-DE');
	// Chips go back into the box as text, so toInput() writing the keyword the
	// user was offered and parse() reading it back have to be exact inverses --
	// otherwise clicking a chip to edit it would unscope the mask on the way in.
	for (const text of ['autor: soc', 'jahr: 2013, 1990-2000', 'art: "book"', 'sammlung: "Quantum"']) {
		const f = F.parse(text);
		if (!f) throw new Error('did not parse: ' + text);
		const back = F.parse(F.toInput(f));
		if (!back || F.key(back) !== F.key(f)) {
			throw new Error(text + ' -> ' + F.toInput(f) + ' -> ' + JSON.stringify(back));
		}
	}
	// An English mask is normalised to the keyword the panel shows, rather than
	// being handed back in a vocabulary this panel does not use anywhere else --
	// capitalised the way German capitalises a noun, which is the way the
	// completion list offered it.
	if (F.toInput(F.parse('author: soc')) !== 'Autor: soc') {
		throw new Error(F.toInput(F.parse('author: soc')));
	}
	// And a keyword typed in any case at all still comes back the one way.
	for (const typed of ['Autor: soc', 'autor: soc', 'AUTOR: soc']) {
		if (F.toInput(F.parse(typed)) !== 'Autor: soc') throw new Error(typed + ' -> ' + F.toInput(F.parse(typed)));
	}
	// Picking a value writes the keyword too, and what it leaves in the box parses.
	const box = F.spliceTerm('publikation:', 'publication', '"Nature"');
	if (box !== 'Publikation: "Nature", ') throw new Error(JSON.stringify(box));
	if (F.parse(box).field !== 'publication') throw new Error('the spliced box does not parse back');
});

check('the completion list offers the keyword it will insert', () => {
	const F = filtersIn('de-DE');
	const lib = library(F);
	const fields = F.suggest('', lib).filter(s => s.kind === 'field');
	if (fields.length !== FACETS.length) throw new Error('offered ' + fields.length + ' field rows');
	for (const row of fields) {
		if (row.label !== row.insert.trim()) throw new Error(row.label + ' inserts ' + row.insert);
		// A row has to leave the box scoped to something, or taking it would
		// turn the next thing typed into a bare substring search.
		const after = F.parse(row.insert + 'x');
		if (!after || after.field === null) throw new Error(row.label + ' does not scope the box');
	}
	// Capitalised, because German capitalises its nouns and this row is the one
	// place the keyword is ever shown.
	if (!fields.some(r => r.label === 'Autor:')) {
		throw new Error('offered ' + fields.map(r => r.label).join(' ') + ', not Autor:');
	}
	// Typing towards a row narrows to it: the text is matched against the
	// keyword on the row, not against a facet name that is nowhere on screen --
	// and case-folded, since nobody reaches for shift to find a filter.
	for (const typed of ['jah', 'Jah', 'JAH']) {
		const got = F.suggest(typed, lib).filter(s => s.kind === 'field').map(r => r.label);
		if (got.join() !== 'Jahr:') throw new Error('typing "' + typed + '" offered ' + JSON.stringify(got));
	}
	if (F.suggest('year', lib).some(s => s.kind === 'field' && s.label === 'jahr:')) {
		throw new Error('an English name still narrows the German list');
	}
});

check('with no translator a keyword is the facet name, so the rest of these hold', () => {
	// nodeFilters.js is pure and runs under Node with no bundle behind it. Every
	// other filter check in this file leans on that giving the English
	// vocabulary back unchanged.
	const F = loadFilters();
	for (const f of FACETS) {
		if (F.fieldKey(f) !== f) throw new Error(f + ' -> ' + F.fieldKey(f));
		if (F.fieldFor(f) !== f) throw new Error('fieldFor(' + f + ') -> ' + F.fieldFor(f));
	}
	if (F.fieldFor('nonsense') !== null) throw new Error('invented a field');
	if (F.toInput(F.parse('author: soc')) !== 'author: soc') throw new Error('the English round trip moved');
});

check('a graph tab answers ZoteroPane what a tab of core’s own would', async () => {
	const tabContext = require_('./lib/tabContext.js');
	const graphTab = require_('./lib/graphTab.js');

	// Core's own answer, and the one every call outside a graph tab must keep
	// getting back untouched.
	const inLibrary = [{ id: 1, parentItem: false }];
	// The collection tree's own selection: the trash, in a library nothing may
	// be written to. Every one of the four below reads it, and none of them is
	// an answer about the graph.
	const libraryRows = [{ isTrash: () => true, editable: false, filesEditable: false }];
	let sawArgs = null;
	const pane = {
		collectionsView: { id: 'the tree' },
		getSelectedItems(asIDs, options) {
			sawArgs = { asIDs, options, self: this };
			return asIDs ? inLibrary.map(i => i.id) : inLibrary;
		},
		getCollectionTreeRows: () => libraryRows,
		getSelectedLibraryIDs: () => [99],
		getSelectedCollections: asID => (asID ? [55] : [{ id: 55 }]),
		selectItems: async (ids, options) => {
			switched.push({ ids, options });
			return true;
		},
		canEdit: () => libraryRows[0].editable,
		canEditFiles: () => libraryRows[0].filesEditable,
	};
	const original = pane.getSelectedItems;
	const coreRows = pane.getCollectionTreeRows;

	// Core's own row, with the two getters the item menu turns on.
	Zotero.CollectionTreeRow = function (view, type, ref) {
		this.view = view;
		this.type = type;
		this.ref = ref;
		this.editable = !!ref.editable;
		this.filesEditable = !!ref.filesEditable;
	};
	const collection = { id: 3, libraryID: 7, editable: true, filesEditable: true };
	// The libraries a graph with no collection falls back to. A personal one is
	// writable; a group carries its own answer, which is what core's own
	// `editable` getter reads off the ref for a 'group' row. Installed further
	// down, right before the one block that reads it -- see there.
	const libraries = {
		7: { libraryID: 7, libraryType: 'user', editable: true, filesEditable: true },
		12: { libraryID: 12, libraryType: 'group', editable: false, filesEditable: false },
	};

	// The sidenav hands buildLocateMenu a locateMode worked out from the
	// tab type. 'tab' is what a graph tab produces, and it is the value that
	// costs the menu its 'View in Tab' entry.
	let sawMode;
	const locateMenu = {
		async buildLocateMenu(menu, options) {
			sawMode = 'locateMode' in options ? options.locateMode : '(absent)';
			return menu;
		},
	};
	const coreBuild = locateMenu.buildLocateMenu;
	const win = {
		ZoteroPane: pane,
		Zotero_LocateMenu: locateMenu,
		Zotero_Tabs: { selectedType: 'library', selectedID: 'tab-1' },
	};

	const items = {
		7: { id: 7, parentItem: false },
		8: { id: 8, parentItem: { id: 9, parentItem: false } },
	};
	Zotero.Items = { get: id => items[id] || false };

	let asked = [];
	let switched = [];
	let shown = [];
	let graphSelection = [7];
	let graphCollection = collection;
	let graphLibraryID = 7;
	// What is on the graph: one paper, and a note written on it.
	const onGraph = new Set([31, 32]);
	tabContext.install(win, {
		select: async (tabID, ids) => {
			shown.push({ tabID, ids });
			return true;
		},
		holds: (tabID, ids) => ids.every(id => onGraph.has(id)),
		itemIDs: (tabID) => {
			asked.push(tabID);
			return graphSelection;
		},
		collection: () => graphCollection,
		libraryID: () => graphLibraryID,
	});

	// A library tab is core's business start to finish -- same items, and the
	// arguments arrive as they were passed rather than reconstructed.
	if (pane.getSelectedItems(false, { libraryTabOnly: false }) !== inLibrary) {
		throw new Error('a library tab stopped getting its own selection');
	}
	if (sawArgs.self !== pane) throw new Error('the wrapper lost `this`');
	if (asked.length) throw new Error('a library tab asked the graph');
	locateMenu.buildLocateMenu({}, { locateMode: 'library' });
	if (sawMode !== 'library') throw new Error('a library tab lost its locateMode');
	if (pane.getCollectionTreeRows() !== libraryRows) throw new Error('a library tab lost its own rows');
	if (pane.getSelectedLibraryIDs()[0] !== 99) throw new Error('a library tab lost its own library');
	if (pane.getSelectedCollections()[0].id !== 55) throw new Error('a library tab lost its own collection');
	await pane.selectItems([1]);
	if (switched.length !== 1 || shown.length) throw new Error('a library tab stopped selecting its own rows');
	if (pane.canEdit() || pane.canEditFiles()) throw new Error('a read-only trash became editable');

	// The tab type core has no case for, which is the whole point.
	win.Zotero_Tabs.selectedType = 'graph';
	const got = pane.getSelectedItems();
	if (got.length !== 1 || got[0].id !== 7) throw new Error('the graph tab answered ' + JSON.stringify(got));
	if (asked[0] !== 'tab-1') throw new Error('asked about ' + asked[0] + ', not the selected tab');
	if (JSON.stringify(pane.getSelectedItems(true)) !== '[7]') throw new Error('asIDs was not honoured');

	// The other three questions core asks about a selected tab, and the reason
	// they matter: taken from the tree, the item menu is built for the trash,
	// files a new note in library 99, and answers "you cannot make changes to
	// the currently selected collection" to everything that writes.
	const rows = pane.getCollectionTreeRows();
	if (rows.length !== 1 || rows[0].ref !== collection || rows[0].type !== 'collection') {
		throw new Error('the graph tab answered with something other than its collection');
	}
	if (rows[0].view !== pane.collectionsView) throw new Error('the row was built without its tree');
	if (pane.getSelectedLibraryIDs()[0] !== 7) throw new Error('a note would be filed in the wrong library');
	// What "Add to Collection -> New Collection" hangs the new one under. As an
	// id or as the collection itself, the way core asks for it in both places.
	if (pane.getSelectedCollections()[0] !== collection) throw new Error('a new collection would go elsewhere');
	if (pane.getSelectedCollections(true)[0] !== 3) throw new Error('asID was not honoured');
	if (!pane.canEdit()) throw new Error('an editable collection could not be written to');
	if (!pane.canEditFiles()) throw new Error('an attachment could not be added to it');

	// "Select this item" is core showing the user something -- a note it has
	// just written, a row clicked in the pane. A graph tab has its own pane to
	// put it in, so nothing switches tabs.
	switched.length = 0;
	if (await pane.selectItems([31]) !== true) throw new Error('the graph tab refused to select');
	if (switched.length) throw new Error('the graph tab was left behind for the library');
	if (shown.length !== 1 || shown[0].ids[0] !== 31) throw new Error('the pane was not shown ' + JSON.stringify(shown));
	if (shown[0].tabID !== 'tab-1') throw new Error('shown in ' + shown[0].tabID);

	// Except "Show in Library", whose whole point is to leave the tab you are
	// in. It is the one caller that passes inLibraryRoot, and core still takes
	// it as a bare boolean.
	shown.length = 0;
	await pane.selectItems([31], true);
	if (shown.length) throw new Error('Show in Library stayed in the graph');
	if (switched.length !== 1) throw new Error('Show in Library did not reach core');
	if (switched[0].options !== true) throw new Error('core saw ' + JSON.stringify(switched[0].options));
	await pane.selectItems([31], { inLibraryRoot: true });
	if (switched.length !== 2) throw new Error('the object form was not honoured');

	// And only for what the graph holds. selectItems() is also how Zotero
	// answers a zotero://select link from another program, a sync error's "Show
	// Item in Library" and Show in Library on another tab's menu -- none of
	// them about this graph, and all of them used to open this tab's pane on a
	// paper it does not hold while the library's own list stayed where it was.
	shown.length = 0;
	switched.length = 0;
	await pane.selectItems([77]);
	if (shown.length) throw new Error('a paper the graph does not hold was kept in the graph tab');
	if (switched.length !== 1 || switched[0].ids[0] !== 77) throw new Error('core never saw the request');
	// One stranger among them is enough: core selects the whole set or none.
	await pane.selectItems([31, 77]);
	if (shown.length || switched.length !== 2) throw new Error('a mixed request was split from core');
	// The connector saving a page selects it in the library BEHIND the tab that
	// is up. That is not a request to look at anything here, whatever it names.
	const behind = { noTabSwitch: true, noWindowRestore: true };
	await pane.selectItems([31], behind);
	if (shown.length) throw new Error('a selection made behind the tabs opened the pane beside the graph');
	if (switched.length !== 3 || switched[2].options !== behind) throw new Error('core did not get the call as it was made');
	// A note on a paper of the graph is the graph's to show: Add Note ends here.
	await pane.selectItems([32]);
	if (shown.length !== 1 || shown[0].ids[0] !== 32) throw new Error('a note written on a node left for the library');
	// Put back for what follows: the awaits above are turns in which any other
	// check may have set a Zotero.Items of its own.
	Zotero.Items = { get: id => items[id] || false };

	// A read-only group is read-only in the graph too -- the answer is the
	// collection's, not a blanket yes.
	graphCollection = { id: 4, libraryID: 8, editable: false, filesEditable: false };
	if (pane.canEdit() || pane.canEditFiles()) throw new Error('a read-only collection said yes');
	graphCollection = collection;

	// A graph tab is not the tab already showing this PDF, so the entry that
	// opens it in one is not redundant and must not be dropped. The mode is
	// removed rather than replaced: core's own default is no mode at all, and
	// claiming to be a library tab would assert something untrue.
	locateMenu.buildLocateMenu({}, { locateMode: 'tab' });
	if (sawMode !== '(absent)') throw new Error('the graph tab was still a ' + sawMode + ' context');

	// libraryTabOnly exists so a caller can ask what the LIBRARY holds while
	// another tab is on screen. Core checks it ahead of the tab type; so must this.
	if (pane.getSelectedItems(false, { libraryTabOnly: true }) !== inLibrary) {
		throw new Error('libraryTabOnly was answered by the graph');
	}

	// Locate is about the paper, not the file -- core's reader case does the
	// same substitution.
	graphSelection = [8];
	if (pane.getSelectedItems()[0].id !== 9) throw new Error('an attachment was put in front of Locate');

	// An item deleted out from under a graph that is still on screen. Dropping
	// it gives the honest "0 items selected"; passing the id on would throw
	// inside core's menu builder.
	graphSelection = [404];
	if (pane.getSelectedItems().length) throw new Error('a stale id survived');

	// A tab id with no graph behind it -- closed, or restored and never
	// selected -- is not an error, it is an empty selection and core's own
	// answer to everything else.
	if (graphTab.selectedItemIDs('tab-nothing').length) throw new Error('an unknown tab claimed a selection');
	if (graphTab.selectedCollection('tab-nothing')) throw new Error('an unknown tab claimed a collection');
	if (graphTab.selectedLibraryID('tab-nothing')) throw new Error('an unknown tab claimed a library');

	// A selection graph opened from My Library, a saved search or a tag view:
	// no collection, and the LIBRARY is the honest answer to all four
	// questions. Letting core answer instead would hand back the collection
	// tree's own selection, which is the trash in another library -- the very
	// bug this module exists to fix.
	// Installed here rather than at the top of the test, and permissive about
	// ids it has never heard of: every check in this file starts at once and
	// interleaves at each await, so a stub left standing across one is a stub
	// another test is reading. Nothing below this line awaits.
	Zotero.Libraries = { get: id => libraries[id] || { editable: true, filesEditable: true } };

	graphCollection = null;
	const libRow = pane.getCollectionTreeRows()[0];
	if (libRow === libraryRows[0]) throw new Error('a graph fell through to the tree behind it');
	if (libRow.type !== 'library' || libRow.ref !== libraries[7]) {
		throw new Error('the row is not the library: ' + JSON.stringify(libRow.type));
	}
	if (libRow.view !== pane.collectionsView) throw new Error('the library row was built without its tree');
	if (pane.getSelectedLibraryIDs()[0] !== 7) throw new Error('a note would be filed in the wrong library');
	if (!pane.canEdit() || !pane.canEditFiles()) throw new Error('a writable library said no');
	// Nothing to hang a new collection under, which is core's own reading of
	// "the library root". The tree's collection 55, in another library, is the
	// answer that must not come back.
	if (pane.getSelectedCollections().length) throw new Error('a new collection would go under the tree\'s');

	// A read-only group answers from its own ref, the way core's 'group' row
	// does -- not a blanket yes for being a library rather than a collection.
	graphLibraryID = 12;
	if (pane.getCollectionTreeRows()[0].type !== 'group') throw new Error('a group came back as a plain library');
	if (pane.canEdit() || pane.canEditFiles()) throw new Error('a read-only group became writable');
	graphLibraryID = 7;

	// Neither one: a tab closed, or restored and never selected. Core's own
	// answer is better than an invented anything.
	graphLibraryID = null;
	if (pane.getCollectionTreeRows() !== libraryRows) throw new Error('a graph with no scope invented one');
	if (pane.canEdit()) throw new Error('a graph with no scope answered for the trash');
	graphLibraryID = 7;
	graphCollection = collection;

	tabContext.uninstall(win);
	if (pane.getSelectedItems !== original) throw new Error('uninstall did not give the window its own back');
	if (pane.getCollectionTreeRows !== coreRows) throw new Error('uninstall left the rows wrapped');
	if (locateMenu.buildLocateMenu !== coreBuild) throw new Error('uninstall left the menu wrapped');

	// Someone else wrapping on top owns the property now. Writing core's
	// function back over their wrapper would silently uninstall it, so ours
	// stays where it is and goes inert instead.
	tabContext.install(win, {
		itemIDs: () => [7],
		collection: () => collection,
		libraryID: () => 7,
		select: async () => true,
	});
	const ours = pane.getSelectedItems;
	let outerCalls = 0;
	pane.getSelectedItems = function (...args) {
		outerCalls++;
		return ours.apply(this, args);
	};
	tabContext.uninstall(win);
	if (pane.getSelectedItems === original) throw new Error("uninstall clobbered another plugin's wrapper");
	const after = pane.getSelectedItems();
	if (!outerCalls) throw new Error('the outer wrapper stopped being called');
	if (after !== inLibrary) throw new Error('an uninstalled wrapper still answered for the graph');
});

/**
 * "List all tabs". Core's panel (elements/tabsMenuPanel.js) draws a row per tab
 * and, for every tab but the library's, takes the icon from the item behind
 * tab.data.itemID. A graph tab has no item: the lookup answers false, the next
 * call throws, and the list stops there -- the graph tab's row and every row
 * after it missing. tabs.js reads tab.data.icon first; the panel does not.
 */
check('"List all tabs" draws a row for a graph tab, and for the tabs after it', () => {
	const tabContext = require_('./lib/tabContext.js');
	const rows = [];
	let win = null;
	// refreshList(), as far as the icon goes.
	const panel = {
		refreshList() {
			rows.length = 0;
			for (const tab of win.Zotero_Tabs._tabs) {
				if (tab.id === 'zotero-pane') {
					rows.push('library');
					continue;
				}
				const item = Zotero.Items.get(tab.data.itemID);
				rows.push(item.getItemTypeIconName(true));
			}
			return rows.length;
		},
	};
	const coreRefresh = panel.refreshList;
	const graphData = { collectionKey: 'ABCD1234', libraryID: 1, icon: 'zotero-citation-graph' };
	const restoredData = { ...graphData };
	const strip = [
		{ id: 'zotero-pane', type: 'library', data: {} },
		{ id: 'tab-2', type: 'graph', data: graphData },
		{ id: 'tab-3', type: 'graph-unloaded', data: restoredData },
		{ id: 'tab-4', type: 'reader', data: { itemID: 5 } },
	];
	win = {
		ZoteroPane: {},
		document: { getElementById: id => (id === 'zotero-tabs-menu-panel' ? panel : null) },
		Zotero_Tabs: { selectedType: 'library', selectedID: 'zotero-pane', _tabs: strip },
	};
	// The method is the prototype's, as it is on core's Zotero.Items.
	let lookups = 0;
	class Items {
		get(id) {
			lookups++;
			return id === 5 ? { getItemTypeIconName: () => 'attachmentPDF' } : false;
		}
	}
	const items = new Items();
	// Given back at the end: nothing here awaits, but the check above this one
	// is waiting at an await of its own with a Zotero.Items it set.
	const found = Zotero.Items;
	Zotero.Items = items;
	try {

		let threw = false;
		try {
			panel.refreshList();
		}
		catch (e) {
			threw = true;
		}
		if (!threw || rows.join() !== 'library') throw new Error('core is supposed to stop at the graph tab -- that is the bug');

		tabContext.install(win, {
			itemIDs: () => [], collection: () => null, libraryID: () => 1,
			select: async () => true, holds: () => false,
		});
		if (panel.refreshList() !== 4) throw new Error('the wrapper lost what core returns');
		// The tab's own icon name, which is what the tab strip already draws it by.
		if (rows.join() !== 'library,zotero-citation-graph,zotero-citation-graph,attachmentPDF') {
			throw new Error('rows: ' + rows.join());
		}
		// Nothing left behind: not on the tabs, which session.json is written from,
		// and not on Zotero.Items, which every other lookup in Zotero goes through.
		if ('itemID' in graphData || 'itemID' in restoredData) throw new Error('a stand-in id was left on a tab');
		if (Zotero.Items !== items || Object.prototype.hasOwnProperty.call(items, 'get')) {
			throw new Error('Zotero.Items was left patched');
		}
		// And core's loop throwing for a reason of its own leaves nothing behind either.
		strip.push({ id: 'tab-5', type: 'reader', data: { itemID: 6 } });
		threw = false;
		try {
			panel.refreshList();
		}
		catch (e) {
			threw = true;
		}
		if (!threw) throw new Error('a reader tab with no item is core\'s own failure, and was hidden');
		if ('itemID' in graphData || Object.prototype.hasOwnProperty.call(items, 'get')) {
			throw new Error('a throw inside core\'s loop left the stand-ins in place');
		}
		strip.pop();

		// With no graph tab in the strip nothing is touched at all.
		const graphs = strip.splice(1, 2);
		lookups = 0;
		panel.refreshList();
		if (rows.join() !== 'library,attachmentPDF' || lookups !== 1) throw new Error('a strip with no graph tab: ' + rows.join());
		strip.splice(1, 0, ...graphs);

		tabContext.uninstall(win);
		if (panel.refreshList !== coreRefresh) throw new Error('uninstall left the tab list wrapped');
	}
	finally {
		Zotero.Items = found;
	}
});

/**
 * A popup standing in for #zotero-itemmenu, carrying the four core entries this
 * test has anything to say about. Core builds them once into zoteroPane.xhtml
 * and addresses them by index from the front, which is why nodeMenu.js only
 * ever appends.
 */
function fakeItemMenu(element) {
	const popup = element('menupopup');
	popup.id = 'zotero-itemmenu';
	for (const cls of ['zotero-menuitem-show-in-library', 'zotero-menuitem-remove-items',
		'zotero-menuitem-move-to-trash', 'zotero-menuitem-delete-from-lib']) {
		const el = element('menuitem');
		el.className = 'menuitem-iconic ' + cls;
		popup.appendChild(el);
	}
	return popup;
}

check("a node menu is Zotero's own, with the graph's entries under it", async () => {
	const nodeMenu = require_('./lib/nodeMenu.js');
	const { win, element } = fakeWindow();
	const popup = fakeItemMenu(element);

	let built = 0;
	const pane = {
		itemsView: {},
		async buildItemContextMenu() {
			built++;
		},
	};
	win.ZoteroPane = pane;

	const collection = { id: 3, key: 'ABCD1234' };
	const said = [];
	const reply = (fn, value) => said.push(fn + (value === undefined ? '' : ':' + value));

	await nodeMenu.open({ win, collection, resRoot: 'zotero-citation-graph' }, {
		itemID: 7,
		x: 640,
		y: 480,
		entries: [
			{ id: 'e0', icon: 'isolate', label: 'Isolate', hint: 'dim everything but this node' },
			{ id: 'e1', icon: 'pin', label: 'Pin node here', hint: null },
		],
	}, reply);

	// Core's own builder, asked once and told nothing: which paper, which
	// collection and which library it builds for are all questions it puts to
	// ZoteroPane, and lib/tabContext.js has already answered them.
	if (built !== 1) throw new Error('core built the menu ' + built + ' times');

	// The three that end at itemsView.deleteSelection() -- the library tree's
	// selection, which a graph tab has no part in. "Move to Trash" over a node
	// must not trash whatever the library was showing.
	for (const cls of ['zotero-menuitem-remove-items', 'zotero-menuitem-move-to-trash',
		'zotero-menuitem-delete-from-lib']) {
		if (popup.querySelector('.' + cls).getAttribute('hidden') !== 'true') {
			throw new Error(cls + ' was left able to act on the library tab');
		}
	}
	if (popup.querySelector('.zotero-menuitem-show-in-library').getAttribute('hidden')) {
		throw new Error('an entry that reads the selection was taken off too');
	}

	// The graph's own entries, under a rule, at the bottom.
	const mine = popup.children.filter(c => c.classList.contains('zg-node-menuitem'));
	if (mine.length !== 3) throw new Error('added ' + mine.length + ' things, not a rule and two rows');
	if (mine[0].localName !== 'menuseparator') throw new Error('the graph entries run straight on');
	if (popup.children.slice(-3).some((c, i) => c !== mine[i])) {
		throw new Error('the graph entries are not at the bottom');
	}
	if (mine[1].getAttribute('label') !== 'Isolate') throw new Error('lost the label the page wrote');
	if (mine[1].getAttribute('tooltiptext') !== 'dim everything but this node') throw new Error('lost the hint');
	if (mine[2].getAttribute('tooltiptext')) throw new Error('invented a hint the page did not send');
	// Zotero's own file, and the two properties without which it paints as a
	// black shape in a menu that is not always light.
	if (mine[2].getAttribute('image') !== 'chrome://zotero/skin/16/universal/pin.svg') {
		throw new Error('pin drew ' + mine[2].getAttribute('image'));
	}
	if (mine[2].style.props.fill !== 'var(--fill-secondary)') throw new Error('the icon has no fill');
	// And the one icon Zotero has no file of, addressed through the tab's own
	// resource root. A name that fell out of this plugin's table would land on
	// `undefined` in the URL and draw nothing, which is a blank row in a menu
	// rather than an error anybody sees.
	if (mine[1].getAttribute('image') !== 'resource://zotero-citation-graph/content/icons/spotlight.svg') {
		throw new Error('isolate drew ' + mine[1].getAttribute('image'));
	}

	if (popup.openedAt.x !== 640 || popup.openedAt.y !== 480 || !popup.openedAt.isContextMenu) {
		throw new Error('the menu did not open at the pointer as a context menu');
	}
	if (said.length) throw new Error('the page was told something while the menu was still up: ' + said);

	// Picking a row, in the order Gecko actually uses: nsXULMenuCommandEvent
	// rolls the menu chain up and dispatches the picked row's command
	// afterwards -- later than the turn the hide happened in. So the close is
	// answered at once and does not wait for a pick that may never come...
	popup.hidePopup();
	if (said.join(' ') !== 'zgMenuClosed') throw new Error('a hidden menu said ' + said.join(' '));
	// ...and by then the rows are back off Zotero's own menu, which is where a
	// listener on the POPUP loses the pick: the command bubbles into nothing.
	if (popup.querySelectorAll('.zg-node-menuitem').length) {
		throw new Error("the graph's entries were left on the library's own menu");
	}
	// The row is detached, exactly as it is when the command finally lands, and
	// it still has to be heard -- so the listener is on the row.
	mine[2].fire('command', { target: mine[2], currentTarget: mine[2] });
	if (said.join(' ') !== 'zgMenuClosed zgMenuPicked:e1') throw new Error('the page heard ' + said.join(' '));

	// The other order, which is what a platform that dispatches the command
	// before it takes the popup down would give: the pick still says the menu
	// is gone first, and the hide behind it adds nothing.
	said.length = 0;
	await nodeMenu.open({ win, collection }, {
		itemID: 7, x: 1, y: 2, entries: [{ id: 'e0', icon: 'pin', label: 'Pin node here' }],
	}, reply);
	const row = popup.children.filter(c => c.classList.contains('zg-node-menuitem')).pop();
	row.fire('command', { target: row, currentTarget: row });
	popup.hidePopup();
	if (said.join(' ') !== 'zgMenuClosed zgMenuPicked:e0') throw new Error('a pick before the hide said ' + said.join(' '));

	// Dismissed without picking anything: the hold still has to come off.
	said.length = 0;
	await nodeMenu.open({ win, collection }, { itemID: 7, x: 1, y: 2, entries: [] }, reply);
	popup.hidePopup();
	if (said.join(' ') !== 'zgMenuClosed') throw new Error('a dismissal said ' + said.join(' '));

	// No item tree, no menu -- and the page is still holding the node it
	// right-clicked, so it has to be told that nothing is coming.
	said.length = 0;
	pane.itemsView = null;
	await nodeMenu.open({ win, collection }, { itemID: 7, x: 1, y: 2, entries: [] }, reply);
	if (said.join(' ') !== 'zgMenuClosed') throw new Error('a menu that never opened said ' + said.join(' '));
	if (built !== 3) throw new Error('core was asked to build a menu with no item tree');
});

check('a menu replaced by the next one says nothing about the node it left behind', async () => {
	const nodeMenu = require_('./lib/nodeMenu.js');
	const { win, element } = fakeWindow();
	const popup = fakeItemMenu(element);
	win.ZoteroPane = { itemsView: {}, async buildItemContextMenu() {} };

	const said = [];
	const reply = (fn, value) => said.push(fn + (value === undefined ? '' : ':' + value));
	const entry = { win, collection: { id: 3, key: 'ABCD1234' } };
	const rows = [{ id: 'e0', icon: 'pin', label: 'Pin node here' }];

	// The menu over one node...
	await nodeMenu.open(entry, { itemID: 7, x: 1, y: 2, entries: rows }, reply);

	// ...and a right click on the next one while it is still up. The page has
	// asked for the first to close and the second to open, in that order, and
	// is already holding the second node against the menu it is expecting.
	popup.deferHide = true;
	const opening = nodeMenu.open(entry, { itemID: 8, x: 3, y: 4, entries: rows }, reply);
	if (popup.openedAt) throw new Error('a menu went up over a popup that was still hiding');
	if (said.length) throw new Error('the page was told something before either menu was settled: ' + said.join(' '));

	// The first menu's popuphidden, arriving the turn after it was asked for,
	// which is the only way Gecko sends one. It is the FIRST menu's news and
	// that menu is gone -- and the page hearing 'closed' now would let go of
	// the node the second one is being opened over, leaving "Pin node here" to
	// pin it wherever the layout had since carried it.
	popup.deferHide = false;
	popup.state = 'closed';
	popup.fire('popuphidden', { target: popup });
	await opening;
	if (said.length) throw new Error('a replaced menu spoke for the one that replaced it: ' + said.join(' '));

	// The menu that is actually on screen is the one the page hears about.
	if (!popup.openedAt || popup.openedAt.x !== 3) throw new Error('the replacing menu never opened');
	popup.hidePopup();
	if (said.join(' ') !== 'zgMenuClosed') throw new Error('the menu on screen said ' + said.join(' '));
	if (popup.querySelectorAll('.zg-node-menuitem').length) {
		throw new Error("the graph's entries were left on the library's own menu");
	}
});

check('the lifecycle trail costs nothing until it is switched on', async () => {
	const trace = require_('./lib/trace.js');

	// Both lines inside one synchronous run, so nothing else can put its own
	// Zotero.Prefs in between: log() asks the pref at the moment it is called,
	// and the answer to that question is meant to be the whole difference
	// between a line on disk and no line at all.
	const prefs = Zotero.Prefs;
	Zotero.Prefs = { get: () => undefined, set: () => {} };
	trace.log('trail-off-marker');
	Zotero.Prefs = { get: name => name === 'zoteroCitationGraph.trace', set: () => {} };
	trace.log('trail-on-marker');
	Zotero.Prefs = prefs;

	await trace.flush();
	if (traceWrites.some(t => t.includes('trail-off-marker'))) {
		throw new Error('a trail nobody switched on read and rewrote its file anyway');
	}
	if (!traceWrites.some(t => t.includes('trail-on-marker'))) {
		throw new Error('a trail that was switched on wrote nothing');
	}
});

// --- title-match screening (citation-graph/edges/titleMatch.js) -------------

/** A small deterministic PRNG, so a failure names a fixture that can be rerun. */
function mulberry32(seed) {
	return function () {
		seed |= 0;
		seed = (seed + 0x6D2B79F5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Titles drawn from a vocabulary small enough that they share prefixes and
 * fragments constantly, and reference sections that hold some of them whole,
 * some glued onto the end of another word, and some cut one character short.
 * The last two are the cases a screen could plausibly get wrong.
 */
function screenFixture(seed) {
	const rnd = mulberry32(seed);
	const vocab = ['quantum', 'sensing', 'with', 'nitrogen', 'vacancy', 'centers',
		'in', 'diamond', 'the', 'of', 'spin', 'coherence', 'magnetometry', 'a'];
	const words = n => Array.from({ length: n }, () => vocab[Math.floor(rnd() * vocab.length)]).join(' ');
	const items = [];
	for (let i = 0; i < 120; i++) {
		items.push({ key: 'T' + i, itemType: 'journalArticle', title: words(5 + Math.floor(rnd() * 6)),
			doi: null, date: null, creators: [] });
	}
	const sections = new Map();
	for (let i = 0; i < 40; i++) {
		let body = '';
		for (let j = 0; j < 12; j++) {
			const t = items[Math.floor(rnd() * items.length)].title;
			const r = rnd();
			if (r < 0.4) body += '[' + j + '] ' + t + '. Journal 2010.\n';
			else if (r < 0.6) body += '[' + j + '] x' + t + '\n';
			else if (r < 0.8) body += '[' + j + '] ' + t.slice(0, -1) + '\n';
			else body += '[' + j + '] ' + words(20) + '\n';
		}
		sections.set('T' + i, 'Introduction. '.repeat(20) + '\nReferences\n' + body);
	}
	return { items, sections };
}

check('title-match screen never drops a title the unscreened search would find', () => {
	const tm = require_('./citation-graph/edges/titleMatch.js');
	const { normTitle } = require_('./citation-graph/core/normalize');
	for (let seed = 1; seed <= 5; seed++) {
		const { items, sections } = screenFixture(seed);
		const targets = items.map(it => ({ key: it.key, nt: normTitle(it.title) }));
		const sc = tm.screen(targets);
		for (const text of sections.values()) {
			const flat = normTitle(text);
			const mark = tm.candidates(sc, flat);
			for (let i = 0; i < targets.length; i++) {
				if (flat.indexOf(targets[i].nt) >= 0 && !mark[i]) {
					throw new Error('seed ' + seed + ': screened out "' + targets[i].nt + '"');
				}
			}
		}
	}
});

check('a title shorter than the fragment is searched for in every section', () => {
	const tm = require_('./citation-graph/edges/titleMatch.js');
	const sc = tm.screen([{ key: 'S', nt: 'short' }, { key: 'L', nt: 'a title long enough to screen' }]);
	if ('short'.length >= tm.FRAGMENT) throw new Error('fixture no longer shorter than the fragment');
	const mark = tm.candidates(sc, 'nothing in here matches anything at all');
	if (!mark[0]) throw new Error('a title too short to screen was screened out');
	if (mark[1]) throw new Error('a title whose fragment is absent was let through');
});

check('title-match yields exactly the edges of the unscreened loop, in its order', async () => {
	const cg = require_('./citation-graph/index.js');
	const { normTitle } = require_('./citation-graph/core/normalize');
	const { segment } = require_('./citation-graph/edges/refSection');
	for (let seed = 11; seed <= 13; seed++) {
		const { items, sections } = screenFixture(seed);
		const adapter = {
			listItems: async () => items,
			getAttachments: async k => (sections.has(k) ? [{ key: k + 'a', parentKey: k, contentType: 'application/pdf' }] : []),
			getAttachmentText: async attKey => sections.get(attKey.slice(0, -1)) || null,
			getPdfLinkUris: async () => [],
		};
		const r = await cg.build(adapter, { enable: ['title-match'], offline: true });
		// The loop the screen replaced, written out longhand over the same
		// targets in the same order. Dates are null and requireAuthor is off,
		// so a match is the whole of the test.
		const targets = r.index.titleTargets.filter(t => t.nt.length >= 30);
		const want = [];
		const seen = new Set();
		for (const it of items) {
			const text = sections.get(it.key);
			if (!text) continue;
			const flat = normTitle(segment(text).flat);
			for (const t of targets) {
				if (t.key === it.key || flat.indexOf(t.nt) < 0) continue;
				const k = it.key + '>' + t.key;
				if (!seen.has(k)) { seen.add(k); want.push(k); }
			}
		}
		const got = r.edges.map(e => e.from + '>' + e.to);
		if (!want.length) throw new Error('seed ' + seed + ': fixture produced no matches to compare');
		if (JSON.stringify(got) !== JSON.stringify(want)) {
			throw new Error('seed ' + seed + ': ' + got.length + ' edges, wanted ' + want.length);
		}
	}
});

/**
 * Inside Zotero, lib/cjs.js loads a module into a plain-object scope, and
 * SpiderMonkey then resolves a module-level name -- or a global such as Math --
 * by a dynamic lookup each time it is read. title-match's per-character loops
 * read five of them per character, which made its screen about 1 s of a 1.1 s
 * strategy on a 500-paper library (Gecko 159), and 0.07 s with them copied
 * into locals. Node resolves the same names statically, so no timing taken
 * here could show it; the check reads the source instead.
 */
check("title-match's per-character loops read only locals", () => {
	const src = fs.readFileSync(path.join(addonDir, 'citation-graph/edges/titleMatch.js'), 'utf8');
	for (const name of ['fragmentHashes', 'candidates']) {
		const m = new RegExp('\\nfunction ' + name + '\\([^)]*\\) \\{\\n([\\s\\S]*?)\\n\\}\\n').exec(src);
		if (!m) throw new Error(name + ' is not in titleMatch.js');
		const body = m[1].split('\n').filter(l => !/^\s*\/\//.test(l));
		const at = body.findIndex(l => /const F = FRAGMENT, B = BASE, L = LEAD, imul = Math\.imul;/.test(l));
		if (at < 0) throw new Error(name + ' does not copy its constants into locals');
		const late = body.slice(at + 1).find(l => /\b(FRAGMENT|BASE|LEAD|Math)\b/.test(l));
		if (late) throw new Error(name + ' reads a module-level name after copying them: ' + late.trim());
	}
});

check('the text strategies read each attachment once per build, not once each', async () => {
	const cg = require_('./citation-graph/index.js');
	const { items, sections } = screenFixture(21);
	let reads = 0;
	const adapter = {
		listItems: async () => items,
		getAttachments: async k => (sections.has(k) ? [{ key: k + 'a', parentKey: k, contentType: 'application/pdf' }] : []),
		getAttachmentText: async (attKey) => { reads++; return sections.get(attKey.slice(0, -1)) || null; },
		getPdfLinkUris: async () => [],
	};
	await cg.build(adapter, { enable: ['text-doi', 'title-match'], offline: true });
	if (reads !== sections.size) throw new Error(sections.size + ' attachments, ' + reads + ' reads');
});

/** screenFixture behind an adapter that counts its reads, plus one paper whose
 *  attachment has no text and one whose read fails -- in the first build only,
 *  unless `failAlways` -- and ten with a bibliography ref-strings can parse,
 *  which the fixture's bare bracketed titles are not. */
function sectionAdapter(seed, { failAlways = false } = {}) {
	const { items, sections } = screenFixture(seed);
	for (let i = 42; i < 52; i++) {
		const entries = [0, 1, 2].map(j => '[' + (j + 1) + '] A. Author and B. Writer, "'
			+ items[(i * 7 + j * 13) % items.length].title + '," J. Test, vol. ' + (j + 3) + ', pp. 1-9, 2001.');
		entries.push('[4] C. Other, "An outside work on spin coherence that nobody here holds, number ' + i
			+ '," Phys. Rev., vol. 9, pp. 1-2, 2002.');
		sections.set('T' + i, 'Introduction. '.repeat(20) + '\nReferences\n' + entries.join('\n'));
	}
	const reads = new Map();
	let builds = 0;
	const adapter = {
		reads,
		total: () => [...reads.values()].reduce((a, b) => a + b, 0),
		listItems: async () => { builds++; return items; },
		getAttachments: async k => (sections.has(k) || k === 'T118' || k === 'T119'
			? [{ key: k + 'a', parentKey: k, contentType: 'application/pdf' }] : []),
		getAttachmentText: async (attKey) => {
			reads.set(attKey, (reads.get(attKey) || 0) + 1);
			if (attKey === 'T119a' && (failAlways || builds === 1)) throw new Error('disk went away');
			return sections.get(attKey.slice(0, -1)) || null;
		},
		getPdfLinkUris: async () => [],
	};
	return adapter;
}

const sortedEdges = r => JSON.stringify(r.edges.map(e => [e.from, e.to, e.confidence, e.via]).sort());

/**
 * The plugin's text phase and its ref-strings phase are separate builds with
 * the PDF scan between them, and ref-strings read and segmented every file the
 * text phase had just read -- about 400 ms of a 1.1 s phase on a
 * 500-paper library. A Map handed to both now carries the sections across.
 */
check('the ref-strings phase reads no file the text phase already read', async () => {
	const cg = require_('./citation-graph/index.js');
	const TEXT = ['text-doi', 'title-match', 'locator-match'];
	const run = async (sections) => {
		const a = sectionAdapter(21, { failAlways: true });
		const text = await cg.build(a, { enable: TEXT, offline: true, includeExternal: true, sections });
		const afterText = a.total();
		const ref = await cg.build(a, { enable: ['ref-strings'], offline: true, includeExternal: true, sections });
		return { a, text, ref, second: a.total() - afterText };
	};
	const fresh = await run(undefined);
	const carried = await run(new Map());
	if (!fresh.ref.edges.length) throw new Error('the fixture gave ref-strings nothing to find');
	// The failed read is the one read a carried build still makes, every time.
	if (carried.second !== 1 || carried.a.reads.get('T119a') !== 2) {
		throw new Error('the second build made ' + carried.second + ' reads, against ' + fresh.second + ' without the Map');
	}
	if (sortedEdges(carried.ref) !== sortedEdges(fresh.ref)) throw new Error('carried sections changed what ref-strings found');
	if (sortedEdges(carried.text) !== sortedEdges(fresh.text)) throw new Error('carrying changed what the text phase found');
});

/**
 * What crosses over is `text` and `quality`, not `flat` -- ref-strings reads
 * nothing else, and leaving the flattened copy behind nearly halves what is
 * held through the PDF scan. A later build that does read `flat` must get the
 * one a fresh read would have made, and a read that failed must be tried again
 * rather than carried as "no text".
 */
check('a section carried to a later build reads as it would have read fresh', async () => {
	const cg = require_('./citation-graph/index.js');
	const TEXT = ['text-doi', 'title-match', 'locator-match'];
	const sections = new Map();
	const a = sectionAdapter(22);
	await cg.build(a, { enable: TEXT, offline: true, includeExternal: true, sections });
	if ([...sections.values()].some(s => s && 'flat' in s)) throw new Error('the flattened copy was carried');
	if (sections.get('T118a') !== null) throw new Error('an attachment with no text was not carried as none');
	if (sections.has('T119a')) throw new Error('a failed read was carried');

	const before = a.total();
	const again = await cg.build(a, { enable: TEXT, offline: true, includeExternal: true, sections });
	if (a.total() - before !== 1 || a.reads.get('T119a') !== 2) {
		throw new Error((a.total() - before) + ' reads in the second build; only the failed one should be read again');
	}
	const fresh = await cg.build(sectionAdapter(22), { enable: TEXT, offline: true, includeExternal: true });
	// The fresh adapter fails T119a, which the carried one has now read: drop
	// what that paper cites before comparing.
	const notT119 = r => ({ edges: r.edges.filter(e => e.from !== 'T119') });
	if (!again.edges.length) throw new Error('the fixture gave the text strategies nothing to find');
	if (sortedEdges(notT119(again)) !== sortedEdges(notT119(fresh))) throw new Error('a carried section scanned differently from a fresh one');
});

check('the plugin carries sections from the text phase to ref-strings, and only when ref-strings runs', () => {
	const src = fs.readFileSync(path.join(addonDir, 'lib/graphTab.js'), 'utf8');
	if (!/let sections = options\.refStrings \? new Map\(\) : null;/.test(src)) {
		throw new Error('the Map is not made only for a build that runs ref-strings');
	}
	const builds = [...src.matchAll(/cg\.build\(adapter, \{([\s\S]*?)\n\t+\}\);/g)].map(m => m[1]);
	const handed = builds.filter(b => /^\s*sections,$/m.test(b)).map(b => (/enable: ([^,\n]+)/.exec(b) || [])[1]);
	if (JSON.stringify(handed) !== JSON.stringify(['TEXT_STRATEGIES', "['ref-strings']"])) {
		throw new Error('sections handed to ' + JSON.stringify(handed) + ' of ' + builds.length + ' builds');
	}
	if (!/sections,\n\t+enable: \['ref-strings'\][\s\S]*?\}\);\n(\t+\/\/[^\n]*\n)*\t+sections = null;/.test(src)) {
		throw new Error('the sections outlive the ref-strings phase');
	}
});

/**
 * The plugin rebuilds when a scope option changes, and only ever checked
 * whether a build had been replaced between phases -- so ticking three boxes
 * with Autobuild on scanned every PDF three times over, side by side, for two
 * payloads nobody would see. The strategies now read `signal` between papers,
 * and build() reads it between strategies.
 */
check('a build that has been replaced stops reading papers', async () => {
	const cg = require_('./citation-graph/index.js');
	const { items, sections } = screenFixture(21);
	const signal = { aborted: false };
	let opened = 0;
	// locator-match only reads at all when some held work has a locator to be
	// found by, and the fixture's have none.
	const located = items.map((it, i) => ({ ...it, volume: '7', pages: String(100 + i), journalAbbreviation: 'J. Test' }));
	let list = items;
	const adapter = {
		listItems: async () => list,
		getAttachments: async (k) => {
			// Replaced while the third paper is being read.
			if (++opened === 3) signal.aborted = true;
			return sections.has(k) ? [{ key: k + 'a', parentKey: k, contentType: 'application/pdf' }] : [];
		},
		getAttachmentText: async attKey => sections.get(attKey.slice(0, -1)) || null,
		getPdfLinkUris: async () => [],
	};
	for (const enable of [['pdf-links'], ['text-doi', 'title-match'], ['ref-strings'], ['locator-match']]) {
		opened = 0;
		signal.aborted = false;
		list = enable[0] === 'locator-match' ? located : items;
		await cg.build(adapter, { enable, offline: true, includeExternal: true, signal });
		if (opened !== 3) throw new Error(enable.join('+') + ' opened ' + opened + ' of ' + items.length + ' papers after it was replaced at the third');
	}
});

// --- parsed reference strings (citation-graph/edges/refParse.js) ------------

/** The same four works, written the four ways real bibliographies write them. */
const REF_FIXTURES = {
	ieee: [
		'References',
		'[1] G. Kucsko, P. C. Maurer, and N. Y. Yao, "Nanometre-scale thermometry in a living cell," Nature, vol. 500, no. 7460, pp. 54-58, 2013.',
		'[2] T. Kamada and S. Kawai, "An algorithm for drawing general undirected graphs," Inf. Process. Lett., vol. 31, no. 1, pp. 7-15, 1989.',
		'[3] M. Bastian, S. Heymann, and M. Jacomy, "Gephi: an open source software for exploring and manipulating networks," in Proc. ICWSM, 2009, pp. 361-362.',
		'[4] E. R. Gansner and S. C. North, "An open graph visualization system and its applications," Softw. Pract. Exper., vol. 30, no. 11, pp. 1203-1233, 2000.',
	].join('\n'),
	// Hanging indent, which is the only thing separating one entry from the next.
	apa: [
		'References',
		'Kucsko, G., Maurer, P. C., & Yao, N. Y. (2013). Nanometre-scale thermometry in a living cell. Nature,',
		'    500(7460), 54-58. https://doi.org/10.1038/nature12373',
		'Kamada, T., & Kawai, S. (1989). An algorithm for drawing general undirected graphs. Information',
		'    Processing Letters, 31(1), 7-15.',
		'Bastian, M., Heymann, S., & Jacomy, M. (2009). Gephi: An open source software for exploring and',
		'    manipulating networks. In Proceedings of ICWSM (pp. 361-362).',
	].join('\n'),
	acm: [
		'References',
		'',
		'Mathieu Bastian, Sebastien Heymann, and Mathieu Jacomy. 2009. Gephi: an open source software for exploring and manipulating networks. In Proc. ICWSM. 361-362.',
		'',
		'Tomihisa Kamada and Satoru Kawai. 1989. An algorithm for drawing general undirected graphs. Inf. Process. Lett. 31, 1 (1989), 7-15.',
	].join('\n'),
	vancouver: [
		'References',
		'',
		'Kucsko G, Maurer PC, Yao NY. Nanometre-scale thermometry in a living cell. Nature. 2013;500(7460):54-58.',
		'',
		'Kamada T, Kawai S. An algorithm for drawing general undirected graphs. Inf Process Lett. 1989;31(1):7-15.',
	].join('\n'),
};

check('a reference section divides into entries whatever marks them', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	const want = {
		ieee: { layout: 'numbered', n: 4 },
		apa: { layout: 'hanging', n: 3 },
		acm: { layout: 'blank', n: 2 },
		vancouver: { layout: 'blank', n: 2 },
	};
	for (const [name, text] of Object.entries(REF_FIXTURES)) {
		const got = R.splitEntries(text);
		if (got.layout !== want[name].layout || got.entries.length !== want[name].n) {
			throw new Error(name + ': ' + got.layout + '/' + got.entries.length
				+ ' wanted ' + want[name].layout + '/' + want[name].n);
		}
	}
});

check('entries running together on one line are still separate entries', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// Every real failure reported against the first version was this. pdftotext
	// routinely emits a whole bibliography as one line: Acosta 2013 runs its
	// entries together mid-line, and Britton 2012's entire list is a single line
	// of the .zotero-ft-cache. A marker anchored to ^ found none of them, and
	// the papers contributed nothing at all.
	const oneLine = '1. J.Q. You, F. Nori, Phys. Today 58, 42 (2005). '
		+ '2. T.D. Ladd, F. Jelezko, C. Monroe, Nature 464, 45 (2010). '
		+ '3. J. Maze, A. Gali, E. Kaxiras, New J. Phys. 13, 25025 (2011). '
		+ '4. G. Davies, M.F. Hamer, Proc. R. Soc. London 348, 285 (1976).';
	const got = R.splitEntries(oneLine);
	if (got.layout !== 'numbered') throw new Error('layout: ' + got.layout);
	if (got.entries.length !== 4) throw new Error('entries: ' + got.entries.length);
	if (!/^2\. T\.D\. Ladd/.test(got.entries[1])) throw new Error('bad cut: ' + got.entries[1]);
});

check('a number that is not a marker does not start an entry', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// Scanning mid-line for markers is only safe because of the ascending-run
	// check. Volume, issue and page numbers are everywhere in a reference and
	// several of them are followed by punctuation and a capital.
	const one = '1. Kucsko, G. Nanometre-scale thermometry in a living cell. '
		+ 'Nature 500, no. 7460, pp. 54-58, vol. 12 (2013).';
	const got = R.splitEntries(one);
	if (got.entries.length > 1) throw new Error('split a single entry into ' + got.entries.length);
	// And a run must start at 1 or 2: a "0." is an equation label or a footnote,
	// which is how a run once anchored itself in a paper's body text.
	if (R.markerRun('0. Some body text here. 1. More of it. 2. And more of it.')) {
		throw new Error('anchored a run at 0');
	}
});

check('prose is never mistaken for a bibliography', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// A real library item carries an instrument manual whose tail is a laser
	// safety notice and the text of the AGPL. It split cleanly on its blank
	// lines and turned licence clauses into cited works -- nodes with titles and
	// citers that were entirely fictional. A bibliography is a list of DATED
	// works, and this is what separates one from prose that happens to be listed.
	const licence = [
		'DO NOT aim any laser on yourself or others, especially not at the eyes.',
		'',
		'Though laser safety goggles can protect a person vision, it is always best',
		'to remember never to look into a laser beam or a bright reflection.',
		'',
		'This project is under the Affero GPL license. This is a particularly',
		'restrictive license that demands any and all updates from anyone using it.',
		'',
		'Notwithstanding any other provision of this License, if you modify the',
		'Program, your modified version must prominently offer all users the source.',
	].join('\n');
	const got = R.splitEntries(licence);
	if (got.entries.length) throw new Error('made ' + got.entries.length + ' references out of a licence');
});

check('a section with no structure splits into nothing, not into one huge entry', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// What a 'tail' segmentation hands over when it guessed wrong: body prose.
	// The honest answer is no entries at all -- title-match already reads this
	// text, and a wrong split would manufacture ghosts out of sentences.
	const prose = ('The apparatus was calibrated against a reference standard before each run, and the '
		+ 'measurements reported below were taken over a period of several weeks under conditions that '
		+ 'were held as constant as the equipment allowed. ').repeat(6);
	const got = R.splitEntries(prose);
	if (got.entries.length) throw new Error('invented ' + got.entries.length + ' entries from prose');
	if (got.layout !== 'none') throw new Error('layout: ' + got.layout);
});

check('a bibliography with no heading, all on one line, is still found', () => {
	const { segment } = require_('./citation-graph/edges/refSection.js');
	// Britton 2012: the word "references" does not appear anywhere in its
	// extracted text, and all forty entries are one line. The heading search has
	// nothing to find and the line-counting run sees a run of one, so it fell
	// through to the tail and took half the body text with it.
	const body = ('We measured the spin-spin coupling across the array and found it '
		+ 'consistent with the model described above. ').repeat(40);
	const refs = '1. Anderson, P. W. The resonating valence bond state. Science 235, 1196 (1987). '
		+ '2. Moessner, R. & Sondhi, S. L. Two-dimensional frustrated Ising models. PRL 84, 4457 (2000). '
		+ '3. Sandvik, A. W. Ground states of a frustrated quantum spin chain. PRL 98, 227202 (2007). '
		+ '4. Feynman, R. P. Simulating physics with computers. Int. J. Theor. Phys. 21, 467 (1982). '
		+ '5. Buluta, I. & Nori, F. Quantum simulators. Science 326, 108 (2009). '
		+ '6. Trotzky, S. et al. Time-resolved observation of superexchange. Science 319, 295 (2008).';
	const seg = segment(body + '\n' + refs);
	if (seg.quality !== 'numbered') throw new Error('quality: ' + seg.quality);
	if (/We measured the spin-spin/.test(seg.text)) throw new Error('swept in the body text');
});

check('a numbered run in body text cannot claim the whole document', () => {
	const { segment } = require_('./citation-graph/edges/refSection.js');
	// Bertet 2001 is a two-column Nature page whose extraction interleaves the
	// neighbouring article, so a numbered run turns up near the top. Unbounded,
	// the match claimed 96% of the file and called the paper's own body text a
	// reference list, which produced ghosts with invented titles.
	const early = '1. The possibility of inducing a pulse with the vacuum field in 1999. '
		+ '2. Where ta is an effective interaction time defined in 2000. '
		+ '3. By increasing the mass of the slit while keeping stiffness fixed in 2001. '
		+ '4. After R1 the combined state can be written as follows in 2002. '
		+ '5. The second quantum pulse mixes again coherently in 2003. '
		+ '6. One could in principle continuously span the transition in 2004.';
	const rest = ('Further discussion of the apparatus and its calibration follows here. ').repeat(60);
	const seg = segment(early + '\n' + rest);
	// It must not anchor at the top and swallow everything after it.
	if (seg.quality === 'numbered' && seg.text.length > (early + rest).length * 0.5) {
		throw new Error('claimed ' + seg.text.length + ' of ' + (early + rest).length + ' chars');
	}
});

check('a supplement\'s reference list does not replace the paper\'s own', () => {
	const { segment } = require_('./citation-graph/edges/refSection.js');
	// A PDF that carries its supplement has two lists under two headings. The
	// last heading won, so every strategy read the supplement's three entries
	// and none of the paper's forty.
	const body = 'Body text sentence number one about physics and diamonds and spins. '.repeat(120);
	const main = Array.from({ length: 40 }, (_, i) => '[' + (i + 1) + '] A. Author' + i
		+ ', Main reference title number ' + (i + 1) + ' about something, Phys. Rev. B ' + (80 + i) + ', '
		+ (1000 + i) + ' (2010).').join('\n');
	const supp = Array.from({ length: 3 }, (_, i) => '[S' + (i + 1) + '] S. Supp' + i
		+ ', Supplementary reference title number ' + (i + 1) + ' on methods, Rev. Sci. Instrum. ' + (70 + i)
		+ ', ' + (2000 + i) + ' (2005).').join('\n');
	const methods = 'Supplementary methods text about the apparatus. '.repeat(40);
	const both = segment(body + '\nReferences\n' + main + '\nSupplementary Material\n' + methods
		+ '\nReferences\n' + supp + '\n');
	if (both.quality !== 'heading') throw new Error('quality: ' + both.quality);
	if (!both.text.includes('Main reference title number 1 ')) throw new Error('the paper\'s own list is gone');
	if (!both.text.includes('Supplementary reference title number 1 ')) throw new Error('the supplement\'s list is gone');
	if (both.text.includes('Body text sentence')) throw new Error('swept in the body text');

	// The other half: a heading-shaped line with prose under it -- a table of
	// contents does this -- is not where a list starts, and the last heading
	// still wins. So does it when the earlier list is too short to be sure of.
	const prose = ('Recent work (Smith et al., 2010; Jones, 2012) has shown that the effect persists, '
		+ 'and Lee (2015) extended it to thin films.\n').repeat(60);
	const toc = segment('Contents\nIntroduction\nReferences\n' + prose + body + '\nReferences\n' + main + '\n');
	if (toc.text.includes('Recent work')) throw new Error('a contents line claimed the document');
	if (!toc.text.startsWith('[1] A. Author0')) throw new Error('lost the list: ' + toc.text.slice(0, 40));
	const short = segment(body + '\nReferences\n' + main.split('\n').slice(0, 3).join('\n')
		+ '\nSupplementary Material\n' + methods + '\nReferences\n' + supp + '\n[S4] One more entry here (2006).'
		+ '\n[S5] And another entry here (2007).\n');
	if (!short.text.startsWith('[S1]')) throw new Error('three entries took over: ' + short.text.slice(0, 40));
});

check('the citation style is read off the section, not guessed per entry', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	for (const [name, text] of Object.entries(REF_FIXTURES)) {
		const got = R.detectStyle(R.splitEntries(text).entries);
		if (got !== name) throw new Error(name + ' read as ' + got);
	}
});

check('a period inside initials or an abbreviated venue does not end the field', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// The single most load-bearing rule in the parser: a naive indexOf('.')
	// truncates almost every title in the corpus at the first author initial.
	const s = 'Smith, J. D. (2019). A long enough title to be usable here. Inf. Process. Lett., 31(1), 7.';
	const at = R.nextSentenceBreak(s, s.indexOf('A long'));
	if (s.slice(s.indexOf('A long'), at) !== 'A long enough title to be usable here') {
		throw new Error('broke at ' + JSON.stringify(s.slice(s.indexOf('A long'), at)));
	}
	// ...and the abbreviated venue that follows is not three fields either: the
	// next break is the one ending the whole entry, well past "Lett.".
	const venueStart = at + 2;
	const venue = s.slice(venueStart, R.nextSentenceBreak(s, venueStart));
	if (!venue.startsWith('Inf. Process. Lett.')) {
		throw new Error('broke inside the venue: ' + JSON.stringify(venue));
	}
});

check('the two physics styles yield their titles, not their author lists', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// Both were returning null for every entry, and between them they are most
	// of a physics library. Nature-style puts its year in parentheses at the END
	// (so the APA branch read the whole entry as authors) and Elsevier-style
	// delimits the title with COMMAS (so no period-based branch found it).
	const nature = [
		'1. Anderson, P. W. The resonating valence bond state in La2CuO4 and superconductivity. Science 235, 1196-1198 (1987).',
		'2. Moessner, R., Sondhi, S. L. & Chandra, P. Two-dimensional periodic frustrated Ising models in a transverse field. Phys. Rev. Lett. 84, 4457 (2000).',
		'3. Su, C.-H., Greentree, A. D. & Hollenberg, L. C. L. High-performance diamond-based single-photon sources. Opt. Express 16, 6240 (2008).',
	].join('\n');
	const ns = R.splitEntries(nature);
	if (R.detectStyle(ns.entries) !== 'nature') throw new Error('style: ' + R.detectStyle(ns.entries));
	const n0 = R.parseEntry(ns.entries[0], 'nature');
	if (n0.title !== 'The resonating valence bond state in La2CuO4 and superconductivity') {
		throw new Error('nature title: ' + JSON.stringify(n0.title));
	}
	if (n0.surname !== 'Anderson' || n0.year !== 1987) throw new Error('nature fields: ' + JSON.stringify(n0));
	// Hyphenated initials are explicit in the pattern: the naive one stops on
	// the hyphen and takes the rest of the author list into the title.
	const n2 = R.parseEntry(ns.entries[2], 'nature');
	if (n2.title !== 'High-performance diamond-based single-photon sources') {
		throw new Error('hyphenated initial: ' + JSON.stringify(n2.title));
	}

	const elsevier = [
		'[1] L.A. Rosenthal, Thermal response of bridewire used in electroexplosive devices, Rev. Sci. Instrum. 32 (9) (1961) 1033-1036.',
		'[2] T. Elbel, R. Lenggenhager, H. Baltes, Model of thermoelectric radiation sensors made by CMOS, Sens. Actuators A 35 (1992) 101-106.',
		'[3] C.A.T. Naira, C. Jos, et al., Classification of people by EEG signals using deep learning, Proc. Comput. Sci. 170 (2020) 1024-1029.',
	].join('\n');
	const es = R.splitEntries(elsevier);
	if (R.detectStyle(es.entries) !== 'elsevier') throw new Error('style: ' + R.detectStyle(es.entries));
	const e0 = R.parseEntry(es.entries[0], 'elsevier');
	if (e0.title !== 'Thermal response of bridewire used in electroexplosive devices') {
		throw new Error('elsevier title: ' + JSON.stringify(e0.title));
	}
	// "et al." belongs to the authors and must not head the title.
	const e2 = R.parseEntry(es.entries[2], 'elsevier');
	if (!/^Classification of people/.test(e2.title || '')) {
		throw new Error('et al. leaked into the title: ' + JSON.stringify(e2.title));
	}
});

check('a titleless reference style yields no node rather than a venue', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// Acosta 2013 prints no article titles at all -- "J.Q. You, F. Nori, Phys.
	// Today 58, 42 (2005)." is the whole reference. The field after the authors
	// is the JOURNAL, and the danger of the Elsevier branch is that it reads it
	// as a title and mints "Phys. Today" as a cited work.
	const titleless = [
		'1. J.Q. You, F. Nori, Phys. Today 58, 42 (2005).',
		'2. T.D. Ladd, F. Jelezko, C. Monroe, Nature 464, 45 (2010).',
		'3. J. Maze, A. Gali, E. Kaxiras, New J. Phys. 13, 25025 (2011).',
	].join('\n');
	const { entries } = R.splitEntries(titleless);
	const style = R.detectStyle(entries);
	for (const e of entries) {
		const sig = R.refSignature(R.parseEntry(e, style));
		if (sig) throw new Error('invented a work from a titleless reference: ' + sig);
	}
});

check('an entry marker is found without its punctuation', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// Kalman 1960 numbers its bibliography "1 N. Wiener" -- a marker, a space,
	// and no period at all. Against a pattern that demanded the punctuation this
	// found nothing, and a perfectly regular list yielded no entries.
	const bare = '1 N. Wiener, "The Extrapolation, Interpolation and Smoothing of Stationary Time Series," '
		+ 'John Wiley & Sons, New York, 1949. 2 L. A. Zadeh and J. R. Ragazzini, "An Extension of Wiener\'s '
		+ 'Theory of Prediction," Journal of Applied Physics, vol. 21, 1950, pp. 645-655. '
		+ '3 R. E. Kalman and J. E. Bertram, "A Unified Approach to the Theory of Sampling Systems," '
		+ 'Journal of the Franklin Institute, vol. 267, 1959, pp. 405-436.';
	const run = R.markerRun(bare);
	if (!run || run.length < 3) throw new Error('bare numeric markers: ' + (run ? run.length : 0));

	// Mariani 2022: the AIP style sets the marker as a superscript, so the
	// extractor renders it flush against the first author's initial -- no
	// punctuation AND no space.
	const aip = '1H. Zhang, C. Belvin, W. Li, and J. Wang, "Little bits of diamond," '
		+ 'AIP Advances 12, 065321 (2022). 2D. Le Sage, L. M. Pham, and N. Bar-Gill, '
		+ '"Efficient photon detection from color centers," Phys. Rev. B 85, 121202 (2012). '
		+ '3J. F. Barry, M. J. Turner, and J. M. Schloss, "Optical magnetic detection," '
		+ 'Proc. Natl. Acad. Sci. 113, 14133 (2016).';
	const aipRun = R.markerRun(aip);
	if (!aipRun || aipRun.length < 3) throw new Error('AIP superscript markers: ' + (aipRun ? aipRun.length : 0));
});

check('a looser marker never costs a run the strict one already found', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// The bare pattern sees a SUPERSET of the markers, and a superset can anchor
	// a different -- shorter -- ascending run. markerRun therefore scans under
	// both and keeps the longer, which is what makes the looser pattern additive
	// rather than a trade.
	const punctuated = [
		'[1] A. Author, A first work with a title long enough to count, J. Ref. 1, 1 (2001).',
		'[2] B. Author, A second work with a title long enough to count, J. Ref. 2, 2 (2002).',
		'[3] C. Author, A third work with a title long enough to count, J. Ref. 3, 3 (2003).',
		'[4] D. Author, A fourth work with a title long enough to count, J. Ref. 4, 4 (2004).',
	].join('\n');
	const run = R.markerRun(punctuated);
	if (!run || run.length !== 4) throw new Error('punctuated run: ' + (run ? run.length : 0));

	// The guards the looser pattern leans on, restated here because it is the
	// pattern most able to break them: a bare digit against a capital is also a
	// volume, a page range and a figure label.
	if (R.markerRun('Nature 500, no. 7460, pp. 54-58, vol. 12 (2013), Fig 3A and Fig 4B here.')) {
		throw new Error('made a run out of volume and page numbers');
	}
	// Descending and repeating sequences are not a bibliography.
	if (R.markerRun('9 Apple then 4 Banana then 7 Cherry then 2 Damson then 5 Elder.')) {
		throw new Error('made a run out of a non-ascending sequence');
	}
});

check('an Elsevier author list survives particles, hyphens and a bare "and"', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// When the author block misses, parseElsevier falls through to parseGeneric,
	// which takes the longest title-shaped segment -- in a comma-delimited style
	// that is usually the venue. So each of these cost the TITLE, not the author.
	const cases = [
		// A surname particle: the pattern used to stop dead at the lowercase word.
		['G. de Lange, T. van der Sar, M. Blok, Z.-H. Wang, V. Dobrovitski, and R. Hanson, '
			+ 'Controlling the quantum dynamics of a mesoscopic spin bath in diamond, Sci. Rep. 2, 382 (2012).',
			'Controlling the quantum dynamics of a mesoscopic spin bath in diamond', 'Lange'],
		// "and" joining two authors with no comma in front of it.
		['L. M. K. Vandersypen and I. L. Chuang, NMR techniques for quantum control and computation, '
			+ 'Rev. Mod. Phys. 76, 1037 (2005).',
			'NMR techniques for quantum control and computation', 'Vandersypen'],
		// A two-word surname, and the title that was being lost to it.
		['D. Le Sage, L. M. Pham, N. Bar-Gill, C. Belthangady, M. D. Lukin, A. Yacoby, and R. L. Walsworth, '
			+ 'Efficient photon detection from color centers in a diamond optical waveguide, Phys. Rev. B 85, 121202 (2012).',
			'Efficient photon detection from color centers in a diamond optical waveguide', 'Le'],
		// Hyphenated and unspaced initials.
		['S.-M. Lee, D.G. Cahill, Heat transport in thin dielectric film, J. Appl. Phys. 81 (6) (1997) 2590-2595.',
			'Heat transport in thin dielectric film', 'Lee'],
	];
	for (const [entry, title, surname] of cases) {
		const p = R.parseEntry(entry, 'elsevier');
		if (p.title !== title) throw new Error('title: ' + JSON.stringify(p.title) + ' from ' + entry.slice(0, 40));
		if (p.surname !== surname) throw new Error('surname: ' + JSON.stringify(p.surname));
	}
});

check('an author list that leaked into the title yields no work at all', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// Reading surname particles means the author block can now end in the middle
	// of itself, on something the pattern cannot cross: a combining diacritic the
	// extractor broke ("Lalumi`ere", "Salathe ́"), a German "und", a surname
	// outside a-z ("Marinkovic"). The remaining authors then lead the title.
	//
	// This is the one place a too-long title is not the safe direction.
	// refSignature keys on the FIRST eight words, so surplus at the front lands
	// the work on a slug nothing else will ever produce -- a ghost that can never
	// fold onto the node it belongs to. Better no node than a mis-named one.
	const leaked = [
		'A. F. van Loo, A. Fedorov, K. Lalumi`ere, B. Sanders, A. Blais, and A. Wallraff, '
			+ 'Photon-mediated interactions between distant artificial atoms, Science 342, 1494 (2013).',
		'T. Wolf, S. Chemerisov und D. Budker, Temperature and Magnetic-Field-Dependent Longitudinal '
			+ 'Spin Relaxation in Nitrogen-Vacancy Ensembles, Phys. Rev. Lett. 108, 197601 (2012).',
	];
	for (const entry of leaked) {
		const p = R.parseEntry(entry, 'elsevier');
		if (p.title) throw new Error('kept a leaked author list as a title: ' + JSON.stringify(p.title));
	}

	// And the guard must not reach an ordinary title. A species abbreviation is
	// the near miss it was written around -- "E. coli" has no capitalised word
	// after the initial, where "K. Lalumiere" does.
	const fine = 'J. Smith, E. coli growth under magnetic field gradients, J. Bacteriol. 12, 3 (2001).';
	if (!R.parseEntry(fine, 'elsevier').title) throw new Error('guard swallowed an ordinary title');
});

check('an abbreviated venue is not mistaken for the end of the title', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// The boundary of the abbreviation-run rule, in both directions. The first
	// case is the one that makes the rule risky -- a short capitalised word
	// ending a real title, with a short capitalised venue after it -- and the
	// rest are the runs it exists for. A vocabulary alone cannot separate
	// these: 'Brain' and 'Lett' look identical to a word list.
	const want = [
		['Smith, J. (2019). Measuring activity in the Brain. Nature, 500(7460), 54-58.', 'Measuring activity in the Brain'],
		['Smith, J. (2019). A study of neural coding. Inf. Process. Lett., 31(1), 7-15.', 'A study of neural coding'],
		['Smith, J. (2019). Learning from data. J. Mach. Learn. Res., 20, 1-30.', 'Learning from data'],
		['Smith, J. (2019). Why science matters. Science, 300, 1-5.', 'Why science matters'],
		// 'cell' was briefly in the abbreviation vocabulary and truncated this
		// at the word the title ends on. It is a journal AND an English word,
		// and the word list must stay clear of anything that is both.
		['Kucsko, G. (2013). Nanometre-scale thermometry in a living cell. Nature, 500, 54-58.', 'Nanometre-scale thermometry in a living cell'],
	];
	for (const [entry, title] of want) {
		const got = R.parseEntry(entry, 'apa').title;
		if (got !== title) throw new Error(JSON.stringify(got) + ' wanted ' + JSON.stringify(title));
	}
});

check('the first author is found in each of the four orderings', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	const want = [
		['Kucsko, G., Maurer, P. C., & Yao, N. Y.', 'Kucsko'],
		['G. Kucsko, P. C. Maurer, and N. Y. Yao', 'Kucsko'],
		['Kucsko G, Maurer PC, Yao NY', 'Kucsko'],
		['Mathieu Bastian, Sebastien Heymann, and Mathieu Jacomy', 'Bastian'],
	];
	for (const [authors, surname] of want) {
		const got = R.parseEntry(authors + '. 2019. A title long enough to survive. In Proc.', 'acm').surname;
		if (got !== surname) throw new Error(JSON.stringify(authors) + ' -> ' + got);
	}
});

check('one work written four ways gets one ref: key', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// The property the whole namespace rests on. If two renderings of a work
	// produce two slugs it becomes two ghosts cited once each, and the default
	// "cited by >= 2" filter then hides both.
	const keys = new Set();
	for (const text of Object.values(REF_FIXTURES)) {
		const { entries } = R.splitEntries(text);
		const style = R.detectStyle(entries);
		for (const e of entries) {
			const sig = R.refSignature(R.parseEntry(e, style));
			if (sig && sig.includes('algorithm-for-drawing')) keys.add(sig);
		}
	}
	if (keys.size !== 1) throw new Error('fragmented into ' + keys.size + ': ' + [...keys].join(' | '));
});

check('a reference with no usable title is dropped rather than keyed', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// A fragment would collide with every other fragment, which shows up not as
	// noise but as one enormous ghost that many papers appear to cite.
	if (R.refSignature({ title: 'Ibid.' }) !== null) throw new Error('keyed "Ibid."');
	if (R.refSignature({ title: null }) !== null) throw new Error('keyed a null title');
	if (R.refSignature({ title: 'Introduction' }) !== null) throw new Error('keyed a short title');
});

/**
 * A J. Fluid Mech. bibliography as .zotero-ft-cache has it (Xia et al. 2024):
 * one line per text block, several entries to a line, a running footer that
 * carries the citing paper's own DOI, and a running header on the next page.
 */
const JFM_BLOCKS = [
	'REFERENCES',
	'GLEZER, A. & AMITAY, M. 2002 Synthetic jets. Annu. Rev. Fluid Mech. 34 (1), 503–529. GODA, K. 1979 A multistep technique with implicit difference schemes for calculating two- or three-dimensional cavity flows. J. Comput. Phys. 30 (1), 76–95.',
	'981 A17-31',
	'https://doi.org/10.1000/citing Published online by Cambridge University Press',
	'',
	'\fC. Xia, J. Zhang, E.C. Kerrigan and G. Rigas',
	'HAARNOJA, T., ZHOU, A., ABBEEL, P. & LEVINE, S. 2018a Soft actor–critic: off-policy maximum entropy deep reinforcement learning with a stochastic actor. In International Conference on Machine Learning, pp. 1861–1870. HAARNOJA, T., ZHOU, A., HARTIKAINEN, K., TUCKER, G., HA, S., TAN, J., KUMAR, V., ZHU, H., GUPTA, A. & ABBEEL, P. 2018b Soft actor–critic algorithms and applications. arXiv:1812.05905.',
	'SCHULMAN, J., WOLSKI, F., DHARIWAL, P., RADFORD, A. & KLIMOV, O. 2017 Proximal policy optimization algorithms. arXiv:1707.06347. SHANNON, C.E. 1948 A mathematical theory of communication. Bell Syst. Tech. J. 27 (3), 379–423. SILVER, D., LEVER, G., HEESS, N., DEGRIS, T., WIERSTRA, D. & RIEDMILLER, M. 2014 Deterministic policy gradient algorithms. In International Conference on Machine Learning (ed. E.P. Xing & T. Jebara), pp. 387–395. PMLR. SONODA, T., LIU, Z., ITOH, T. & HASEGAWA, Y. 2023 Reinforcement learning of control strategies for reducing skin friction drag in a fully developed turbulent channel flow. J. Fluid Mech. 960, A30.',
].join('\n');

check('entries sharing a line in an author-year list are separate entries', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// Cut only between lines, the PPO entry ran on into Sonoda et al., and its
	// node carried the arXiv id of one work and the title of the other.
	const { entries } = R.splitEntries(JFM_BLOCKS.split('\n').slice(1).join('\n'));
	const heads = entries.map(e => e.split(',')[0]);
	const want = ['GLEZER', 'GODA', 'HAARNOJA', 'HAARNOJA', 'SCHULMAN', 'SHANNON', 'SILVER', 'SONODA'];
	if (JSON.stringify(heads) !== JSON.stringify(want)) throw new Error('heads: ' + heads.join(' | '));
	const style = R.detectStyle(entries);
	if (style !== 'cambridge') throw new Error('style: ' + style);
	const ppo = R.parseEntry(entries[4], style);
	if (ppo.arxivId !== '1707.06347' || ppo.title !== 'Proximal policy optimization algorithms'
			|| ppo.surname !== 'SCHULMAN' || ppo.year !== 2017) {
		throw new Error('PPO: ' + JSON.stringify(ppo));
	}
	const sonoda = R.parseEntry(entries[7], style);
	if (sonoda.arxivId || !/^Reinforcement learning of control strategies/.test(sonoda.title)) {
		throw new Error('Sonoda: ' + JSON.stringify(sonoda));
	}
	// "2018b" is a year too: the second Haarnoja entry keeps its own arXiv id.
	if (R.parseEntry(entries[2], style).arxivId) throw new Error('2018a took the 2018b arXiv id');
});

check('a run-on cut needs an entry end before it and names after it', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// "J. Ba, T. Lillicrap Mastering ..." looks like a head after a period, but
	// the period is an initial's and the "authors" run on into title words.
	const sd = 'Hafner et al., 2023 D. Hafner, J. Pasukonis, J. Ba, T. Lillicrap Mastering diverse domains through world models (2023) arXiv preprint arXiv:2301.04104\n\n'
		+ 'Gens and Domingos, 2014 R. Gens, P.M. Domingos Deep symmetry networks NeurIPS (2014), pp. 2537-2545';
	const a = R.splitEntries(sd).entries;
	if (a.length !== 2) throw new Error('split inside an entry: ' + JSON.stringify(a));
	// An author list wrapped onto the next line is not a new entry at that line.
	const wrapped = 'Smith, J., &\nDoe, K. (2019). A title of the cited work. Journal of Things, 1, 2–3.\n\n'
		+ 'Roe, P. (2020). Another title of a cited work. Journal of Things, 4, 5–6.';
	const b = R.splitEntries(wrapped).entries;
	if (b.length !== 2 || !/^Smith, J., & Doe, K\./.test(b[0])) throw new Error('wrapped list: ' + JSON.stringify(b));
	// APA ends an entry on its DOI, with no period after it.
	const apa = 'Alifu, H., & Imada, Y. (2022). Enhancement of river flooding due to global warming. Scientific Reports, 12(1), 20687. https://doi.org/10.1038/s41598-022-25182-6 '
		+ 'Araya, S. N., & Ghezzehei, T. A. (2019). Using machine learning for prediction of saturated hydraulic conductivity. Water Resources Research, 55(7), 5715–5737. https://doi.org/10.1029/2018wr024357\n\n'
		+ 'Belfadil, A., & Modesto, D. (2024). Leveraging deep reinforcement learning for water distribution systems. Journal of Water, 150(5), 1–12.';
	const c = R.splitEntries(apa).entries;
	if (c.length !== 3 || !/^Araya/.test(c[1])) throw new Error('APA: ' + JSON.stringify(c));
});

check('a run-on cut is never made after an initial inside an author list', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// Rev. Mod. Phys. prints later authors initials-first, so "Pashkin, Y." looks
	// like a head right after the period of "Y. A.". Cut there, the leading
	// authors had no year and were dropped with it.
	const rmp = 'Abdo, B., et al., 2019, Nat. Commun. 10, 3154.\n\n'
		+ 'Abdumalikov, A. A., O. Astafiev, A. M. Zagoskin, Y. A. Pashkin, Y. Nakamura, and J. S. Tsai, 2010, Phys. Rev. Lett. 104, 193601.\n\n'
		+ 'Abragam, A., 1961, Principles of Nuclear Magnetism (Oxford University Press, New York).';
	const heads = R.splitEntries(rmp).entries.map(e => e.split(',')[0]);
	if (JSON.stringify(heads) !== JSON.stringify(['Abdo', 'Abdumalikov', 'Abragam'])) throw new Error('heads: ' + heads.join(' | '));
});

check('a long group of rejected run-on heads splits in linear time', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// Every head here is rejected (a comma, not an entry end, precedes it). Read
	// from the start of the group each time, 20000 of them took seconds.
	const run = Array.from({ length: 20000 }, (_, i) => 'Smith' + String.fromCharCode(65 + i % 26) + ', J., 2001,').join(' ');
	const t0 = Date.now();
	R.splitEntries(['References', 'Kim, J. 2001 A thing. J. X 1, 2.', '', run, '', 'Lee, K. 1999 Other. J. Y 3, 4.'].join('\n'));
	const ms = Date.now() - t0;
	if (ms > 1500) throw new Error('took ' + ms + 'ms');
});

// --- the ref-strings strategy end to end ------------------------------------

/**
 * Two papers citing overlapping work in two different styles, one of which
 * prints a DOI for the work the other does not.
 */
function refStringsFixture() {
	const items = [
		{ key: 'AAAAAAAA', itemType: 'journalArticle', title: 'A citing paper about graphs', doi: '10.1000/citing', date: '2021', creators: ['Alpha'] },
		{ key: 'BBBBBBBB', itemType: 'journalArticle', title: 'An algorithm for drawing general undirected graphs', doi: null, date: '1989', creators: ['Kamada'] },
		{ key: 'CCCCCCCC', itemType: 'journalArticle', title: 'A second citing paper', doi: '10.1000/citing2', date: '2020', creators: ['Gamma'] },
	];
	const text = { AAAAAAAA1: REF_FIXTURES.ieee, CCCCCCCC1: REF_FIXTURES.apa };
	return {
		items,
		adapter: {
			listItems: async () => items,
			getAttachments: async k => (text[k + '1'] ? [{ key: k + '1', parentKey: k, contentType: 'application/pdf' }] : []),
			getAttachmentText: async attKey => text[attKey] || null,
			getPdfLinkUris: async () => [],
		},
	};
}

check('ref-strings names works no identifier was printed for', () => {
	const cg = require_('./citation-graph/index.js');
	const { items, adapter } = refStringsFixture();
	return cg.build(adapter, { enable: ['ref-strings'], offline: true, includeExternal: true }).then((r) => {
		const byKey = Object.fromEntries(r.externalNodes.map(x => [x.key, x]));
		// Cited by both papers, in two different styles, under one key.
		const gephi = 'ref:gephi-an-open-source-software-for-exploring-and';
		if (!byKey[gephi]) throw new Error('no ghost for Gephi: ' + Object.keys(byKey).join(', '));
		if (byKey[gephi].citedBy !== 2) throw new Error('Gephi citedBy = ' + byKey[gephi].citedBy);
		// A ghost with no identifier must arrive already carrying its name --
		// nothing downstream can ever resolve one.
		const d = r.described[gephi];
		if (!d || !/^Gephi/.test(d.title)) throw new Error('unnamed ghost: ' + JSON.stringify(d));
		if (!d.creators.includes('Bastian') || d.year !== 2009) throw new Error('thin metadata: ' + JSON.stringify(d));
		// The entry that DID print a DOI is a doi: node, never a ref: one --
		// that is what makes this strategy meet text-doi instead of duplicating it.
		if (!byKey['doi:10.1038/nature12373']) throw new Error('DOI entry did not key on its DOI');
		if (byKey['ref:nanometre-scale-thermometry-in-a-living-cell']
				&& byKey['doi:10.1038/nature12373']) {
			// Both exist pre-consolidation; that is the split the next check folds.
		}
		// The held paper is matched, not ghosted, from both styles.
		const held = r.edges.filter(e => e.to === 'BBBBBBBB').map(e => e.from).sort();
		if (JSON.stringify(held) !== JSON.stringify(['AAAAAAAA', 'CCCCCCCC'])) {
			throw new Error('held-title edges: ' + JSON.stringify(held));
		}
		// It knows the author from the same entry as the title, unlike title-match.
		const e = r.edges.find(x => x.to === 'BBBBBBBB');
		if (e.confidence < 0.75) throw new Error('author agreement not credited: ' + e.confidence);
		if (items.length !== 3) throw new Error('fixture changed');
	});
});

check('ref-strings adds no outside nodes with includeExternal off', () => {
	const cg = require_('./citation-graph/index.js');
	const { adapter } = refStringsFixture();
	return cg.build(adapter, { enable: ['ref-strings'], offline: true }).then((r) => {
		if (r.externalNodes.length) throw new Error('leaked ' + r.externalNodes.length + ' nodes');
		for (const e of r.edges) {
			if (e.to.includes(':')) throw new Error('leaked an external edge to ' + e.to);
		}
		// The in-collection edges it finds are still worth having.
		if (r.edges.length !== 2) throw new Error('held edges: ' + r.edges.length);
	});
});

check('a running footer with the citing paper\'s own DOI does not key the entry above it', () => {
	const cg = require_('./citation-graph/index.js');
	const items = [{ key: 'AAAAAAAA', itemType: 'journalArticle', title: 'Active flow control by RL', doi: '10.1000/citing', date: '2024', creators: ['Xia'] }];
	const adapter = {
		listItems: async () => items,
		getAttachments: async k => [{ key: k + '1', parentKey: k, contentType: 'application/pdf' }],
		getAttachmentText: async () => JFM_BLOCKS,
		getPdfLinkUris: async () => [],
	};
	return cg.build(adapter, { enable: ['ref-strings'], offline: true, includeExternal: true }).then((r) => {
		const keys = r.externalNodes.map(x => x.key);
		if (keys.some(k => k.includes('10.1000/citing'))) throw new Error('keyed on own DOI: ' + keys.join(', '));
		// GODA carries the footer, and is still cited -- by its title.
		const goda = keys.find(k => k.startsWith('ref:a-multistep-technique'));
		if (!goda) throw new Error('GODA dropped: ' + keys.join(', '));
		if (r.described[goda].doi) throw new Error('GODA described with a DOI: ' + r.described[goda].doi);
		const ppo = r.described['arxiv:1707.06347'];
		if (!ppo || ppo.title !== 'Proximal policy optimization algorithms') throw new Error('PPO: ' + JSON.stringify(ppo));
	});
});

check('one work named two ways folds into one node, offline', () => {
	const cg = require_('./citation-graph/index.js');
	const { items, adapter } = refStringsFixture();
	return cg.build(adapter, { enable: ['ref-strings'], offline: true, includeExternal: true }).then((r) => {
		const inColl = new Set(items.map(i => i.key));
		// One paper printed the DOI for the Nature work and the other did not, so
		// it is doi:... from one and ref:... from the other -- two ghosts cited
		// once each, where the truth is one cited twice. Since the min-citations
		// filter defaults to 2, that split would hide the node entirely.
		const before = cg.collectExternalNodes(r.edges, k => inColl.has(k));
		const split = before.filter(x => /thermometry|nature12373/.test(x.key));
		if (split.length !== 2) throw new Error('expected the split, saw ' + split.length);

		const out = cg.consolidateByTitle(r.edges, {
			isInCollection: k => inColl.has(k),
			titleOf: k => r.described[k] || null,
			items,
		});
		const after = cg.collectExternalNodes(out.edges, k => inColl.has(k));
		const merged = after.filter(x => /thermometry|nature12373/.test(x.key));
		if (merged.length !== 1) throw new Error('did not fold: ' + merged.map(x => x.key).join(', '));
		// The identifier wins the key, never the parsed slug.
		if (merged[0].key !== 'doi:10.1038/nature12373') throw new Error('kept ' + merged[0].key);
		if (merged[0].citedBy !== 2) throw new Error('citedBy = ' + merged[0].citedBy);
		// Provenance survives the re-key.
		if (!merged[0].via.includes('ref-strings')) throw new Error('lost via');
	});
});

check('consolidation never merges two held items that share a title', () => {
	const cg = require_('./citation-graph/index.js');
	// A held item is re-keyed ONTO, never re-keyed: two papers in the library
	// with one title are two papers, and folding them would delete one.
	const items = [
		{ key: 'AAAAAAAA', title: 'A perfectly ordinary duplicated title', doi: null, date: '2019', creators: ['X'] },
		{ key: 'BBBBBBBB', title: 'A perfectly ordinary duplicated title', doi: null, date: '2019', creators: ['Y'] },
		{ key: 'CCCCCCCC', title: 'The citing paper', doi: null, date: '2021', creators: ['Z'] },
	];
	const edges = [
		{ from: 'CCCCCCCC', to: 'AAAAAAAA', confidence: 0.8, via: ['ref-strings'], evidence: [] },
		{ from: 'CCCCCCCC', to: 'BBBBBBBB', confidence: 0.8, via: ['ref-strings'], evidence: [] },
	];
	const inColl = new Set(items.map(i => i.key));
	const out = cg.consolidateByTitle(edges, {
		isInCollection: k => inColl.has(k),
		titleOf: () => null,
		items,
	});
	if (out.edges.length !== 2) throw new Error('merged two held items into ' + out.edges.length);
	if (Object.keys(out.moved).length) throw new Error('moved a held item: ' + JSON.stringify(out.moved));
});

check('a parsed name reaches the payload with the metadata lookup off', () => {
	const { pushData } = require_('./lib/graphTab.js');
	const sent = [];
	const entry = {
		browser: { contentWindow: { wrappedJSObject: { zgSetData: j => sent.push(JSON.parse(j)) } } },
		scope: { kind: 'collection', libraryID: 1, collection: { key: 'C1', name: 'L' }, itemKeys: null },
		options: { recursive: false, includeExternal: true, enrich: false, refStrings: true },
	};
	const key = 'ref:an-algorithm-for-drawing-general-undirected-graphs';
	const state = {
		items: [{ key: 'AAAAAAAA', itemType: 'journalArticle', title: 'Citing paper', doi: null }],
		inCollection: new Set(['AAAAAAAA']),
		edges: [{ from: 'AAAAAAAA', to: key, confidence: 0.5, via: ['ref-strings'], evidence: [] }],
		metadata: Object.create(null),
		described: Object.assign(Object.create(null), {
			[key]: { key, title: 'An algorithm for drawing general undirected graphs', creators: ['Kamada'], year: 1989, venue: 'Inf. Process. Lett.', source: ['ref-strings'] },
		}),
		heldCounts: Object.create(null),
	};
	pushData(entry, state, { phase: 'done' });
	const x = sent[0].external[0];
	if (x.key !== key) throw new Error('wrong node: ' + x.key);
	// Without this the node is a grey dot whose tooltip says nothing, and no
	// enricher will ever fill it in: nothing supports the `ref` namespace.
	if (x.title !== 'An algorithm for drawing general undirected graphs') {
		throw new Error('unnamed on the wire: ' + JSON.stringify(x.title));
	}
	if (x.year !== 1989 || !x.creators.includes('Kamada')) throw new Error('thin: ' + JSON.stringify(x));
	if (x.venue !== 'Inf. Process. Lett.') throw new Error('no venue for the card: ' + x.venue);

	// And the lookup wins per field where it has an answer, while the parse
	// still fills what the lookup does not -- core/enrich.js's own policy.
	state.metadata[key] = { key, title: 'An Algorithm for Drawing General Undirected Graphs', citedByGlobal: 4200, source: ['openalex'] };
	pushData(entry, state, { phase: 'done' });
	const y = sent[1].external[0];
	if (y.title !== 'An Algorithm for Drawing General Undirected Graphs') throw new Error('lookup did not win: ' + y.title);
	if (y.citedByGlobal !== 4200) throw new Error('lost the count');
	if (!y.creators.includes('Kamada')) throw new Error('parse did not fill creators: ' + JSON.stringify(y.creators));
	if (y.venue !== 'Inf. Process. Lett.') throw new Error('parse did not fill venue');
	if (!y.source.includes('ref-strings') || !y.source.includes('openalex')) {
		throw new Error('provenance lost: ' + JSON.stringify(y.source));
	}
});

check('a ref: node never spends the metadata lookup budget', () => {
	const { ghostKeysOf } = require_('./lib/graphTab.js');
	// No enricher declares the `ref` namespace, so core/enrich.js would never
	// ask about one -- but an unfiltered list would still hand it MAX_ENRICH
	// slots that the DOI ghosts need, and these already carry their only name.
	const state = {
		inCollection: new Set(['AAAAAAAA']),
		edges: [
			{ from: 'AAAAAAAA', to: 'doi:10.5555/x', confidence: 0.9, via: ['text-doi'], evidence: [] },
			{ from: 'AAAAAAAA', to: 'ref:a-parsed-title-of-some-work', confidence: 0.5, via: ['ref-strings'], evidence: [] },
		],
	};
	const keys = ghostKeysOf(state);
	if (keys.includes('ref:a-parsed-title-of-some-work')) throw new Error('ref: key queued for lookup');
	if (!keys.includes('doi:10.5555/x')) throw new Error('dropped the DOI ghost too');
});

// --- export (content/graphExport.js, lib/exportFile.js) --------------------

/** Same trick as loadLinks(): evaluate the content-page script as a browser would. */
function loadExport() {
	const src = fs.readFileSync(path.join(addonDir, 'content/graphExport.js'), 'utf8');
	const ctx = {};
	vm.createContext(ctx);
	vm.runInContext(src, ctx, { filename: 'graphExport.js' });
	if (!ctx.ZGExport) throw new Error('graphExport.js did not publish ZGExport');
	return ctx.ZGExport;
}

/**
 * Well-formed XML, checked by hand: Node has no XML parser, and a file one
 * stray '&' away from well-formed opens in no tool at all -- not Inkscape, not
 * yEd, not Gephi. Every tag closes in order, no attribute is repeated, and
 * every '&' in text or in an attribute starts an entity.
 */
function assertWellFormed(xml) {
	const body = xml.replace(/^<\?xml[^?]*\?>\s*/, '');
	if (/<\?|<!/.test(body)) throw new Error('a declaration or comment past the prolog');
	const stack = [];
	let last = 0;
	const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>/g;
	const checkText = (t, where) => {
		if (/[<>]/.test(t)) throw new Error('a bare < or > ' + where + ': ' + JSON.stringify(t.slice(0, 60)));
		for (const a of t.matchAll(/&/g)) {
			if (!/^&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/i.test(t.slice(a.index))) {
				throw new Error('a bare & ' + where + ': ' + JSON.stringify(t.slice(a.index, a.index + 20)));
			}
		}
		// eslint-disable-next-line no-control-regex
		if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(t)) throw new Error('a control character ' + where);
	};
	let m;
	while ((m = tag.exec(body))) {
		checkText(body.slice(last, m.index), 'in text');
		for (const v of m[3].matchAll(/="([^"]*)"/g)) checkText(v[1], 'in an attribute');
		const names = [...m[3].matchAll(/\s([\w:.-]+)=/g)].map(x => x[1]);
		if (new Set(names).size !== names.length) throw new Error('<' + m[2] + '> repeats an attribute');
		if (m[1]) {
			const open = stack.pop();
			if (open !== m[2]) throw new Error('</' + m[2] + '> closes <' + open + '>');
		}
		else if (!m[4]) stack.push(m[2]);
		last = tag.lastIndex;
	}
	if (body.slice(last).trim()) throw new Error('text after the root element');
	if (stack.length) throw new Error('left open: ' + stack.join(' > '));
}

const EXPORT_SCENE = {
	scale: 2,
	theme: { bg: 'rgb(255, 255, 255)', fg: 'rgba(0, 0, 0, 0.9)', muted: '#6b6b6b', accent: '#0a67c2' },
	edges: [
		{ d: 'M0 0L10 0L10 1Z', fill: 'rgba(46,168,229,0.85)' },
		{ d: 'M0 0Q5 2 10 10Z', fill: '#999999' },
	],
	nodes: [
		{ x: 0, y: 0, r: 4, fill: '#ff6666', slices: null, solid: true, ring: null, title: 'Fish & <Chips>' },
		{
			x: 40, y: 10, r: 6, fill: '#5fb236',
			slices: ['#ff6666', '#5fb236', 'rgba(87,109,217,0.1)'], solid: false,
			ring: { r: 9, width: 1, color: '#0a67c2' }, title: 'Three shelves',
		},
		{ x: -20, y: 30, r: 3, fill: 'rgba(153,153,153,0.1)', slices: null, solid: false, ring: null, title: null },
	],
	labels: [
		{ x: 0, y: 0, px: 7, w: 30, text: 'Smith&Jones2020', fill: 'rgba(0, 0, 0, 0.9)', halo: true },
		{ x: 40, y: 10, px: 7, w: 20, text: 'Bad\u0007Name\u0000', fill: '#6b6b6b', halo: false },
	],
	legend: {
		title: 'Year',
		ramp: { stops: ['#576dd9', '#ff8c19'], lo: 1998, hi: 2024 },
		rows: [
			{ color: '#aaaaaa', label: 'No date', count: 3 },
			{ color: '#999999', label: 'Outside <refs>', count: 12 },
		],
		more: null,
		edges: { title: 'Edges', rows: [{ color: '#2ea8e5', label: 'pdf-links' }] },
	},
	title: 'My "Collection" & co',
};

check('an exported figure is well-formed SVG 1.1 a print pipeline can read', () => {
	const X = loadExport();
	const svg = X.svg(EXPORT_SCENE, (text, px) => String(text).length * px * 0.5);
	assertWellFormed(svg);
	if (!/^<\?xml[^>]*\?>\n<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(svg)) throw new Error('no SVG root');
	// rgba() in a paint attribute is SVG 2, which Inkscape reads as black.
	if (/rgba?\(/.test(svg)) throw new Error('an rgba() colour got into the file');
	if (!/fill="#2ea8e5" fill-opacity="0\.85"/.test(svg)) throw new Error('an edge lost its alpha');
	for (const id of ['background', 'edges', 'nodes', 'labels', 'legend']) {
		if (!svg.includes('id="' + id + '"')) throw new Error('no #' + id + ' group');
	}
	// Names stay text, so `inkscape --export-latex` can typeset them.
	const texts = [...svg.matchAll(/<text [^>]*>([^<]*)<\/text>/g)].map(m => m[1]);
	if (!texts.includes('Smith&amp;Jones2020')) throw new Error('a name is not a <text>: ' + texts.join(' | '));
	if (!texts.includes('BadName')) throw new Error('control characters survived in a name');
	if (!texts.includes('1998') || !texts.includes('2024')) throw new Error('the ramp lost its ends');
	if (!svg.includes('paint-order="stroke"')) throw new Error('the halo is not under the name');
	// A dimmed paper on three shelves: three wedges and no whole circle under them.
	const wedges = svg.match(/<path d="M40 10L[^"]*A6 6 0 0 1 [^"]*Z"/g) || [];
	if (wedges.length !== 3) throw new Error(wedges.length + ' wedges for three collections');
	if (!svg.includes('stroke="#0a67c2" stroke-width="1"')) throw new Error('the pick ring is gone');
	// The viewBox is in graph units and the size in px at the zoom it was taken
	// at, so the file opens at the size it was on screen.
	const [, vw, vh] = svg.match(/viewBox="[-\d.]+ [-\d.]+ ([\d.]+) ([\d.]+)"/) || [];
	const [, pw, ph] = svg.match(/ width="(\d+)" height="(\d+)"/) || [];
	if (Math.abs(vw * 2 - pw) > 1 || Math.abs(vh * 2 - ph) > 1) {
		throw new Error('viewBox ' + vw + 'x' + vh + ' is not ' + pw + 'x' + ph + ' at zoom 2');
	}
});

check('an empty graph still exports a valid figure and a valid GraphML', () => {
	const X = loadExport();
	assertWellFormed(X.svg({ scale: 1, theme: {}, edges: [], nodes: [], labels: [], legend: null }));
	assertWellFormed(X.graphml({ nodes: [], edges: [] }));
});

check('export colours come out as an opaque hex and an opacity', () => {
	const X = loadExport();
	const cases = [
		['#ABC', '#aabbcc', 1],
		['#ff8c19', '#ff8c19', 1],
		['#00000080', '#000000', 0.502],
		['rgba(46,168,229,0.45)', '#2ea8e5', 0.45],
		['rgb(255, 255, 255)', '#ffffff', 1],
		['rgb(0 0 0 / 50%)', '#000000', 0.5],
	];
	for (const [css, c, a] of cases) {
		const p = X.paint(css);
		if (p.c !== c || p.a !== a) throw new Error(css + ' -> ' + JSON.stringify(p));
	}
});

check('the path recorder writes the calls the edge tracer makes', () => {
	const rec = loadExport().recorder();
	rec.moveTo(1, 2);
	rec.quadraticCurveTo(3.333, -0.001, 5, 6);
	rec.lineTo(-7.5, 8);
	rec.closePath();
	const d = rec.take();
	// At the recorder's own six decimals: it traces before the figure's zoom
	// is known, and svg() shortens the outline to what that zoom can show.
	if (d !== 'M1 2Q3.333 -0.001 5 6L-7.5 8Z') throw new Error(d);
	if (rec.take() !== '') throw new Error('take() did not clear');
	rec.moveTo(0.00000049, -0.0000004);
	if (rec.take() !== 'M0 0') throw new Error('a "-0" or an exponent got into path data');
});

/** The viewBox of an exported figure, as [x, y, w, h]. */
function viewBoxOf(svg) {
	const m = svg.match(/viewBox="([-\d.e]+) ([-\d.e]+) ([-\d.e]+) ([-\d.e]+)"/);
	if (!m) throw new Error('no viewBox');
	return m.slice(1).map(Number);
}

check('an exported figure has room for an edge that bows past its nodes', () => {
	const X = loadExport();
	// Two papers one above the other on the rim of the graph, 600 units apart,
	// and the bow force-graph draws between them: 8% of the length for the
	// control point, so the curve itself swings 24 units out to the left. The
	// figure was sized from circles and names alone, and the root element
	// clips whatever its viewBox does not hold.
	const rec = X.recorder();
	rec.moveTo(0.5, 4);
	rec.quadraticCurveTo(-47.5, 300, 0.5, 596);
	rec.lineTo(-0.5, 596);
	rec.quadraticCurveTo(-48.5, 300, -0.5, 4);
	rec.closePath();
	const scene = {
		scale: 1, theme: {}, labels: [], legend: null,
		edges: [{ d: rec.take(), fill: '#999999' }],
		nodes: [
			{ x: 0, y: 0, r: 4, fill: '#ff6666', slices: null, solid: true, ring: null, title: null },
			{ x: 0, y: 600, r: 4, fill: '#ff6666', slices: null, solid: true, ring: null, title: null },
		],
	};
	const [x, , w] = viewBoxOf(X.svg(scene));
	// The outer side turns round at x = -24.5, and gets the 16px of air every
	// circle gets.
	if (!(x <= -24.5 - 16 + 0.01)) throw new Error('the bow is cut off: the figure starts at x = ' + x);
	// ...and no more than that. The control point is at -48.5, twice as far out
	// as the curve ever goes; sizing the figure to it would be a margin of
	// nothing down one side.
	if (!(x > -48.5)) throw new Error('sized to the control point: ' + x);
	if (!(x + w >= 4 + 16 - 0.01)) throw new Error('the right-hand side moved: ' + (x + w));
	// A straight edge between the same two changes nothing: it is inside the
	// box its circles span.
	rec.moveTo(0.5, 4);
	rec.lineTo(0.5, 596);
	rec.lineTo(-0.5, 596);
	rec.lineTo(-0.5, 4);
	rec.closePath();
	scene.edges = [{ d: rec.take(), fill: '#999999' }];
	if (viewBoxOf(X.svg(scene))[0] !== -20) throw new Error('a straight edge resized the figure');
	// Path data that is not the recorder's is passed through as it came,
	// rather than being measured as something it is not.
	scene.edges = [{ d: 'M0 4C-90 200 -90 400 0 596', fill: '#999999' }];
	const foreign = X.svg(scene);
	if (!foreign.includes('d="M0 4C-90 200 -90 400 0 596"')) throw new Error('rewrote a path it cannot read');
	if (viewBoxOf(foreign)[0] !== -20) throw new Error('measured a path it cannot read');
});

check('a figure taken at deep zoom keeps the width of its edges', () => {
	const X = loadExport();
	// At 400x a line one pixel wide is 0.0025 graph units wide. Written to a
	// hundredth of a unit both of its sides landed on y = 0: an outline with
	// nothing inside, so the edge was not in the figure at all.
	const trace = () => {
		const rec = X.recorder();
		rec.moveTo(0.1, 0.00125);
		rec.lineTo(0.9, 0.00125);
		rec.lineTo(0.9, -0.00125);
		rec.lineTo(0.1, -0.00125);
		rec.closePath();
		return rec.take();
	};
	const scene = (scale) => ({
		scale, theme: {}, legend: null,
		edges: [{ d: trace(), fill: '#999999' }],
		nodes: [
			{ x: 0.12345678, y: 0, r: 0.1, fill: '#ff6666', slices: null, solid: true, ring: { r: 0.11, width: 0.005, color: '#0a67c2' }, title: null },
			{ x: 1, y: 0, r: 0.1, fill: '#ff6666', slices: ['#ff6666', '#5fb236'], solid: false, ring: null, title: null },
		],
		labels: [{ x: 0.5, y: 0.2, px: 0.0275, w: 0.2, text: 'Smith2020', fill: '#000000', halo: false }],
	});
	const edge = (svg) => (svg.match(/<g id="edges">\n<path d="([^"]*)"/) || [])[1];
	const deep = X.svg(scene(400));
	assertWellFormed(deep);
	const ys = [...edge(deep).matchAll(/[ML][-\d.]+ ([-\d.]+)/g)].map((m) => Number(m[1]));
	if (Math.max(...ys) - Math.min(...ys) !== 0.0025) throw new Error('the edge is ' + (Math.max(...ys) - Math.min(...ys)) + ' wide: ' + edge(deep));
	// The same hundredth of a screen pixel for everything else in graph units.
	if (!deep.includes('cx="0.12346"')) throw new Error('a circle moved off its paper');
	if (!deep.includes('stroke-width="0.005"')) throw new Error('the pick ring lost its width');
	if (!deep.includes('font-size="0.0275"')) throw new Error('a name changed size');
	if (!/<path d="M1 0L1 -0\.1A0\.1 0\.1 0 0 1 1 0\.1Z"/.test(deep)) throw new Error('a wedge was rounded differently from its circle');
	// And a figure at zoom 1 or below is as short as it ever was: two decimals.
	for (const scale of [1, 0.25]) {
		const flat = X.svg(scene(scale));
		if (!flat.includes('cx="0.12"')) throw new Error('zoom ' + scale + ' grew decimals');
		if (/\d\.\d{3,}/.test(edge(flat))) throw new Error('zoom ' + scale + ' kept the recorder\'s decimals: ' + edge(flat));
	}
	// One more decimal for each factor of ten, so the step is a hundredth of a
	// pixel at any zoom the page can reach.
	for (const [scale, want] of [[2, '0.123'], [10, '0.123'], [11, '0.1235'], [100, '0.1235'], [1000, '0.12346']]) {
		if (!X.svg(scene(scale)).includes('cx="' + want + '"')) throw new Error('zoom ' + scale + ' is not written as ' + want);
	}
});

check('an exported GraphML declares every attribute it uses and links real nodes', () => {
	const X = loadExport();
	const ghost = 'doi:10.5555/a<b>&c';
	const xml = X.graphml({
		description: 'Shelf & <co>',
		nodes: [
			{
				id: 'AAAA1111', label: 'Smith2020', title: 'On "Graphs"', firstAuthor: 'Smith',
				creators: ['Smith', 'Jones'], year: 2020, collections: ['A', 'B'], subfield: 'Graphs',
				itemType: 'journalArticle', publication: 'J', doi: '10.1/x', held: true,
				citedHere: 3, citedGlobal: 120, color: '#ff6666', x: 1.234, y: -5, r: 4,
			},
			{ id: ghost, label: 'a<b>', held: false, citedHere: 2, citedGlobal: null, color: '#999999', x: 10, y: 20, r: 3 },
		],
		edges: [
			{
				source: 'AAAA1111', target: ghost, strategies: ['text-doi', 'pdf-links'],
				confidence: 0.95, doi: '10.5555/a<b>&c', color: '#5fb236',
			},
		],
	});
	assertWellFormed(xml);
	const declared = new Set([...xml.matchAll(/<key id="([^"]+)"/g)].map(m => m[1]));
	for (const m of xml.matchAll(/<data key="([^"]+)"/g)) {
		if (!declared.has(m[1])) throw new Error('data for undeclared key ' + m[1]);
	}
	const ids = new Set([...xml.matchAll(/<node id="([^"]+)"/g)].map(m => m[1]));
	for (const m of xml.matchAll(/<edge [^>]*source="([^"]+)" target="([^"]+)"/g)) {
		if (!ids.has(m[1]) || !ids.has(m[2])) throw new Error('an edge to a node not in the file');
	}
	// Gephi's names for the drawing, and yEd's graphics for the same thing.
	for (const k of ['n_label', 'n_x', 'n_y', 'n_size', 'n_r', 'n_g', 'n_b', 'e_weight', 'ng', 'eg']) {
		if (!declared.has(k)) throw new Error('no key ' + k);
	}
	if (!xml.includes('<data key="n_held">false</data>')) throw new Error('held vs outside is missing');
	if (!xml.includes('<data key="e_strategies">text-doi, pdf-links</data>')) throw new Error('strategies missing');
	if (!xml.includes('<data key="n_collection">A; B</data>')) throw new Error('collections missing');
	if (!xml.includes('<y:Geometry x="-2.77" y="-9" width="8" height="8"/>')) throw new Error('yEd geometry off');
	if (!xml.includes('edgedefault="directed"')) throw new Error('a citation graph is directed');
	// A node with nothing to say about a field says nothing, rather than an
	// empty string a typed reader would choke on as an int.
	if ((xml.match(/key="n_cited_global">/g) || []).length !== 1) throw new Error('a missing global count was written');
});

check('graph.html loads the export writer before the page', () => {
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	const order = [...html.matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);
	const at = order.indexOf('graphExport.js');
	if (at < 0) throw new Error('graphExport.js is not loaded');
	if (at > order.indexOf('graph.js')) throw new Error('graphExport.js must load before graph.js');
});

check('an export is saved where the user said, under a name made safe', async () => {
	await l10nReady;
	const X = require_('./lib/exportFile.js');
	const safe = X.fileName('Thesis: ch. 2/3 \u0007', 'svg');
	if (safe !== 'Thesis_ ch. 2_3.svg') throw new Error(safe);
	if (X.fileName('', 'graphml') !== 'citation-graph.graphml') throw new Error('no fallback name');
	if (X.fileName('x', 'exe') !== null) throw new Error('an unknown format got a name');

	const shown = [];
	class FakePicker {
		init(win, title, mode) { shown.push({ title, mode }); }
		appendFilter(title, filter) { shown.push({ filter }); }
		appendFilters() {}
		async show() { return 0; }
		get file() { return 'C:/out/graph.svg'; }
	}
	Object.assign(FakePicker.prototype, { modeSave: 1, returnOK: 0, returnCancel: 1, returnReplace: 2, filterAll: 1 });
	const real = ChromeUtils.importESModule;
	ChromeUtils.importESModule = url => (url === 'chrome://zotero/content/modules/filePicker.mjs'
		? { FilePicker: FakePicker }
		: real(url));
	try {
		const status = [];
		// The page names neither the extension nor the path: an unknown format
		// is refused before any picker opens.
		if (await X.save({}, { format: 'exe', text: 'x', name: 'n' }, s => status.push(s)) !== null) {
			throw new Error('saved an unknown format');
		}
		if (shown.length) throw new Error('opened a picker for an unknown format');
		const text = '<svg xmlns="http://www.w3.org/2000/svg">unique-export-marker</svg>';
		const at = await X.save({}, { format: 'svg', text, name: 'Shelf' }, s => status.push(s));
		if (at !== 'C:/out/graph.svg') throw new Error('saved to ' + at);
		if (!traceWrites.includes(text)) throw new Error('the text was not written');
		if (!shown.some(x => x.filter === '*.svg')) throw new Error('no SVG filter in the picker');
		if (!status.length || !status[0].includes('C:/out/graph.svg')) throw new Error('status: ' + status);
	}
	finally {
		ChromeUtils.importESModule = real;
	}
});

// --- the audit backlog (#24): derivation ------------------------------------

/** An adapter over `items` whose one attachment per paper is `texts[key]`. An
 *  Error there is a read that rejects. */
function backlogAdapter(items, texts) {
	return {
		listItems: async () => items,
		getAttachments: async k => (texts[k] != null ? [{ key: k + '1', parentKey: k, contentType: 'application/pdf' }] : []),
		getAttachmentText: async (attKey) => {
			const t = texts[attKey.slice(0, -1)];
			if (t instanceof Error) throw t;
			return t || null;
		},
		getPdfLinkUris: async () => [],
	};
}
const BACKLOG_BODY = 'Body text that is long enough to be read as a document. '.repeat(10);
const arrows = edges => edges.map(e => e.from + '>' + e.to).sort().join(' ');
/** Enough further entries for splitEntries to believe the list. */
const FILLER_REFS = [
	'A. Other, "Some entirely different work about lasers and optics," Opt. Lett. 1, 2 (2019).',
	'B. Third, "Yet another different work about magnetometry," Phys. Rev. 3, 4 (2018).',
	'C. Fourth, "A fourth work on the topic of spin relaxation," Phys. Rev. 5, 6 (2017).',
	'D. Fifth, "One more work on the topic of spin coherence," Phys. Rev. 7, 8 (2016).',
];
const numbered = entries => entries.map((e, i) => '[' + (i + 1) + '] ' + e).join('\n') + '\n';

check('a paper held twice does not cite its own copy, and its DOI names one of them', async () => {
	const cg = require_('./citation-graph/index.js');
	const items = [
		{ key: 'COPYONE1', title: 'A paper the library holds twice over', doi: '10.1000/same.1', date: '2020', creators: ['Smith'] },
		{ key: 'COPYTWO2', title: 'A paper the library holds twice over', doi: 'https://doi.org/10.1000/SAME.1', date: '2020', creators: ['Smith'] },
		{ key: 'CITING03', title: 'Another paper that cites the first', doi: '10.1000/c.3', date: '2021', creators: ['Jones'] },
	];
	// Each copy's PDF prints the paper's own DOI, as a footer does; the third
	// paper cites it by DOI and by title.
	const own = BACKLOG_BODY + '\nReferences\n[1] J. Doe, Something else entirely, 2019.\n'
		+ '[2] Footer text https://doi.org/10.1000/same.1 and enough more of it to pass the floor a section has.\n';
	const texts = {
		COPYONE1: own,
		COPYTWO2: own,
		CITING03: BACKLOG_BODY + '\nReferences\n[1] J. Smith, A paper the library holds twice over, J. Test 1, 2 (2020). doi:10.1000/same.1\n'
			+ '[2] J. Doe, Something else entirely and long enough to count, J. Test 3, 4 (2019).\n',
	};
	const r = await cg.build(backlogAdapter(items, texts), { offline: true, enable: ['text-doi', 'title-match'] });
	// It used to be COPYONE1>COPYTWO2 (the footer, read as a citation of the
	// twin) and CITING03 to both copies: the DOI named the last holder and
	// the title the first.
	if (arrows(r.edges) !== 'CITING03>COPYONE1') throw new Error('edges: ' + arrows(r.edges));
	if (r.edges[0].via.length !== 2) throw new Error('the two strategies named different copies: ' + r.edges[0].via);

	const { CollectionIndex } = cg;
	const index = new CollectionIndex(items);
	if (!index.sameWork('COPYONE1', 'COPYTWO2')) throw new Error('one DOI, two works');
	if (index.sameWork('COPYONE1', 'CITING03')) throw new Error('two DOIs, one work');
	// A shared title is not a shared identity, and neither is having no DOI.
	const untold = new CollectionIndex([{ key: 'A', title: 'Editorial' }, { key: 'B', title: 'Editorial' }]);
	if (untold.sameWork('A', 'B')) throw new Error('two items without a DOI were called one work');
	if (!untold.sameWork('A', 'A')) throw new Error('an item is not itself');
});

check('a marker set flush against its author is still taken off the entry', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// "[1]Smith, J." is how the splitter finds it, so it is how the parser gets
	// it. With the marker left on, no anchored author pattern matched.
	const apa = n => `[${n}]Smith, J. A., & Jones, B. (2019). Thermal transport in layered materials at low temperature. Journal of Things, 12(3), 45-67.`;
	const p = R.parseEntry(apa(1), R.detectStyle([apa(1), apa(2), apa(3)]));
	if (p.surname !== 'Smith') throw new Error('surname: ' + p.surname);
	if (/\[/.test(p.authors)) throw new Error('the marker is in the authors: ' + p.authors);

	// A Nature list set that way read as APA, which finds no title in it.
	const nature = [
		'1.Kucsko, G. et al. Nanometre-scale thermometry in a living cell. Nature 500, 54–58 (2013).',
		'2.Maze, J. R. et al. Nanoscale magnetic sensing with an individual electronic spin in diamond. Nature 455, 644–647 (2008).',
		'3.Balasubramanian, G. et al. Nanoscale imaging magnetometry with diamond spins under ambient conditions. Nature 455, 648–651 (2008).',
	];
	const style = R.detectStyle(nature);
	if (style !== 'nature') throw new Error('style: ' + style);
	const k = R.parseEntry(nature[0], style);
	if (k.title !== 'Nanometre-scale thermometry in a living cell' || k.surname !== 'Kucsko') {
		throw new Error(JSON.stringify([k.surname, k.title]));
	}
	// With its space it parses as it did, and a number that is not a marker
	// stays: a capital has to follow one that has no space.
	const spaced = R.parseEntry(nature[0].replace('1.', '1. '), 'nature');
	if (spaced.title !== k.title) throw new Error('spaced: ' + spaced.title);
	const t = R.parseEntry('[4] J. Roe, "3.5 GHz resonators made of single-crystal diamond," Appl. Phys. Lett. 1, 2 (2015).', 'ieee');
	if (t.title !== '3.5 GHz resonators made of single-crystal diamond') throw new Error('title: ' + t.title);
});

check('a DOI that wraps at one of its own hyphens keeps it', () => {
	const N = require_('./citation-graph/core/normalize');
	const text = 'J. Heat Transfer. doi:10.1016/0017-\n9310(69)90011-8.\nSee https://doi.org/10.1038/s41586-\n  020-2649-2 for more.';
	const dois = N.findDois(N.flattenPdfText(text));
	if (JSON.stringify(dois) !== JSON.stringify(['10.1016/0017-9310(69)90011-8', '10.1038/s41586-020-2649-2'])) {
		throw new Error(JSON.stringify(dois));
	}
	// A word broken at the margin still loses the hyphen that broke it, and so
	// does one that merely follows a DOI on the same line.
	if (N.flattenPdfText('nitrogen-va-\ncancy centres') !== 'nitrogen-vacancy centres') throw new Error('prose kept its break');
	if (N.flattenPdfText('doi:10.1000/abc.1 and a ther-\nmometer') !== 'doi:10.1000/abc.1 and a thermometer') {
		throw new Error(N.flattenPdfText('doi:10.1000/abc.1 and a ther-\nmometer'));
	}
});

check('an entry with an arXiv id still finds the paper the library holds by its title', async () => {
	const cg = require_('./citation-graph/index.js');
	const items = [
		{ key: 'CITING01', title: 'Citing paper with a list of references', date: '2022', creators: ['Doe'] },
		{ key: 'HELDPRE2', title: 'Quantum sensing with diamond spins at room temperature', date: '2021', creators: ['Smith'] },
	];
	const refs = numbered(['J. Smith, "Quantum sensing with diamond spins at room temperature," arXiv:2101.00001 (2021).',
		'E. Else, "A preprint that nobody here holds, about something else," arXiv:1905.01234 (2019).', ...FILLER_REFS]);
	const r = await cg.build(backlogAdapter(items, { CITING01: BACKLOG_BODY + '\nReferences\n' + refs }),
		{ offline: true, enable: ['ref-strings'], includeExternal: true });
	const to = r.edges.map(e => e.to);
	// It returned from the arXiv branch with a ghost, beside the paper's own node.
	if (!to.includes('HELDPRE2')) throw new Error('no edge to the held preprint: ' + to.join(' '));
	if (to.includes('arxiv:2101.00001')) throw new Error('the held preprint is also a ghost');
	// One the library does not hold is still an outside reference under its id.
	if (!to.includes('arxiv:1905.01234')) throw new Error('lost the outside preprint: ' + to.join(' '));
});

check('a title inside a longer held title is not cited by a citation of the longer one', async () => {
	const cg = require_('./citation-graph/index.js');
	const items = [
		{ key: 'CITING01', title: 'Citing paper with a list of references', date: '2022', creators: ['Doe'] },
		{ key: 'SHORTER2', title: 'Quantum sensing with nitrogen vacancy centers', date: '2015', creators: ['Short'] },
		{ key: 'LONGER03', title: 'Quantum sensing with nitrogen vacancy centers in diamond under high pressure', date: '2019', creators: ['Long'] },
		{ key: 'SAMEAS04', title: 'Quantum sensing with nitrogen-vacancy centers', date: '2016', creators: ['Twin'] },
	];
	const longer = '[1] A. Long, Quantum sensing with nitrogen vacancy centers in diamond under high pressure, Phys. Rev. 1, 2 (2019).\n'
		+ '[2] B. Other, Some other paper that is of no concern here, J. Other 3, 4 (2018).\n';
	const build = refs => cg.build(backlogAdapter(items, { CITING01: BACKLOG_BODY + '\nReferences\n' + refs }),
		{ offline: true, enable: ['title-match'] });
	const one = await build(longer);
	if (arrows(one.edges) !== 'CITING01>LONGER03') throw new Error('cites the longer only, got: ' + arrows(one.edges));
	// Cited in its own right, the shorter one is found -- and so is the other
	// item of the same title, as two held items with one title always were.
	const both = await build(longer + '[3] C. Short, Quantum sensing with nitrogen vacancy centers, Rev. Mod. Phys. 5, 6 (2015).\n');
	if (arrows(both.edges) !== 'CITING01>LONGER03 CITING01>SAMEAS04 CITING01>SHORTER2') throw new Error('got: ' + arrows(both.edges));
});

check('a short title needs the entry\'s author or year behind it', async () => {
	const cg = require_('./citation-graph/index.js');
	const items = [
		{ key: 'CITING01', title: 'Citing paper with a list of references', date: '2022', creators: ['Doe'] },
		{ key: 'GENERIC2', title: 'Introduction', date: '1990', creators: ['Held'] },
		{ key: 'SENSING3', title: 'Quantum sensing', date: '2017', creators: ['Degen'] },
		{ key: 'BYYEAR04', title: 'Diamond photonics', date: '2011', creators: ['Aharonovich'] },
		{ key: 'LONGONE5', title: 'A title quite long enough to be nobody else\'s', date: '2001', creators: ['Unparsed'] },
	];
	const refs = numbered([
		// Somebody else's "Introduction", twenty years on.
		'J. Stranger, "Introduction," in Some Book of Essays (Publisher, 2011).',
		'C. L. Degen, F. Reinhard, and P. Cappellaro, "Quantum sensing," Rev. Mod. Phys. 89, 035002 (2017).',
		// The author is not the one Zotero has first, and the year is.
		'B. Greentree, "Diamond photonics," Nat. Photonics 5, 397 (2011).',
		'N. Obody, "A title quite long enough to be nobody else\'s," J. Test 1, 2 (1995).',
		...FILLER_REFS]);
	const r = await cg.build(backlogAdapter(items, { CITING01: BACKLOG_BODY + '\nReferences\n' + refs }),
		{ offline: true, enable: ['ref-strings'] });
	if (arrows(r.edges) !== 'CITING01>BYYEAR04 CITING01>LONGONE5 CITING01>SENSING3') throw new Error('got: ' + arrows(r.edges));
	const conf = Object.fromEntries(r.edges.map(e => [e.to, e.confidence]));
	if (conf.SENSING3 !== 0.8 || conf.BYYEAR04 !== 0.65 || conf.LONGONE5 !== 0.65) throw new Error(JSON.stringify(conf));
});

check('a journal with no word to match is named by no window, not by every one', () => {
	const L = require_('./citation-graph/edges/locatorMatch.js');
	const N = require_('./citation-graph/core/normalize');
	const index = L.locatorIndex([
		{ key: 'CJK', volume: '81', pages: '2590-2595', publication: '物理学报', date: '1997' },
		{ key: 'STOP', volume: '12', pages: '100', publication: 'The', date: '2001' },
		{ key: 'REAL', volume: '89', pages: '035002', publication: 'Reviews of Modern Physics', date: '2017' },
	]);
	if (index.has('81 2590') || index.has('12 100')) throw new Error('a journal without tokens was indexed');
	if (!index.has('89 035002')) throw new Error('a journal with tokens was not');
	if (L.namesJournal(['j', 'appl', 'phys'], [])) throw new Error('no tokens matched a window');
	const flat = N.normTitle('13 S.-M. Lee and D. G. Cahill, J. Appl. Phys. 81, 2590 (1997). 14 A. Nobody, Phys. Rev. 12, 100 (2001). '
		+ '15 C. L. Degen, Rev. Mod. Phys. 89, 035002 (2017).');
	const hits = L.scanLocators(flat, index, { journalWindow: 80, requireYear: true, yearWindow: 40 }, 'SELF').map(h => h.key);
	if (hits.join(' ') !== 'REAL') throw new Error('hits: ' + hits.join(' '));
});

check('a read that rejects costs its own attachment, not the strategy', async () => {
	const cg = require_('./citation-graph/index.js');
	const items = [
		{ key: 'BROKEN01', title: 'First citing paper, whose file cannot be read', date: '2022', creators: ['Doe'], doi: '10.1000/a.1' },
		{ key: 'NOLIST02', title: 'A paper whose attachments cannot be listed', date: '2022', creators: ['Moe'], doi: '10.1000/n.2' },
		{ key: 'CITING03', title: 'Second citing paper, whose file can', date: '2022', creators: ['Roe'], doi: '10.1000/b.3' },
		{ key: 'CITED004', title: 'A cited paper that the second one cites', date: '2020', creators: ['Poe'], doi: '10.1000/c.4' },
	];
	const adapter = backlogAdapter(items, {
		BROKEN01: new Error('disk says no'),
		CITING03: BACKLOG_BODY + '\nReferences\n[1] E. Poe, A cited paper that the second one cites, J. Test 1, 2 (2020). doi:10.1000/c.4\n'
			+ '[2] J. Doe, Something else entirely and long enough to count, J. Test 3, 4 (2019).\n',
	});
	const list = adapter.getAttachments;
	adapter.getAttachments = async (k) => {
		if (k === 'NOLIST02') throw new Error('no such item');
		return list(k);
	};
	adapter.getPdfLinkUris = async (attKey) => {
		if (attKey === 'CITING031') throw new Error('not a PDF after all');
		return [];
	};
	const sections = new Map();
	const r = await cg.build(adapter, { offline: true, enable: ['text-doi', 'title-match', 'pdf-links'], sections });
	// The first paper's rejection used to end text-doi and title-match before
	// either reached the third paper.
	if (arrows(r.edges) !== 'CITING03>CITED004') throw new Error('edges: ' + arrows(r.edges));
	if (r.edges[0].via.slice().sort().join(' ') !== 'text-doi title-match') throw new Error('via: ' + r.edges[0].via);
	// Each failure once, however many strategies met it.
	const said = r.meta.errors.map(e => e.message).sort();
	const want = ['getAttachmentText(BROKEN011): disk says no', 'getAttachments(NOLIST02): no such item',
		'getPdfLinkUris(CITING031): not a PDF after all'];
	if (JSON.stringify(said) !== JSON.stringify(want)) throw new Error('errors: ' + JSON.stringify(r.meta.errors));
	// And the failed read is not handed on as "no text": the next build asks again.
	if (sections.has('BROKEN011')) throw new Error('a failed read was carried over');
	if (!sections.has('CITING031')) throw new Error('a good read was not');
});

check('a DOI out of a link sheds .pdf and ;jsessionid', () => {
	const N = require_('./citation-graph/core/normalize');
	const cases = {
		'https://journals.aps.org/prb/pdf/10.1103/PhysRevB.80.115202.pdf': '10.1103/physrevb.80.115202',
		'https://www.sciencedirect.com/science/article/pii/10.1016/j.carbon.2020.01.001;jsessionid=AB12CD?x=1': '10.1016/j.carbon.2020.01.001',
		'https://link.springer.com/content/pdf/10.1007/s00339-020-1.pdf': '10.1007/s00339-020-1',
		// What a DOI may really contain is left alone.
		'https://doi.org/10.1002/1521-396X(200009)181:1<99::AID-PSSA99>3.0.CO;2-5': '10.1002/1521-396x(200009)181:1<99::aid-pssa99>3.0.co;2-5',
		'https://doi.org/10.1000/pdf.2019.004': '10.1000/pdf.2019.004',
	};
	for (const [url, want] of Object.entries(cases)) {
		const got = N.findDois(url);
		if (got.length !== 1 || got[0] !== want) throw new Error(url + ' -> ' + JSON.stringify(got));
	}
	if (N.normDoi('10.1103/PhysRevB.80.115202.pdf') !== '10.1103/physrevb.80.115202') throw new Error('normDoi kept .pdf');
});

check('a roman section number, "Notes and references" and "Literatur" head a reference list', () => {
	const { segment } = require_('./citation-graph/edges/refSection.js');
	const body = 'Body text that is long enough to be read as a document. '.repeat(40);
	const refs = '\n[1] A. One, First paper title here, J. Test 1, 1 (2001).\n[2] B. Two, Second paper title here, J. Test 2, 2 (2002).\n'
		+ '[3] C. Three, Third paper title here, J. Test 3, 3 (2003).\n';
	for (const heading of ['VII. REFERENCES', 'IV REFERENCES', 'Notes and references', 'Literatur', 'Literaturverzeichnis',
		'References cited', '7. References', 'References']) {
		const seg = segment(body + '\n' + heading + refs);
		if (seg.quality !== 'heading') throw new Error(JSON.stringify(heading) + ' read as ' + seg.quality);
		if (!seg.text.startsWith('[1] A. One')) throw new Error(JSON.stringify(heading) + ' starts at ' + JSON.stringify(seg.text.slice(0, 20)));
	}
	// A sentence that ends in the word is not a heading, and neither is a word
	// that merely starts with the letters of a numeral.
	for (const line of ['as listed in the references', 'Civil references', 'Literature']) {
		const seg = segment(body + '\n' + line + refs);
		if (seg.quality === 'heading') throw new Error(JSON.stringify(line) + ' was read as a heading');
	}
});

/** A fake OpenAlex that pages as the real one does: `per-page` results from
 *  `page` on, and the count of everything the filter matched. */
function pagedOpenAlex(works, calls = []) {
	return async (url) => {
		calls.push(url);
		const q = new URL(url).searchParams;
		const per = Number(q.get('per-page'));
		const page = Number(q.get('page') || 1);
		const asked = q.get('filter').slice(q.get('filter').indexOf(':') + 1).split('|');
		const hits = works.filter(w => asked.includes(w.doi.slice('https://doi.org/'.length)));
		return { ok: true, status: 200, json: async () => ({ meta: { count: hits.length }, results: hits.slice((page - 1) * per, page * per) }) };
	};
}

check('a work OpenAlex holds twice does not push another off the page', async () => {
	const cg = require_('./citation-graph/index.js');
	const O = require_('./citation-graph/enrich/openalex.js');
	const work = (id, doi, extra) => Object.assign({ id: 'https://openalex.org/' + id, doi: 'https://doi.org/' + doi,
		display_name: 'Title of ' + doi, publication_year: 2010, authorships: [], cited_by_count: 3 }, extra);
	// Two DOIs, three records: the first DOI has a stub beside its record.
	const works = [work('W1', '10.1000/one', { referenced_works: ['https://openalex.org/W3'] }),
		work('W9', '10.1000/one', { referenced_works: [] }),
		work('W2', '10.1000/two', { referenced_works: ['https://openalex.org/W3'] }),
		work('W3', '10.1000/three', { referenced_works: [] })];

	// The lookup. A page of exactly two held W1 and W9, and 10.1000/two was
	// never named.
	const calls = [];
	const r = await cg.enrich(['doi:10.1000/one', 'doi:10.1000/two'], { enable: ['openalex'],
		providers: { openalex: { fetchImpl: pagedOpenAlex(works, calls) } } });
	if (!r.metadata['doi:10.1000/two'] || r.metadata['doi:10.1000/two'].title !== 'Title of 10.1000/two') {
		throw new Error('pushed off the page: ' + JSON.stringify(Object.keys(r.metadata)));
	}
	if (calls.length !== 1) throw new Error(calls.length + ' requests for one batch');

	// More matches than a page holds are followed to the end, by the count.
	const paged = [];
	const url = new URL('https://api.openalex.org/works?per-page=1&filter=doi:10.1000/one|10.1000/two');
	const all = await O.fetchWorks(pagedOpenAlex(works, paged), url, {});
	if (all.map(w => w.id.slice(-2)).join(' ') !== 'W1 W9 W2') throw new Error('pages: ' + all.map(w => w.id).join(' '));
	if (paged.length !== 3 || /[?&]page=/.test(paged[0]) || !/[?&]page=3/.test(paged[2])) throw new Error(paged.join('\n'));
	if (O.pageSize(50) !== 100 || O.pageSize(150) !== 200 || O.pageSize(0) !== 1) throw new Error('pageSize');

	// The edge strategy, where the DOI pushed off was remembered as a paper
	// with no references, and the stub replaced the record by coming second.
	const items = [
		{ key: 'ONE', title: 'The first held paper', doi: '10.1000/one', date: '2010' },
		{ key: 'TWO', title: 'The second held paper', doi: '10.1000/two', date: '2010' },
		{ key: 'THREE', title: 'The third held paper', doi: '10.1000/three', date: '2009' },
	];
	const store = new Map();
	const cache = { get: k => store.get(k) || null, set: (k, v) => store.set(k, v) };
	const g = await cg.build(backlogAdapter(items, {}), { enable: ['openalex'],
		providers: { openalex: { fetchImpl: pagedOpenAlex(works), batchSize: 2, cache } } });
	if (arrows(g.edges) !== 'ONE>THREE TWO>THREE') throw new Error('edges: ' + arrows(g.edges) + ' ' + JSON.stringify(g.meta.errors));
	if (store.get('doi:10.1000/one').id !== 'https://openalex.org/W1') throw new Error('the stub won: ' + JSON.stringify(store.get('doi:10.1000/one')));
	if (store.get('doi:10.1000/two').refs.length !== 1) throw new Error('remembered as citing nothing');
});

check('the longest run of markers is the one the walk from every start found, in one pass', () => {
	const R = require_('./citation-graph/edges/refParse.js');
	// The loop this replaced: from each marker, take every later one that
	// numbers one to three above the last taken.
	const walk = (marks, minRun) => {
		let best = null;
		for (let start = 0; start < marks.length; start++) {
			if (marks[start].n < 1) continue;
			const run = [marks[start]];
			let expected = marks[start].n + 1;
			for (let k = start + 1; k < marks.length; k++) {
				if (marks[k].n < expected || marks[k].n > expected + 2) continue;
				run.push(marks[k]);
				expected = marks[k].n + 1;
			}
			if (!best || run.length > best.length) best = run;
		}
		return best && best.length >= minRun ? best : null;
	};
	const rand = mulberry32(24);
	for (let round = 0; round < 300; round++) {
		const count = Math.floor(rand() * 60);
		const span = 1 + Math.floor(rand() * 40);
		const marks = Array.from({ length: count }, (_, i) => ({ index: i * 10, n: Math.floor(rand() * span) }));
		// Half the time a real list is in there among the strays.
		if (round % 2) for (let n = 1; n <= 12; n++) marks.splice(Math.floor(rand() * marks.length), 0, { index: -n, n });
		const minRun = 1 + Math.floor(rand() * 6);
		const was = walk(marks, minRun);
		const is = R.longestRun(marks, minRun);
		if ((was === null) !== (is === null) || (was && (was.length !== is.length || was.some((m, i) => m !== is[i])))) {
			throw new Error('round ' + round + ': ' + JSON.stringify(was) + ' became ' + JSON.stringify(is));
		}
	}
	if (R.longestRun([], 1) !== null || R.longestRun([{ index: 0, n: 0 }], 1) !== null) throw new Error('a run of nothing');

	// A table of numbers swept into a guessed section: 937 ms at 32,000
	// markers when every start walked its own run, and four times that here.
	const many = Array.from({ length: 64000 }, (_, i) => ({ index: i, n: (i * 7) % 900 + 1 }));
	const t0 = Date.now();
	R.longestRun(many, 3);
	const ms = Date.now() - t0;
	if (ms > 1000) throw new Error('took ' + ms + 'ms');
});

check('the section two strategies scan is folded once', async () => {
	const S = require_('./citation-graph/edges/refSection.js');
	const N = require_('./citation-graph/core/normalize');
	let reads = 0;
	const seg = { quality: 'heading', get flat() { reads++; return '[1] J. Smith, Nanometre-Scale Thermométry, 2013.'; } };
	const first = S.normalizedFlat(seg);
	if (first !== N.normTitle(seg.flat)) throw new Error('not normTitle of the flat text: ' + first);
	reads = 0;
	if (S.normalizedFlat(seg) !== first || reads !== 0) throw new Error('folded again: ' + reads + ' reads');

	// Through a build: title-match and locator-match are handed one section.
	const cg = require_('./citation-graph/index.js');
	const items = [
		{ key: 'CITING01', title: 'Citing paper with a list of references', date: '2022', creators: ['Doe'] },
		{ key: 'CITED002', title: 'Thermal conductivity of amorphous solids above the plateau', date: '1987',
			creators: ['Cahill'], publication: 'Physical Review B', volume: '35', pages: '4067-4073' },
	];
	const text = BACKLOG_BODY + '\nReferences\n[1] D. G. Cahill and R. O. Pohl, Thermal conductivity of amorphous solids above the plateau, '
		+ 'Phys. Rev. B 35, 4067 (1987).\n[2] J. Doe, Something else entirely and long enough to count, J. Test 3, 4 (2019).\n';
	const r = await cg.build(backlogAdapter(items, { CITING01: text }), { offline: true, enable: ['title-match', 'locator-match'] });
	if (arrows(r.edges) !== 'CITING01>CITED002' || r.edges[0].via.length !== 2) {
		throw new Error(arrows(r.edges) + ' via ' + (r.edges[0] && r.edges[0].via));
	}
});

// --- the audit backlog (#24): pure modules and locales ----------------------

check('a filter finds Müller for "muller", and the other way round', () => {
	const F = loadFilters();
	const lib = [
		{ creators: ['Müller', 'Lončar'], year: 2019, itemType: 'journalArticle', publication: 'Física Aplicada',
			collections: ['Études'], title: 'Thermométrie à l\'échelle nanométrique' },
		{ creators: ['Muller'], year: 2020, itemType: 'journalArticle', publication: 'Nature',
			collections: ['Plain'], title: 'A plain title' },
		{ creators: ['Smith'], year: 2021, itemType: 'book', publication: null, collections: ['Plain'], title: 'Another' },
	].map(F.facets);
	const who = text => lib.map((fac, i) => (F.matches(F.parse(text), fac) ? i : '')).join('');
	// Typed without the accent, as a keyboard without one types it.
	if (who('author: muller') !== '01') throw new Error('author: muller -> ' + who('author: muller'));
	if (who('author: loncar') !== '0') throw new Error('author: loncar -> ' + who('author: loncar'));
	if (who('publication: fisica') !== '0') throw new Error('publication: fisica -> ' + who('publication: fisica'));
	if (who('thermometrie a l\'echelle') !== '0') throw new Error('bare -> ' + who('thermometrie a l\'echelle'));
	// Typed with it, it still finds the value that has it -- and the one that
	// does not, which is the same name off another publisher's page.
	if (who('author: Müller') !== '01') throw new Error('author: Müller -> ' + who('author: Müller'));
	// An exact term is exact about the whole value, not about its accents.
	if (who('author: "muller"') !== '01') throw new Error('exact -> ' + who('author: "muller"'));
	if (who('author: "mull"') !== '') throw new Error('exact matched a part: ' + who('author: "mull"'));
	// A decomposed spelling (u + combining diaeresis) is the same name.
	if (who('author: müller') !== '01') throw new Error('decomposed -> ' + who('author: müller'));

	// The completion list is found the same way, and does not offer a value the
	// mask already has under its other spelling.
	const rows = F.suggest('author: mull', lib).filter(o => o.kind === 'value').map(o => o.label).sort().join(' ');
	if (rows !== 'Muller Müller') throw new Error('suggested: ' + rows);
	const again = F.suggest('author: "Muller", mul', lib).filter(o => o.kind === 'value').map(o => o.label).join(' ');
	if (again !== '') throw new Error('offered what the mask has: ' + again);
	// And two spellings of one term are one term.
	if (F.parse('author: muller, müller').terms.length !== 1) throw new Error('two spellings, two terms');
});

check('a cluster name widened to tell it from another does not repeat a word', () => {
	const C = loadCluster();
	// Two clusters about the same thing, by the same two words. The second has
	// to be told apart, and the term next in line for it is half of the pair
	// it already has.
	const titles = new Map([
		['A1', 'Error correction'], ['A2', 'Error correction'], ['A3', 'Error correction'],
		['B1', 'Error correction thresholds'], ['B2', 'Error correction thresholds'],
		['B3', 'Error correction'], ['B4', 'Error correction'],
	]);
	const members = new Map([[0, ['A1', 'A2', 'A3']], [1, ['B1', 'B2', 'B3', 'B4']]]);
	const names = C.nameCommunities(members, titles, { labelTerms: 1 });
	const second = names.get(1);
	if (second === names.get(0)) throw new Error('two clusters share the name ' + second);
	const words = second.replace(/\(\d+\)/, '').split(/[^a-z]+/).filter(Boolean);
	if (new Set(words).size !== words.length) throw new Error('repeats a word: ' + JSON.stringify(second));
	// It is told apart by what the other does not have.
	if (!/thresholds/.test(second)) throw new Error('not widened by its own term: ' + JSON.stringify(second));

	// With nothing of its own to add it is numbered, not padded with halves.
	const same = new Map([[0, ['A1', 'A2', 'A3']], [1, ['B3', 'B4']]]);
	const numberedName = C.nameCommunities(same, titles, { labelTerms: 1 }).get(1);
	if (numberedName !== 'error correction (2)') throw new Error('got ' + JSON.stringify(numberedName));
});

check('the export drops every lone surrogate, two in a row included', () => {
	const X = loadExport();
	const lo = '\uDC00', lo2 = '\uDC01', hi = '\uD83D';
	const cases = [
		['a' + lo + lo2 + 'b', 'ab'],
		[lo + lo2, ''],
		['a' + hi + hi + 'b', 'ab'],
		['a' + lo + lo2 + lo + 'b', 'ab'],
		// A pair is a character and stays; a lone half beside one goes.
		['a😀b', 'a😀b'],
		['😀' + lo + lo2, '😀'],
		[hi + '😀', '😀'],
	];
	for (const [given, want] of cases) {
		const got = X.escapeXml(given);
		if (got !== want) {
			const hex = s => [...s].map(c => c.codePointAt(0).toString(16)).join(' ');
			throw new Error(hex(given) + ' -> ' + hex(got) + ', expected ' + hex(want));
		}
	}
	if (X.escapeXml('<a & "b">') !== '&lt;a &amp; &quot;b&quot;&gt;') throw new Error('escaping changed');
});

check('one citation and one PDF are counted in the singular, in both locales', () => {
	const want = {
		'en-US': { one: ['1 citation total', 'Scanning 1 PDF for DOI links…'], many: ['2 citations total', 'Scanning 2 PDFs for DOI links…'] },
		'de-DE': { one: ['1 Zitation insgesamt', '1 PDF wird nach DOI-Links durchsucht…'],
			many: ['2 Zitationen insgesamt', '2 PDFs werden nach DOI-Links durchsucht…'] },
	};
	for (const code of Object.keys(want)) {
		const t = pageStrings(code);
		const got = n => [t('tooltip-citations-total', { count: n }), t('build-scanning-pdfs-count', { count: n })];
		if (JSON.stringify(got(1)) !== JSON.stringify(want[code].one)) throw new Error(code + ': ' + JSON.stringify(got(1)));
		if (JSON.stringify(got(2)) !== JSON.stringify(want[code].many)) throw new Error(code + ': ' + JSON.stringify(got(2)));
	}
});

check('the key that adds to a pick is named Cmd on a Mac, by both sides of the bridge', async () => {
	const IDS = ['search-hint', 'hint-gestures', 'menu-add-to-isolation-hint', 'menu-remove-from-isolation-hint'];
	for (const code of ['en-US', 'de-DE']) {
		const source = readLocale(code);
		// No message names the key itself any more: the page reads Ctrl or Cmd,
		// and on a Mac a Ctrl-click is the context menu.
		for (const [id, pattern] of Object.entries(Ftl.parse(source))) {
			if (/key-mod/.test(id)) continue;
			if (/\b(Ctrl|Strg)\b/.test(pattern)) throw new Error(code + '/' + id + ' names the key: ' + pattern);
		}
		const key = code === 'de-DE' ? 'Strg' : 'Ctrl';
		for (const mac of [false, true]) {
			const b = Ftl.bundle(source, code, PREFIX);
			b.shareModifier(mac);
			const all = IDS.map(id => b.t(id)).concat(b.t('gaps-row-hint', { count: 2 })).join('\n');
			if (/\{/.test(all)) throw new Error(code + ': a hole was left: ' + all);
			const says = mac ? '⌘' : key;
			if (all.split(says).length - 1 !== 6) throw new Error(code + (mac ? ' (mac)' : '') + ' does not say ' + says + ' six times:\n' + all);
			if (mac && new RegExp('\\b' + key + '\\b').test(all)) throw new Error(code + ' says ' + key + ' on a Mac');
		}
	}
	// A caller's own argument wins over the shared one, and a bundle nobody
	// told about the platform still fills the hole.
	const b = Ftl.bundle(PREFIX + 'x = { $mod } and { $count }', 'en-US', PREFIX);
	b.shareModifier(false);
	if (b.t('x', { count: 3 }) !== 'Ctrl and 3' || b.t('x', { mod: 'Alt', count: 3 }) !== 'Alt and 3') throw new Error(b.t('x', { count: 3 }));

	// Chrome tells the page which platform it is, and uses the same key itself.
	const l10n = require_('./lib/l10n.js');
	await l10nReady;
	if (l10n.contentBundle().mac !== false) throw new Error('mac: ' + l10n.contentBundle().mac);
	if (!/Ctrl to add$/.test(l10n.t('gaps-row-hint', { count: 2 }))) throw new Error(l10n.t('gaps-row-hint', { count: 2 }));
});

check('the strings call one thing by one name', () => {
	const en = pageStrings('en-US');
	const de = pageStrings('de-DE');
	// A chip is a filter everywhere else on the panel.
	if (/mask/i.test(en('chip-remove')) || /Maske/.test(de('chip-remove'))) throw new Error(en('chip-remove') + ' / ' + de('chip-remove'));
	// What is outside the graph is an outside reference: the checkbox and the
	// legend say so, and three hints said "works".
	for (const [code, source] of [['en-US', readLocale('en-US')], ['de-DE', readLocale('de-DE')]]) {
		for (const [id, pattern] of Object.entries(Ftl.parse(source))) {
			if (/outside works?\b|[Ee]xterner? Arbeit|[Ee]xternen Arbeit/.test(pattern)) throw new Error(code + '/' + id + ': ' + pattern);
		}
	}
	// The lookup looks up works, as its own progress line says.
	if (en('status-looking-up') !== en('lookup-phase')) throw new Error(en('status-looking-up'));
	if (de('status-looking-up') !== de('lookup-phase')) throw new Error(de('status-looking-up'));
	// German addresses the reader as du throughout, and a graph is not always
	// of a collection.
	for (const [id, pattern] of Object.entries(Ftl.parse(readLocale('de-DE')))) {
		if (/\b(Sie|Ihre[nmrs]?|Ihr|Ihnen)\b/.test(pattern)) throw new Error('de-DE/' + id + ' is formal: ' + pattern);
	}
	if (/Sammlung/.test(de('strategy-title-match-hint'))) throw new Error(de('strategy-title-match-hint'));
});

// --- the audit backlog (#24): chrome ----------------------------------------

/** Zotero.Notifier as far as this plugin asks it: observers in, by an id, and
 *  a way for a check to raise an event at them. */
function fakeNotifier() {
	const observers = new Map();
	let n = 0;
	return {
		observers,
		registerObserver(obs, types, name) {
			const id = 'obs-' + (++n);
			observers.set(id, { obs, types, name });
			return id;
		},
		unregisterObserver(id) {
			observers.delete(id);
		},
		raise(event, type, ids) {
			for (const { obs, types } of [...observers.values()]) {
				if (!types || types.includes(type)) obs.notify(event, type, ids, {});
			}
		},
	};
}

check('the add dialog puts the focus on Add when there is no tag to type', async () => {
	await l10nReady;
	const focusOf = (opts) => {
		// popupshown is raised inside open(), so the focus has to be watched
		// from before the dialog exists.
		const focused = [];
		const real = FakeElement.prototype.focus;
		FakeElement.prototype.focus = function () {
			focused.push(this);
		};
		try {
			return { dialog: openAddDialog(opts), focused };
		}
		finally {
			FakeElement.prototype.focus = real;
		}
	};
	// The box left unticked last time: the field is disabled, and focus() on a
	// disabled field puts the focus nowhere -- no Enter, no Escape.
	const off = focusOf({ tagOn: false });
	if (off.focused.length !== 1 || off.focused[0].textContent !== 'Add') {
		throw new Error('focused: ' + off.focused.map(el => el.localName + ' ' + el.textContent).join(', '));
	}
	off.dialog.press('Cancel');
	await off.dialog.asked;
	// Ticked, it is the field, as it was.
	const on = focusOf({ tagOn: true });
	if (on.focused.length !== 1 || on.focused[0].type !== 'text') throw new Error('with a tag: ' + on.focused.map(el => el.localName).join(', '));
	on.dialog.press('Cancel');
	await on.dialog.asked;
});

check('the add dialog belongs to its tab: selecting another one cancels it', async () => {
	await l10nReady;
	const notifier = fakeNotifier();
	Zotero.Notifier = notifier;
	// Its own, by name: the plugin's startup may have put its collection
	// observer in here too, if it happened to start while this was the notifier.
	const watching = () => [...notifier.observers.values()].filter(o => o.name === 'zotero-citation-graph-add').length;
	const { asked, panel } = openAddDialog({ tabID: 'tab-graph' });
	if (watching() !== 1) throw new Error('the dialog is not watching the tabs');
	// The tab it was asked in being selected again is not leaving it.
	notifier.raise('select', 'tab', ['tab-graph']);
	let answer;
	asked.then((v) => {
		answer = v;
	});
	await Promise.resolve();
	if (answer !== undefined) throw new Error('cancelled by its own tab');
	// Another tab is. The panel is the window's and would have stayed up over it.
	notifier.raise('select', 'tab', ['zotero-pane']);
	if (await asked !== null) throw new Error('answered ' + JSON.stringify(await asked));
	if (!panel.removed && panel.state !== 'closed') throw new Error('the panel is still up');
	if (watching() !== 0) throw new Error('the observer outlived the dialog');

	// Answered the ordinary way, the observer goes as well.
	Zotero.Notifier = notifier;
	const second = openAddDialog({ tabID: 'tab-graph' });
	second.press('Add');
	await second.asked;
	if (watching() !== 0) throw new Error('an answered dialog left its observer');
});

check('an add is offered a place that exists, in a library that can be written to', () => {
	const { addTargetFor } = require_('./lib/graphTab.js');
	const collections = {
		7: { id: 7, libraryID: 1, deleted: false },
		8: { id: 8, libraryID: 1, deleted: true },
		9: { id: 9, libraryID: 2, deleted: false },
	};
	const libraries = { 1: { editable: true }, 2: { editable: false } };
	Zotero.Collections = { get: id => collections[id] || null };
	Zotero.Libraries = { get: id => libraries[id] };
	const scope = { libraryID: 1, collection: { id: 7 } };
	const at = (entry, s = scope) => JSON.stringify(addTargetFor(entry, s));

	if (at(null) !== '{"libraryID":1,"collectionID":7}') throw new Error('first add: ' + at(null));
	// Where the last add went, while it is still there...
	if (at({ addTarget: { libraryID: 1, collectionID: null } }) !== '{"libraryID":1,"collectionID":null}') throw new Error('the root, chosen');
	// ...and the graph's own collection once it is in the trash, or gone.
	if (at({ addTarget: { libraryID: 1, collectionID: 8 } }) !== '{"libraryID":1,"collectionID":7}') throw new Error('trashed: ' + at({ addTarget: { libraryID: 1, collectionID: 8 } }));
	if (at({ addTarget: { libraryID: 1, collectionID: 99 } }) !== '{"libraryID":1,"collectionID":7}') throw new Error('deleted');
	// Both gone: the library is still there.
	if (at({ addTarget: { libraryID: 1, collectionID: 99 } }, { libraryID: 1, collection: { id: 8 } }) !== '{"libraryID":1,"collectionID":null}') {
		throw new Error('nothing left');
	}
	// A collection of another library is not a place in this one.
	if (at({ addTarget: { libraryID: 1, collectionID: 9 } }) !== '{"libraryID":1,"collectionID":7}') throw new Error('another library\'s');
	// A group that can be read and not written: nowhere to file it at all.
	if (addTargetFor(null, { libraryID: 2, collection: { id: 9 } }) !== null) throw new Error('a read-only library was offered');
});

checkAlone('the item pane draws the newest pick, however slowly an older one resolves', async () => {
	const itemPane = require_('./lib/itemPane.js');
	const drawn = [];
	const { win, element } = fakeWindow(async (el) => {
		drawn.push([el.item.id].concat((el.extraItems || []).map(i => i.id)).join('+'));
	});
	const entry = fakeEntry(win, element, 'tab-24a');
	const paper = id => ({ id, libraryID: 1, parentItem: false, deleted: false, isNote: () => false, isRegularItem: () => true });
	Zotero.Libraries = { get: () => ({ editable: true }) };
	Zotero.Prefs = { get: () => 400, set: () => {} };

	// A pick of three, whose items take a while to come back...
	let release;
	Zotero.Items = { getAsync: ids => new Promise((r) => {
		release = () => r(ids.map(paper));
	}) };
	const slow = itemPane.show(entry, [1, 2, 3]);
	// ...and a single click made after it, which comes back at once.
	Zotero.Items = itemsByID(paper);
	await itemPane.show(entry, [4]);
	release();
	await slow;
	// The old pick used to land last and be drawn over the click.
	if (drawn.join(' ') !== '4') throw new Error('drew ' + drawn.join(' '));
	if (entry.itemPane.wantedIDs !== '4') throw new Error('wants ' + entry.itemPane.wantedIDs);
});

/**
 * A draw that throws says so in the pane, where the paper would have been --
 * the click asked for something, and an unchanged pane is "nothing happens"
 * again. The words land a moment after the page, so the live region reads
 * them, and reads them again for a second failure.
 *
 * And it is tried again only when something new asks: the page restates the
 * selection on every slider tick, and a paper that cannot be drawn was drawn,
 * failed and logged again on each one.
 */
checkAlone('an item pane that cannot draw a paper says so in the pane, and tries again only when asked anew', async () => {
	await l10nReady;
	const itemPane = require_('./lib/itemPane.js');
	let broken = true;
	let attempts = 0;
	const drawn = [];
	const { made, win, element } = fakeWindow(async (el) => {
		attempts++;
		if (broken) throw new Error('section exploded');
		drawn.push(el.item.id);
	});
	const entry = fakeEntry(win, element, 'tab-32a');
	const paper = id => ({ id, libraryID: 1, parentItem: false, deleted: false, isNote: () => false, isRegularItem: () => true });
	Zotero.Libraries = { get: () => ({ editable: true }) };
	Zotero.Prefs = { get: () => 400, set: () => {} };
	Zotero.Items = itemsByID(paper);
	const realPW = Zotero.ProgressWindow;
	const realLog = Zotero.logError;
	let notices = 0;
	let logged = 0;
	Zotero.ProgressWindow = function () { notices++; throw new Error('no notice expected'); };
	Zotero.logError = () => { logged++; };
	const SAID = 'Could not show this item: section exploded';
	const settle = () => new Promise(r => setTimeout(r, 150));
	try {
		await itemPane.show(entry, [1]);
		const deck = made.find(el => el.localName === 'deck');
		const failure = entry.itemPane.failure;
		if (!failure || deck.selectedPanel !== failure.box) throw new Error('the pane did not say anything');
		if (failure.box.attrs.role !== 'status') throw new Error('not read out: role=' + failure.box.attrs.role);
		// The page first, the words after it.
		if (failure.line.textContent) throw new Error('the words arrived with the page: ' + failure.line.textContent);
		await settle();
		if (failure.line.textContent !== SAID) throw new Error('said ' + failure.line.textContent);
		if (notices) throw new Error('a failure the pane could say also went up as a notice');

		// Slider ticks: the same selection, restated. Not drawn again.
		for (let i = 0; i < 5; i++) await itemPane.show(entry, [1], { inView: 10 + i });
		if (attempts !== 1 || logged !== 1) throw new Error(`a restated selection was drawn ${attempts} times and logged ${logged}`);

		// Core asking to see it is a retry -- and a second failure is read out
		// again: emptied, then said.
		await itemPane.show(entry, [1], { expand: true });
		if (attempts !== 2) throw new Error('core asking to see it was not a retry');
		if (failure.line.textContent) throw new Error('a repeated failure was not emptied first, so it would not be read again');
		await settle();
		if (failure.line.textContent !== SAID) throw new Error('the second failure said ' + failure.line.textContent);

		// A different paper is drawn as ever, and coming back is a retry.
		broken = false;
		await itemPane.show(entry, [2]);
		await itemPane.show(entry, [1]);
		if (drawn.join() !== '2,1') throw new Error('drew ' + drawn.join());
		if (deck.selectedPanel !== entry.itemPane.details) throw new Error('the failure outstayed a draw that worked');
	}
	finally {
		Zotero.ProgressWindow = realPW;
		Zotero.logError = realLog;
	}
});

checkAlone('core asking to see an item lifts the gap list that was pinned over the pane', async () => {
	const itemPane = require_('./lib/itemPane.js');
	const gapsPane = require_('./lib/gapsPane.js');
	const { made, win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-24b');
	const paper = id => ({ id, libraryID: 1, parentItem: false, deleted: false, isNote: () => false, isRegularItem: () => true });
	Zotero.Libraries = { get: () => ({ editable: true }) };
	Zotero.Prefs = { get: () => 400, set: () => {} };
	Zotero.Items = itemsByID(paper);
	await itemPane.show(entry, [1]);

	const told = [];
	gapsPane.open(entry, on => told.push(on));
	const deck = made.find(el => el.localName === 'deck');
	const list = entry.itemPane.gaps.box;

	// A click on a node while the list is up: drawn underneath, list stays.
	Zotero.Items = itemsByID(paper);
	await itemPane.show(entry, [2]);
	if (deck.selectedPanel !== list) throw new Error('a click took the list down');

	// Core's own "select this item" -- a related item followed, a note made.
	Zotero.Items = itemsByID(paper);
	await itemPane.show(entry, [3], { expand: true });
	if (deck.selectedPanel === list) throw new Error('the list swallowed an explicit request');
	if (deck.selectedPanel !== entry.itemPane.details) throw new Error('not showing the item');
	if (entry.itemPane.pinned) throw new Error('still pinned');
	if (told[told.length - 1] !== false) throw new Error('the page was not told the list went: ' + told);

	// The very item that was already drawn underneath, asked for again: there
	// is nothing new to draw, and it still has to come up.
	gapsPane.open(entry, on => told.push(on));
	Zotero.Items = itemsByID(paper);
	await itemPane.show(entry, [3], { expand: true });
	if (deck.selectedPanel !== entry.itemPane.details) throw new Error('the same item stayed behind the list');
});

checkAlone('a note drawn behind a pinned page does not take the caret', async () => {
	const itemPane = require_('./lib/itemPane.js');
	const gapsPane = require_('./lib/gapsPane.js');
	const { made, win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-24c');
	const note = { id: 5, libraryID: 1, parentItem: false, deleted: false, isNote: () => true, isRegularItem: () => false };
	Zotero.Libraries = { get: () => ({ editable: true }) };
	Zotero.Prefs = { get: () => 400, set: () => {} };
	Zotero.Items = itemsByID(() => note);
	await itemPane.show(entry, [5]);
	const editor = made.find(el => el.localName === 'note-editor');
	if (!editor) throw new Error('no note editor was built');
	let focused = 0;
	editor.focus = () => {
		focused++;
	};

	gapsPane.open(entry, () => {});
	// The pick moves to another note while the list is up: drawn, not shown.
	const other = { ...note, id: 6 };
	Zotero.Items = itemsByID(() => other);
	await itemPane.show(entry, [6]);
	if (focused) throw new Error('a hidden editor took the focus');
	// On screen, it is focused as it always was.
	gapsPane.close(entry);
	Zotero.Items = itemsByID(() => note);
	await itemPane.show(entry, [5]);
	if (focused !== 1) throw new Error('a visible editor was focused ' + focused + ' times');
});

check('a menu core could not build still tells the page it is not coming', async () => {
	const nodeMenu = require_('./lib/nodeMenu.js');
	const { win, element } = fakeWindow();
	const popup = fakeItemMenu(element);
	let fail = true;
	win.ZoteroPane = {
		itemsView: {},
		async buildItemContextMenu() {
			if (fail) throw new Error('core changed its mind');
		},
	};
	const said = [];
	const reply = (fn, value) => said.push(fn + (value === undefined ? '' : ':' + value));
	const entry = { win, collection: { id: 3, key: 'ABCD1234' } };
	const rows = [{ id: 'e0', icon: 'pin', label: 'Pin node here' }];

	let threw = null;
	try {
		await nodeMenu.open(entry, { itemID: 7, x: 1, y: 2, entries: rows }, reply);
	}
	catch (e) {
		threw = e;
	}
	// The failure is still the caller's to log; the page is told regardless,
	// or it holds the node under a menu that never appears.
	if (!threw) throw new Error('the failure was swallowed');
	if (said.join(' ') !== 'zgMenuClosed') throw new Error('the page heard: ' + said.join(' '));
	if (popup.openedAt) throw new Error('a menu opened anyway');

	// And the next one opens as usual.
	fail = false;
	said.length = 0;
	await nodeMenu.open(entry, { itemID: 7, x: 1, y: 2, entries: rows }, reply);
	if (!popup.openedAt) throw new Error('the menu after a failed one did not open');
	popup.hidePopup();
	if (said.join(' ') !== 'zgMenuClosed') throw new Error('after: ' + said.join(' '));

	// A popup that will not open says so too.
	said.length = 0;
	popup.openPopupAtScreen = () => {
		throw new Error('refusing to show duplicate popup');
	};
	try {
		await nodeMenu.open(entry, { itemID: 7, x: 1, y: 2, entries: rows }, reply);
	}
	catch (e) { /* the caller's */ }
	if (said.join(' ') !== 'zgMenuClosed') throw new Error('a popup that would not open said: ' + said.join(' '));
	if (popup.querySelectorAll('.zg-node-menuitem').length) throw new Error('its rows were left on core\'s menu');
});

checkAlone('a cache loaded while the caches are being cleared does not put its file back', async () => {
	const cacheStore = require_('./lib/cacheStore.js');
	const { MetadataCache } = require_('./lib/metadataCache.js');
	const ours = p => Object.values(cacheStore.FILES).some(f => p.endsWith('/' + f));
	// The harness's IOUtils is the one every module was handed; its remove is
	// made slow enough for a build to start in the middle of the clear.
	const realRemove = harnessIO.remove;
	const realRead = harnessIO.readJSON;
	let during = null;
	let firstRemove = true;
	harnessIO.readJSON = async () => ({ version: 1, entries: { 'doi:10.1000/old': { at: Date.now(), m: { title: 'Old' } } } });
	harnessIO.remove = async (p, opts) => {
		if (firstRemove) {
			firstRemove = false;
			// A build starting now loads the metadata cache, which is the
			// second file and still on disk.
			during = await MetadataCache.forProfile().load();
		}
		return realRemove(p, opts);
	};
	try {
		await cacheStore.clear();
		if (!during || during.size !== 1) throw new Error('the cache was not loaded mid-clear');
		during.set('doi:10.1000/new', { title: 'New' });
		const before = jsonWrites.filter(ours).length;
		await during.flush();
		if (jsonWrites.filter(ours).length !== before) throw new Error('the file the clear removed was written back');
	}
	finally {
		harnessIO.remove = realRemove;
		harnessIO.readJSON = realRead;
	}
	// One loaded after the clear writes as usual.
	const next = await MetadataCache.forProfile().load();
	next.set('doi:10.1000/b', { title: 'U' });
	const before = jsonWrites.filter(ours).length;
	await next.flush();
	if (jsonWrites.filter(ours).length !== before + 1) throw new Error('the next build could not write');
});

checkAlone('entries past their age are dropped when the cache is loaded, and off the disk at the next flush', async () => {
	const { MetadataCache } = require_('./lib/metadataCache.js');
	const realRead = harnessIO.readJSON;
	const DAY = 24 * 60 * 60 * 1000;
	const now = Date.now();
	harnessIO.readJSON = async () => ({ version: 1, entries: {
		'doi:10.1000/fresh': { at: now - DAY, m: { title: 'Fresh' } },
		'doi:10.1000/stale': { at: now - 31 * DAY, m: { title: 'Stale' } },
		'doi:10.1000/undated': { m: { title: 'No date' } },
	} });
	try {
		const cache = await MetadataCache.forProfile().load();
		if (cache.size !== 1 || !cache.get('doi:10.1000/fresh')) throw new Error('kept ' + Object.keys(cache.data.entries).join(' '));
		// Nothing was looked up, and it is still written: that write is what
		// takes them out of the file.
		if (!cache.dirty) throw new Error('pruned in memory only');
		// A cache with nothing to drop is not written for the sake of it.
		harnessIO.readJSON = async () => ({ version: 1, entries: { 'doi:10.1000/fresh': { at: now, m: { title: 'Fresh' } } } });
		const clean = await MetadataCache.forProfile().load();
		if (clean.dirty) throw new Error('a cache with nothing stale was marked for writing');
		// The reference lists are the same class with their own file.
		if (clean.prune(now + 31 * DAY) !== 1 || clean.size !== 0) throw new Error('prune by a later clock');
	}
	finally {
		harnessIO.readJSON = realRead;
	}
});

check('the gap list is not "showing" in a panel that is put away', () => {
	const gapsPane = require_('./lib/gapsPane.js');
	const splitPane = require_('./lib/splitPane.js');
	const { win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-24d');
	Zotero.Prefs = { get: () => 400, set: () => {} };
	gapsPane.open(entry, () => {});
	if (!gapsPane.showing(entry)) throw new Error('not showing when open');

	const payload = { rows: [{ key: 'doi:a', ns: 'doi', id: '10.1/a', citedBy: 3, citers: ['H1', 'H2', 'H3'] }], total: 1 };
	splitPane.setCollapsed(entry, true);
	// Behind a strip of icons: the bar's button must offer to show it, not to
	// hide it, and nothing is drawn into it.
	if (gapsPane.showing(entry)) throw new Error('showing while collapsed');
	gapsPane.rows(entry, payload, () => {});
	const box = entry.itemPane.gaps.box;
	if (box.querySelectorAll('.zg-gap-row').length) throw new Error('rows were drawn into a collapsed panel');

	splitPane.setCollapsed(entry, false);
	if (!gapsPane.showing(entry)) throw new Error('not showing once expanded');
	gapsPane.rows(entry, payload, () => {});
	if (box.querySelectorAll('.zg-gap-row').length !== 1) throw new Error('rows not drawn on the way back');
});

checkAlone('an attachment whose file is elsewhere keeps the text Zotero indexed for it', async () => {
	const { ZoteroAdapter } = require_('./lib/zoteroAdapter.js');
	const realExists = harnessIO.exists;
	// Three attachments: on disk and indexed, indexed with the file not
	// downloaded, and neither.
	const att = (id, key, file) => ({
		id, key, attachmentLinkMode: 1, attachmentContentType: 'application/pdf',
		getFilePathAsync: async () => file,
	});
	const atts = [att(11, 'ONDISK01', 'C:/storage/ONDISK01/a.pdf'), att(12, 'SYNCED02', false), att(13, 'ABSENT03', false)];
	const paper = fakeZoteroItem({ key: 'PAPER001', id: 1, getAttachments: () => atts.map(a => a.id) });
	const collection = liveCollection([paper]);
	stubLibrary(Object.fromEntries([[1, paper], ...atts.map(a => [a.id, a])]));
	Zotero.Attachments = { LINK_MODE_LINKED_URL: 3, getStorageDirectory: a => ({ path: 'C:/storage/' + a.key }) };
	Zotero.FullText = { getItemCacheFile: a => ({ path: 'C:/storage/' + a.key + '/.zotero-ft-cache' }) };
	Zotero.File = Object.assign({}, Zotero.File, { getContentsAsync: async p => 'indexed text of ' + p });
	harnessIO.exists = async p => /ONDISK01|SYNCED02/.test(p);
	try {
		const adapter = new ZoteroAdapter({ kind: 'collection', libraryID: 1, collection, itemKeys: null });
		await adapter.listItems();
		const listed = await adapter.getAttachments('PAPER001');
		// SYNCED02 used to be skipped for want of its file, and its text with it.
		if (listed.map(a => a.key).join(' ') !== 'ONDISK01 SYNCED02') throw new Error('listed: ' + listed.map(a => a.key).join(' '));
		const text = await adapter.getAttachmentText('SYNCED02');
		if (!/indexed text of .*SYNCED02/.test(text || '')) throw new Error('text: ' + text);
		// No file, so no links to scan -- and it is not counted as a PDF to scan.
		if ((await adapter.getPdfLinkUris('SYNCED02')).length) throw new Error('scanned a file that is not there');
		if (adapter.pdfCount() !== 1) throw new Error('pdfCount: ' + adapter.pdfCount());
	}
	finally {
		harnessIO.exists = realExists;
	}
});

checkAlone('Quick Search runs one search at a time, and always the last text typed', async () => {
	const searchPane = require_('./lib/searchPane.js');
	const started = [];
	const finish = [];
	Zotero.Prefs = { get: () => 'fields', set: () => {} };
	Zotero.Items = { get: id => ({ id, parentItemID: null }) };
	Zotero.Search = class {
		addCondition(name, op, text) {
			this.text = text;
		}

		search() {
			started.push(this.text);
			return new Promise(r => finish.push(() => r([this.text.length])));
		}
	};
	const entry = { scope: { libraryID: 1 }, heldIDs: null };
	// Four keystrokes, each asking before the last has answered.
	const asks = ['d', 'di', 'dia', 'diam'].map(text => searchPane.quickSearch(entry, text));
	await Promise.resolve();
	if (started.join(' ') !== 'd') throw new Error('searches running at once: ' + started.join(' '));
	// The two in the middle are never searched for at all.
	if (await asks[1] !== null || await asks[2] !== null) throw new Error('a replaced text was answered');
	finish.shift()();
	if ((await asks[0]).join() !== '1') throw new Error('the first answer: ' + await asks[0]);
	await until('the last text being searched for', () => started.length === 2);
	if (started[1] !== 'diam') throw new Error('searched for ' + started[1]);
	finish.shift()();
	if ((await asks[3]).join() !== '4') throw new Error('the last answer: ' + await asks[3]);
	if (started.length !== 2) throw new Error(started.length + ' searches for four keystrokes');
	// With nothing running, the next ask runs at once.
	const later = searchPane.quickSearch(entry, 'diamond');
	await Promise.resolve();
	if (started[2] !== 'diamond') throw new Error('a search after the queue emptied did not start');
	finish.shift()();
	await later;
});

check('options and item ids out of a message are taken for what they are, not as they come', () => {
	const { knownOptions, itemIDsOf } = require_('./lib/graphTab.js');
	const got = knownOptions({ recursive: 'false', includeExternal: true, enrich: 1, refStrings: false,
		constructor: 'x', surprise: true, openalexRefs: null });
	if (JSON.stringify(got) !== '{"includeExternal":true,"refStrings":false}') throw new Error(JSON.stringify(got));
	if (JSON.stringify(knownOptions(null)) !== '{}' || JSON.stringify(knownOptions('recursive')) !== '{}') throw new Error('not an object');
	const ids = itemIDsOf({ itemIDs: [7, '8', 7, 0, -3, 2.5, null, { id: 9 }, 12] });
	if (ids.join() !== '7,12') throw new Error('ids: ' + JSON.stringify(ids));
	if (itemIDsOf({ itemIDs: 'all' }).length || itemIDsOf({}).length || itemIDsOf(null).length) throw new Error('not a list');
});

check('a build that lost a step says so on the status line', async () => {
	await l10nReady;
	const { failureLine } = require_('./lib/graphTab.js');
	if (failureLine([]) !== '' || failureLine(null) !== '') throw new Error('a clean build said something');
	const one = failureLine([{ provider: 'openalex', message: 'OpenAlex 429 Too Many Requests' }]);
	if (one !== 'One step failed: openalex: OpenAlex 429 Too Many Requests') throw new Error(one);
	const two = failureLine([{ provider: 'text-doi', message: 'getAttachmentText(X1): disk says no' }, { provider: 'openalex', message: '429' }]);
	if (!/^2 steps failed: text-doi: getAttachmentText/.test(two)) throw new Error(two);
});

check('a highlight\'s row opens a graph of its paper', () => {
	const main = fs.readFileSync(path.join(addonDir, 'lib/main.js'), 'utf8');
	const m = main.match(/\nfunction graphableKeys\(ctx\) \{[\s\S]*?\n\}\n/);
	if (!m) throw new Error('graphableKeys() is no longer in main.js under that name');
	const ctx = { Zotero: { logError() {} } };
	vm.createContext(ctx);
	vm.runInContext(m[0], ctx);
	const paper = { key: 'PAPER001', libraryID: 1, parentItem: null, deleted: false, isRegularItem: () => true };
	const pdf = { key: 'ATTACH02', libraryID: 1, parentItem: paper, deleted: false, isRegularItem: () => false };
	const highlight = { key: 'ANNOT003', libraryID: 1, parentItem: pdf, deleted: false, isRegularItem: () => false };
	const note = { key: 'NOTE0004', libraryID: 1, parentItem: null, deleted: false, isRegularItem: () => false };
	const keys = items => ctx.graphableKeys({ items }).map(k => k.key).join(' ');
	// One step up stopped at the PDF, which is not a regular item.
	if (keys([highlight]) !== 'PAPER001') throw new Error('an annotation row: ' + keys([highlight]));
	if (keys([highlight, pdf, paper]) !== 'PAPER001') throw new Error('three rows of one paper: ' + keys([highlight, pdf, paper]));
	if (keys([note]) !== '') throw new Error('a standalone note: ' + keys([note]));
});

check('a module is read past the startup cache only out of a directory', () => {
	const seen = [];
	const loader = {
		Services: { scriptloader: { loadSubScriptWithOptions(url, opts) {
			seen.push({ url, ignoreCache: opts.ignoreCache });
			// As cjs.js itself is loaded, the first time; a module after that.
			if (url.endsWith('lib/cjs.js')) Services.scriptloader.loadSubScriptWithOptions(rootURI + 'lib/cjs.js', opts);
			else opts.target.module.exports = { loaded: url };
		} } },
		// Gecko resolves against a jar: address and Node's URL will not, so
		// this one does the only thing the loader asks of it.
		URL: class {
			constructor(spec, base) {
				this.href = base.replace(/[^/]*$/, '') + spec.replace(/^\.\//, '');
			}
		},
	};
	loader.Services.scriptloader.loadSubScriptWithOptions(rootURI + 'lib/cjs.js', { target: loader });
	seen.length = 0;
	// A development install is a pointer to addon/: every start reads the files.
	loader.makeRequire('file:///C:/dev/addon/', {})('./lib/main.js');
	// An XPI is a jar, and there is nothing in it to have been edited.
	loader.makeRequire('jar:file:///C:/profile/extensions/zotero-citation-graph@jajaho.dev.xpi!/', {})('./lib/main.js');
	if (seen.length !== 2 || seen[0].ignoreCache !== true || seen[1].ignoreCache !== false) throw new Error(JSON.stringify(seen));
	// bootstrap.js loads the loader itself by the same rule.
	const bootstrap = fs.readFileSync(path.join(addonDir, 'bootstrap.js'), 'utf8');
	if (/ignoreCache:\s*true/.test(bootstrap)) throw new Error('bootstrap.js still skips the cache for every install');
});

check('every default pref is read by something, and the OpenAlex key has a field', () => {
	const prefs = fs.readFileSync(path.join(addonDir, 'prefs.js'), 'utf8');
	const names = [...prefs.matchAll(/^pref\("extensions\.zotero\.zoteroCitationGraph\.([\w.]+)"/gm)].map(m => m[1]);
	if (!names.includes('openalex.apiKey')) throw new Error('prefs: ' + names.join(' '));
	const lib = fs.readdirSync(path.join(addonDir, 'lib')).map(f => fs.readFileSync(path.join(addonDir, 'lib', f), 'utf8')).join('\n');
	const pane = fs.readFileSync(path.join(addonDir, 'content/preferences.xhtml'), 'utf8');
	// Read by name in lib/, or bound to a field in the Settings pane.
	const unread = names.filter(n => !lib.includes('\'' + n + '\'') && !lib.includes('zoteroCitationGraph.' + n)
		&& !pane.includes('extensions.zotero.zoteroCitationGraph.' + n));
	if (unread.length) throw new Error('declared and never read: ' + unread.join(', '));
	// The key is the user's to set, and core binds the field by the full name.
	if (!/<html:input[^>]*preference="extensions\.zotero\.zoteroCitationGraph\.openalex\.apiKey"/.test(pane)) {
		throw new Error('no field for the OpenAlex key');
	}
});

/** Two papers, the second with a DOI, in the collection every live tab is of. */
function backlogPapers() {
	return [
		fakeZoteroItem({ key: 'AAAAAAAA', id: 1, getAttachments: () => [], getCollections: () => [7] }),
		fakeZoteroItem({
			key: 'BBBBBBBB', id: 2, getAttachments: () => [], getCollections: () => [7],
			getField: name => ({ title: 'Another paper entirely', DOI: '10.5555/another' }[name] || ''),
		}),
	];
}

checkAlone('a lookup asked for twice runs once, and does not derive the graph again', async () => {
	await l10nReady;
	const papers = backlogPapers();
	stubLibrary({ 1: papers[0], 2: papers[1] });
	stubCollections();
	Zotero.Libraries = { get: () => ({ editable: true }) };
	const tab = await fakeLiveTab({ collection: liveCollection(papers) });
	await tab.built();
	await until('the first build letting go', () => tab.sent('zgSetProgress').pop() === null);
	const after = from => fn => tab.calls.slice(from).filter(c => c.fn === fn).map(c => c.value);

	// The lookup, in a harness with no network: it fails, the graph is whole,
	// and the status line used to go blank as it does after a clean pass.
	let from = tab.calls.length;
	tab.emit({ type: 'lookup', fresh: false });
	await tab.built(from);
	await until('the lookup letting go', () => after(from)('zgSetProgress').pop() === null);
	const said = after(from)('zgSetStatus').pop();
	if (said !== 'One step failed: openalex: network disabled in this harness') throw new Error('status: ' + JSON.stringify(said));

	// A lookup held open at its first await, which is reading its cache...
	const realRead = harnessIO.readJSON;
	let release = null;
	harnessIO.readJSON = () => new Promise((resolve, reject) => {
		release = () => reject(new Error('no cache'));
	});
	try {
		from = tab.calls.length;
		tab.emit({ type: 'lookup', fresh: false });
		await until('the lookup starting', () => release);
		// ...and the button pressed again while it runs: the same pass goes on.
		tab.emit({ type: 'lookup', fresh: false });
		release();
		const done = await tab.built(from);
		await until('the lookup letting go', () => after(from)('zgSetProgress').pop() === null);
		const lines = after(from)('zgSetStatus');
		if (lines.some(l => /Loading collection|Reading indexed text|Scanning PDFs/.test(l))) {
			throw new Error('the graph was derived again: ' + JSON.stringify(lines));
		}
		if (after(from)('zgSetData').length !== 1) throw new Error('two passes for one lookup');
		if (done.items.length !== 2) throw new Error('the payload lost its papers');
	}
	finally {
		harnessIO.readJSON = realRead;
		if (release) release();
	}
});

checkAlone('a search that is running is asked again when the papers change, not on every push', async () => {
	await l10nReady;
	const searchPane = require_('./lib/searchPane.js');
	const papers = backlogPapers();
	stubLibrary({ 1: papers[0], 2: papers[1] });
	stubCollections();
	Zotero.Libraries = { get: () => ({ editable: true }) };
	const realRefresh = searchPane.refresh;
	let refreshed = 0;
	searchPane.refresh = () => {
		refreshed++;
	};
	try {
		const tab = await fakeLiveTab({ collection: liveCollection(papers) });
		await tab.built();
		await until('the build letting go', () => tab.sent('zgSetProgress').pop() === null);
		const pushes = tab.sent('zgSetData').length;
		// Several payloads, all of the same two papers: one ask, at the first.
		if (pushes < 2) throw new Error('the build pushed ' + pushes + ' times; this check needs several');
		if (refreshed !== 1) throw new Error(refreshed + ' searches for ' + pushes + ' pushes of the same papers');
		// A lookup changes names and counts and no paper.
		const from = tab.calls.length;
		tab.emit({ type: 'lookup', fresh: false });
		await tab.built(from);
		if (refreshed !== 1) throw new Error('the lookup asked again: ' + refreshed);
	}
	finally {
		searchPane.refresh = realRefresh;
	}
});

checkAlone('a renamed collection renames its tab, and a closed tab can be reopened, duplicated and refocused', async () => {
	await l10nReady;
	const main = require_('./lib/main.js');
	const graphTab = require_('./lib/graphTab.js');
	const papers = backlogPapers();
	stubLibrary({ 1: papers[0], 2: papers[1] });
	stubCollections();
	Zotero.Libraries = { get: () => ({ editable: true }) };
	const notifier = fakeNotifier();
	Zotero.Notifier = notifier;
	const unwatch = graphTab.watchCollections();
	try {
		if (notifier.observers.size !== 1) throw new Error('no observer was registered');
		const collection = liveCollection(papers);
		const tab = await fakeLiveTab({ collection });
		await tab.built();
		const tabs = tab.win.Zotero_Tabs;
		const renamed = [];
		tabs.rename = (id, title) => {
			renamed.push(id + '=' + title);
		};

		// --- the title follows the collection's name ---
		notifier.raise('modify', 'collection', [99]);
		if (renamed.length) throw new Error('renamed for another collection: ' + renamed);
		collection.name = 'Renamed shelf';
		notifier.raise('modify', 'collection', [7]);
		if (renamed.join() !== tab.tabID + '=Renamed shelf — Citation Graph') throw new Error('renamed: ' + renamed);
		collection.name = 'Reading list';

		// --- the three hooks core asks a tab's type for ---
		Zotero.Session = { state: { windows: [] } };
		main.onMainWindowLoad(tab.win);
		const hooks = tabs.tabHooks;
		for (const action of ['undoClose', 'duplicate', 'refocus']) {
			if (!hooks[action] || typeof hooks[action].graph !== 'function') throw new Error('no ' + action + ' hook for a graph tab');
		}

		// Duplicate: a second tab of the same graph, beside the first, with the
		// options this one has been switched to rather than the defaults.
		tab.emit({ type: 'lookup', fresh: false });
		const at = tabs._tabs.findIndex(t => t.id === tab.tabID);
		const removedListeners = [];
		tab.win.removeEventListener = (type) => {
			removedListeners.push(type);
		};
		await hooks.duplicate.graph({ id: tab.tabID, data: tabs._tabs[at].data }, at);
		const twin = tabs._tabs[at + 1];
		if (!twin || twin.id === tab.tabID || twin.type !== 'graph') throw new Error('no duplicate beside the tab: ' + tabs._tabs.map(t => t.type));
		if (twin.data.collectionKey !== 'ABCD1234' || twin.data.options.enrich !== true) throw new Error('the duplicate is not of this graph: ' + JSON.stringify(twin.data));

		// Refocus: the keyboard goes to the graph's own browser.
		const browser = tab.made.filter(el => el.localName === 'browser').pop();
		let focused = 0;
		browser.focus = () => {
			focused++;
		};
		await hooks.refocus.graph({ id: twin.id });
		if (focused !== 1) throw new Error('the graph was focused ' + focused + ' times');

		// The duplicate's page never loaded, and it is closed. The listener it
		// was waiting on is the window's, and used to stay there for good.
		tabs.close(twin.id);
		if (!removedListeners.includes('DOMContentLoaded')) throw new Error('a tab closed before its page loaded left its listener on the window');

		// Undo close: what core kept of the tab is what a session keeps of one.
		const kept = { data: tabs._tabs[at].data };
		tabs.close(tab.tabID);
		if (tabs._tabs.some(t => /^graph/.test(t.type))) throw new Error('the tab did not close');
		if (await hooks.undoClose.graph(kept, at) !== true) throw new Error('reopening was refused');
		const back = tabs._tabs[at];
		if (!back || back.type !== 'graph-unloaded' || back.data !== kept.data) throw new Error('not reopened in place: ' + tabs._tabs.map(t => t.type));
		// A tab of a collection that has since gone is not reopened, and says so.
		stubCollections(null);
		if (await hooks.undoClose.graph({ data: { collectionKey: 'GONE0000', libraryID: 1 } }, 1) !== false) throw new Error('reopened a graph of nothing');
		stubCollections();
		// And the title of one restored but not yet looked at follows a rename too.
		renamed.length = 0;
		COLLECTION.name = 'Renamed again';
		try {
			notifier.raise('modify', 'collection', [7]);
		}
		finally {
			COLLECTION.name = 'Reading list';
		}
		if (renamed.join() !== back.id + '=Renamed again — Citation Graph') throw new Error('an unloaded tab kept its title: ' + renamed);
		tabs.close(back.id);
	}
	finally {
		unwatch();
	}
	if (notifier.observers.size !== 0) throw new Error('the observer outlived its watch');
});

checkAlone('a plugin enabled in the middle of a session does not replay the session Zotero started with', async () => {
	await l10nReady;
	const main = require_('./lib/main.js');
	const graphTab = require_('./lib/graphTab.js');
	stubCollections();
	Zotero.Prefs = { get: () => null, set: () => {} };
	Zotero.getMainWindows = () => [];
	// session.json as Zotero read it at launch. Nothing rewrites it until a
	// save, so an hour in, this still lists the tabs of the session before.
	const session = () => ({ state: { windows: [{ type: 'pane', tabs: [
		{ type: 'library', title: 'My Library', data: {} },
		{ type: 'graph', title: 'Reading list — Citation Graph',
			data: { collectionKey: 'ABCD1234', libraryID: 1, icon: 'zotero-citation-graph' } },
	] }] } });
	const graphTabsAfterLoad = async () => {
		Zotero.Session = session();
		const { win } = fakeMainWindow();
		main.onMainWindowLoad(win);
		await graphTab.restoreSettled();
		return win.Zotero_Tabs._tabs.filter(t => /^graph/.test(t.type)).length;
	};
	try {
		// plugins.js REASONS: 3 enable, 5 install, 7 upgrade.
		for (const reason of [3, 5, 7]) {
			await main.startup({ ...CFG, reason });
			const n = await graphTabsAfterLoad();
			if (n !== 0) throw new Error('reason ' + reason + ' reopened ' + n + ' tab(s) out of a stale session');
		}
		// Zotero's own start is the one with a restore to finish.
		await main.startup({ ...CFG, reason: 1 });
		if (await graphTabsAfterLoad() !== 1) throw new Error('an app start did not finish the restore');
	}
	finally {
		// As every other check found it: started with no reason given.
		await main.startup(CFG);
	}
	if (await graphTabsAfterLoad() !== 1) throw new Error('a start with no reason is not taken for Zotero\'s own');
});

// --- the audit backlog (#24): the page --------------------------------------

/** A statement of the page that is an assignment rather than a declaration --
 *  `window.zgSetView = function (json) { ... };` -- run in a context of its own. */
function liftAssigned(name, globals) {
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const m = js.match(new RegExp('\\n\\twindow\\.' + name + ' = function \\([^)]*\\) \\{[\\s\\S]*?\\n\\t\\};\\n'));
	if (!m) throw new Error('window.' + name + ' is no longer in graph.js under that name');
	const ctx = Object.assign({ window: {} }, globals);
	vm.createContext(ctx);
	vm.runInContext(m[0], ctx, { filename: 'graph.js (lifted)' });
	return ctx;
}

check('a ghost that becomes a paper keeps its ring and its isolation', () => {
	const page = liftPage({ functions: ['rekeyFocus'], globals: {
		picked: new Set(['HELD0001', 'doi:10.1/x', 'HELD0002']),
		isolated: new Set(['doi:10.1/x']),
	} });
	page.rekeyFocus('doi:10.1/x', 'NEWITEM1');
	// In click order, which is the order the pane reads the pick in.
	if ([...page.picked].join(' ') !== 'HELD0001 NEWITEM1 HELD0002') throw new Error('pick: ' + [...page.picked].join(' '));
	if ([...page.isolated].join(' ') !== 'NEWITEM1') throw new Error('isolation: ' + [...page.isolated].join(' '));
	// A ghost nobody had picked changes nothing.
	page.rekeyFocus('doi:10.1/y', 'NEWITEM2');
	if (page.picked.size !== 3 || page.isolated.size !== 1) throw new Error('a ghost that was not in focus joined it');
	// And it happens before render(), which drops every id it does not draw.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const body = js.slice(js.indexOf('window.zgSetData = function'), js.indexOf('function rekeyFocus('));
	const at = body.indexOf('rekeyFocus(adopted.was, adopted.now)');
	if (at < 0 || at > body.indexOf('render();')) throw new Error('zgSetData does not rename the focus before it renders');
});

check('only a pin is carried from a ghost to the paper it becomes', () => {
	const lift = () => {
		let saves = 0;
		const page = liftPage({ functions: ['placeAdopted', 'citedFrom', 'isPinned'], globals: {
			nodeCache: new Map(), heldNode: null, frozen: new Set(), viewChanged: () => { saves++; },
		} });
		return { page, saves: () => saves };
	};
	const ghost = () => ({ id: 'doi:10.1/x', x: 40, y: 50, fx: 40, fy: 50 });
	const adopt = page => page.placeAdopted({ was: 'doi:10.1/x', now: 'NEWITEM1' }, []) && page.nodeCache.get('NEWITEM1');

	// Held under its open menu: fixed for as long as the menu is up, no longer.
	let { page, saves } = lift();
	let was = ghost();
	page.nodeCache.set(was.id, was);
	page.heldNode = was;
	let n = adopt(page);
	if (!n || n.x !== 40 || n.y !== 50) throw new Error('not placed where the ghost stood');
	if (n.fx != null || n.fy != null) throw new Error('a held ghost left its paper fixed: ' + JSON.stringify(n));
	if (saves()) throw new Error('saved as a pin');

	// Frozen for the frames of a settle.
	({ page, saves } = lift());
	was = ghost();
	page.nodeCache.set(was.id, was);
	page.frozen.add(was);
	n = adopt(page);
	if (n.fx != null || n.fy != null) throw new Error('a frozen ghost left its paper fixed');

	// Pinned by the user: the pin is about the work, and goes with it.
	({ page, saves } = lift());
	was = ghost();
	page.nodeCache.set(was.id, was);
	n = adopt(page);
	if (n.fx !== 40 || n.fy !== 50) throw new Error('a pinned ghost lost its pin: ' + JSON.stringify(n));
	if (saves() !== 1) throw new Error('the moved pin was not saved');
});

check('the gap list waits for the build that has the outside references', () => {
	const sent = [];
	const page = liftPage({ functions: ['renderGaps', 'builtWith', 'queried'], globals: {
		gapsOpen: true, gapRows: null, raw: null,
		Gaps: { rank: () => ({ rows: [], total: 0 }) },
		believedEdges: () => [], clusters: () => ({ of: new Map() }),
		emit: msg => sent.push(msg), markGaps() {},
		elIncludeExternal: { checked: true },
	} });
	const building = (raw) => {
		page.raw = raw;
		sent.length = 0;
		page.renderGaps();
		return sent[0].building;
	};
	// A finished graph built without them: opening the list has just asked for
	// the build that has, and this one knows nothing about what is missing.
	if (building({ external: [], options: { includeExternal: false }, meta: { phase: 'done' } }) !== true) {
		throw new Error('"nothing is missing" over a graph built without outside references');
	}
	if (building({ external: [], options: { includeExternal: true }, meta: { phase: 'done' } }) !== false) throw new Error('a finished build is still "building"');
	if (building({ external: [], options: { includeExternal: true }, meta: { phase: 'edges' } }) !== true) throw new Error('a build in flight is "done"');
	if (building(null) !== true) throw new Error('no payload yet is "done"');
});

check('a held item from before 1800 has a year', () => {
	const page = liftPage({ functions: ['year'] });
	const cases = { '1687-07-05': 1687, 1735: 1735, 'July 1905': 1905, '2013-07-31': 2013, '2101': 2101,
		'n.d.': null, '': null, '12345': null, '0999': null, 'vol. 12': null };
	for (const [date, want] of Object.entries(cases)) {
		const got = page.year({ date });
		if (got !== want) throw new Error(JSON.stringify(date) + ' -> ' + got);
	}
	if (page.year({}) !== null) throw new Error('no date');
});

check('a strategy keeps its row through the rebuild it is being rebuilt in', () => {
	const page = liftPage({ functions: ['listedVias'], consts: ['VIA_RANK'] });
	const edges = (...vias) => vias.map(v => ({ via: [v] }));
	const listed = ['pdf-links', 'text-doi', 'title-match'];
	// The first payload of a rebuild has no edges, and the second has only the
	// text strategies'. The rows used to be drawn from each alone.
	if (page.listedVias([], listed, true).join() !== listed.join()) throw new Error('emptied: ' + page.listedVias([], listed, true));
	if (page.listedVias(edges('title-match', 'text-doi'), listed, true).join() !== listed.join()) throw new Error('lost the PDF scan\'s row mid-build');
	// A strategy that turns up during the build joins in its place.
	if (page.listedVias(edges('locator-match'), listed, true).join() !== 'pdf-links,text-doi,locator-match,title-match') {
		throw new Error(page.listedVias(edges('locator-match'), listed, true).join());
	}
	// A build that finished without one takes its row off, and OpenAlex never has one.
	if (page.listedVias(edges('title-match', 'openalex'), listed, false).join() !== 'title-match') throw new Error('a finished build kept a row');
	if (page.listedVias([], [], true).length) throw new Error('rows out of nothing');
});

check('a payload leaves the completion list open, on the row it was on', () => {
	const row = () => ({ on: false, classList: { add() { row.last = this; } } });
	const mk = labels => labels.map(label => ({ kind: 'value', field: 'author', term: '"' + label + '"', label }));
	const rows = [row(), row(), row()];
	const marked = [];
	for (const r of rows) r.classList = { add: c => marked.push(rows.indexOf(r) + ':' + c) };
	let refreshed = 0;
	const page = liftPage({ functions: ['keepSuggest'], globals: {
		elSuggest: { hidden: false, children: rows },
		suggestBox: { input: {} },
		suggestions: mk(['Kucsko', 'Maurer']),
		suggestIndex: 1,
		refreshSuggest: null,
	} });
	// What a payload does to the list: new values, nothing highlighted.
	page.refreshSuggest = () => {
		refreshed++;
		page.suggestions = mk(['Acosta', 'Kucsko', 'Maurer']);
		page.suggestIndex = -1;
	};
	page.keepSuggest();
	if (refreshed !== 1) throw new Error('the list was not rebuilt from the new payload');
	// Maurer was highlighted, and is now the third row.
	if (page.suggestIndex !== 2 || marked.join() !== '2:active') throw new Error('highlight: ' + page.suggestIndex + ' ' + marked);
	// A row that is gone is not highlighted somewhere else.
	page.suggestions = mk(['Zu']);
	page.suggestIndex = 0;
	page.keepSuggest();
	if (page.suggestIndex !== -1) throw new Error('a row that left the list is still highlighted');
	// A list that is shut stays shut.
	page.elSuggest.hidden = true;
	page.keepSuggest();
	if (refreshed !== 2) throw new Error('a closed list was opened by a payload');
	// And zgSetData no longer closes it.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const body = js.slice(js.indexOf('window.zgSetData = function'), js.indexOf('function rekeyFocus('));
	if (/hideSuggest\(\)/.test(body) || !/render\(\);[^]*keepSuggest\(\);/.test(body)) throw new Error('zgSetData still closes the list');
});

check('typing on after Enter takes the Enter back', () => {
	const sent = [];
	const timers = [];
	const page = liftPage({ functions: ['askSearch'], consts: ['SEARCH_DEBOUNCE_MS'], globals: {
		searchTimer: null, searchSeq: 0, searchFound: new Set([1]), searchEnter: true,
		elSearch: { value: 'diam' },
		clearTimeout() {}, setTimeout: (fn) => { timers.push(fn); return timers.length; },
		emit: msg => sent.push(msg),
	} });
	// Enter was pressed on "dia" before its answer came; this is the next key.
	page.askSearch();
	if (page.searchEnter !== false) throw new Error('the Enter is still armed for an answer to different text');
	if (page.searchFound !== null) throw new Error('the old answer was kept');
	timers[0]();
	if (sent.length !== 1 || sent[0].text !== 'diam' || sent[0].seq !== page.searchSeq) throw new Error(JSON.stringify(sent));
});

check('a search row for an outside reference shows its title', () => {
	const page = liftPage({ functions: ['searchTitle'] });
	const ghost = { ghost: true, id: 'doi:10.1038/nature12373', name: '10.1038/nature12373', meta: { title: 'Nanometre-scale thermometry in a living cell' } };
	if (page.searchTitle(ghost) !== 'Nanometre-scale thermometry in a living cell') throw new Error(page.searchTitle(ghost));
	// Unnamed, it is still its identifier; a paper is its title, as it was.
	if (page.searchTitle({ ghost: true, id: 'doi:10.1/x', name: '10.1/x', meta: {} }) !== '10.1/x') throw new Error('an unnamed ghost');
	if (page.searchTitle({ ghost: false, id: 'ABCD1234', name: 'A held paper', meta: { title: 'not this' } }) !== 'A held paper') throw new Error('a held paper');
	if (page.searchTitle({ id: 'X' }) !== 'X') throw new Error('a node with nothing else');
});

check('a saved view that cannot be put back does not stop the tab saving', () => {
	let saves = 0;
	const errors = [];
	const page = liftAssigned('zgSetView', {
		viewKnown: false,
		applyView: () => {
			throw new Error('a group nobody can draw');
		},
		viewChanged: () => {
			saves++;
		},
	});
	page.window.console = { error: e => errors.push(e.message) };
	page.window.zgSetView(JSON.stringify({ v: 1, groups: [{}] }));
	// viewKnown is what viewChanged() waits for; left unset, nothing was ever
	// saved from the tab again.
	if (page.viewKnown !== true) throw new Error('the page never learned its view');
	if (saves !== 1) throw new Error('the view was not reported back');
	if (errors.join() !== 'a group nobody can draw') throw new Error('the failure was not logged: ' + errors);
});

check('"Cited by ≥" is a whole number from 1 up, in the box and in the saved view', () => {
	const box = { value: '2', max: '20' };
	const page = liftPage({ functions: ['minCitesAsked'], globals: { elMinCites: box } });
	const cases = { 0: 1, '-3': 1, '': 1, '-': 1, 1: 1, 2: 2, '2.6': 3, 20: 20, 999: 20, abc: 1 };
	for (const [typed, want] of Object.entries(cases)) {
		box.value = typed;
		if (page.minCitesAsked() !== want) throw new Error(JSON.stringify(typed) + ' -> ' + page.minCitesAsked());
	}
	// The graph, the saved view and the box on blur all read the one number.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	if (!js.includes('let minCites = minCitesAsked();') || !js.includes('minCites: minCitesAsked(),')) throw new Error('render() or the saved view reads the box raw');
	if (!/elMinCites\.addEventListener\('change'[^]*?elMinCites\.value = asked;/.test(js)) throw new Error('the box keeps what was typed');
});

check('a slider dragged across its range writes its last value once', () => {
	const writes = [];
	const timers = [];
	let saves = 0;
	const page = liftPage({ functions: ['remember', 'flushRemembered'], consts: ['REMEMBER_MS'], globals: {
		remembered: new Map(), rememberTimer: null,
		viewChanged: () => { saves++; },
		window: {
			setTimeout: (fn) => { timers.push(fn); return timers.length; },
			clearTimeout() {},
			localStorage: { setItem: (k, v) => writes.push(k + '=' + v) },
		},
	} });
	for (let step = 0; step <= 60; step++) page.remember('zg.linkPull', String(step / 60));
	page.remember('zg.hold', '0.2');
	// Sixty-one writes to storage, on the thread the drag is drawn on.
	if (writes.length) throw new Error(writes.length + ' writes during the drag');
	if (timers.length !== 1) throw new Error(timers.length + ' timers for one gesture');
	if (saves !== 62) throw new Error('the tab\'s own view was not told of every step: ' + saves);
	timers[0]();
	if (writes.join(' ') !== 'zg.linkPull=1 zg.hold=0.2') throw new Error('wrote: ' + writes.join(' '));
	// Nothing is left to write twice, and the next gesture starts a new wait.
	page.flushRemembered();
	if (writes.length !== 2) throw new Error('flushed twice');
	page.remember('zg.hold', '0.3');
	if (timers.length !== 2) throw new Error('a later gesture was not scheduled');
	// A tab closed inside the wait still writes.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	if (!js.includes("window.addEventListener('pagehide', flushRemembered);")) throw new Error('a closing tab loses its last setting');
	// A store that refuses is not an error.
	page.window.localStorage.setItem = () => {
		throw new Error('denied');
	};
	page.flushRemembered();
});

check('a node with the button down on it is not saved as a pin', () => {
	const input = () => ({ value: '1', checked: false });
	const pressed = { id: 'PRESSED1', x: 10, y: 20, fx: 10, fy: 20 };
	const pinned = { id: 'PINNED02', x: 30, y: 40, fx: 30, fy: 40 };
	const free = { id: 'FREE0003', x: 5, y: 6 };
	const globals = {
		nodeCache: new Map([pressed, pinned, free].map(n => [n.id, n])),
		pendingPins: new Map([['LATER004', { x: 7, y: 8 }]]),
		heldNode: null, frozen: new Set(), dragNode: null, pressNode: pressed, pressPinned: null,
		isCollapsed: () => false, elFrame: { classList: { contains: () => false } }, sideWidth: 300,
		isolateDepth: 1, colorEdges: true, edgeTips: true, disabledVia: new Set(), groups: [],
		panelBox: { filters: () => [] }, minCitesAsked: () => 2,
	};
	for (const name of ['elLayout', 'elLinkPull', 'elCenterPull', 'elGroupPull', 'elPinPull', 'elDragAlpha', 'elSettle', 'elHold', 'elPerf',
		'elAutobuild', 'elHideIsolated', 'elHideGhostNames', 'elSizeBy', 'elColorBy', 'elMinConf']) globals[name] = input();
	const page = liftPage({ functions: ['snapshotView', 'pinnedByUser', 'isPinned'], consts: ['VIEW_VERSION', 'SECTIONS'], globals });
	const ids = () => page.snapshotView().pins.map(p => p.id).join(' ');
	// force-graph fixes a node the moment the button goes down on it, and a
	// save that falls in that moment used to write it into the tab.
	if (ids() !== 'PINNED02 LATER004') throw new Error('pins: ' + ids());
	// Pressing a node that IS pinned moves the pin; it is still one.
	page.pressNode = pinned;
	page.pressPinned = pinned;
	if (ids() !== 'PRESSED1 PINNED02 LATER004') throw new Error('with the press on a pinned node: ' + ids());
});

check('a colour that already has an alpha can be faded', () => {
	const page = liftPage({ functions: ['fade', 'withAlpha'] });
	const cases = [
		['#336699', 0.5, 'rgba(51,102,153,0.5)'],
		['hsl(210, 50%, 40%)', 0.3, 'hsla(210, 50%, 40%, 0.3)'],
		// The window's own text colour, in more than one theme.
		['rgba(0, 0, 0, 0.8)', 0.5, 'rgba(0, 0, 0, 0.4)'],
		['rgb(255, 255, 255)', 0.25, 'rgba(255, 255, 255, 0.25)'],
		['rgb(10 20 30 / 50%)', 0.5, 'rgba(10, 20, 30, 0.25)'],
		['hsla(210, 50%, 40%, 0.5)', 0.5, 'hsla(210, 50%, 40%, 0.25)'],
	];
	for (const [color, a, want] of cases) {
		const got = page.fade(color, a);
		if (got !== want) throw new Error(color + ' at ' + a + ' -> ' + got);
		// What it used to make of an rgba(): one number too many, which a
		// canvas ignores, leaving whatever colour was set before.
		if ((got.match(/,/g) || []).length !== 3) throw new Error('not a colour: ' + got);
	}
	// What it cannot read comes back as it was, rather than as something else.
	if (page.fade('CanvasText', 0.5) !== 'CanvasText') throw new Error(page.fade('CanvasText', 0.5));
});

check('two pins inside each other\'s pad do not keep the layout awake', () => {
	const run = (nodes) => {
		const page = liftPage(Object.assign({ globals: { collideBusy: false, nodeRadius: n => n.r } }, COLLIDE_LIFT));
		const force = page.collide();
		force.initialize(nodes);
		force(1);
		return page.collideBusy;
	};
	const at = (x, fixed) => Object.assign({ r: 10, x, y: 0, vx: 0, vy: 0 }, fixed ? { fx: x, fy: 0 } : null);
	// Both fixed, overlapping: nothing the force does will ever part them, and
	// reporting work to do on every tick is what kept the engine running.
	if (run([at(0, true), at(5, true)]) !== false) throw new Error('two pins that cannot move are "busy"');
	// One of them free: there is work, and it is done.
	if (run([at(0, true), at(5, false)]) !== true) throw new Error('a free node on a pin is not being moved');
	if (run([at(0, false), at(5, false)]) !== true) throw new Error('two free nodes overlapping are not busy');
	// Apart, nothing is busy either way.
	if (run([at(0, true), at(100, true)]) !== false) throw new Error('two nodes apart are busy');
});

check('a click on another node closes the card of the outside reference before it', () => {
	const ghost = { id: 'doi:10.1/x' };
	const other = { id: 'HELD0001' };
	const picks = [];
	const page = liftPage({ functions: ['nodeClicked', 'hideAction'], globals: {
		spentPress: () => false, spentDouble: () => false, endHint() {},
		paneEngaged: false, actionNode: ghost, elAction: { hidden: false },
		togglePick: id => picks.push('toggle ' + id), pickOnly: id => picks.push('only ' + id),
	} });
	// A click on the ghost the card is about leaves the card alone.
	page.nodeClicked(ghost, {});
	if (page.elAction.hidden || page.actionNode !== ghost) throw new Error('its own node closed the card');
	// A click on anything else: the ring moves, and the card went on describing
	// the ghost -- and offering to add it -- beside it.
	page.nodeClicked(other, { ctrlKey: true });
	if (!page.elAction.hidden || page.actionNode !== null) throw new Error('the card is still up');
	if (picks.join(', ') !== 'only doi:10.1/x, toggle HELD0001') throw new Error('picks: ' + picks.join(', '));
});

check('the page asks for the gap list\'s rows again when the list comes back into view', () => {
	let rendered = 0;
	let synced = 0;
	const page = liftAssigned('zgGapsShowing', {
		gapsOpen: true,
		syncGapsButton: () => { synced++; },
		renderGaps: () => { rendered++; },
	});
	// The panel is put away: chrome says the list is no longer showing.
	page.window.zgGapsShowing(JSON.stringify({ showing: false }));
	if (page.gapsOpen !== false || rendered) throw new Error('hidden: ' + page.gapsOpen + ' ' + rendered);
	// And brought back, by a way that is not the page's own openGaps().
	page.window.zgGapsShowing(JSON.stringify({ showing: true }));
	if (page.gapsOpen !== true || rendered !== 1) throw new Error('rows were not asked for on the way back: ' + rendered);
	// Told again what it already knows, it does not draw again.
	page.window.zgGapsShowing(JSON.stringify({ showing: true }));
	if (rendered !== 1 || synced !== 3) throw new Error(rendered + ' renders, ' + synced + ' syncs');
});

// --- OpenAlex's daily allowance ----------------------------------------------

/** A response OpenAlex refuses with: a status, a body (or none that parses),
 *  and the headers it reports its allowance in. */
function refusal(status, body, headers = {}) {
	return {
		ok: false,
		status,
		statusText: { 401: 'Unauthorized', 403: 'Forbidden', 429: 'Too Many Requests' }[status] || '',
		headers: { get: name => (name in headers ? headers[name] : null) },
		json: async () => {
			if (body === undefined) throw new Error('not JSON');
			return body;
		},
	};
}

const DAILY = () => refusal(429, { error: 'Rate limit exceeded', reason: 'daily_budget' },
	{ 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '6814' });

/**
 * OpenAlex answers 429 both for a request sent too fast and for a day's
 * allowance that is spent, and the plugin read them as one: "OpenAlex 429 Too
 * Many Requests", tried a second time, on the status line. The second is over
 * at midnight UTC and not before -- unless the request went without a key, in
 * which case a free key ends it now. So it is told apart, by the body's
 * `reason` and failing that by the allowance the headers report, and so is a
 * key OpenAlex will not take.
 */
check('a spent OpenAlex allowance is told apart from a request sent too fast', async () => {
	const cg = require_('./citation-graph/index.js');
	const keys = Array.from({ length: 6 }, (_, i) => 'doi:10.4321/q' + i);
	// Three requests of two DOIs. The first is answered and the rest refused.
	const lookup = async (refuse, apiKey) => {
		const calls = [];
		const fetchImpl = async (url, init) => {
			calls.push(init);
			if (calls.length > 1) return refuse();
			const ids = new URL(url).searchParams.get('filter').slice('doi:'.length).split('|');
			return fakeOpenAlex(ids.map((d, i) => ({ id: 'https://openalex.org/W9' + i, doi: 'https://doi.org/' + d,
				display_name: 'Title of ' + d, publication_year: 2011, authorships: [], cited_by_count: 4 })))(url);
		};
		const r = await cg.enrich(keys, { enable: ['openalex'], providers: { openalex: { fetchImpl, batchSize: 2, apiKey } } });
		if (r.meta.errors.length !== 1) throw new Error('errors: ' + JSON.stringify(r.meta.errors));
		return { asked: calls.length, error: r.meta.errors[0], resolved: r.meta.resolved };
	};

	// The day's allowance, with no key: named, and not asked a second time.
	const spent = await lookup(DAILY);
	if (spent.error.code !== 'quota') throw new Error('not recognised: ' + JSON.stringify(spent.error));
	if (spent.error.detail.keyless !== true || spent.error.detail.resetSeconds !== 6814) throw new Error(JSON.stringify(spent.error.detail));
	if (spent.error.message !== 'OpenAlex 429 Too Many Requests') throw new Error('the message changed: ' + spent.error.message);
	if (spent.asked !== 2) throw new Error(spent.asked + ' requests against an allowance that is spent');
	if (spent.resolved !== 2) throw new Error('the batch that was answered was lost: ' + spent.resolved);
	// With a key it is the key's allowance, which a key cannot fix.
	const keyed = await lookup(DAILY, 'KEY');
	if (keyed.error.code !== 'quota' || keyed.error.detail.keyless !== false) throw new Error(JSON.stringify(keyed.error));

	// Too fast is a plain failure, as it always was: two in a row end the run.
	const fast = await lookup(() => refusal(429, { error: 'Rate limit exceeded', reason: 'requests_per_second', retryAfter: 0.01 },
		{ 'X-RateLimit-Remaining': '0', 'Retry-After': '1' }));
	if (fast.error.code || fast.error.detail) throw new Error('a request sent too fast read as a spent allowance: ' + JSON.stringify(fast.error));
	if (fast.asked !== 3) throw new Error(fast.asked + ' requests');

	// A body that says nothing is judged by the allowance in the headers...
	const silent = await lookup(() => refusal(429, undefined, { 'X-RateLimit-Remaining': '0' }));
	if (silent.error.code !== 'quota' || silent.error.detail.resetSeconds !== null) throw new Error(JSON.stringify(silent.error));
	const some = await lookup(() => refusal(429, {}, { 'X-RateLimit-Remaining': '412' }));
	if (some.error.code) throw new Error('an allowance with 412 left read as spent');
	// ...and a 429 with neither is the plain error, whatever sent it.
	const bare = await lookup(async () => ({ ok: false, status: 429, statusText: 'Too Many Requests', json: async () => ({}) }));
	if (bare.error.code || bare.asked !== 3) throw new Error(JSON.stringify(bare));

	// A key OpenAlex does not know fails every request the same way.
	const unknown = await lookup(() => refusal(401, { error: 'Invalid or missing API key', message: 'API key not found.' }), 'WRONG');
	if (unknown.error.code !== 'key' || unknown.asked !== 2) throw new Error(JSON.stringify(unknown));
	const waiting = await lookup(() => refusal(403, { error: 'Forbidden', reason: 'key_not_activated' }), 'NEW');
	if (waiting.error.code !== 'key') throw new Error(JSON.stringify(waiting.error));
	// Without one there is no key to have got wrong, and a 403 can be anything.
	const anonymous = await lookup(() => refusal(401, { error: 'Invalid or missing API key' }));
	if (anonymous.error.code) throw new Error('a 401 with no key sent blamed the key');
	const blocked = await lookup(() => refusal(403, { error: 'Forbidden' }), 'KEY');
	if (blocked.error.code) throw new Error('a 403 that does not mention the key blamed it');
});

check('the OpenAlex references strategy says the same of a spent allowance, and keeps its edges', async () => {
	const cg = require_('./citation-graph/index.js');
	const items = ['a', 'b', 'c', 'd', 'e', 'f'].map(x => ({ key: x.toUpperCase().repeat(8), itemType: 'journalArticle',
		title: 'Paper ' + x, doi: '10.2000/' + x }));
	const adapter = {
		listItems: async () => items,
		getAttachments: async () => [],
		getAttachmentText: async () => null,
		getPdfLinkUris: async () => [],
	};
	let requests = 0;
	const fetchImpl = async (url) => {
		if (++requests > 1) return DAILY();
		return fakeOpenAlex([
			{ id: 'https://openalex.org/W1', doi: 'https://doi.org/10.2000/a', referenced_works: ['https://openalex.org/W2'] },
			{ id: 'https://openalex.org/W2', doi: 'https://doi.org/10.2000/b', referenced_works: [] },
		])(url);
	};
	const r = await cg.build(adapter, { enable: ['openalex'], providers: { openalex: { fetchImpl, batchSize: 2 } } });
	const err = r.meta.errors[0];
	if (r.meta.errors.length !== 1 || err.provider !== 'openalex' || err.code !== 'quota' || err.detail.keyless !== true) {
		throw new Error('errors: ' + JSON.stringify(r.meta.errors));
	}
	// Three batches, and the third is not sent after the second was refused.
	if (requests !== 2) throw new Error(requests + ' requests');
	if (!r.edges.some(e => e.from === 'AAAAAAAA' && e.to === 'BBBBBBBB')) throw new Error('lost the answered edge');
	// A failure that names no kind is reported as it always was.
	const plain = await cg.build(adapter, { enable: ['openalex'],
		providers: { openalex: { fetchImpl: () => { throw new Error('offline'); }, batchSize: 2 } } });
	if (JSON.stringify(plain.meta.errors) !== '[{"provider":"openalex","message":"offline"}]') throw new Error(JSON.stringify(plain.meta.errors));
});

/**
 * What a pass that ran out says when it ends: a card on the page when a key
 * would end the wait, a line when only time or a corrected key will.
 */
check('a spent allowance with no key is a card, and with one a line that says how long', async () => {
	await l10nReady;
	const { endLine, failureLine, cleanKey } = require_('./lib/graphTab.js');
	const tab = () => {
		const cards = [];
		return { cards, entry: { quota: null, browser: { contentWindow: { wrappedJSObject: {
			zgSetQuota: json => cards.push(JSON.parse(json)),
		} } } } };
	};
	const spent = (keyless, resetSeconds = 7200) => ({ provider: 'openalex', message: 'OpenAlex 429 Too Many Requests',
		code: 'quota', detail: { keyless, resetSeconds } });
	const other = { provider: 'text-doi', message: 'getAttachmentText(X1): disk says no' };

	// The lookup ran out and nothing else went wrong: the card, and no line.
	let t = tab();
	if (endLine(t.entry, [], [spent(true)]) !== '') throw new Error('the card and a line both said it');
	if (JSON.stringify(t.cards) !== '[{"hours":2}]' || t.entry.quota.pass !== 'lookup') throw new Error(JSON.stringify([t.cards, t.entry.quota]));
	// The references ran out, which a lookup cannot put back: the build is what
	// a key continues. And the line is left to what else failed.
	t = tab();
	const line = endLine(t.entry, [other, spent(true, 600)], [spent(true, 600)]);
	if (line !== 'One step failed: text-doi: getAttachmentText(X1): disk says no') throw new Error(line);
	if (JSON.stringify(t.cards) !== '[{"hours":1}]' || t.entry.quota.pass !== 'build') throw new Error(JSON.stringify([t.cards, t.entry.quota]));
	// A response that did not say when: the clock does, and it is within a day.
	t = tab();
	endLine(t.entry, [], [spent(true, null)]);
	if (!(t.cards[0].hours >= 1 && t.cards[0].hours <= 24)) throw new Error('hours: ' + JSON.stringify(t.cards));

	// With a key there is nothing to offer but the time.
	t = tab();
	const keyed = endLine(t.entry, [], [spent(false)]);
	if (keyed !== 'Your OpenAlex key\'s allowance for today is used up. OpenAlex answers again in about 2 hours.') throw new Error(keyed);
	if (endLine(t.entry, [spent(false, 1800)], []) !== 'Your OpenAlex key\'s allowance for today is used up. OpenAlex answers again in about an hour.') {
		throw new Error('the singular: ' + endLine(t.entry, [spent(false, 1800)], []));
	}
	// And a key OpenAlex will not take is the thing to look at, before anything.
	const refused = endLine(t.entry, [other], [{ provider: 'openalex', message: 'OpenAlex 401 Unauthorized', code: 'key' }]);
	if (refused !== 'OpenAlex did not accept the API key. Check it in Zotero\'s settings, under Citation Graph.') throw new Error(refused);
	if (t.cards.length || t.entry.quota) throw new Error('a card for something a key does not fix: ' + JSON.stringify(t.cards));

	// Anything else is the line it always was.
	if (endLine(t.entry, [other], null) !== failureLine([other]) || endLine(t.entry, [], []) !== '') throw new Error('a plain failure');

	// A pasted key, as it can be sent in a header.
	if (cleanKey('  ab c\r\n') !== 'abc' || cleanKey(7) !== '' || cleanKey('   ') !== '') throw new Error('cleanKey');
	if (cleanKey('k'.repeat(200)).length !== 200 || cleanKey('k'.repeat(201)) !== '') throw new Error('cleanKey: length');
});

checkAlone('a lookup that runs out of allowance asks for a key, and goes on with the one it is given', async () => {
	await l10nReady;
	const graphTab = require_('./lib/graphTab.js');
	const papers = backlogPapers();
	stubLibrary({ 1: papers[0], 2: papers[1] });
	stubCollections();
	Zotero.Libraries = { get: () => ({ editable: true }) };
	// Prefs that keep what they are given and tell their observers, as core's do.
	const KEY = 'zoteroCitationGraph.openalex.apiKey';
	const prefs = {};
	const observers = [];
	Zotero.Prefs = {
		get: name => (name in prefs ? prefs[name] : null),
		set(name, value) {
			prefs[name] = value;
			for (const o of observers.filter(o => o.name === name)) o.fn(value);
		},
		registerObserver(name, fn) {
			const o = { name, fn };
			observers.push(o);
			return o;
		},
		unregisterObserver(o) {
			observers.splice(observers.indexOf(o), 1);
		},
	};
	// OpenAlex, with nothing left for a caller without a key.
	const asked = [];
	const realFetch = harnessFetch;
	harnessFetch = async (url, init) => {
		const auth = (init && init.headers && init.headers.Authorization) || null;
		asked.push(auth);
		if (!auth) return DAILY();
		return fakeOpenAlex([{ id: 'https://openalex.org/W77', doi: 'https://doi.org/10.5555/another',
			display_name: 'Another paper entirely', publication_year: 2020, authorships: [], cited_by_count: 5 }])(url);
	};
	let unwatch = () => {};
	try {
		const tab = await fakeLiveTab({ collection: liveCollection(papers) });
		unwatch = graphTab.watchChrome(tab.win);
		await tab.built();
		await until('the first build letting go', () => tab.sent('zgSetProgress').pop() === null);
		const after = from => fn => tab.calls.slice(from).filter(c => c.fn === fn).map(c => c.value);
		const lookup = async (start) => {
			const from = tab.calls.length;
			start();
			const done = await tab.built(from);
			await until('the lookup letting go', () => after(from)('zgSetProgress').pop() === null);
			return { from, done, said: after(from) };
		};
		const count = done => done.items.find(i => i.key === 'BBBBBBBB').citedByGlobal;

		// No key: the card, with the hours on it, and no "429" on the line.
		let pass = await lookup(() => tab.emit({ type: 'lookup', fresh: false }));
		let card = pass.said('zgSetQuota').pop();
		if (!card || !(card.hours >= 1 && card.hours <= 24)) throw new Error('no card: ' + JSON.stringify(pass.said('zgSetQuota')));
		if (pass.said('zgSetStatus').pop() !== '') throw new Error('the line: ' + JSON.stringify(pass.said('zgSetStatus').pop()));
		if (asked.join() !== '') throw new Error('asked ' + asked.length + ' times against a spent allowance');
		if (count(pass.done) != null) throw new Error('a count out of a refusal');

		// A key pasted into the card: kept, cleaned, and the lookup -- not the
		// build -- run again with it.
		asked.length = 0;
		pass = await lookup(() => tab.emit({ type: 'openalex-key', key: '  pasted-key\n' }));
		if (prefs[KEY] !== 'pasted-key') throw new Error('the key was not kept: ' + JSON.stringify(prefs));
		if (pass.said('zgSetQuota')[0] !== null) throw new Error('the card stayed up: ' + JSON.stringify(pass.said('zgSetQuota')));
		if (asked.join() !== 'Bearer pasted-key') throw new Error('asked as: ' + asked.join());
		if (count(pass.done) !== 5) throw new Error('the lookup did not go on: ' + JSON.stringify(pass.done.items));
		if (pass.said('zgSetStatus').some(l => /Loading collection|Reading indexed text|Scanning PDFs/.test(l))) {
			throw new Error('the graph was derived again: ' + JSON.stringify(pass.said('zgSetStatus')));
		}
		if (pass.said('zgSetQuota').length !== 1) throw new Error('one key started ' + pass.said('zgSetQuota').length + ' passes');

		// The card again, and this time the key is typed into the Settings pane.
		delete prefs[KEY];
		pass = await lookup(() => tab.emit({ type: 'lookup', fresh: true }));
		if (!pass.said('zgSetQuota').pop()) throw new Error('no card the second time');
		asked.length = 0;
		pass = await lookup(() => Zotero.Prefs.set(KEY, 'settings-key'));
		if (asked.join() !== 'Bearer settings-key' || count(pass.done) !== 5) throw new Error('a key from Settings did not continue: ' + asked.join());

		// "Not now" is an answer: a key that turns up later starts nothing here.
		delete prefs[KEY];
		pass = await lookup(() => tab.emit({ type: 'lookup', fresh: true }));
		if (!pass.said('zgSetQuota').pop()) throw new Error('no card the third time');
		tab.emit({ type: 'openalex-quota-dismiss' });
		const from = tab.calls.length;
		asked.length = 0;
		Zotero.Prefs.set(KEY, 'later-key');
		await new Promise(r => setTimeout(r, 30));
		if (asked.length || after(from)('zgSetData').length) throw new Error('a declined card started a pass');
	}
	finally {
		harnessFetch = realFetch;
		unwatch();
	}
});

check('the key card says how long the wait is, takes a key, and can be declined', () => {
	const card = (code) => {
		const emitted = [];
		const page = liftPage({ functions: ['showQuota', 'submitQuotaKey', 'dismissQuota'], globals: {
			elQuota: { hidden: true },
			elQuotaBody: { textContent: '' },
			elQuotaKey: { value: 'left over' },
			elQuotaContinue: { disabled: false },
			emit: m => emitted.push(JSON.stringify(m)),
			t: pageStrings(code || 'en-US'),
		} });
		page.emitted = emitted;
		return page;
	};
	const page = card();
	page.showQuota({ hours: 2 });
	if (page.elQuota.hidden) throw new Error('the card did not come up');
	if (!/^Requests without a key .* A free key has its own, .* in about 2 hours\.$/.test(page.elQuotaBody.textContent)) {
		throw new Error(page.elQuotaBody.textContent);
	}
	// Nothing to continue with until there is a key.
	if (page.elQuotaKey.value !== '' || !page.elQuotaContinue.disabled) throw new Error('the field was not empty, or Continue was live');
	page.submitQuotaKey();
	page.elQuotaKey.value = '   ';
	page.submitQuotaKey();
	if (page.emitted.length) throw new Error('an empty field was sent: ' + page.emitted.join());
	// A key: sent once, trimmed, and the button waits for chrome's answer.
	page.elQuotaKey.value = '  abc123 ';
	page.elQuotaContinue.disabled = false;
	page.submitQuotaKey();
	if (page.emitted.join() !== '{"type":"openalex-key","key":"abc123"}') throw new Error(page.emitted.join());
	if (!page.elQuotaContinue.disabled || page.elQuota.hidden) throw new Error('the card did not wait');
	// Chrome's answer is the null that takes it down, and the key with it.
	page.showQuota(null);
	if (!page.elQuota.hidden || page.elQuotaKey.value !== '') throw new Error('the card, or the key, was left');

	// One hour is said as one, and no hours at all is still an hour.
	page.showQuota({ hours: 1 });
	if (!/in about an hour\.$/.test(page.elQuotaBody.textContent)) throw new Error(page.elQuotaBody.textContent);
	page.showQuota({});
	if (!/in about an hour\.$/.test(page.elQuotaBody.textContent)) throw new Error('no hours: ' + page.elQuotaBody.textContent);
	// Declined: put away, and chrome told.
	page.elQuotaKey.value = 'half a key';
	page.dismissQuota();
	if (!page.elQuota.hidden || page.elQuotaKey.value !== '') throw new Error('"Not now" left the card');
	if (page.emitted.pop() !== '{"type":"openalex-quota-dismiss"}') throw new Error('chrome was not told');

	const de = card('de-DE');
	de.showQuota({ hours: 1 });
	if (!/in etwa einer Stunde wieder\.$/.test(de.elQuotaBody.textContent)) throw new Error(de.elQuotaBody.textContent);
	de.showQuota({ hours: 5 });
	if (!/in etwa 5 Stunden wieder\.$/.test(de.elQuotaBody.textContent)) throw new Error(de.elQuotaBody.textContent);

	// The card is in the page, wired to what chrome sends, and its link is the
	// address the Settings pane names.
	const js = fs.readFileSync(path.join(addonDir, 'content/graph.js'), 'utf8');
	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	if (!/window\.zgSetQuota = function \(json\) \{[^}]*JSON\.parse\(json\)[\s\S]{0,80}?showQuota\(q\);\s*\};/.test(js)) {
		throw new Error('window.zgSetQuota no longer parses what chrome sends and draws it');
	}
	if (!js.includes('const QUOTA_KEY_URL = \'https://openalex.org/settings/api\';')
			|| !/emit\(\{ type: 'open-url', url: QUOTA_KEY_URL \}\)/.test(js)) {
		throw new Error('the link to the key is not the one the card opens');
	}
	if (!readLocale('en-US').includes('openalex.org/settings/api in your browser')) throw new Error('the hint names another address');
	for (const id of ['quota', 'quota-title', 'quota-body', 'quota-get', 'quota-key', 'quota-continue', 'quota-dismiss']) {
		if (!html.includes('id="' + id + '"')) throw new Error('no #' + id + ' in graph.html');
	}
	if (!/<div id="quota"[^>]*hidden="hidden"/.test(html)) throw new Error('the card is on screen before anything asked for it');
	if (!/<button id="quota-continue"[^>]*disabled="disabled"/.test(html)) throw new Error('Continue is live with no key');
});

/**
 * The what's-new card after an update (lib/whatsNew.js): nothing on a new
 * install, every noted version since the stored one after an update, and
 * nothing again once dismissed.
 */
check('the what\'s-new card shows after an update, not on a new install, and only until dismissed', () => {
	// Gecko's comparator, for the plain MAJOR.MINOR.PATCH versions check-version allows.
	Services.vc = { compare: (a, b) => {
		const x = a.split('.').map(Number), y = b.split('.').map(Number);
		for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
		return 0;
	} };
	const prefs = new Map();
	Zotero.Prefs = { get: k => prefs.get(k) ?? '', set: (k, v) => prefs.set(k, v) };
	const whatsNew = require_('./lib/whatsNew.js');
	const KEY = 'zoteroCitationGraph.lastSeenVersion';
	const manifest = JSON.parse(fs.readFileSync(path.join(addonDir, 'manifest.json'), 'utf8'));

	for (const n of whatsNew.NOTES) {
		if (!/^\d+\.\d+\.\d+$/.test(n.version)) throw new Error('note version ' + n.version);
		if (Services.vc.compare(n.version, manifest.version) > 0) throw new Error(n.version + ' is ahead of the manifest');
		// Every locale, and all of them empty or none: empty is "no card", a
		// decision about the release, not a translation still to come.
		const empty = require_('./lib/l10n.js').LOCALES.map(code => {
			if (!Array.isArray(n[code])) throw new Error(n.version + ' has no ' + code + ' list');
			return n[code].length === 0;
		});
		if (new Set(empty).size > 1) throw new Error(n.version + ' is empty in some locales only');
	}

	// A made-up pair: an older version with notes, and a newer one on purpose without.
	whatsNew.NOTES.push({ version: '0.0.2', 'en-US': [], 'de-DE': [] },
		{ version: '0.0.1', 'en-US': ['One.'], 'de-DE': ['Eins.'] });
	try {
		whatsNew.start('0.0.2');
		if (prefs.get(KEY) !== '0.0.2') throw new Error('a new install was not seeded');
		if (whatsNew.pending('en-US') !== null) throw new Error('a new install was shown the card');

		prefs.set(KEY, '0.0.0');
		const news = whatsNew.pending('de-DE');
		if (!news || news.version !== '0.0.2') throw new Error('no card after an update: ' + JSON.stringify(news));
		if (news.versions.map(v => v.version).join() !== '0.0.1') throw new Error('an empty entry made the card: ' + JSON.stringify(news));
		if (news.url !== 'https://github.com/Jajaho/zotero-citation-graph/releases/tag/v0.0.1') throw new Error(news.url);
		if (news.versions[0].items[0] !== 'Eins.') throw new Error('not in German: ' + news.versions[0].items[0]);
		if (whatsNew.pending('fr-FR').versions[0].items[0] !== 'One.') throw new Error('a locale without notes did not fall back to en-US');

		prefs.set(KEY, '0.0.1');
		if (whatsNew.pending('en-US') !== null) throw new Error('an empty entry alone made the card');

		prefs.set(KEY, '0.0.0');
		whatsNew.markSeen();
		if (whatsNew.pending('en-US') !== null) throw new Error('the card outlived its dismissal');
	}
	finally {
		whatsNew.NOTES.splice(-2);
	}

	const html = fs.readFileSync(path.join(addonDir, 'content/graph.html'), 'utf8');
	if (!/<div id="news"[^>]*hidden="hidden"/.test(html)) throw new Error('the card is on screen before anything asked for it');
});

/**
 * The notice over a gap list with bare DOIs in it (#38): what it says it is
 * for, its two buttons, and the ways it is not there.
 */
check('a gap list with untitled works says so, and offers the lookup until told not to', async () => {
	await l10nReady;
	const gapsPane = require_('./lib/gapsPane.js');
	const { win, element } = fakeWindow();
	const entry = fakeEntry(win, element, 'tab-26');
	const prefs = {};
	Zotero.Prefs = { get: k => (k in prefs ? prefs[k] : 400), set: (k, v) => { prefs[k] = v; } };
	const KEY = 'zoteroCitationGraph.gapsNoticeDismissed';
	const sent = [];
	const draw = (lookup, title) => gapsPane.rows(entry, {
		rows: [{ key: 'doi:a', ns: 'doi', id: '10.1/a', citedBy: 3, title: 'Named' },
			{ key: 'doi:b', ns: 'doi', id: '10.1/b', citedBy: 2, title: title || null }],
		total: 2, lookup,
	}, msg => sent.push(msg));

	gapsPane.open(entry, () => {});
	const box = entry.itemPane.gaps.box;
	const { box: notice, never } = entry.itemPane.gaps.notice;
	if (!notice.hidden) throw new Error('a notice before there were rows to say it of');
	draw(false);
	if (notice.hidden) throw new Error('no notice over a bare DOI');
	// Under the heading, above everything else.
	if (box.children[1] !== notice) throw new Error('the notice is not under the heading');

	// The panel's button, in the panel's words.
	const query = box.querySelector('.zg-gaps-notice-query');
	if (query.textContent !== 'Query metadata') throw new Error('the button reads ' + query.textContent);
	query.fire('click', {});
	if (JSON.stringify(sent) !== '[{"type":"query-metadata"}]') throw new Error(JSON.stringify(sent));
	if (KEY in prefs) throw new Error('remembered without being asked to');

	// Looked up, or nothing bare in it: nothing to say.
	draw(true);
	if (!notice.hidden) throw new Error('the notice outlived the lookup');
	draw(false, 'Named too');
	if (!notice.hidden) throw new Error('a notice over a list of titles');

	// Dismissed: gone through every later payload, back at the next opening,
	// over the very same rows.
	draw(false);
	const dismiss = box.querySelector('.zg-gaps-notice-dismiss');
	dismiss.fire('click', {});
	draw(false);
	if (!notice.hidden) throw new Error('dismissed, and drawn again');
	gapsPane.close(entry);
	gapsPane.open(entry, () => {});
	draw(false);
	if (notice.hidden) throw new Error('one dismissal was taken for all of them');

	// With the box ticked: for good.
	never.checked = true;
	dismiss.fire('click', {});
	if (prefs[KEY] !== true) throw new Error('not remembered');
	gapsPane.close(entry);
	gapsPane.open(entry, () => {});
	draw(false);
	if (!notice.hidden) throw new Error('shown again');
});

check('the query button asks about new works, and the arrows beside it about all of them again', () => {
	const sent = [];
	const button = () => ({
		title: '', at: {},
		setAttribute(k, v) { this.at[k] = v; },
		getAttribute(k) { return this.at[k]; },
		live() { return this.at['aria-disabled'] === 'false'; },
	});
	const words = button();
	const arrows = button();
	const page = liftPage({ functions: ['queryMetadata', 'queried', 'answered', 'syncQueryButton', 'queryEnded', 'queryPressed'], globals: {
		raw: { options: { enrich: false }, items: [{}], external: [] }, enrich: false, querying: false, countsDue: false,
		syncPending: () => {}, elEnrich: words, elEnrichAgain: arrows,
		ZGL10n: { loaded: () => true }, t: pageStrings('en-US'),
		statusLine: () => {}, emit: msg => sent.push(msg),
	} });
	page.syncEnabled = page.syncQueryButton;
	const expect = (when, w, a) => {
		page.syncQueryButton();
		if (words.live() !== w || arrows.live() !== a) throw new Error(when + ': ' + words.live() + ', ' + arrows.live());
	};
	expect('never queried', true, false);
	if (!/first query/.test(arrows.title)) throw new Error('nothing says why: ' + arrows.title);
	page.queryPressed(arrows, true);
	if (sent.length) throw new Error('the greyed arrows asked');
	page.queryPressed(words, false);
	if (JSON.stringify(sent.pop()) !== '{"type":"lookup","fresh":false}' || !page.enrich) throw new Error('the first query');
	expect('running', false, false);
	page.queryPressed(words, false);
	if (sent.length) throw new Error('asked twice');
	// Failed or stopped before anything was answered: still the first query.
	page.queryEnded();
	page.raw = { options: { enrich: true }, unasked: true, items: [{}], external: [{ citedByGlobal: null }] };
	expect('no answer', true, false);
	page.raw = { options: { enrich: true }, items: [{ citedByGlobal: 3 }], external: [] };
	expect('queried', false, true);
	page.queryPressed(arrows, true);
	if (JSON.stringify(sent.pop()) !== '{"type":"lookup","fresh":true}') throw new Error('asking again');
	// Rebuilt with a work nobody has asked about: either question can be asked.
	page.queryEnded();
	page.raw = { options: { enrich: true }, unasked: true, items: [{ citedByGlobal: 3 }, {}], external: [] };
	expect('a new work', true, true);
});

check('sizing by global citations waits for Rebuild with Autobuild off, and the query button does not', () => {
	const sent = [];
	let lit = null;
	const page = liftPage({
		functions: ['requestCounts', 'queryMetadata', 'queried', 'syncPending', 'scopeOptions', 'rebuildNow', 'syncEnabled', 'builtWith'],
		globals: {
			raw: { options: { recursive: false, includeExternal: false, openalexRefs: false, refStrings: false, enrich: false } },
			enrich: false, countsDue: false, pending: false,
			elAutobuild: { checked: false }, elSizeBy: { value: 'global' },
			elRecursive: { checked: false }, elIncludeExternal: { checked: false },
			elOpenAlexRefs: { checked: false }, elRefStrings: { checked: false },
			elMinCites: {}, elHideGhostNames: {}, el: () => ({ classList: { toggle: () => {} } }),
			elRebuild: { title: '', classList: { toggle: (c, on) => { lit = on; } } },
			ZGL10n: { loaded: () => true }, t: id => id, statusLine: () => {},
			syncQueryButton: () => {}, emit: msg => sent.push(msg),
		},
	});
	page.requestCounts();
	if (sent.length || !lit) throw new Error('waiting: ' + JSON.stringify([sent, lit]));
	// A payload on the way does not take the choice back.
	page.syncEnabled();
	if (page.elSizeBy.value !== 'global') throw new Error('the choice was lost while it waited');
	// Another size, and nothing waits any more.
	page.elSizeBy.value = 'here';
	page.requestCounts();
	if (sent.length || lit) throw new Error('taken back: ' + JSON.stringify([sent, lit]));

	page.elSizeBy.value = 'global';
	page.requestCounts();
	page.rebuildNow();
	if (sent.length !== 1 || sent[0].type !== 'rebuild' || sent[0].lookup !== true) throw new Error('rebuilt: ' + JSON.stringify(sent));
	if (page.elSizeBy.value !== 'global') throw new Error('the choice was lost to the build it asked for');
	// Once: the next build asks nothing.
	page.rebuildNow();
	if (sent.pop().lookup !== false) throw new Error('a second build queried again');

	// The button acts at once, and answers what the menu was waiting for.
	sent.length = 0;
	page.enrich = false;
	page.requestCounts();
	page.queryMetadata(false);
	if (JSON.stringify(sent) !== '[{"type":"lookup","fresh":false}]' || lit) throw new Error('the button: ' + JSON.stringify([sent, lit]));

	// With Autobuild on, so does the menu.
	sent.length = 0;
	page.elAutobuild.checked = true;
	page.enrich = false;
	page.requestCounts();
	if (JSON.stringify(sent) !== '[{"type":"lookup","fresh":false}]') throw new Error('Autobuild on: ' + JSON.stringify(sent));
	// Counts already there: nothing to fetch.
	sent.length = 0;
	page.raw.options.enrich = true;
	page.requestCounts();
	if (sent.length) throw new Error('asked for counts it has: ' + JSON.stringify(sent));
});

checkAlone('a rebuild puts back the names it has and asks OpenAlex nothing', async () => {
	await l10nReady;
	const paper = (key, id, doi) => fakeZoteroItem({
		key, id, getAttachments: () => [], getCollections: () => [7],
		getField: name => ({ title: 'Paper ' + key, DOI: doi }[name] || ''),
	});
	const papers = [paper('AAAAAAAA', 1, '10.5555/one')];
	const later = paper('BBBBBBBB', 2, '10.5555/two');
	stubLibrary({ 1: papers[0], 2: later });
	stubCollections();
	Zotero.Libraries = { get: () => ({ editable: true }) };
	// A disk that keeps what is written to it.
	const disk = {};
	const { readJSON, writeJSON } = harnessIO;
	harnessIO.readJSON = async (p) => {
		if (!(p in disk)) throw new Error('no cache');
		return JSON.parse(disk[p]);
	};
	harnessIO.writeJSON = async (p, data) => {
		disk[p] = JSON.stringify(data);
	};
	let asked = [];
	let down = false;
	const realFetch = harnessFetch;
	harnessFetch = async (url) => {
		asked.push(decodeURIComponent(url));
		if (down) throw new Error('offline');
		return fakeOpenAlex([['1', 'one', 5], ['2', 'two', 6]].map(([n, doi, count]) => ({
			id: 'https://openalex.org/W' + n, doi: 'https://doi.org/10.5555/' + doi, display_name: 'Work ' + doi,
			publication_year: 2020, authorships: [], cited_by_count: count })))(url);
	};
	try {
		const tab = await fakeLiveTab({ collection: liveCollection(papers) });
		await tab.built();
		await until('the first build letting go', () => tab.sent('zgSetProgress').pop() === null);
		const pass = async (...msgs) => {
			const from = tab.calls.length;
			asked = [];
			for (const msg of msgs) tab.emit(msg);
			await tab.built(from);
			await until('the pass letting go', () => tab.calls.slice(from).filter(c => c.fn === 'zgSetProgress').map(c => c.value).pop() === null);
			const calls = tab.calls.slice(from);
			const done = calls.filter(c => c.fn === 'zgSetData').pop().value;
			return JSON.stringify([asked.length, done.unasked, done.items.map(i => (i.citedByGlobal == null ? null : i.citedByGlobal))]);
		};
		const rebuild = { type: 'rebuild', options: {}, lookup: false };
		const expect = (what, got, want) => {
			if (got !== want) throw new Error(what + ': ' + got + ', not ' + want);
		};
		expect('never queried', await pass(rebuild), '[0,true,[null]]');
		// A request that failed leaves the work to ask about.
		down = true;
		expect('refused', await pass({ type: 'lookup', fresh: false }), '[1,true,[null]]');
		down = false;
		expect('queried', await pass({ type: 'lookup', fresh: false }), '[1,false,[5]]');
		expect('rebuilt', await pass(rebuild), '[0,false,[5]]');

		// A paper that arrived since: bare, and the only one asked about.
		papers.push(later);
		expect('a new paper', await pass(rebuild), '[0,true,[5,null]]');
		expect('asked about', await pass({ type: 'lookup', fresh: false }), '[1,false,[5,6]]');

		// Pressed while a build runs, the build ends in it and is not restarted.
		const from = tab.calls.length;
		expect('during a build', await pass(rebuild, { type: 'lookup', fresh: true }), '[1,false,[5,6]]');
		const lines = tab.calls.slice(from).filter(c => c.fn === 'zgSetStatus' && c.value === 'Reading indexed text…');
		if (lines.length !== 1) throw new Error(lines.length + ' builds for one');
		if (tab.calls.slice(from).filter(c => c.fn === 'zgSetProgress' && c.value).pop().value.text !== 'Looking up works…') {
			throw new Error('the bar never named the lookup');
		}
		expect('and only that one', await pass(rebuild), '[0,false,[5,6]]');

		// Sizing by global citations waited for this build.
		for (const p of Object.keys(disk)) delete disk[p];
		expect('nothing kept', await pass(rebuild), '[0,true,[null,null]]');
		expect('with the counts', await pass({ ...rebuild, lookup: true }), '[1,false,[5,6]]');
	}
	finally {
		harnessFetch = realFetch;
		Object.assign(harnessIO, { readJSON, writeJSON });
	}
});

checkAlone('a lookup asked for again passes the cache, and loses no name it had', async () => {
	await l10nReady;
	const papers = backlogPapers();
	stubLibrary({ 1: papers[0], 2: papers[1] });
	stubCollections();
	Zotero.Libraries = { get: () => ({ editable: true }) };
	// The held paper cites a work that OpenAlex names by its own ID first and
	// by its DOI once it is looked up.
	let title = 'First title';
	let down = false;
	let asked = 0;
	const realFetch = harnessFetch;
	harnessFetch = async (url) => {
		asked++;
		if (down) throw new Error('offline');
		return fakeOpenAlex([
			{ id: 'https://openalex.org/W77', doi: 'https://doi.org/10.5555/another', display_name: 'Another paper entirely',
				publication_year: 2020, authorships: [], cited_by_count: 5, referenced_works: ['https://openalex.org/W99'] },
			{ id: 'https://openalex.org/W99', doi: 'https://doi.org/10.5555/ghost', display_name: title,
				publication_year: 2001, authorships: [], cited_by_count: 7, referenced_works: [] },
		])(url);
	};
	try {
		const tab = await fakeLiveTab({ collection: liveCollection(papers) });
		await tab.built();
		await until('the first build letting go', () => tab.sent('zgSetProgress').pop() === null);
		const pass = async (msg) => {
			const from = tab.calls.length;
			asked = 0;
			tab.emit(msg);
			const done = await tab.built(from);
			await until('the pass letting go', () => tab.calls.slice(from).filter(c => c.fn === 'zgSetProgress').map(c => c.value).pop() === null);
			return done.external.map(x => x.key + '=' + x.title).join();
		};
		let got = await pass({ type: 'rebuild', options: { includeExternal: true, openalexRefs: true }, lookup: true });
		if (got !== 'doi:10.5555/ghost=First title') throw new Error('built: ' + got);

		title = 'Second title';
		got = await pass({ type: 'lookup', fresh: true });
		if (!asked || got !== 'doi:10.5555/ghost=Second title') throw new Error('asked again (' + asked + '): ' + got);

		// Refused, it costs nothing that was there.
		down = true;
		got = await pass({ type: 'lookup', fresh: true });
		if (!asked || got !== 'doi:10.5555/ghost=Second title') throw new Error('a failed pass (' + asked + '): ' + got);

		// The button on the list's notice goes to the page's own.
		tab.emit({ type: 'query-metadata' });
		if (tab.sent('zgQueryMetadata').length !== 1) throw new Error('the page was not asked');
	}
	finally {
		harnessFetch = realFetch;
	}
});

Promise.all(pending).then(() => {
	console.log('\n' + (failures ? failures + ' FAILURE(S)' : 'all checks passed'));
	process.exit(failures ? 1 : 0);
});
