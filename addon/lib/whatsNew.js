/* global Zotero, Services */

/**
 * What changed since the version this profile last ran: the card a graph tab
 * shows after an update (#news in graph.html).
 *
 * Detection is a stored version, not bootstrap's `reason`. An update that
 * Zotero installs while running reaches startup() as ADDON_INSTALL, because
 * plugins.js forgets the old version in onInstalling() before onInstalled()
 * asks for it. An update applied at restart reaches it as APP_STARTUP. The pref
 * defaults to "" and not to the running version, because Gecko drops a user
 * value equal to the default.
 *
 * A profile with no stored version is a new install and is told nothing. So is
 * one that last ran a version from before this file existed (up to 0.80.0):
 * it left no version to compare with.
 */

const PREF = 'zoteroCitationGraph.lastSeenVersion';
const RELEASES = 'https://github.com/Jajaho/zotero-citation-graph/releases';

/**
 * A few lines per released version, newest first: the highlights from that
 * version's GitHub release, which the card links to for the rest. A version
 * with empty lists shows nothing: CI on main fails a version with no entry at
 * all (tools/check-version.js --release), so a release cannot go out without
 * someone deciding. A locale missing from an entry falls back to en-US.
 */
const NOTES = [
	{
		version: '0.82.2',
		'en-US': [
			'"Query metadata" is now a button. The arrows beside it ask OpenAlex again for current titles and citation counts.',
			'Rebuilding a graph no longer looks up new works by itself. Press the button when you want their titles.',
			'"What\'s missing?" offers the same button while some works in it show only a DOI.',
			'The even layout settles smoothly when the graph changes, instead of flying apart first.',
		],
		'de-DE': [
			'„Metadaten abfragen“ ist jetzt eine Schaltfläche. Die Pfeile daneben fragen OpenAlex erneut nach aktuellen Titeln und Zitationszahlen.',
			'Beim Neuaufbau eines Graphen werden neue Werke nicht mehr von selbst abgefragt. Ihre Titel kommen erst mit einem Klick auf die Schaltfläche.',
			'„Was fehlt?“ bietet dieselbe Schaltfläche an, solange manche Werke dort nur eine DOI zeigen.',
			'Das gleichmäßige Layout kommt sanft zur Ruhe, wenn sich der Graph ändert, statt erst auseinanderzufliegen.',
		],
	},
	{
		version: '0.81.1',
		'en-US': [
			'After an update, a card like this one shows what changed, the next time a graph opens.',
		],
		'de-DE': [
			'Nach einem Update zeigt eine Karte wie diese, was sich geändert hat, sobald ein Graph das nächste Mal geöffnet wird.',
		],
	},
];

let _version = null;

/** Called from main.js startup(). Seeds the pref on a new install. */
function start(version) {
	_version = version || null;
	if (_version && !Zotero.Prefs.get(PREF)) Zotero.Prefs.set(PREF, _version);
}

/**
 * What the card shows -- every noted version after the stored one, up to the
 * running one -- or null for no card.
 */
function pending(locale) {
	let seen = Zotero.Prefs.get(PREF);
	if (!_version || !seen) return null;
	let news = NOTES.filter(n => n['en-US'].length
		&& Services.vc.compare(n.version, seen) > 0
		&& Services.vc.compare(n.version, _version) <= 0);
	if (!news.length) return null;
	return {
		version: _version,
		// Only released versions have notes, so each has a tag. More than one
		// is the list of releases.
		url: news.length === 1 ? RELEASES + '/tag/v' + news[0].version : RELEASES,
		versions: news.map(n => ({ version: n.version, items: n[locale] || n['en-US'] })),
	};
}

/** The card was dismissed: nothing up to the running version is news now. */
function markSeen() {
	if (_version) Zotero.Prefs.set(PREF, _version);
}

module.exports = { start, pending, markSeen, NOTES };
