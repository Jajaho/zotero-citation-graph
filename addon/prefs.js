// Default prefs, loaded onto the default branch by Zotero with FULL pref names.
// Read them as Zotero.Prefs.get('zoteroCitationGraph.<name>') -- Zotero.Prefs auto-prefixes
// 'extensions.zotero.'.
//
// Three that used to open this file -- strategies, minConfidence, usePdfLinks --
// were declared here and read by nothing: which strategies run and how sure an
// edge must be are a tab's own settings, kept with the tab. A default with no
// reader is a promise in about:config that changing it does something.

// Metadata enrichment for outside references (docs/external-references.md).
// Ordered: core/enrich.js merges fill-first, so this list is the ranking.
pref("extensions.zotero.zoteroCitationGraph.enrichers", "openalex");
// Optional. OpenAlex has required a key since 13 Feb 2026, but keyless access
// still works at about a tenth of the free daily allowance -- enough for a
// collection at a time, which is all this plugin ever asks for.
// Free key: https://openalex.org/settings/api
// Set in Settings -> Citation Graph (content/preferences.xhtml).
pref("extensions.zotero.zoteroCitationGraph.openalex.apiKey", "");

// The "Add to Zotero" dialog opens with these, and writes back whatever it was
// last used with. The tag is deliberately NOT localised: it is library data, not
// interface text, and a tag that changed with Zotero's display language would
// split one shelf of papers across two names.
pref("extensions.zotero.zoteroCitationGraph.addTag", "added by citation graph");
pref("extensions.zotero.zoteroCitationGraph.addTagEnabled", true);

// Width of the tab's side panel, in pixels -- the one the item pane sits in.
// Written back whenever the splitter is dragged, so the panel opens at the size
// it was last left.
//
// The old readerPaneWidth is read as a fallback (splitPane.js storedWidth) so a
// profile that had dragged the PDF pane this plugin used to put here keeps the
// width it chose; it has no default here any more, so only a value someone
// actually set is ever seen.
pref("extensions.zotero.zoteroCitationGraph.paneWidth", 520);

// The lifecycle trail (lib/trace.js), which is off. Switching it on writes
// <dataDir>/zotero-citation-graph/lifecycle.log: a line for every plugin
// lifecycle event and every node menu, at a read and a rewrite of the whole
// file each. It answers what becomes of a graph tab across a restart, which is
// not a question a profile that is not being debugged should be paying to have
// answered. Set it true, do the thing that goes wrong, read the file.
pref("extensions.zotero.zoteroCitationGraph.trace", false);

// The last version this profile was told about, so that a graph tab can show
// what changed after an update (lib/whatsNew.js). Empty, never the version
// itself: Gecko drops a user value equal to the default.
pref("extensions.zotero.zoteroCitationGraph.lastSeenVersion", "");

// "Don't show this again" on the notice above the "What's missing?" list
// (lib/gapsPane.js).
pref("extensions.zotero.zoteroCitationGraph.gapsNoticeDismissed", false);
