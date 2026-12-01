'use strict';

const { Plugin, ItemView, PluginSettingTab, Setting, Notice, TFile, TFolder, Modal, debounce } = require('obsidian');

/* ============================================================================
 *  TUNABLES  —  edit these freely, then reload the plugin (or restart Obsidian)
 * ----------------------------------------------------------------------------
 *  Everything you'd want to experiment with lives here at the top so you never
 *  have to dig through the code. All are safe to change; mistakes here won't
 *  corrupt your vault (worst case: re-embed via the settings button).
 * ==========================================================================*/
const TUNABLES = {
  // --- connection / model ---
  OLLAMA_HOST: 'http://localhost:11434',
  MODEL: 'bge-m3:latest',

  // --- how many results to show in each panel section ---
  NOTE_RESULT_LIMIT: 25,   // "Similar notes" (whole-note cosine)
  BLOCK_RESULT_LIMIT: 25,  // "Similar blocks" (flat, block-ranked)

  // --- power scaling ---
  // Sorting/threshold uses scaled = rawCosine ^ BETA.
  // BETA > 1 spreads out a bunched high-similarity distribution (bge-m3 tends
  // to cluster scores). 3 works well in practice. Try 1
  // (off), 2, 3, 4. Larger BETA exaggerates differences among top results.
  BETA: 3,

  // What number to DISPLAY on each row: 'raw' shows the true cosine (0..1),
  // 'scaled' shows rawCosine^BETA. Sorting always uses the scaled value.
  DISPLAY_SCORE: 'raw',     // 'raw' | 'scaled'
  SCORE_DECIMALS: 3,        // decimal places shown

  // --- thresholds: hide weak matches entirely (compared against SCALED score) ---
  // Set to 0 to show everything up to the limit.
  NOTE_MIN_SCALED_SCORE: 0,
  BLOCK_MIN_SCALED_SCORE: 0,

  // --- block splitting ---
  MIN_BLOCK_CHARS: 40,      // blocks shorter than this are ignored
  MIN_NOTE_CHARS: 100,      // notes shorter than this aren't embedded at all

  // --- whole-note embedding cutoff ---
  // bge-m3 tops out at 8192 tokens (~4 chars/token). Above this the whole-note
  // vector would be silently truncated and become meaningless, so we skip it and
  // store noteVec as null. Block vectors are unaffected (each block is small).
  // ~28k chars keeps a safety margin under the 8192-token ceiling.
  NOTE_EMBED_MAX_CHARS: 28000,

  // --- embedding request batching ---
  // Ollama /api/embed accepts an array in `input`; we send inputs in chunks of
  // this size rather than one POST per block.
  BATCH_SIZE: 50,

  // Abort an Ollama request that hasn't responded in this many ms. A *hung*
  // (as opposed to failing) server would otherwise leave the embed loop waiting
  // forever with the "embedding" flag stuck on, freezing all further indexing.
  REQUEST_TIMEOUT_MS: 120000,

  // Expected embedding width. A vector of any other length can't be compared
  // (cosine returns -1), so those notes would silently never match anything.
  // Set to 0 to disable the check.
  EXPECTED_DIM: 1024,

  // --- block display ---
  BLOCK_PREVIEW_CHARS: 220, // how much of a matching block's text to show (collapsed)
  BLOCK_EXPANDED_MAX_CHARS: 800, // cap when you click a block to expand it (~150 words);
                                 // past this, open the note instead
  SHOW_CURRENT_BLOCK: true, // also show WHICH block of the current note matched

  // --- character caps (edit freely) ---
  // Max chars of a note's TITLE shown in the collapsed row (Similar notes tab).
  NOTE_TITLE_MAX_CHARS: 140,
  // Max chars of a note's BODY shown when you expand a row's dropdown.
  NOTE_EXPANDED_MAX_CHARS: 600,
  // Max chars of a note's TITLE shown on each result in the Similar blocks tab.
  BLOCK_TITLE_MAX_CHARS: 140,
  // Max chars of each block's text shown in the Drift window.
  DRIFT_BLOCK_PREVIEW_CHARS: 160,

  // --- behavior ---
  DEFAULT_TAB: 'notes',     // which tab opens first: 'notes' | 'blocks'
  // Where "Semantically search this" (right-click on selected text) searches:
  // the side panel's search, or the big search window. 'panel' | 'window'
  SELECTION_SEARCH_TARGET: 'panel',
  EXCLUDE_LINKED_NOTES: true, // hide notes you directly link out to (both sections)

  // --- consensus gate (Similar blocks) ---
  // Blocks are ranked by their RAW similarity by default. The gate only kicks in
  // for SHORT paragraphs (at/below BLOCK_GATE_MAX_CHARS): a short block's score
  // becomes block cosine * the two notes' whole-note cosine, so a tiny generic
  // passage matching between topically unrelated notes (the classic false
  // positive) is demoted, while a long, substantive paragraph is trusted on its
  // own similarity. Notes with no whole-note vector (over-length docs) are never
  // gated — there's nothing to gate against.
  BLOCK_GATE_ENABLED: true,
  // Only block matches whose SUGGESTED paragraph is at/below this many characters
  // are gated; longer ones are ranked purely by raw similarity.
  BLOCK_GATE_MAX_CHARS: 85,
  // For gated (short) blocks only: skip one entirely when the two notes'
  // whole-note similarity is at/below this. 0 = never hide, only demote (the
  // default) — a low whole-note score is exactly the cross-domain case Strange
  // pairs is built to surface.
  BLOCK_GATE_FLOOR: 0,

  // --- strange pairs (third tab, shown only when non-empty) ---
  // Notes whose BODY agrees with the current note but whose TITLE doesn't —
  // same substance, different framing. The cross-domain connection seed.
  STRANGE_MIN_BODY: 0.6,    // bodies must agree at least this much
  STRANGE_MIN_DELTA: 0.15,  // ...and agree this much MORE than the titles do
  STRANGE_RESULT_LIMIT: 15,

  // --- strong-match markers (superscript on each tab label, e.g. "Blocks³") ---
  // Counts how many of a tab's results reach this score, so a strong match in
  // a tab you aren't looking at still catches your eye. Notes and Blocks are
  // compared against the score as displayed on the row (raw or scaled, per
  // DISPLAY_SCORE); Pairs against the body agreement on the "body" sub-line.
  // Only in the note-relative view, not in semantic search.
  STRONG_NOTE_MIN: 0.8,
  STRONG_BLOCK_MIN: 0.8,
  STRONG_PAIR_MIN: 0.7,

  // --- gravity (top of Similar notes) ---
  // Which notes your RECENT thinking keeps circling: take the N most recently
  // touched notes, look at each one's top-K whole-note neighbours, and surface
  // the notes that recur across at least MIN_COUNT of those neighbourhoods. A
  // note already linked from the one you're reading is skipped — you've
  // already found it — and the next-best attractor takes its place instead.
  GRAVITY_ENABLED: true,
  GRAVITY_RECENT_N: 30,
  GRAVITY_TOP_K: 8,
  GRAVITY_MIN_SIM: 0.45,
  GRAVITY_MIN_COUNT: 2,
  GRAVITY_MAX_SHOW: 2,

  // ALLOWLIST: ONLY notes under these folder paths are embedded. Everything
  // else is skipped. Whether a note gets a whole-note vector is decided purely
  // by length (NOTE_EMBED_MAX_CHARS), not by folder — long docs (e.g. YouTube
  // transcripts) get block vectors only, with noteVec stored as null.
  // "/" means the entire vault. Empty = nothing chosen yet: indexing doesn't
  // run at all (and nothing is pruned) until folders are picked, and the user
  // is asked to pick some. Pick folders in the settings tab's folder tree.
  INCLUDED_FOLDERS: [],

  // --- performance ---
  SAVE_EVERY_N: 10,         // flush vectors.bin to disk every N notes during a full embed
  SWITCH_DEBOUNCE_MS: 150,  // delay before recomputing on note-switch
  MODIFY_DEBOUNCE_MS: 800,  // delay before re-embedding an edited note
};
/* ==========================================================================*/

// A frozen snapshot of the literal defaults above, taken before any saved
// settings are overlaid onto TUNABLES at load. Used as the fallback for an
// invalid value and by the settings tab's "Reset to defaults".
const TUNABLE_DEFAULTS = JSON.parse(JSON.stringify(TUNABLES));

/* ============================================================================
 *  SETTINGS SCHEMA
 * ----------------------------------------------------------------------------
 *  Drives BOTH the settings tab UI and which TUNABLES keys are persisted. Every
 *  key here can be edited from Obsidian's plugin settings without touching
 *  main.js. `reembed: true` marks a setting that changes what/how notes are
 *  embedded — the value saves immediately but only takes effect after a
 *  re-embed (the tab shows a reminder and a Re-embed button).
 * ==========================================================================*/
const SETTINGS_SCHEMA = [
  // ---------- basic: always visible ----------
  {
    name: 'Ollama',
    items: [
      { key: 'OLLAMA_HOST', name: 'Ollama address', type: 'text',
        desc: 'Where your Ollama server runs.\nDefault: http://localhost:11434' },
      { key: 'MODEL', name: 'Embedding model', type: 'text', reembed: true,
        desc: 'Must be downloaded in Ollama first (ollama pull <model>).\nDefault: bge-m3:latest' },
    ],
  },
  {
    name: 'What to index',
    reembedButton: true,
    items: [
      { key: 'INCLUDED_FOLDERS', name: 'Folders', type: 'folders',
        desc: 'Only notes inside the ticked folders are indexed. Subfolders come along automatically.' },
    ],
  },
  {
    name: 'Results',
    items: [
      { key: 'NOTE_RESULT_LIMIT', name: 'Notes to show', type: 'int', min: 1,
        desc: 'Rows in the Notes tab.\nDefault: 25' },
      { key: 'BLOCK_RESULT_LIMIT', name: 'Blocks to show', type: 'int', min: 1,
        desc: 'Rows in the Blocks tab.\nDefault: 25' },
      { key: 'EXCLUDE_LINKED_NOTES', name: 'Hide notes you already link to', type: 'toggle',
        desc: 'You’ve already made those connections.\nDefault: on' },
      { key: 'DEFAULT_TAB', name: 'Open on', type: 'select', options: { notes: 'Notes', blocks: 'Blocks' },
        desc: 'Which tab the panel shows first.\nDefault: Notes' },
      { key: 'SELECTION_SEARCH_TARGET', name: 'Right-click search opens in', type: 'select',
        options: { panel: 'Side panel', window: 'Search window' },
        desc: 'Where \u201CSemantically search this\u201D sends the text you selected.\nDefault: Side panel' },
      { key: 'GRAVITY_ENABLED', name: 'Show Gravity', type: 'toggle',
        desc: 'A small box at the top of the Notes tab with notes your recent writing keeps returning to.\nDefault: on' },
    ],
  },
  {
    name: 'Strong-match markers',
    desc: 'The small number on a tab (Blocks³) counts results at or above these scores, so you notice strong matches in tabs you aren’t looking at. Set to 1 to turn one off.',
    items: [
      { key: 'STRONG_NOTE_MIN', name: 'Notes', type: 'slider', min: 0.5, max: 1, step: 0.01,
        desc: 'Default: 0.80' },
      { key: 'STRONG_BLOCK_MIN', name: 'Blocks', type: 'slider', min: 0.5, max: 1, step: 0.01,
        desc: 'Default: 0.80' },
      { key: 'STRONG_PAIR_MIN', name: 'Pairs', type: 'slider', min: 0.5, max: 1, step: 0.01,
        desc: 'Compared against the body score.\nDefault: 0.70' },
    ],
  },

  // ---------- advanced: folded away under "Advanced settings" ----------
  {
    name: 'Indexing',
    advanced: true,
    reembedButton: true,
    desc: 'Length rules for what counts as a note or a paragraph. Changes here need a re-embed.',
    items: [
      { key: 'MIN_NOTE_CHARS', name: 'Minimum note length', type: 'int', min: 0, reembed: true,
        desc: 'Notes shorter than this many characters are skipped.\nDefault: 100' },
      { key: 'MIN_BLOCK_CHARS', name: 'Minimum paragraph length', type: 'int', min: 0, reembed: true,
        desc: 'Shorter paragraphs (headings, one-liners) aren’t indexed as blocks.\nDefault: 40' },
      { key: 'NOTE_EMBED_MAX_CHARS', name: 'Whole-note size cap', type: 'int', min: 1000, reembed: true,
        desc: 'Longer notes (e.g. transcripts) are indexed by paragraph only, since the model can’t read that much at once.\nDefault: 28000' },
      { key: 'EXPECTED_DIM', name: 'Embedding dimension', type: 'int', min: 0, reembed: true,
        desc: 'Vector size the model produces (bge-m3: 1024). Only change this with a different model. 0 turns the check off.\nDefault: 1024' },
    ],
  },
  {
    name: 'Scoring',
    advanced: true,
    items: [
      { key: 'BETA', name: 'Power scaling', type: 'slider', min: 1, max: 5, step: 0.5,
        desc: 'Spreads out scores that bunch together so the best matches stand out. Doesn’t change the order. 1 = off.\nDefault: 3' },
      { key: 'NOTE_MIN_SCALED_SCORE', name: 'Notes: hide matches below', type: 'slider', min: 0, max: 1, step: 0.02,
        desc: 'Compared against the scaled score. 0 = show everything.\nDefault: 0' },
      { key: 'BLOCK_MIN_SCALED_SCORE', name: 'Blocks: hide matches below', type: 'slider', min: 0, max: 1, step: 0.02,
        desc: 'Same for the Blocks tab.\nDefault: 0' },
      { key: 'DISPLAY_SCORE', name: 'Score shown', type: 'select', options: { raw: 'Raw cosine', scaled: 'Power-scaled' },
        desc: 'Which number each row displays. Sorting always uses the scaled one.\nDefault: Raw cosine' },
      { key: 'SCORE_DECIMALS', name: 'Score decimals', type: 'int', min: 0, max: 6,
        desc: 'Default: 3' },
    ],
  },
  {
    name: 'Short-paragraph filter',
    advanced: true,
    desc: 'A short paragraph can match by accident between two unrelated notes. These settings push such matches down the Blocks list.',
    items: [
      { key: 'BLOCK_GATE_ENABLED', name: 'Enabled', type: 'toggle',
        desc: 'Short matches are weighted by how related the two whole notes are. Long paragraphs are never affected.\nDefault: on' },
      { key: 'BLOCK_GATE_MAX_CHARS', name: 'Counts as short up to', type: 'int', min: 0,
        desc: 'Characters.\nDefault: 85' },
      { key: 'BLOCK_GATE_FLOOR', name: 'Hide below', type: 'slider', min: 0, max: 0.9, step: 0.05,
        desc: 'Hide a short match entirely when the two notes are less related than this. 0 = never hide, only push down.\nDefault: 0' },
    ],
  },
  {
    name: 'Pairs',
    advanced: true,
    desc: 'Notes whose content agrees while their titles don’t.',
    items: [
      { key: 'STRANGE_MIN_BODY', name: 'Minimum body score', type: 'slider', min: 0, max: 1, step: 0.02,
        desc: 'Default: 0.6' },
      { key: 'STRANGE_MIN_DELTA', name: 'Minimum difference', type: 'slider', min: 0, max: 0.5, step: 0.02,
        desc: 'How much more the bodies must agree than the titles.\nDefault: 0.15' },
      { key: 'STRANGE_RESULT_LIMIT', name: 'Pairs to show', type: 'int', min: 1,
        desc: 'Default: 15' },
    ],
  },
  {
    name: 'Gravity',
    advanced: true,
    desc: 'Fine-tuning for the Gravity box. Turn the box itself on or off with \u201CShow Gravity\u201D under Results.',
    items: [
      { key: 'GRAVITY_RECENT_N', name: 'Recent notes considered', type: 'int', min: 3,
        desc: 'Default: 30' },
      { key: 'GRAVITY_TOP_K', name: 'Neighbours per note', type: 'int', min: 1,
        desc: 'Default: 8' },
      { key: 'GRAVITY_MIN_SIM', name: 'Neighbour threshold', type: 'slider', min: 0, max: 1, step: 0.02,
        desc: 'Default: 0.45' },
      { key: 'GRAVITY_MIN_COUNT', name: 'Minimum recurrences', type: 'int', min: 1,
        desc: 'Default: 2' },
      { key: 'GRAVITY_MAX_SHOW', name: 'Notes to show', type: 'int', min: 1,
        desc: 'Default: 2' },
    ],
  },
  {
    name: 'Display',
    advanced: true,
    items: [
      { key: 'SHOW_CURRENT_BLOCK', name: 'Show which of your paragraphs matched', type: 'toggle',
        desc: 'In the Blocks tab.\nDefault: on' },
      { key: 'BLOCK_PREVIEW_CHARS', name: 'Paragraph preview length', type: 'int', min: 40,
        desc: 'Default: 220' },
      { key: 'BLOCK_EXPANDED_MAX_CHARS', name: 'Expanded paragraph length', type: 'int', min: 100,
        desc: 'Default: 800' },
      { key: 'NOTE_TITLE_MAX_CHARS', name: 'Note title length (Notes tab)', type: 'int', min: 20,
        desc: 'Default: 140' },
      { key: 'BLOCK_TITLE_MAX_CHARS', name: 'Note title length (Blocks and Pairs tabs)', type: 'int', min: 20,
        desc: 'Default: 140' },
      { key: 'NOTE_EXPANDED_MAX_CHARS', name: 'Note preview length', type: 'int', min: 50,
        desc: 'When you expand a row.\nDefault: 600' },
      { key: 'DRIFT_BLOCK_PREVIEW_CHARS', name: 'Drift window preview length', type: 'int', min: 40,
        desc: 'Default: 160' },
    ],
  },
  {
    name: 'Performance',
    advanced: true,
    items: [
      { key: 'BATCH_SIZE', name: 'Batch size', type: 'int', min: 1,
        desc: 'Texts sent to Ollama per request.\nDefault: 50' },
      { key: 'REQUEST_TIMEOUT_MS', name: 'Request timeout (ms)', type: 'int', min: 1000,
        desc: 'Give up on a request after this long, so a stuck server can’t freeze indexing.\nDefault: 120000' },
      { key: 'SAVE_EVERY_N', name: 'Save every N notes', type: 'int', min: 1,
        desc: 'During a long index run.\nDefault: 10' },
      { key: 'SWITCH_DEBOUNCE_MS', name: 'Note-switch delay (ms)', type: 'int', min: 0,
        desc: 'Default: 150' },
      { key: 'MODIFY_DEBOUNCE_MS', name: 'Edit delay (ms)', type: 'int', min: 0,
        desc: 'Wait this long after you stop typing before re-indexing a note.\nDefault: 800' },
    ],
  },
];

// Flat list of every persisted setting, derived from the schema.
const SETTINGS_ITEMS = SETTINGS_SCHEMA.reduce((acc, cat) => acc.concat(cat.items), []);

// Validate/coerce a raw value (from disk or a UI control) for a setting item.
// Falls back to the item's default on anything unusable.
function coerceSetting(item, raw, fallback) {
  switch (item.type) {
    case 'toggle':
      return !!raw;
    case 'select':
      return (item.options && Object.prototype.hasOwnProperty.call(item.options, raw)) ? raw : fallback;
    case 'text':
      return typeof raw === 'string' ? raw : (raw == null ? fallback : String(raw));
    case 'folders': {
      // Strip surrounding slashes: isExcluded() matches on `folder + '/'`, so a
      // pasted "Notes/" would otherwise never match anything and
      // silently index nothing.
      // A lone "/" means the whole vault and is kept as-is.
      const clean = (list) => {
        const out = [];
        for (const raw of list) {
          const t = String(raw).trim();
          const f = t === '/' ? '/' : t.replace(/^\/+|\/+$/g, '');
          if (f && !out.includes(f)) out.push(f);
        }
        return out;
      };
      if (Array.isArray(raw)) return clean(raw);
      if (typeof raw === 'string') return clean(raw.split('\n'));
      return Array.isArray(fallback) ? fallback.slice() : [];
    }
    case 'int':
    case 'slider': {
      let n = typeof raw === 'number' ? raw : parseFloat(raw);
      if (!isFinite(n)) return fallback;
      if (item.type === 'int') n = Math.round(n);
      if (typeof item.min === 'number') n = Math.max(item.min, n);
      if (typeof item.max === 'number') n = Math.min(item.max, n);
      return n;
    }
    default:
      return raw;
  }
}

const VIEW_TYPE = 'local-connections-view';

// vectors.json schema version.
//   v3: noteVec = embed(title + body), may be null for over-length docs.
//   v4: adds bodyVec = embed(body) (for title-vs-body drift) and per-field
//       titleHash / bodyHash for precise, cheap reuse. v2/v3 migrate in place.
//   v5: (never released) vectors.json + a separate vectors-<id>.bin.
//   v6: ONE file, vectors.bin. Written as JSON text, every number took ~21
//       characters, so a vault of a few thousand notes produced a string longer
//       than JavaScript allows (~512M chars) and saving silently failed. Binary
//       is ~5x smaller on disk and half the memory. A v4 vectors.json (written
//       by every release before 1.3.0) is converted once at startup, checked
//       number by number, and only then deleted (see convertLegacyStore).
//
// vectors.bin layout (little-endian):
//   0   4 bytes  magic "LCVS"
//   4   uint32   layout version (BIN_VERSION)
//   8   uint32   metadata length in bytes
//   12  uint32   number of floats
//   16  uint32   checksum of everything after the header
//   20  metadata: UTF-8 JSON { model, format, updated_at, floats, vectors },
//       where every vector is [offset, length] into the float section
//   ... zero padding to a multiple of 4
//   ... the floats (float32), back to back
const STORE_FORMAT = 6;
const BIN_MAGIC = [0x4c, 0x43, 0x56, 0x53]; // "LCVS"
const BIN_VERSION = 1;
const BIN_HEADER = 20;

// FNV-1a style hash: metadata byte by byte, then the floats 32 bits at a time
// (fast enough for hundreds of MB). Catches a truncated, zero-filled or
// half-synced file, so it's rejected instead of loaded.
function storeChecksum(metaBytes, floatWords) {
  let h = 0x811c9dc5;
  for (let i = 0; i < metaBytes.length; i++) { h ^= metaBytes[i]; h = Math.imul(h, 0x01000193); }
  for (let i = 0; i < floatWords.length; i++) { h ^= floatWords[i]; h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

// ---- used to verify a converted store, number by number ----

// Same bits, same length? (Bitwise, so even -0 / NaN must match exactly.)
function sameFloats(a, b) {
  if (a == null || b == null) return a === b;
  if (!(b instanceof Float32Array) || a.length !== b.length) return false;
  const fa = a instanceof Float32Array ? a : Float32Array.from(a);
  const ua = new Uint32Array(fa.buffer, fa.byteOffset, fa.length);
  const ub = new Uint32Array(b.buffer, b.byteOffset, b.length);
  for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false;
  return true;
}

// JSON with sorted keys, for comparing metadata regardless of key order.
function stableStringify(x) {
  if (Array.isArray(x)) return '[' + x.map(stableStringify).join(',') + ']';
  if (x && typeof x === 'object') {
    return '{' + Object.keys(x).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(x[k])).join(',') + '}';
  }
  return JSON.stringify(x === undefined ? null : x);
}

// Everything in a store entry except the vectors, which are compared separately.
function entryMetadata(entry) {
  const out = {};
  for (const [k, v] of Object.entries(entry)) {
    if (k === 'noteVec' || k === 'bodyVec' || k === 'titleVec') { out[k] = v == null ? v : 'vec'; continue; }
    if (k === 'blocks' && Array.isArray(v)) {
      out.blocks = v.map((b) => {
        if (!b || typeof b !== 'object') return b;
        const c = Object.assign({}, b);
        if ('vec' in c) c.vec = c.vec == null ? c.vec : 'vec';
        return c;
      });
      continue;
    }
    out[k] = v;
  }
  return stableStringify(out);
}

// Compare two in-memory stores completely: same notes, same metadata, and
// every vector identical bit for bit. Returns { ok, vectors, reason }.
function compareStores(a, b) {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return { ok: false, reason: `note count ${ka.length} vs ${kb.length}` };
  let vectors = 0;
  for (let i = 0; i < ka.length; i++) {
    const path = ka[i];
    if (path !== kb[i]) return { ok: false, reason: `notes differ at "${path}"` };
    const ea = a[path], eb = b[path];
    if (entryMetadata(ea) !== entryMetadata(eb)) return { ok: false, reason: `metadata differs for "${path}"` };
    for (const k of ['noteVec', 'bodyVec', 'titleVec']) {
      if (!sameFloats(ea[k], eb[k])) return { ok: false, reason: `${k} differs for "${path}"` };
      if (ea[k] != null) vectors++;
    }
    const ba = ea.blocks || [], bb = eb.blocks || [];
    for (let j = 0; j < ba.length; j++) {
      if (!sameFloats(ba[j] && ba[j].vec, bb[j] && bb[j].vec)) return { ok: false, reason: `paragraph ${j} vector differs for "${path}"` };
      if (ba[j] && ba[j].vec != null) vectors++;
    }
  }
  return { ok: true, vectors };
}

// Check every float in a converted store against the original JSON numbers
// (each must equal that number rounded to float32).
function compareRawNumbers(raw, conv) {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'original numbers unavailable' };
  const check = (orig, v, where) => {
    if (!Array.isArray(orig)) return v == null || v === undefined ? null : `${where}: unexpected vector`;
    if (!(v instanceof Float32Array) || v.length !== orig.length) return `${where}: missing or wrong length`;
    for (let i = 0; i < orig.length; i++) {
      if (!Object.is(Math.fround(orig[i]), v[i])) return `${where}: number ${i} differs`;
    }
    return null;
  };
  for (const [path, e] of Object.entries(raw)) {
    const c = conv[path];
    if (!e || !c) return { ok: false, reason: `"${path}" missing` };
    for (const k of ['noteVec', 'bodyVec', 'titleVec']) {
      const err = check(e[k], c[k], `${k} of "${path}"`);
      if (err) return { ok: false, reason: err };
    }
    const rb = e.blocks || [], cb = c.blocks || [];
    if (rb.length !== cb.length) return { ok: false, reason: `paragraph count differs for "${path}"` };
    for (let j = 0; j < rb.length; j++) {
      const err = check(rb[j] && rb[j].vec, cb[j] && cb[j].vec, `paragraph ${j} of "${path}"`);
      if (err) return { ok: false, reason: err };
    }
  }
  return { ok: true };
}

// Version of the TEXT CLEANING rules in splitIntoBlocks().
//
// *** BUMP THIS whenever you change splitIntoBlocks() ***
//
// Why this exists: embedFile() skips a note entirely when its mtime is unchanged,
// without ever reading the file. So changing the cleaning rules would NOT
// re-process existing notes — the change silently applied only to notes you
// happened to edit afterwards. (That's how the code-fence strip once failed to
// take: already-cached blocks kept their fences.) Each entry records the cleaning
// version it was built with; a mismatch defeats the fast path, so exactly one
// re-read + re-split pass happens and only genuinely changed blocks re-embed.
//   1 = original rules
//   2 = + fenced code blocks stripped, + images/embeds stripped
//   3 = + properties (frontmatter), comments and block IDs stripped
//   4 = + wikilinks: target note names removed, only the shown text kept
//   5 = + markdown links keep only their text; unclosed/nested code fences,
//       tag lines, horizontal rules and image URLs handled properly
const CLEAN_VERSION = 5;

// ---------- pure utilities ----------

function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return -1;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// scaled = raw^BETA. Cosine can be slightly negative for unrelated items;
// clamp negatives to 0 before exponentiating so scaling stays monotonic.
function powerScale(raw) {
  const clamped = raw < 0 ? 0 : raw;
  return Math.pow(clamped, TUNABLES.BETA);
}

// Links: where a link points is never part of your writing, so it must not
// count. Only the text you see in its place does.
//   [[Note]]                 -> removed
//   [[Note|shown text]]      -> shown text   (also the table form [[Note\|shown text]])
//   [shown text](https://…)  -> shown text   (URL, <url> and "title" all dropped)
// A link that disappears takes the space in front of it along ("two [[X]] and"
// -> "two and"), unless a letter follows directly ("the [[X]]s" -> "the s").
// URLs may contain one level of brackets, e.g. …/Foo_(bar).
function stripLinks(line) {
  const gone = (space, next) => (space && /[\p{L}\p{N}]/u.test(next || '') ? space : '');
  const out = line
    .replace(/( ?)\[\[([^\[\]\n]*)\]\]/g, (m, space, inner, at, str) => {
      const pipe = inner.search(/\\?\|/);
      const shown = pipe === -1 ? '' : inner.slice(pipe + (inner[pipe] === '\\' ? 2 : 1)).trim();
      return shown ? space + shown : gone(space, str[at + m.length]);
    })
    .replace(/( ?)\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, (m, space, text, at, str) => {
      const shown = text.trim();
      return shown ? space + shown : gone(space, str[at + m.length]);
    });
  if (out === line) return line;
  // A link removed from the start of a line leaves a stray space there: keep
  // the line's own indentation, nothing more.
  const indent = /^[ \t]*/.exec(line)[0];
  return out.startsWith(indent) ? indent + out.slice(indent.length).replace(/^ +/, '') : out;
}

// Turn selected text into a search query, cleaned like note text: links keep
// only their visible words; embeds, images and comments go. Unlike notes,
// nothing is dropped for being short, and line breaks become spaces (the
// search box is one line). Capped like a whole note.
function queryFromSelection(text) {
  const raw = String(text || '');
  const cleaned = raw
    .replace(/!\[\[[^\]]*\]\]/g, ' ')
    .replace(/!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/g, ' ')
    .replace(/<img\b[^>]*>/gi, ' ')
    .replace(/%%[\s\S]*?%%/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .split('\n').map(stripLinks).join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const q = cleaned || raw.replace(/\s+/g, ' ').trim();
  return q.length > TUNABLES.NOTE_EMBED_MAX_CHARS ? q.slice(0, TUNABLES.NOTE_EMBED_MAX_CHARS) : q;
}

// Remove fenced code blocks (``` or ~~~), line by line, the way Markdown reads
// them: a fence opens only at the start of a line (indentation, ">" quote marks
// and a list marker may come first), closes on a line with the same character
// repeated at least as often, and runs to the end of the note if never closed.
// Each block is replaced by one empty line, so the text around it stays apart.
function stripFencedCode(content) {
  const out = [];
  let fence = null;
  for (const raw of content.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!fence) {
      const open = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/.exec(line);
      // "```like this```" on one line is inline code, not a fence.
      if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
        fence = { ch: open[1][0], len: open[1].length };
        out.push('');
      } else {
        out.push(raw);
      }
    } else {
      const close = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
    }
  }
  return out.join('\n');
}

// Split note body into blocks. Strips metadata + "->" footer, splits on blank
// lines, keeps a list attached to the paragraph above it, drops short blocks.
function splitIntoBlocks(content) {
  // Drop the properties block (YAML frontmatter: tags, aliases, dates, ...).
  // Obsidian only treats it as properties when it starts on the very first
  // line, so only a block there is removed; a "---" further down is a
  // horizontal rule (dropped line by line below).
  content = content.replace(/^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/, '');
  // Drop fenced code blocks (```lang … ``` or ~~~ … ~~~) — diagrams and code
  // (tikz, etc.) carry no prose meaning, so they shouldn't skew the note/body
  // vectors or the title↔body drift.
  content = stripFencedCode(content);
  // Drop embeds and images. "![[file.jpeg|341]]" is a filename, not prose — but
  // it's long enough to clear MIN_BLOCK_CHARS, so it used to survive as a block
  // and then match OTHER image blocks (filename-to-filename similarity), which
  // is pure noise. Stripped everywhere (not just whole lines) so an image sitting
  // inside a paragraph doesn't pollute that paragraph's vector either; a block
  // left with nothing but an image falls below MIN_BLOCK_CHARS and is dropped.
  content = content
    .replace(/!\[\[[^\]]*\]\]/g, ' ')          // Obsidian embed: ![[img.png|300]]
    .replace(/!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/g, ' ') // markdown image: ![alt](url)
    .replace(/<img\b[^>]*>/gi, ' ')            // raw HTML image
    // Comments are hidden in reading view, so they aren't part of the writing.
    .replace(/%%[\s\S]*?%%/g, ' ')              // Obsidian comment: %% ... %%
    .replace(/<!--[\s\S]*?-->/g, ' ')           // HTML comment
    // Block IDs ("... end of paragraph ^a1b2c3") are link anchors, not words.
    .replace(/(^|[ \t])\^[A-Za-z0-9-]+[ \t]*(?=\r?$)/gm, '$1');
  const lines = content.split('\n');
  const cleaned = [];
  for (const line of lines) {
    const t = line.trim();
    if (/^Date:\s/i.test(t)) continue;
    if (/^epistemic_status:/i.test(t)) continue;
    if (/^(?:#[^\s#]+[ \t]*)+$/.test(t)) continue;      // line of only tags: #idea #topic/sub
    if (/^([-*_])(?:[ \t]*\1){2,}$/.test(t)) continue;  // horizontal rule: --- *** ___ - - -
    // Link reference definition, e.g. "[1]: https://example.com" (not rendered).
    if (/^\[(?!\^)[^\]]+\]:\s*<?(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)\S*>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?$/i.test(t)) continue;
    if (/^->/.test(t)) continue;         // trailing source-link footer
    // transcript diarization header, e.g. "[00:02:56 - 00:02:57] SPEAKER_00"
    // or "[00:02:56 - 00:02:57] UNKNOWN" — carries no meaning, drop it (and
    // don't let it count toward MIN_BLOCK_CHARS on the utterance below).
    if (/^\[\d{1,2}:\d{2}:\d{2}\s*-\s*\d{1,2}:\d{2}:\d{2}\]\s+(SPEAKER_\d+|UNKNOWN)\s*$/.test(t)) continue;
    const unlinked = stripLinks(line);
    // A line that was nothing but links (e.g. a "- [[Note]]" list item, or
    // "[[A]], [[B]]") leaves only markers and punctuation behind: drop the
    // line altogether. Only lines that actually had a link are touched.
    if (unlinked !== line && !/[\p{L}\p{N}]/u.test(unlinked)) continue;
    cleaned.push(unlinked);
  }
  const text = cleaned.join('\n');

  const rawChunks = text.split(/\n\s*\n/).map((c) => c.trim()).filter(Boolean);

  const merged = [];
  for (const chunk of rawChunks) {
    const firstLine = chunk.split('\n')[0];
    const startsAsList = /^\s*([-*+]|\d+\.)\s/.test(firstLine);
    if (startsAsList && merged.length) {
      merged[merged.length - 1] += '\n' + chunk;
    } else {
      merged.push(chunk);
    }
  }

  return merged.filter(
    (b) => b.replace(/\s+/g, ' ').length >= TUNABLES.MIN_BLOCK_CHARS
  );
}

// Whole-note text for note-level embedding: same cleaning, joined back.
function noteBodyForEmbedding(content) {
  return splitIntoBlocks(content).join('\n\n').trim();
}

function extractOutgoingLinks(content) {
  const targets = new Set();
  const re = /\[\[([^\]]+)\]\]/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    let inner = m[1];
    const pipe = inner.indexOf('|');
    if (pipe !== -1) inner = inner.slice(0, pipe);
    inner = inner.split('#')[0].split('^')[0].trim();
    if (inner) targets.add(inner.toLowerCase());
  }
  // Markdown-style links to notes: [text](Folder/Note.md), [text](Note%20name).
  // Anything with a scheme (https:, mailto:, obsidian:, ...) is external.
  const md = /\[(?:[^\[\]\n]|\[[^\[\]\n]*\])*\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g;
  while ((m = md.exec(content)) !== null) {
    let dest = m[1].trim();
    if (dest.startsWith('<')) dest = dest.slice(1).split('>')[0];
    else dest = dest.split(/\s+["'(]/)[0];
    if (!dest || /^[a-z][a-z0-9+.-]*:/i.test(dest)) continue;
    try { dest = decodeURIComponent(dest); } catch (e) { /* keep as written */ }
    dest = dest.split('#')[0].replace(/\.md$/i, '').replace(/^(?:\.{1,2}\/)+/, '').trim();
    if (!dest) continue;
    targets.add(dest.toLowerCase());
    targets.add(dest.split('/').pop().toLowerCase()); // relative paths: match by name
  }
  return targets;
}

function truncate(str, n) {
  const s = str.replace(/\s+/g, ' ').trim();
  return s.length <= n ? s : s.slice(0, n - 1) + '\u2026';
}

// debounce() whose delay tracks TUNABLES[key] live. Obsidian's debounce bakes
// the delay in at creation, so building it once in onload() meant edits to the
// debounce settings did nothing until the plugin was reloaded.
function liveDebounce(fn, key, resetTimer) {
  let ms = null;
  let d = null;
  return (...args) => {
    if (TUNABLES[key] !== ms) {
      if (d && d.cancel) d.cancel();
      ms = TUNABLES[key];
      d = debounce(fn, ms, resetTimer);
    }
    return d(...args);
  };
}

// ---------- plugin ----------

module.exports = class LocalConnectionsPlugin extends Plugin {
  async onload() {
    await this.loadSettings(); // overlays saved settings onto TUNABLES + sets this.paused

    // store: path -> { hash, noteVec, blocks: [{ text, vec }] }
    this.store = {};
    this.embedding = false;
    this.embedError = null;
    // files edited (or created) while paused — embedded on resume, so we don't
    // rescan the whole vault. Set of file paths.
    this.dirtyWhilePaused = new Set();
    // paths edited since the last flush. Accumulated so a burst of edits (a
    // vault-wide find/replace) re-embeds every touched note, not just the last
    // one, and so edits arriving during a full run aren't dropped or raced.
    this.pending = new Set();

    await this.loadStore();

    this.registerView(VIEW_TYPE, (leaf) => new ConnectionsView(leaf, this));
    this.addRibbonIcon('waypoints', 'Local Connections', () => this.activateView());

    this.addCommand({
      id: 'open-panel',
      name: 'Open Local Connections panel',
      callback: () => this.activateView(),
    });
    // No default hotkey: Obsidian's guidelines ask plugins not to claim keys.
    // Assign one in Settings -> Hotkeys (e.g. Ctrl/Cmd+Shift+S).
    this.addCommand({
      id: 'open-search-window',
      name: 'Open semantic search window',
      callback: () => this.openSearchWindow(),
    });
    this.addCommand({
      id: 'reembed-all',
      name: 'Re-embed entire vault',
      callback: () => this.reembedAll(),
    });
    this.addCommand({
      id: 'choose-folders',
      name: 'Choose folders to index',
      callback: () => this.openFolderPrompt(),
    });
    this.addCommand({
      id: 'toggle-pause-embedding',
      name: 'Pause / resume embedding',
      callback: () => this.togglePause(),
    });

    this.addSettingTab(new LocalConnectionsSettingTab(this.app, this));

    // Right-click on selected text in a note: search for it in the search window.
    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, editor, view) => {
        const selection = editor && editor.getSelection ? editor.getSelection() : '';
        if (!selection || !selection.trim()) return;
        const from = view && view.file ? view.file.path : null;
        menu.addItem((item) => item
          .setTitle('Semantically search this')
          .setIcon('search')
          .onClick(() => this.searchSelection(selection, from)));
      })
    );

    this.registerEvent(
      this.app.workspace.on('active-leaf-change', liveDebounce(() => {
        this.refreshView();
      }, 'SWITCH_DEBOUNCE_MS', true))
    );

    // Note edits. The debounced callback only ever fires with the LAST file of a
    // burst, so we must not embed straight from its argument — a vault-wide
    // find/replace touching 300 notes would re-embed exactly one and silently
    // leave the other 299 stale. Instead every modify event records its path
    // immediately (undebounced), and the debounce merely schedules a flush of
    // the whole accumulated set.
    const flushPending = liveDebounce(() => { this.flushPending(); },
      'MODIFY_DEBOUNCE_MS', true);
    this.registerEvent(
      this.app.vault.on('modify', (file) => this.handleTouched(file, flushPending))
    );

    // Newly created notes. A note you create by hand is empty (below
    // MIN_NOTE_CHARS) and gets indexed when you type into it — but a note that
    // arrives with content already in it (sync, an external script, a file
    // moved in) fires only `create`, never `modify`, so without this it would
    // stay unindexed until the next restart.
    this.registerEvent(
      this.app.vault.on('create', (file) => this.handleTouched(file, flushPending))
    );

    // If a note is deleted, drop it from the store and every queue immediately
    // (cheap, keeps results correct even while paused).
    this.registerEvent(
      this.app.vault.on('delete', (file) => this.handleDelete(file))
    );

    // On rename: move the vector to the new path, then re-embed just this one
    // file. A rename changes the title, so titleVec + noteVec are stale — but
    // bodyVec and every block vector are reused via the body hash, so this costs
    // ~2 embeds and is instant. It's event-driven (Obsidian hands us the exact
    // file), so there's no scanning or polling.
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => this.handleRename(file, oldPath))
    );

    this.app.workspace.onLayoutReady(() => {
      // Nothing chosen yet: stay idle (the panel shows "Paused" and a "Choose
      // folders" button). Pop the chooser up on its own only the very first
      // time, so dismissing it doesn't mean seeing it on every launch.
      if (!this.hasFolders()) {
        if (!this.folderPrompted) {
          this.folderPrompted = true;
          this.saveSettings();
          this.openFolderPrompt();
        }
        return;
      }
      if (!this.paused) this.embedVault(false);
      else this.vaultScanOwed = true; // run it on resume instead
    });
  }

  // Rename handling, kept as a method so it can be exercised directly.
  async handleRename(file, oldPath) {
        // Folder rename: Obsidian may report only the folder, leaving every
        // child entry keyed under its old path. Those become orphans — dropped
        // by the next full-vault prune, which means the whole folder gets
        // re-embedded from scratch. Re-key them instead so the vectors survive.
        if (!(file instanceof TFile)) {
          this.remapFolder(oldPath, file.path);
          this.refreshView();
          return;
        }
        const moved = this.store[oldPath];
        if (moved && oldPath !== file.path) {
          this.store[file.path] = moved;
          delete this.store[oldPath];
        }
        if (this.dirtyWhilePaused.has(oldPath)) {
          this.dirtyWhilePaused.delete(oldPath);
          this.dirtyWhilePaused.add(file.path);
        }
        if (file.extension !== 'md') { this.refreshView(); return; }
        // Nothing picked to index: keep the (moved) entry as-is, embed nothing.
        if (!this.hasFolders()) { this.refreshView(); return; }

        // Renamed out of the allowlist (moved into an excluded folder): the moved
        // entry would otherwise linger as a ghost, still showing up in results
        // even though the note is no longer meant to be indexed.
        if (this.isExcluded(file)) {
          delete this.store[file.path];
          this.dirtyWhilePaused.delete(file.path);
          this.pending.delete(file.path);
          this.refreshView();
          return;
        }
        if (this.paused) {
          // Catch it up on resume rather than embedding while paused.
          this.dirtyWhilePaused.add(file.path);
          this.refreshView();
          return;
        }
        // A rename doesn't change mtime, so clear it to bypass the fast-path and
        // let the title-dependent vectors refresh.
        if (moved) moved.mtime = null;
        // Route through the pending set so this can't race a full vault run.
        this.pending.add(file.path);
        await this.flushPending();
        this.refreshView();
  }

  // Obsidian unregisters our event listeners, but a debounce scheduled just
  // before unload can still fire. This flag stops that late callback from
  // embedding and writing the store on behalf of a plugin instance that is no
  // longer active (which could otherwise fight a freshly re-enabled instance).
  onunload() {
    this.unloaded = true;
  }

  async togglePause() {
    // Nothing to resume into: ask for folders. "Start indexing" in the pop-up
    // then resumes for real.
    if (!this.hasFolders()) { this.openFolderPrompt(); return; }
    this.paused = !this.paused;
    await this.saveSettings();
    if (this.paused) {
      this.refreshView();
    } else {
      // Resume: clear the stale "Paused" banner right away, before we start
      // catching up, so the panel reflects that embedding is now running.
      this.refreshView();
      // A full-vault pass was cut short by the pause (or skipped because we
      // started paused): finish it. Notes already embedded hit the mtime fast
      // path, so this only does the remaining work — and it covers everything
      // edited while paused too. Without this the rest of the vault stayed
      // unembedded until the next app restart.
      if (this.vaultScanOwed) {
        for (const p of this.dirtyWhilePaused) this.pending.add(p);
        this.dirtyWhilePaused.clear();
        if (!this.embedding) await this.embedVault(false);
        // else: the active run calls flushPending() when it ends, which picks
        // the owed pass back up.
        this.refreshView();
        return;
      }
      // Only embed what changed while paused — no full-vault rescan.
      const dirty = [...this.dirtyWhilePaused];
      this.dirtyWhilePaused.clear();
      if (dirty.length === 0) {
        this.refreshView();
      } else if (this.embedding) {
        // A run is already going (e.g. paused and resumed in quick succession).
        // embedPaths would bail out and the dirty list would be lost, so hand
        // the work to the pending set — the active run flushes it when it ends.
        for (const p of dirty) this.pending.add(p);
        this.refreshView();
      } else {
        await this.embedPaths(dirty);
        this.refreshView();
      }
    }
  }

  // A note was created or edited: queue it and schedule a flush. Paused edits go
  // to the catch-up set instead. Shared by the create and modify events.
  handleTouched(file, schedule) {
    if (!(file instanceof TFile) || file.extension !== 'md') return;
    // Only queue notes we actually index. Without this, a vault-wide edit while
    // paused floods dirtyWhilePaused with every file in the vault, so resume
    // shows "catching up X/738" and wastes time on notes outside the allowlist
    // (embedFile skips them, but they still inflate the count and the work).
    if (this.isExcluded(file)) return;
    if (this.paused) { this.dirtyWhilePaused.add(file.path); return; }
    this.pending.add(file.path);
    if (schedule) schedule();
  }

  // A note or folder was deleted: forget it everywhere.
  handleDelete(file) {
    if (file instanceof TFile) {
      delete this.store[file.path];
      this.dirtyWhilePaused.delete(file.path);
      this.pending.delete(file.path);
      this.refreshView();
      return;
    }
    // Folder deleted: drop every entry beneath it, otherwise those vectors
    // linger until the next full-vault prune.
    if (file && file.path) this.purgeFolder(file.path);
    this.refreshView();
  }

  // Move every cached entry under `oldDir` to sit under `newDir` instead, so a
  // folder rename doesn't throw away vectors for all the notes inside it. Also
  // re-keys the dirty/pending sets so queued work still points somewhere real.
  remapFolder(oldDir, newDir) {
    if (!oldDir || !newDir || oldDir === newDir) return;
    const prefix = oldDir + '/';
    const rekey = (p) => (p.startsWith(prefix) ? newDir + '/' + p.slice(prefix.length) : null);
    for (const path of Object.keys(this.store)) {
      const next = rekey(path);
      if (!next) continue;
      this.store[next] = this.store[path];
      delete this.store[path];
    }
    for (const set of [this.dirtyWhilePaused, this.pending]) {
      for (const path of [...set]) {
        const next = rekey(path);
        if (!next) continue;
        set.delete(path);
        set.add(next);
      }
    }
    // Keep the folder allowlist pointing at the renamed folder. Without this,
    // renaming an indexed folder silently un-indexed it: the next vault pass
    // pruned every note inside, and re-including it meant embedding it all again.
    let foldersChanged = false;
    TUNABLES.INCLUDED_FOLDERS = TUNABLES.INCLUDED_FOLDERS.map((f) => {
      const next = f === oldDir ? newDir : rekey(f);
      if (next) { foldersChanged = true; return next; }
      return f;
    });
    if (foldersChanged) this.saveSettings();
  }

  // Ask for a vault pass after the folder allowlist changed. Never drops the
  // request: while paused it waits for resume, and while a pass is already
  // running it is picked up again when that pass ends (via vaultScanOwed in
  // flushPending), so a folder ticked mid-run still gets indexed.
  requestVaultScan() {
    if (this.unloaded) return;
    if (!this.hasFolders()) { this.refreshView(); return; }
    if (this.paused || this.embedding) {
      this.vaultScanOwed = true;
      if (this.paused) new Notice('Local Connections: folders saved. They\u2019ll be indexed when you resume.');
      this.refreshView();
      return;
    }
    this.embedVault(false);
  }

  // How much is indexed, shown at the top of the settings tab. One pass over
  // the index adding up paragraph counts: about 3 ms at 10k notes, run only
  // when the settings tab opens. Memory is an estimate (each vector is 1,024
  // float32s at 4 bytes, plus paragraph text), not a measurement.
  storeStats() {
    let notes = 0, paragraphs = 0, vectors = 0, chars = 0;
    for (const entry of Object.values(this.store || {})) {
      if (!entry) continue;
      notes++;
      if (entry.noteVec) vectors++;
      if (entry.bodyVec) vectors++;
      if (entry.titleVec) vectors++;
      for (const b of entry.blocks || []) {
        paragraphs++;
        if (b.vec) vectors++;
        chars += b.text ? b.text.length : 0;
      }
    }
    const dim = TUNABLES.EXPECTED_DIM || 1024;
    const mb = (vectors * dim * 4 + chars * 2) / (1024 * 1024);
    const fmt = (n) => n.toLocaleString('en-US');
    return {
      notes, paragraphs, mb,
      text: `${fmt(notes)} ${notes === 1 ? 'note' : 'notes'} \u00B7 ${fmt(paragraphs)} ${paragraphs === 1 ? 'paragraph' : 'paragraphs'} indexed (\u2248 ${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB in memory)`,
    };
  }

  // Has the user picked anything to index? With nothing picked, every note is
  // excluded, so a vault pass would prune the whole index: embedVault refuses
  // to run, and the panel asks for folders instead.
  hasFolders() {
    return Array.isArray(TUNABLES.INCLUDED_FOLDERS) && TUNABLES.INCLUDED_FOLDERS.length > 0;
  }

  // The "choose folders" pop-up. At most one at a time, so the first-launch
  // prompt, the Paused button and the panel's button can't stack copies of it.
  openFolderPrompt() {
    if (this.unloaded || this.folderModal) return;
    this.folderModal = new FolderPromptModal(this.app, this);
    this.folderModal.open();
  }

  // Re-embed everything (button and command). With no folders there's nothing
  // to rebuild, and force-clearing the store first would just lose it.
  reembedAll() {
    if (!this.hasFolders()) { this.openFolderPrompt(); return false; }
    this.embedVault(true);
    return true;
  }

  // Drop every cached entry (and queued path) beneath a deleted folder.
  purgeFolder(dir) {
    const prefix = dir + '/';
    for (const path of Object.keys(this.store)) {
      if (path.startsWith(prefix)) delete this.store[path];
    }
    for (const set of [this.dirtyWhilePaused, this.pending]) {
      for (const path of [...set]) if (path.startsWith(prefix)) set.delete(path);
    }
  }

  // Embed everything recorded in the pending set.
  //
  // Deliberately a no-op while another run is in flight: embedVault (and
  // embedPaths) mutate this.store and prune it, so embedding concurrently could
  // drop a just-written entry. The paths stay in `pending` and the run calls
  // flushPending() when it finishes, so nothing is lost — it's deferred, not
  // dropped. Paused is handled the same way, via dirtyWhilePaused.
  async flushPending() {
    if (this.unloaded) return;
    if (this.embedding) return;   // a full run is going; it'll flush us afterwards
    // Model setting changed since the cache was built: embedding just these
    // notes would mix two models' vectors. Hold them (still queued) until a
    // re-embed or restart rebuilds the cache, or the setting is changed back.
    // Not auto-rebuilding here on purpose: the model field commits on every
    // keystroke, and a half-typed name must not wipe the cache.
    if (this.storeModel !== TUNABLES.MODEL) return;
    // An interrupted vault pass is still owed: run it (it embeds every pending
    // path along the way, and flushes anything left over when it ends). Checked
    // before the empty-queue bail-out, since the owed pass may be all there is.
    if (this.vaultScanOwed && !this.paused) return this.embedVault(false);
    if (this.pending.size === 0) return;
    if (this.paused) {
      for (const p of this.pending) this.dirtyWhilePaused.add(p);
      this.pending.clear();
      return;
    }
    this.embedding = true;
    try {
      // Drain in a loop: edits that land *while* we're embedding go back into
      // `pending`, and would otherwise sit there unnoticed until the next event
      // or a restart. Keep going until the set is genuinely empty.
      //
      // Bounded so that a pathological feedback loop (something re-queuing a
      // path every time we embed it — e.g. a plugin rewriting files on save)
      // can't spin forever. Leftovers stay queued for the next flush.
      let rounds = 0;
      let done = 0;
      while (this.pending.size > 0 && !this.paused && !this.unloaded && rounds++ < 100) {
        const paths = [...this.pending];
        this.pending.clear();
        let failed = false;
        for (const path of paths) {
          const file = this.app.vault.getAbstractFileByPath(path);
          if (!(file instanceof TFile) || file.extension !== 'md') continue;
          const progress = this.makeBlockProgress(
            `Local Connections: re-embedding ${file.basename}`);
          try {
            await this.embedFile(file, progress);
          } catch (e) {
            new Notice(`Local Connections: embed failed — ${this.embedError}`);
            failed = true;
            break;
          } finally {
            progress.finish(); // never leave a progress notice stuck on screen
          }
          // Flush periodically so a big drain (e.g. a bulk edit) is crash-safe.
          if (++done % TUNABLES.SAVE_EVERY_N === 0) await this.saveStore();
        }
        if (failed) break;
      }
      await this.saveStore();
    } finally {
      this.embedding = false;
      this.refreshView();
    }
  }

  // Embed a specific list of file paths (used on resume). Skips the full-vault
  // walk entirely, so cost scales with how much you edited, not vault size.
  async embedPaths(paths) {
    if (this.unloaded) return;
    if (this.embedding) {
      // Don't drop the work — hand it to the pending set, which the active run
      // flushes when it finishes.
      for (const p of paths) this.pending.add(p);
      return;
    }
    if (this.storeModel !== TUNABLES.MODEL) { // see flushPending
      for (const p of paths) this.pending.add(p);
      return;
    }
    this.embedding = true;
    this.embedError = null;
    let done = 0;
    const total = paths.length;
    const notice = new Notice(`Local Connections: catching up 0/${total}`, 0);
    let stoppedByPause = false;
    try {
      for (let i = 0; i < paths.length; i++) {
        const path = paths[i];
        if (this.paused) {
          // User paused again mid-catchup: hand the rest back to the paused set
          // so the next resume picks them up instead of silently dropping them.
          for (const p of paths.slice(i)) this.dirtyWhilePaused.add(p);
          stoppedByPause = true;
          break;
        }
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile) || file.extension !== 'md') continue;
        notice.setMessage(`Local Connections: catching up ${done}/${total}`);
        const progress = this.makeBlockProgress(
          `Local Connections: catching up ${done}/${total}`,
          (msg) => notice.setMessage(msg)
        );
        try {
          await this.embedFile(file, progress);
        } catch (e) {
          notice.setMessage(`Local Connections: embed failed \u2014 ${this.embedError}`);
          setTimeout(() => notice.hide(), 8000);
          break;
        } finally {
          progress.finish();
        }
        done++;
        // Flush to disk as we go, exactly like embedVault. Without this a long
        // catch-up wrote nothing until the very end, so closing Obsidian
        // part-way lost all of it.
        if (done % TUNABLES.SAVE_EVERY_N === 0) await this.saveStore();
      }
      await this.saveStore();
      if (stoppedByPause) {
        notice.setMessage(`Local Connections: paused at ${done}/${total}. Resume to continue.`);
        setTimeout(() => notice.hide(), 4000);
      } else if (!this.embedError) {
        notice.setMessage(`Local Connections: caught up (${done}/${total}).`);
        setTimeout(() => notice.hide(), 3000);
      }
    } finally {
      this.embedding = false;
      this.refreshView();
      this.flushPending(); // anything queued while we ran
    }
  }

  // Settings ARE overrides for TUNABLES keys (plus `paused`). Everything in the
  // code reads TUNABLES.X, so loading just overlays saved values onto TUNABLES;
  // no other code needs to know settings exist. Defaults are the literals in the
  // TUNABLES block (captured in TUNABLE_DEFAULTS before this overlay runs).
  async loadSettings() {
    const saved = (await this.loadData()) || {};
    this.applySettings(saved);
  }

  applySettings(saved) {
    for (const item of SETTINGS_ITEMS) {
      if (saved[item.key] !== undefined) {
        TUNABLES[item.key] = coerceSetting(item, saved[item.key], TUNABLE_DEFAULTS[item.key]);
      }
    }
    this.paused = !!saved.paused;
    this.folderPrompted = !!saved.folderPrompted;
  }

  // The persisted shape: every schema key's current TUNABLES value, plus paused.
  collectSettings() {
    const out = { paused: this.paused, folderPrompted: !!this.folderPrompted };
    for (const item of SETTINGS_ITEMS) out[item.key] = TUNABLES[item.key];
    return out;
  }

  async saveSettings() {
    await this.saveData(this.collectSettings());
  }

  // Restore every setting to its literal default (used by the settings tab).
  // The folder choice is kept: it's what you index, not a tuning knob, and
  // resetting it would leave nothing selected.
  async resetSettings() {
    for (const item of SETTINGS_ITEMS) {
      if (item.key === 'INCLUDED_FOLDERS') continue;
      const def = TUNABLE_DEFAULTS[item.key];
      TUNABLES[item.key] = Array.isArray(def) ? def.slice() : def;
    }
    await this.saveSettings();
  }

  get storeDir() {
    return `${this.app.vault.configDir}/plugins/local-connections`;
  }
  get storePath() { return `${this.storeDir}/vectors.bin`; }
  get tempStorePath() { return this.storePath + '.tmp'; }
  // Written by older versions; converted and removed at startup.
  get legacyJsonPath() { return `${this.storeDir}/vectors.json`; }
  get legacyJsonTmpPath() { return this.legacyJsonPath + '.tmp'; }

  async loadStore() {
    this.storeModel = TUNABLES.MODEL;
    const adapter = this.app.vault.adapter;

    // 1. The current file. If it's missing or fails its checks, fall back to
    //    the scratch file a save may have left behind (killed between writing
    //    it and swapping it in). Losing one save is fine; silently re-embedding
    //    the whole vault is not.
    let current = null;
    let fromScratch = false;
    for (const path of [this.storePath, this.tempStorePath]) {
      current = await this._readBin(path);
      if (current) { fromScratch = path !== this.storePath; break; }
    }

    // 2. An old vectors.json, if one is still around.
    const legacy = await this._loadLegacy();

    // The legacy file wins only if it's newer than what we have (no current
    // file yet, a conversion that never finished, or an older plugin version
    // was used in between). Otherwise it's a leftover.
    if (legacy && (!current || legacy.updatedAt > current.updatedAt)) {
      this.store = legacy.vectors;
      await this.convertLegacyStore(legacy);
      return;
    }

    this.store = current ? current.vectors : {};
    if (fromScratch) {
      // The scratch file was the only good copy: promote it now rather than
      // wait for the next save, or a launch before that would find nothing.
      // If that fails, it stays put and is recovered again next time.
      try {
        if (await adapter.exists(this.storePath)) await adapter.remove(this.storePath); // unusable anyway
        await adapter.rename(this.tempStorePath, this.storePath);
      } catch (e) { /* leave the scratch file for next time */ }
    } else {
      // Any leftover scratch file is stale by now.
      try { await adapter.remove(this.tempStorePath); } catch (e) { /* none */ }
    }
    if (current && legacy) await this._deleteLegacy(); // older leftover
  }

  // Read and fully validate vectors.bin (or its scratch copy). Returns
  // { vectors, updatedAt, floats } or null if absent, damaged, for another
  // model, or inconsistent in any way.
  async _readBin(path) {
    let buf;
    try { buf = await this.app.vault.adapter.readBinary(path); } catch (e) { return null; }
    return this._decodeBin(buf);
  }

  _decodeBin(buf) {
    try {
      // Some adapters hand back a typed view (e.g. a Node Buffer) rather than a
      // bare ArrayBuffer; take exactly its bytes.
      if (buf && ArrayBuffer.isView(buf)) buf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      if (!(buf instanceof ArrayBuffer) || buf.byteLength < BIN_HEADER) return null;
      const u8 = new Uint8Array(buf);
      for (let i = 0; i < 4; i++) if (u8[i] !== BIN_MAGIC[i]) return null;
      const dv = new DataView(buf);
      if (dv.getUint32(4, true) !== BIN_VERSION) return null;
      const metaLen = dv.getUint32(8, true);
      const count = dv.getUint32(12, true);
      const floatStart = (BIN_HEADER + metaLen + 3) & ~3;
      if (buf.byteLength !== floatStart + count * 4) return null; // truncated or padded
      const metaBytes = u8.subarray(BIN_HEADER, BIN_HEADER + metaLen);
      const words = new Uint32Array(buf, floatStart, count);
      if (storeChecksum(metaBytes, words) !== dv.getUint32(16, true)) return null;
      const meta = JSON.parse(new TextDecoder().decode(metaBytes));
      if (!meta || meta.format !== STORE_FORMAT || meta.floats !== count) return null;
      if (meta.model !== TUNABLES.MODEL || !meta.vectors || typeof meta.vectors !== 'object') return null;
      const floats = new Float32Array(buf, floatStart, count);
      if (!this._attachVectors(meta.vectors, floats)) return null;
      return { vectors: meta.vectors, updatedAt: Number(meta.updated_at) || 0, floats: count };
    } catch (e) {
      return null;
    }
  }

  // Replace every [offset, length] in `vectors` with a view into `floats`
  // (no copying). False if any reference is malformed or out of range.
  _attachVectors(vectors, floats) {
    const view = (ref) => {
      if (ref == null) return ref;
      if (!Array.isArray(ref) || ref.length !== 2) return undefined;
      const [o, n] = ref;
      if (!Number.isInteger(o) || !Number.isInteger(n) || o < 0 || n < 0 || o + n > floats.length) return undefined;
      return floats.subarray(o, o + n);
    };
    for (const entry of Object.values(vectors)) {
      if (!entry || typeof entry !== 'object') return false;
      for (const k of ['noteVec', 'bodyVec', 'titleVec']) {
        if (!(k in entry)) continue;
        const v = view(entry[k]);
        if (v === undefined) return false;
        entry[k] = v;
      }
      for (const blk of Array.isArray(entry.blocks) ? entry.blocks : []) {
        if (!blk || !('vec' in blk)) continue;
        const v = view(blk.vec);
        if (v === undefined) return false;
        blk.vec = v;
      }
    }
    return true;
  }

  // ----- older vectors.json stores -----

  // Load vectors.json (or its scratch copy) as written by an older version.
  // Returns { vectors, updatedAt, format, path } or null.
  async _loadLegacy() {
    for (const path of [this.legacyJsonPath, this.legacyJsonTmpPath]) {
      const parsed = await this._readJson(path);
      if (!parsed) continue;
      const vectors = await this._decodeLegacy(parsed);
      if (vectors) return { vectors, updatedAt: Number(parsed.updated_at) || 0, path };
    }
    return null;
  }

  async _readJson(path) {
    try {
      return JSON.parse(await this.app.vault.adapter.read(path));
    } catch (e) {
      return null;
    }
  }

  // Turn a parsed legacy vectors.json into an in-memory store (every vector a
  // Float32Array), or null if it can't be used. Every released version before
  // 1.3.0 wrote format 4: vectors inline as JSON arrays. Anything else is
  // ignored (left on disk untouched, never deleted).
  async _decodeLegacy(parsed) {
    if (!parsed || typeof parsed !== 'object' || parsed.format !== 4) return null;
    if (parsed.model !== TUNABLES.MODEL || !parsed.vectors || typeof parsed.vectors !== 'object') return null;
    const vectors = parsed.vectors;
    const f32 = (v) => (Array.isArray(v) ? Float32Array.from(v) : v);
    for (const entry of Object.values(vectors)) {
      if (!entry || typeof entry !== 'object') return null;
      for (const k of ['noteVec', 'bodyVec', 'titleVec']) if (k in entry) entry[k] = f32(entry[k]);
      for (const blk of Array.isArray(entry.blocks) ? entry.blocks : []) if (blk && 'vec' in blk) blk.vec = f32(blk.vec);
    }
    return vectors;
  }

  // One-time conversion of an old vectors.json to vectors.bin. The old file is
  // deleted only after the new one has been written, read back from disk, and
  // compared with the old file, re-read independently: every note, every
  // metadata field and every single number, bit for bit. If anything differs
  // (or can't be checked), the old file stays, vectors.bin is removed, and
  // nothing is saved for the rest of the session, so the old file is still
  // the source of truth and the conversion is retried next launch.
  async convertLegacyStore(legacy) {
    let result;
    try {
      result = await this._writeAndVerify(legacy);
    } catch (e) {
      result = { ok: false, reason: e && e.message ? e.message : String(e) };
    }
    if (result.ok) {
      await this._deleteLegacy();
      console.info(`[Local Connections] converted vectors.json to vectors.bin; verified ${result.checked} vectors`);
      new Notice(`Local Connections: index converted to the new format (${result.checked.toLocaleString('en-US')} vectors checked).`, 6000);
      return true;
    }
    console.error('[Local Connections] index conversion failed verification; keeping vectors.json:', result.reason);
    this._saveBlocked = true;
    try { await this.app.vault.adapter.remove(this.storePath); } catch (e) { /* may not exist */ }
    new Notice('Local Connections: couldn’t verify the converted index, so the old file was kept. It’ll try again next launch.', 10000);
    return false;
  }

  async _writeAndVerify(legacy) {
    // 1. Write vectors.bin from the store loaded out of the old file.
    if (!(await this._doSaveStore())) return { ok: false, reason: 'writing vectors.bin failed' };

    // 2. Read it back from disk, through the normal validating loader.
    const disk = await this._readBin(this.storePath);
    if (!disk) return { ok: false, reason: 'vectors.bin could not be read back' };

    // 3. Decode the old file again from scratch and compare everything.
    const fresh = await this._decodeLegacy(await this._readJson(legacy.path));
    if (!fresh) return { ok: false, reason: 'old file could not be re-read' };
    const cmp = compareStores(fresh, disk.vectors);
    if (!cmp.ok) return { ok: false, reason: cmp.reason };

    // 4. Also check every float against the original JSON number itself
    //    (catches a fault in the conversion step, which steps 1-3 share).
    const raw = await this._readJson(legacy.path);
    const r = compareRawNumbers(raw && raw.vectors, disk.vectors);
    if (!r.ok) return { ok: false, reason: r.reason };
    return { ok: true, checked: cmp.vectors };
  }

  // Remove vectors.json and its scratch copy.
  async _deleteLegacy() {
    const adapter = this.app.vault.adapter;
    for (const path of [this.legacyJsonPath, this.legacyJsonTmpPath]) {
      try { if (await adapter.exists(path)) await adapter.remove(path); } catch (e) { /* retried next launch */ }
    }
  }

  // Persist the vector store.
  //
  // Two protections, both learned the hard way:
  //
  // 1. ATOMIC WRITE. vectors.bin can be hundreds of MB, so a plain overwrite has a
  //    real window where the process can die mid-write, leaving a truncated file
  //    that won't parse — which makes the next launch silently discard the whole
  //    cache and re-embed the entire vault. Instead we write a .tmp file and
  //    rename it over the real one. A rename is atomic: if we're killed, the
  //    worst case is a stale-but-valid vectors.bin plus a junk .tmp.
  //
  // 2. ONE WRITER AT A TIME. Several paths save (the vault run every N notes, the
  //    modify handler, rename, resume). Overlapping writes would interleave into
  //    the same .tmp and corrupt it, defeating protection 1. Saves are therefore
  //    serialized: a save requested while one is in flight is coalesced into a
  //    single follow-up run (the store is a snapshot of current state anyway, so
  //    collapsing several pending saves into one loses nothing).
  async saveStore() {
    // Mark that the current store state needs writing, then either join the
    // in-flight save or start one. The runner loops while more saves have been
    // requested, so awaiting saveStore() always resolves AFTER a write that
    // included your changes — callers can rely on "it's on disk now".
    this._saveQueued = true;
    if (this._saving) return this._saving;
    this._saving = (async () => {
      while (this._saveQueued) {
        this._saveQueued = false;
        await this._doSaveStore();
      }
    })();
    try {
      await this._saving;
    } finally {
      this._saving = null;
    }
  }

  // Lay the store out as vectors.bin (see the layout above STORE_FORMAT).
  // Two passes over the store: the first assigns every vector its offset (so
  // the metadata can be written), the second copies the numbers straight into
  // the output buffer — no intermediate copy of all the floats.
  _encodeStore() {
    const order = [];
    let total = 0;
    const ref = (v) => {
      if (!v) return v; // null stays null (e.g. an over-length note's noteVec)
      order.push(v);
      const r = [total, v.length];
      total += v.length;
      return r;
    };
    const vectors = {};
    for (const [path, entry] of Object.entries(this.store)) {
      if (!entry) continue;
      const out = Object.assign({}, entry);
      for (const k of ['noteVec', 'bodyVec', 'titleVec']) if (k in entry) out[k] = ref(entry[k]);
      if (Array.isArray(entry.blocks)) {
        out.blocks = entry.blocks.map((blk) => (blk && 'vec' in blk ? Object.assign({}, blk, { vec: ref(blk.vec) }) : blk));
      }
      vectors[path] = out;
    }
    const metaBytes = new TextEncoder().encode(JSON.stringify({
      model: this.storeModel || TUNABLES.MODEL,
      format: STORE_FORMAT,
      updated_at: Date.now(),
      floats: total,
      vectors,
    }));
    const floatStart = (BIN_HEADER + metaBytes.length + 3) & ~3;
    const buf = new ArrayBuffer(floatStart + total * 4);
    const u8 = new Uint8Array(buf);
    u8.set(BIN_MAGIC, 0);
    u8.set(metaBytes, BIN_HEADER);
    const floats = new Float32Array(buf, floatStart, total);
    let at = 0;
    for (const v of order) { floats.set(v, at); at += v.length; }
    const dv = new DataView(buf);
    dv.setUint32(4, BIN_VERSION, true);
    dv.setUint32(8, metaBytes.length, true);
    dv.setUint32(12, total, true);
    dv.setUint32(16, storeChecksum(metaBytes, new Uint32Array(buf, floatStart, total)), true);
    return buf;
  }

  // Returns true once vectors.bin on disk holds the current store.
  async _doSaveStore() {
    // A conversion that failed its checks: the old vectors.json is still the
    // source of truth, so don't write anything until it's retried next launch.
    if (this._saveBlocked) return false;
    const adapter = this.app.vault.adapter;
    let buf;
    try {
      buf = this._encodeStore();
    } catch (e) {
      console.error('[Local Connections] failed to encode vector store', e);
      return false;
    }
    try {
      // Write to a scratch file first, then swap it in.
      await adapter.writeBinary(this.tempStorePath, buf);
      if (adapter.rename) {
        try {
          // Preferred: a single atomic swap, no window where the real file is missing.
          await adapter.rename(this.tempStorePath, this.storePath);
        } catch (e) {
          // Some adapters refuse to rename onto an existing file. Only then do we
          // clear the target first. This leaves a brief window where vectors.bin
          // is absent — loadStore() can recover from the .tmp if we die here.
          await adapter.remove(this.storePath);
          await adapter.rename(this.tempStorePath, this.storePath);
        }
      } else {
        // No rename support: fall back to a direct write.
        await adapter.writeBinary(this.storePath, buf);
        try { await adapter.remove(this.tempStorePath); } catch (e) { /* ignore */ }
      }
      return true;
    } catch (e) {
      console.error('[Local Connections] failed to save vector store', e);
      // If vectors.bin is gone (we cleared it for a rename that then failed),
      // the scratch file is the only copy: keep it, and loadStore() recovers
      // from it. Otherwise the file on disk is untouched and valid, so drop
      // the half-done scratch file.
      let realExists = true;
      try { realExists = await adapter.exists(this.storePath); } catch (e2) { /* assume it does */ }
      if (realExists) {
        try { await adapter.remove(this.tempStorePath); } catch (e2) { /* ignore */ }
      }
      return false;
    }
  }

  isExcluded(file) {
    // Allowlist: embed ONLY notes whose path sits under one of these folders.
    // "/" stands for the whole vault (including notes at the vault root).
    return !TUNABLES.INCLUDED_FOLDERS.some((f) => f === '/' || file.path.startsWith(f + '/'));
  }

  // Build an onBatch(done, total) callback that surfaces per-block progress for
  // a single large re-embed (e.g. a long transcript) via a Notice. Small notes
  // (< BATCH_SIZE inputs, i.e. a single request) show nothing — no flashing on
  // ordinary edits. `update` lets a caller prefix its own file-level counter.
  makeBlockProgress(prefix, update) {
    let notice = null;
    const cb = (done, total) => {
      if (total <= TUNABLES.BATCH_SIZE) return; // fits in one request — stay quiet
      const msg = `${prefix} (blocks ${done}/${total})`;
      if (update) { update(msg); return; }
      if (!notice) notice = new Notice(msg, 0);
      else notice.setMessage(msg);
      if (done >= total) { const n = notice; notice = null; setTimeout(() => n.hide(), 1500); }
    };
    // Callers MUST call finish() in a finally. The notice is created with a
    // duration of 0 (never auto-dismisses), so if an embed throws part-way
    // through a big note the progress notice would otherwise stay on screen
    // forever with no way to clear it.
    cb.finish = () => {
      if (notice) { notice.hide(); notice = null; }
    };
    return cb;
  }

  // POST to Ollama with a timeout, so a hung server surfaces as an error instead
  // of blocking the embed loop forever.
  async _postEmbed(url, input) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller && TUNABLES.REQUEST_TIMEOUT_MS > 0
      ? setTimeout(() => controller.abort(), TUNABLES.REQUEST_TIMEOUT_MS)
      : null;
    try {
      const opts = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: TUNABLES.MODEL, input }),
      };
      if (controller) opts.signal = controller.signal;
      return await fetch(url, opts);
    } catch (e) {
      if (e && e.name === 'AbortError') {
        throw new Error(`Ollama did not respond within ${TUNABLES.REQUEST_TIMEOUT_MS}ms`);
      }
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Reject a vector whose width isn't what the rest of the store uses. Mixing
  // dimensions is silent poison: cosine() returns -1 for mismatched lengths, so
  // affected notes simply stop matching anything, with no error anywhere.
  // Also converts it to a Float32Array, the in-memory (and on-disk) form of
  // every vector: half the memory of a plain array of doubles, and the model's
  // own precision anyway.
  _checkDim(vec) {
    const want = TUNABLES.EXPECTED_DIM;
    if (!Array.isArray(vec)) throw new Error('Ollama returned a non-array embedding');
    if (want && vec.length !== want) {
      throw new Error(
        `Ollama returned a ${vec.length}-dim embedding, expected ${want}. ` +
        `Wrong model, or "${TUNABLES.MODEL}" changed — re-embed the vault after fixing it.`
      );
    }
    return Float32Array.from(vec);
  }

  async embedText(text) {
    const url = `${TUNABLES.OLLAMA_HOST.replace(/\/$/, '')}/api/embed`;
    const resp = await this._postEmbed(url, text);
    if (!resp.ok) throw new Error(`Ollama responded ${resp.status}`);
    const data = await resp.json();
    if (Array.isArray(data.embeddings) && data.embeddings.length) return this._checkDim(data.embeddings[0]);
    if (Array.isArray(data.embedding)) return this._checkDim(data.embedding);
    throw new Error('Unexpected embedding response shape');
  }

  // Embed many inputs, sent to Ollama in chunks of BATCH_SIZE (its /api/embed
  // accepts an array in "input" and returns embeddings in order). Results are
  // concatenated in input order. onProgress(done, total) fires after each chunk.
  // If a chunk fails, the error propagates and NO partial result is returned —
  // the caller leaves the note's previous cache entry untouched.
  async embedBatch(texts, onProgress) {
    if (texts.length === 0) return [];
    const url = `${TUNABLES.OLLAMA_HOST.replace(/\/$/, '')}/api/embed`;
    const out = [];
    for (let i = 0; i < texts.length; i += TUNABLES.BATCH_SIZE) {
      const chunk = texts.slice(i, i + TUNABLES.BATCH_SIZE);
      const resp = await this._postEmbed(url, chunk);
      if (!resp.ok) throw new Error(`Ollama responded ${resp.status}`);
      const data = await resp.json();
      if (Array.isArray(data.embeddings) && data.embeddings.length === chunk.length) {
        for (const v of data.embeddings) out.push(this._checkDim(v));
      } else {
        // shape mismatch — fall back to one request per item for this chunk
        for (const t of chunk) out.push(await this.embedText(t));
      }
      if (onProgress) onProgress(out.length, texts.length);
    }
    return out;
  }

  // Embed one file. onBatch(done, total) (optional) reports progress in terms of
  // inputs actually sent to Ollama this run — so a one-word edit to a 570-block
  // note reports "1/1", not "1/570", because unchanged blocks are reused.
  async embedFile(file, onBatch) {
    if (this.isExcluded(file)) return;

    // Fast path: if the file's modification time matches what we stored AND we
    // already have a title vector AND the entry was built with the current
    // cleaning rules, nothing can have changed — skip the read + clean + hash
    // entirely. The CLEAN_VERSION check is what makes a change to
    // splitIntoBlocks() actually propagate to already-cached notes.
    const mtime = file.stat ? file.stat.mtime : null;
    const existingEntry = this.store[file.path];
    if (
      existingEntry && existingEntry.titleVec &&
      existingEntry.clean === CLEAN_VERSION &&
      mtime != null && existingEntry.mtime === mtime
    ) {
      return;
    }

    let content;
    try {
      content = await this.app.vault.cachedRead(file);
    } catch (e) {
      return;
    }

    const noteBody = noteBodyForEmbedding(content);
    if (noteBody.length < TUNABLES.MIN_NOTE_CHARS) {
      delete this.store[file.path];
      return;
    }

    const title = file.basename;
    const blocks = splitIntoBlocks(content);

    // Per-field content hashes (cheap string hashes, no network). A single
    // bodyHash covers the body AND every block's content/order, so change
    // detection is two comparisons regardless of paragraph count.
    const titleHash = hashString(title);
    const bodyHash = hashString(noteBody);

    const existing = this.store[file.path];
    const titleUnchanged = !!(existing && existing.titleHash === titleHash);
    const bodyUnchanged = !!(existing && existing.bodyHash === bodyHash);

    // Size gates: skip a vector the model would silently truncate. noteVec
    // embeds title+body (for whole-note similarity + search); bodyVec embeds the
    // body alone (for title-vs-body drift). Both null for over-length docs.
    const wholeNoteInput = title + '\n\n' + noteBody;
    const wantNoteVec = wholeNoteInput.length <= TUNABLES.NOTE_EMBED_MAX_CHARS;
    const wantBodyVec = noteBody.length <= TUNABLES.NOTE_EMBED_MAX_CHARS;

    // Reuse cached block vectors by text: only new/changed blocks get embedded.
    const reuse = new Map();
    if (existing && Array.isArray(existing.blocks)) {
      for (const b of existing.blocks) {
        if (b && typeof b.text === 'string') reuse.set(b.text, b.vec);
      }
    }

    // Build the embed queue, reusing every vector whose input is unchanged.
    const queue = [];

    // titleVec depends only on the title.
    let titleVec = (titleUnchanged && existing.titleVec) ? existing.titleVec : null;
    let titleQ = -1;
    if (!titleVec) { titleQ = queue.length; queue.push(title); }

    // noteVec depends on title AND body.
    let noteVec;
    let noteQ = -1;
    if (titleUnchanged && bodyUnchanged && 'noteVec' in existing) {
      noteVec = existing.noteVec;                 // vector or null, unchanged
    } else if (wantNoteVec) {
      noteQ = queue.length; queue.push(wholeNoteInput);
    } else {
      noteVec = null;
    }

    // Blocks: reuse unchanged ones by their text.
    const blockPlan = blocks.map((text) => {
      if (reuse.has(text)) return { text, vec: reuse.get(text) };
      const q = queue.length;
      queue.push(text);
      return { text, q };
    });

    // bodyVec depends only on the body. For a single-block note the body IS that
    // block, so we reuse the block's vector rather than embedding it again.
    let bodyVec;
    let bodyQ = -1;
    let bodyFromSingleBlock = false;
    if (bodyUnchanged && existing && 'bodyVec' in existing) {
      bodyVec = existing.bodyVec;                 // vector or null, unchanged
    } else if (!wantBodyVec) {
      bodyVec = null;
    } else if (blocks.length === 1) {
      bodyFromSingleBlock = true;                 // resolved after blocks embed
    } else {
      bodyQ = queue.length; queue.push(noteBody);
    }

    try {
      const vecs = await this.embedBatch(queue, onBatch);
      if (titleQ >= 0) titleVec = vecs[titleQ];
      if (noteQ >= 0) noteVec = vecs[noteQ];
      const blockEntries = blockPlan.map((b) => ({
        text: b.text,
        vec: b.q != null ? vecs[b.q] : b.vec,
      }));
      if (bodyFromSingleBlock) bodyVec = blockEntries[0].vec;
      else if (bodyQ >= 0) bodyVec = vecs[bodyQ];
      this.store[file.path] = {
        mtime, clean: CLEAN_VERSION,
        titleHash, bodyHash, titleVec, noteVec, bodyVec, blocks: blockEntries,
      };
      this.embedError = null;
    } catch (e) {
      this.embedError = e.message || String(e);
      console.error('[Local Connections] embed failed for', file.path, e);
      throw e;
    }
  }

  async embedVault(force) {
    if (this.unloaded) return;
    if (this.embedding) return;
    // No folders picked: every note counts as excluded, so this pass would
    // prune (or, forced, wipe) the entire index. Do nothing; the panel shows a
    // "Choose folders" prompt. Checked before the store is touched.
    if (!this.hasFolders()) { this.refreshView(); return; }
    this.embedding = true;
    this.embedError = null;
    this.vaultScanOwed = false; // set again below if a pause cuts this run short
    // A model change makes every cached vector incomparable with new ones (and
    // same-width models wouldn't even trip the dimension check), so treat it as
    // a forced rebuild rather than quietly mixing the two.
    if (force || this.storeModel !== TUNABLES.MODEL) {
      this.store = {};
      this.storeModel = TUNABLES.MODEL;
    }

    const files = this.app.vault.getMarkdownFiles().filter((f) => !this.isExcluded(f));
    const total = files.length;
    let done = 0, changed = 0;
    const notice = new Notice(`Local Connections: embedding 0/${total}`, 0);

    try {
      for (const file of files) {
        if (this.paused) {
          this.vaultScanOwed = true; // resume picks the pass back up
          notice.setMessage(`Local Connections: paused at ${done}/${total}. Resume to continue.`);
          await this.saveStore();
          setTimeout(() => notice.hide(), 4000);
          this.embedding = false;
          this.refreshView();
          return;
        }
        const before = this.store[file.path];
        const progress = this.makeBlockProgress(
          `Local Connections: embedding ${done}/${total}`,
          (msg) => notice.setMessage(msg)
        );
        try {
          await this.embedFile(file, progress);
        } catch (e) {
          notice.setMessage(
            `Local Connections: embedding failed \u2014 ${this.embedError}. Is Ollama running with "${TUNABLES.MODEL}"?`
          );
          this.embedding = false;
          this.refreshView();
          setTimeout(() => notice.hide(), 8000);
          return;
        }
        progress.finish();
        if (this.store[file.path] !== before) changed++;
        done++;
        if (done % 5 === 0 || done === total) {
          notice.setMessage(`Local Connections: embedding ${done}/${total}`);
        }
        // Periodically flush to disk so a crash/close mid-run doesn't lose all
        // progress. On next launch, cached notes are skipped instantly.
        if (done % TUNABLES.SAVE_EVERY_N === 0) {
          await this.saveStore();
        }
      }
      const live = new Set(files.map((f) => f.path));
      for (const p of Object.keys(this.store)) if (!live.has(p)) delete this.store[p];
      await this.saveStore();
      notice.setMessage(`Local Connections: ready (${total} notes, ${changed} updated).`);
      setTimeout(() => notice.hide(), 3000);
    } finally {
      this.embedding = false;
      this.refreshView();
      // Edits that arrived while this run was going were deferred, not dropped.
      this.flushPending();
    }
  }

  linkedTargetsFor(content) {
    return extractOutgoingLinks(content);
  }

  isLinked(otherFile, linkedSet) {
    if (!TUNABLES.EXCLUDE_LINKED_NOTES) return false;
    const basenameKey = otherFile.basename.toLowerCase();
    const pathKey = otherFile.path.replace(/\.md$/i, '').toLowerCase();
    return linkedSet.has(basenameKey) || linkedSet.has(pathKey);
  }

  // Whole-note similar notes.
  computeSimilarNotes(file, linkedSet) {
    const self = this.store[file.path];
    if (!self || !self.noteVec) return null;
    const out = [];
    for (const [path, entry] of Object.entries(this.store)) {
      if (path === file.path || !entry.noteVec) continue;
      const other = this.app.vault.getAbstractFileByPath(path);
      if (!(other instanceof TFile)) continue;
      if (this.isExcluded(other)) continue; // stale entry for a note moved out of the allowlist
      if (this.isLinked(other, linkedSet)) continue;
      const raw = cosine(self.noteVec, entry.noteVec);
      if (raw <= -1) continue;
      const scaled = powerScale(raw);
      if (scaled < TUNABLES.NOTE_MIN_SCALED_SCORE) continue;
      out.push({ file: other, raw, scaled });
    }
    out.sort((a, b) => b.scaled - a.scaled);
    return out.slice(0, TUNABLES.NOTE_RESULT_LIMIT);
  }

  // Flat block-ranked list: every block of every other (non-linked) note, each
  // paired with its best-matching block in the current note. Multiple blocks
  // from the same note are allowed. Sorted by scaled score across everything.
  computeSimilarBlocks(file, linkedSet) {
    const self = this.store[file.path];
    if (!self || !self.blocks || self.blocks.length === 0) return null;

    const out = [];
    for (const [path, entry] of Object.entries(this.store)) {
      if (path === file.path || !entry.blocks) continue;
      const other = this.app.vault.getAbstractFileByPath(path);
      if (!(other instanceof TFile)) continue;
      if (this.isExcluded(other)) continue; // stale entry for a note moved out of the allowlist
      if (this.isLinked(other, linkedSet)) continue;

      // Whole-note similarity of the two notes — the gate value, computed once.
      // Only used for SHORT blocks below (long blocks are ranked raw). A note
      // with no noteVec (over-length doc) can't be gated.
      let gateRaw = null;
      if (TUNABLES.BLOCK_GATE_ENABLED && self.noteVec && entry.noteVec) {
        gateRaw = cosine(self.noteVec, entry.noteVec);
        if (gateRaw <= -1) gateRaw = null;
      }
      const gate = gateRaw == null ? 1 : Math.max(gateRaw, 0);

      for (const ob of entry.blocks) {
        let bestRaw = -1;
        let bestCurrent = null;
        for (const cb of self.blocks) {
          const raw = cosine(cb.vec, ob.vec);
          if (raw > bestRaw) {
            bestRaw = raw;
            bestCurrent = cb;
          }
        }
        if (bestRaw <= -1) continue;

        // The gate only applies to SHORT suggested paragraphs — the false-
        // positive risk. A long, substantive block is trusted on its raw
        // similarity. Length is measured the same way as MIN_BLOCK_CHARS.
        const short = ob.text.replace(/\s+/g, ' ').length <= TUNABLES.BLOCK_GATE_MAX_CHARS;
        const gated = short && gateRaw != null;
        if (gated && TUNABLES.BLOCK_GATE_FLOOR > 0 && gate <= TUNABLES.BLOCK_GATE_FLOOR) continue;

        const clamped = Math.max(bestRaw, 0);
        const combined = gated ? clamped * gate : clamped;
        const scaled = powerScale(combined);
        if (scaled < TUNABLES.BLOCK_MIN_SCALED_SCORE) continue;
        out.push({
          file: other,
          raw: bestRaw,       // pure block cosine
          combined,           // what's ranked AND shown: raw for long blocks, block × note for short ones
          scaled,             // powerScale(combined); the actual sort key
          gate: gated ? gateRaw : null, // null = not gated (long block, or no noteVec)
          otherBlock: ob.text,
          currentBlock: bestCurrent ? bestCurrent.text : null,
        });
      }
    }
    out.sort((a, b) => b.scaled - a.scaled);
    return out.slice(0, TUNABLES.BLOCK_RESULT_LIMIT);
  }

  // Notes whose BODY agrees with the current note but whose TITLE doesn't —
  // same substance, different framing. The cross-domain connection seed:
  // ranked by how much MORE the bodies agree than the titles do.
  computeStrangePairs(file, linkedSet) {
    const self = this.store[file.path];
    if (!self || !self.bodyVec || !self.titleVec) return null;
    const out = [];
    for (const [path, entry] of Object.entries(this.store)) {
      if (path === file.path || !entry.bodyVec || !entry.titleVec) continue;
      const other = this.app.vault.getAbstractFileByPath(path);
      if (!(other instanceof TFile)) continue;
      if (this.isExcluded(other)) continue; // stale entry for a note moved out of the allowlist
      if (this.isLinked(other, linkedSet)) continue;
      const bodyRaw = cosine(self.bodyVec, entry.bodyVec);
      if (bodyRaw < TUNABLES.STRANGE_MIN_BODY) continue;
      const titleRaw = cosine(self.titleVec, entry.titleVec);
      const delta = bodyRaw - titleRaw;
      if (delta < TUNABLES.STRANGE_MIN_DELTA) continue;
      out.push({ file: other, raw: bodyRaw, titleRaw, delta, scaled: powerScale(bodyRaw) });
    }
    out.sort((a, b) => b.delta - a.delta);
    return out.slice(0, TUNABLES.STRANGE_RESULT_LIMIT);
  }

  // Which notes your RECENT thinking keeps circling: take the most recently
  // touched notes, look at each one's top-K whole-note neighbours, and surface
  // the notes that recur across at least GRAVITY_MIN_COUNT of those
  // neighbourhoods. This candidate ranking is vault-wide (independent of which
  // note is open) — only the final filtering below is relative to `file`: the
  // current note can't be its own attractor, and a note already linked from
  // `file` is skipped (you've already found it), so the next-best attractor
  // takes its place instead of the section just showing fewer results.
  //
  // Cost note: O(GRAVITY_RECENT_N * embedded-notes) cosine comparisons, run
  // fresh on every call (no caching). Fine at a few hundred–thousand notes;
  // GRAVITY_ENABLED is there to turn it off if a much larger vault makes this
  // noticeable on note-switch.
  computeGravity(file, linkedSet) {
    if (!TUNABLES.GRAVITY_ENABLED) return null;
    const self = this.store[file.path];
    if (!self || !self.noteVec) return null; // no meaningful score to show

    const entries = [];
    for (const [path, entry] of Object.entries(this.store)) {
      if (entry.noteVec && typeof entry.mtime === 'number') entries.push([path, entry]);
    }
    if (entries.length < 5) return null;

    entries.sort((a, b) => b[1].mtime - a[1].mtime);
    const recent = entries.slice(0, TUNABLES.GRAVITY_RECENT_N);
    if (recent.length < 3) return null;

    const counts = new Map();
    for (const [rp, re] of recent) {
      const sims = [];
      for (const [path, entry] of entries) {
        if (path === rp) continue;
        const s = cosine(re.noteVec, entry.noteVec);
        if (s >= TUNABLES.GRAVITY_MIN_SIM) sims.push([path, s]);
      }
      sims.sort((a, b) => b[1] - a[1]);
      for (const [path] of sims.slice(0, TUNABLES.GRAVITY_TOP_K)) {
        counts.set(path, (counts.get(path) || 0) + 1);
      }
    }

    const ranked = [...counts.entries()]
      .filter(([, count]) => count >= TUNABLES.GRAVITY_MIN_COUNT)
      .sort((a, b) => b[1] - a[1]);

    const out = [];
    for (const [path, count] of ranked) {
      if (out.length >= TUNABLES.GRAVITY_MAX_SHOW) break;
      if (path === file.path) continue; // can't be an attractor of itself
      const f = this.app.vault.getAbstractFileByPath(path);
      if (!(f instanceof TFile)) continue;
      if (this.isExcluded(f)) continue;
      if (this.isLinked(f, linkedSet)) continue; // already found — the next one takes this slot
      const entry = this.store[path];
      if (!entry || !entry.noteVec) continue;
      const raw = cosine(self.noteVec, entry.noteVec);
      if (raw <= -1) continue;
      out.push({ file: f, count, raw, scaled: powerScale(raw) });
    }
    return out.length ? out : null;
  }

  async computeAll(file) {
    const self = this.store[file.path];
    if (!self) return { ready: false };
    const content = await this.app.vault.cachedRead(file);
    const linkedSet = this.linkedTargetsFor(content);
    return {
      ready: true,
      notes: this.computeSimilarNotes(file, linkedSet) || [],
      blocks: this.computeSimilarBlocks(file, linkedSet) || [],
      strange: this.computeStrangePairs(file, linkedSet) || [],
      gravity: this.computeGravity(file, linkedSet) || [],
    };
  }

  // Semantic search: embed the query once, then rank every note vector and
  // every block vector against it. No self/linked exclusion — a free-text query
  // has no "current note". Same cosine + power-scaling as the panels, so scores
  // are comparable. Returns { notes, blocks } shaped exactly like computeAll so
  // the existing renderers can display them unchanged.
  async searchByText(query, { exclude = null } = {}) {
    const q = (query || '').trim();
    if (!q) return { notes: [], blocks: [] };
    const qvec = await this.embedText(q);

    const notes = [];
    const blocks = [];
    for (const [path, entry] of Object.entries(this.store)) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) continue;
      if (this.isExcluded(file)) continue; // stale entry for a note moved out of the allowlist
      if (exclude && path === exclude) continue; // the note a selection came from

      if (entry.noteVec) {
        const raw = cosine(qvec, entry.noteVec);
        if (raw > -1) {
          const scaled = powerScale(raw);
          if (scaled >= TUNABLES.NOTE_MIN_SCALED_SCORE) notes.push({ file, raw, scaled });
        }
      }
      if (entry.blocks) {
        for (const b of entry.blocks) {
          const raw = cosine(qvec, b.vec);
          if (raw <= -1) continue;
          const scaled = powerScale(raw);
          if (scaled < TUNABLES.BLOCK_MIN_SCALED_SCORE) continue;
          blocks.push({ file, raw, scaled, otherBlock: b.text, currentBlock: null });
        }
      }
    }
    notes.sort((a, b) => b.scaled - a.scaled);
    blocks.sort((a, b) => b.scaled - a.scaled);
    return {
      notes: notes.slice(0, TUNABLES.NOTE_RESULT_LIMIT),
      blocks: blocks.slice(0, TUNABLES.BLOCK_RESULT_LIMIT),
    };
  }

  // Search for the big search window: one result per NOTE, ranked by its best
  // evidence (the whole note or its best paragraph, whichever matches the query
  // more closely), with that note's best-matching paragraphs attached. Same
  // cosine + scaling as everywhere else, so scores compare with the panel's.
  async searchGrouped(query, { limit = 50, perNote = 3, exclude = null } = {}) {
    const q = (query || '').trim();
    if (!q) return { query: q, results: [], searched: 0 };
    const qvec = await this.embedText(q);
    const results = [];
    let searched = 0;
    for (const [path, entry] of Object.entries(this.store)) {
      if (!entry) continue;
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) continue;
      if (this.isExcluded(file)) continue; // stale entry for a note moved out of the allowlist
      if (exclude && path === exclude) continue; // the note a selection came from
      searched++;
      let noteRaw = entry.noteVec ? cosine(qvec, entry.noteVec) : null;
      if (noteRaw != null && noteRaw <= -1) noteRaw = null;
      const paragraphs = [];
      const blocks = Array.isArray(entry.blocks) ? entry.blocks : [];
      blocks.forEach((b, index) => {
        if (!b || !b.vec) return;
        const raw = cosine(qvec, b.vec);
        if (raw > -1) paragraphs.push({ index, text: b.text, raw, scaled: powerScale(raw) });
      });
      paragraphs.sort((a, b) => b.raw - a.raw);
      const best = Math.max(noteRaw == null ? -1 : noteRaw, paragraphs.length ? paragraphs[0].raw : -1);
      if (best <= -1) continue;
      results.push({
        file,
        raw: best,
        scaled: powerScale(best),
        noteRaw,
        noteScaled: noteRaw == null ? null : powerScale(noteRaw),
        paragraphs: paragraphs.slice(0, perNote),
        paragraphCount: blocks.length,
      });
    }
    results.sort((a, b) => b.raw - a.raw);
    return { query: q, results: results.slice(0, limit), searched, excluded: exclude || null };
  }

  // "Semantically search this": search for selected text in the side panel or
  // the search window, per the setting. Either way the note the text came from
  // is left out, since it would always match itself best.
  async searchSelection(text, fromPath) {
    if (this.unloaded) return;
    const opts = { exclude: fromPath || null };
    // The search window is already open: search there, whatever the setting.
    if (this.searchModal || TUNABLES.SELECTION_SEARCH_TARGET === 'window') { this.openSearchWindow(text, opts); return; }
    const q = queryFromSelection(text);
    if (!q) return;
    await this.activateView();
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (leaf && leaf.view instanceof ConnectionsView) leaf.view.searchFor(q, opts);
  }

  // Open the search window. With `query` (e.g. text selected in a note) it
  // searches for it right away; `exclude` leaves out the note it came from,
  // which would otherwise always match itself best.
  openSearchWindow(query, opts) {
    if (this.unloaded) return;
    const q = query == null ? null : queryFromSelection(query);
    if (this.searchModal) { // already open: reuse it
      if (q) this.searchModal.searchFor(q, opts);
      return;
    }
    this.searchModal = new SearchModal(this.app, this, q, opts);
    this.searchModal.open();
  }

  // Title-vs-content drift for the current note. Uses the stored title vector,
  // body vector, and block vectors — no new embedding needed. Returns raw
  // cosine values (relative comparison; not pass/fail). Blocks stay in
  // document order so you can spot where the note wandered.
  computeDrift(file) {
    const self = this.store[file.path];
    if (!self) return { ready: false, reason: 'This note isn\u2019t embedded yet.' };
    if (!self.titleVec) {
      return { ready: false, reason: 'No title vector yet \u2014 re-embed this note (edit it, or run Re-embed entire vault) to populate it.' };
    }
    // Drift is title vs BODY, so compare against bodyVec (body only). Using
    // noteVec here would be wrong — it embeds the title too, inflating the score.
    const titleBody = self.bodyVec ? cosine(self.titleVec, self.bodyVec) : null;
    const blocks = (self.blocks || []).map((b, i) => ({
      index: i,
      text: b.text,
      score: cosine(self.titleVec, b.vec),
    }));
    return {
      ready: true,
      title: file.basename,
      titleBody,
      blocks, // already in document order
    };
  }

  openDriftModal() {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== 'md') {
      new Notice('Open a note to see its title drift.');
      return;
    }
    new DriftModal(this.app, this, file).open();
  }

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
    this.refreshView();
  }

  refreshView() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      // Don't clobber an active search (and its focused input) when the active
      // note changes or embedding progresses — the user is reading while searching.
      if (leaf.view instanceof ConnectionsView && !leaf.view.searchMode) leaf.view.render();
    }
  }

  // The number a row displays: raw cosine or its power-scaled value.
  displayScore(raw, scaled) {
    return TUNABLES.DISPLAY_SCORE === 'scaled' ? scaled : raw;
  }

  formatScore(raw, scaled) {
    return this.displayScore(raw, scaled).toFixed(TUNABLES.SCORE_DECIMALS);
  }

  // Does a score clear a strong-match threshold? Compared as DISPLAYED (rounded
  // to SCORE_DECIMALS) so a row reading "0.800" counts toward 0.8 even when the
  // underlying value is 0.7996 — the marker must agree with what you see.
  isStrong(value, threshold) {
    if (typeof value !== 'number' || !isFinite(value)) return false;
    return Number(value.toFixed(TUNABLES.SCORE_DECIMALS)) >= threshold - 1e-9;
  }

  // Per-tab strong-match counts for the superscript markers. Counts the rows
  // each tab actually shows (post-limit, linked notes already excluded), using
  // the same number each row displays.
  strongCounts(result) {
    const count = (list, valueOf, threshold) =>
      (list || []).reduce((n, r) => n + (this.isStrong(valueOf(r), threshold) ? 1 : 0), 0);
    return {
      notes: count(result.notes, (r) => this.displayScore(r.raw, r.scaled), TUNABLES.STRONG_NOTE_MIN),
      // Blocks display `combined` (gate-adjusted) when present — see renderBlocksTab.
      blocks: count(result.blocks, (r) => this.displayScore(r.combined != null ? r.combined : r.raw, r.scaled), TUNABLES.STRONG_BLOCK_MIN),
      // Pairs: body agreement, always shown raw on the sub-line.
      strange: count(result.strange, (r) => r.raw, TUNABLES.STRONG_PAIR_MIN),
    };
  }
};

// ---------- view ----------

class ConnectionsView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.activeTab = TUNABLES.DEFAULT_TAB === 'blocks' ? 'blocks' : 'notes';
    // remember which rows the user has expanded, so a re-render (e.g. debounced
    // refresh) doesn't collapse them. Keyed by "<list>:<file path>" (list =
    // gravity | notes | pairs): the same note can sit in the Gravity box AND
    // the list below it, and opening one must not open the other — that grew
    // the box and shoved the whole list down, losing your place.
    this.expanded = new Set();
    // rows whose (long) title the user clicked to see in full, same keying.
    this.titleExpanded = new Set();
    // block rows (Similar blocks) the user clicked to expand, keyed by
    // "path index" within the current result list.
    this.blockExpanded = new Set();
    // path of the note the note-relative view last rendered for; used to reset
    // the expansion sets when you switch to a different note.
    this.notePath = null;
    // Gravity section folded away by clicking its label. Deliberately NOT part
    // of resetExpansions(): this reads as a standing preference ("I don't want
    // to see that right now"), so it persists as you move between notes.
    this.gravityCollapsed = false;
    // --- semantic search state ---
    // When searchMode is on, the panel shows a query box + query-ranked results
    // instead of note-relative results, and note-switch refreshes are ignored so
    // you can read around without losing your search.
    this.searchMode = false;
    this.searchQuery = '';
    this.searchResults = null; // { notes, blocks } once a search has run
    this.searching = false;
    // links out of the note that was active when the search ran, so results
    // already linked from it can be marked. Lower-cased basename/path keys.
    this.searchLinked = new Set();
    // How the Strange pairs tab is ordered: by the strangeness 'delta' (default),
    // or by raw 'body' / 'title' agreement.
    this.strangeSort = 'delta';
  }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Local Connections'; }
  getIcon() { return 'waypoints'; }
  async onOpen() { this.render(); }
  async onClose() {}

  makeCopyButton(row, targetFile, sourceFile) {
    const btn = row.createEl('button', { cls: 'lc-copy', text: 'Copy link' });
    btn.addEventListener('click', async (evt) => {
      evt.stopPropagation();
      const linktext = this.plugin.app.metadataCache.fileToLinktext(targetFile, sourceFile.path);
      await navigator.clipboard.writeText(`[[${linktext}]]`);
      btn.setText('Copied \u2713');
      setTimeout(() => btn.setText('Copy link'), 1200);
    });
    return btn;
  }

  // Public entry point. render() is async (it awaits computeAll), so two calls
  // in quick succession — which happens on resume, where several refreshView()s
  // fire — used to interleave: each empties the container and then, after its
  // await, appends into the shared `_header`, producing a duplicated tab bar.
  // Serialize instead: never run two _render()s at once; if a render is asked
  // for while one is in flight, do exactly one more pass afterwards with the
  // latest state.
  async render() {
    if (this._rendering) { this._renderPending = true; return; }
    this._rendering = true;
    try {
      // Bounded, so a refreshView() storm can't loop forever.
      let passes = 0;
      do {
        this._renderPending = false;
        await this._render();
      } while (this._renderPending && ++passes < 20);
    } finally {
      this._rendering = false;
    }
  }

  async _render() {
    const container = this.containerEl.children[1];
    // Expanding a row re-renders the whole panel, which recreates the scroll
    // region and would jump you back to the top — losing the row you just
    // clicked. Remember where the list was scrolled and restore it after the
    // rebuild (see restoreScroll() at the end of the note-relative path). We
    // deliberately DON'T restore across a note switch: a new note should start
    // at the top.
    const prevScroll = container.querySelector ? container.querySelector('.lc-scroll') : null;
    const savedScrollTop = prevScroll ? prevScroll.scrollTop : 0;
    container.empty();
    container.addClass('local-connections-panel');

    // Persistent toolbar (always shown, even on error/empty states)
    // Toolbar, search bar and tabs all live in one sticky header. Keeping them
    // in a single sticky element means the tabs stay correctly positioned even
    // when the toolbar wraps onto two rows in a narrow sidebar (a fixed sticky
    // offset would leave them hidden behind the taller toolbar).
    const header = container.createDiv({ cls: 'lc-header' });
    this._header = header;
    const toolbar = header.createDiv({ cls: 'lc-toolbar' });
    // With no folders picked there's nothing to run, so it reads as paused;
    // clicking it then opens the folder pop-up (see togglePause).
    const noFolders = !this.plugin.hasFolders();
    const showPaused = this.plugin.paused || noFolders;
    const pauseBtn = toolbar.createEl('button', {
      cls: 'lc-pause' + (showPaused ? ' lc-paused' : ''),
    });
    pauseBtn.createSpan({ cls: 'lc-pause-label', text: showPaused ? 'Paused' : 'Live' });
    const hint = noFolders
      ? 'No folders chosen yet. Click to choose what to index.'
      : this.plugin.paused
        ? 'Embedding is paused. Edits won\u2019t re-embed. Click to resume and catch up.'
        : 'Pause live re-embedding while you write. The panel keeps working off existing vectors.';
    pauseBtn.setAttr('title', hint);
    pauseBtn.addEventListener('click', () => {
      this.plugin.togglePause();
      // togglePause flips paused synchronously, but its refreshView() skips
      // search-mode views (so a search isn't clobbered). Re-render this view
      // directly so the Live/Paused label updates even while search is open.
      this.render();
    });

    // Drift button shows the live title-drift (title vs body) cosine. High = the
    // title matches the note's content; low = the note may have drifted. Click
    // opens the per-block breakdown.
    const activeFile = this.plugin.app.workspace.getActiveFile();
    let driftLabel = 'Drift \u2014';
    if (activeFile && activeFile.extension === 'md') {
      const d = this.plugin.computeDrift(activeFile);
      if (d.ready && d.titleBody != null) {
        driftLabel = `Drift ${d.titleBody.toFixed(TUNABLES.SCORE_DECIMALS)}`;
      }
    }
    const driftBtn = toolbar.createEl('button', { cls: 'lc-drift-btn', text: driftLabel });
    driftBtn.setAttr('title', 'Title\u2194body drift (higher = title matches content). Click for the per-block breakdown.');
    driftBtn.addEventListener('click', () => this.plugin.openDriftModal());

    // Semantic search toggle. Highlighted while active. Puts a query box + the
    // same two-tab results into the panel without touching the open note.
    const searchBtn = toolbar.createEl('button', {
      cls: 'lc-search-btn' + (this.searchMode ? ' lc-search-active' : ''),
      text: 'Semantic search',
    });
    searchBtn.setAttr('title', 'Search notes and blocks by meaning. Type a sentence and press Enter.');
    searchBtn.addEventListener('click', () => this.toggleSearch());

    // Everything below the header scrolls inside its own box, so results can
    // never paint over the fixed toolbar/tabs. Banners stay in the header.
    const scroll = container.createDiv({ cls: 'lc-scroll' });

    if (this.plugin.embedError) {
      scroll.createDiv({
        cls: 'lc-empty',
        text: `Embedding error: ${this.plugin.embedError}. Check that Ollama is running and "${TUNABLES.MODEL}" is pulled.`,
      });
      return;
    }

    // Nothing to index yet: say so, with a way to fix it, instead of a blank
    // panel or a misleading "not embedded yet".
    if (!this.plugin.hasFolders()) {
      const box = scroll.createDiv({ cls: 'lc-empty lc-setup' });
      box.createDiv({ text: 'Choose which folders to index to get started.' });
      const choose = box.createEl('button', { cls: 'mod-cta lc-setup-btn', text: 'Choose folders' });
      choose.addEventListener('click', () => this.plugin.openFolderPrompt());
      return;
    }

    // Restore the scroll position after the list is (re)built. Only when we've
    // stayed on the same view context — a note switch or entering search should
    // start at the top. Best-effort: does nothing where scrollTop isn't available.
    //
    // We restore TWICE: once synchronously, and once on the next animation frame.
    // The second pass matters for expandable rows whose dropdown body loads
    // asynchronously (Notes / Pairs) — at the synchronous restore the body is
    // still "Loading…", so the height isn't final yet; the cachedRead microtask
    // fills it in before the next frame, and the rAF pass corrects for it. (For
    // Blocks the height is final immediately, so the first pass already suffices.)
    const restoreScroll = (sameContext) => {
      if (!sameContext || !savedScrollTop || typeof scroll.scrollTop !== 'number') return;
      scroll.scrollTop = savedScrollTop;
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => { scroll.scrollTop = savedScrollTop; });
      }
    };

    // Search mode replaces the note-relative results but keeps the toolbar.
    if (this.searchMode) {
      this.renderSearch(scroll);
      restoreScroll(true); // staying in search — keep the scroll position
      return;
    }

    const file = this.plugin.app.workspace.getActiveFile();
    if (!file || file.extension !== 'md') {
      scroll.createDiv({ cls: 'lc-empty', text: 'Open a note to see related notes and blocks.' });
      return;
    }

    // Switching to a different note clears any rows you had expanded, so they
    // don't carry over and clog the new note's results.
    const changedNote = this.noteContextChanged(file.path);
    if (changedNote) this.resetExpansions();

    const result = await this.plugin.computeAll(file);

    // Banners live in the header too, so they keep their place between the
    // toolbar and the tabs (and stay visible while you scroll results).
    if (this.plugin.paused) {
      header.createDiv({ cls: 'lc-banner lc-paused-banner', text: 'Paused \u2014 edits won\u2019t re-embed until you resume.' });
    } else if (this.plugin.embedding) {
      header.createDiv({ cls: 'lc-banner', text: 'Embedding vault\u2026 results will fill in.' });
    }

    if (!result.ready) {
      if (!this.plugin.embedding) {
        scroll.createDiv({
          cls: 'lc-empty',
          text: 'This note isn\u2019t embedded yet (too short, excluded, or still processing).',
        });
      }
      return;
    }

    this.renderResultTabs(scroll, result, file, null, result.gravity);
    restoreScroll(!changedNote); // keep position on an in-place re-render (expand/collapse)
  }

  // Shared two-tab (notes / blocks) results area, used by both the note-relative
  // panel and semantic search. `sourceFile` is only used to make copied links
  // relative; in search mode it may be the active file or a { path: '' } stub.
  // Forget every row-expansion the user opened (note rows, full titles, blocks).
  resetExpansions() {
    this.expanded.clear();
    this.titleExpanded.clear();
    this.blockExpanded.clear();
  }

  // In the note-relative view, detect a switch to a different note. Returns true
  // (and updates the remembered path) the first time it sees a new path, so the
  // caller can clear stale expansions — but stays false across the many re-renders
  // of the SAME note (debounced refresh, tab switch, expanding a row), so those
  // don't collapse what you just opened.
  noteContextChanged(path) {
    if (path === this.notePath) return false;
    this.notePath = path;
    return true;
  }

  // Is this file already linked from the note the search ran against?
  // Mirrors the panel's link matching (bare + path-qualified, case-insensitive).
  isResultLinked(file, linkedSet) {
    if (!linkedSet || linkedSet.size === 0) return false;
    const byName = file.basename.toLowerCase();
    const byPath = file.path.replace(/\.md$/i, '').toLowerCase();
    return linkedSet.has(byName) || linkedSet.has(byPath);
  }

  // Return a copy of the strange pairs ordered by the current sort choice:
  // 'delta' (strangeness), 'body' (body agreement) or 'title' (title agreement).
  sortedStrange(strange) {
    const key = this.strangeSort === 'body' ? 'raw'
      : this.strangeSort === 'title' ? 'titleRaw'
        : 'delta';
    return [...strange].sort((a, b) => b[key] - a[key]);
  }

  // `gravity` is a separate arg, not part of `result`: it's only meaningful in
  // the note-relative view (search has no "current note" to be gravity-relative
  // to), and only the Similar-notes body render needs it.
  renderResultTabs(container, result, sourceFile, linkedSet, gravity) {
    // Same short labels in both modes — the panel is narrow, and "Similar" adds
    // no information the tab position doesn't already carry.
    // Notes and Blocks carry no count: they nearly always fill to their result
    // limit, so the number was the same every time. Pairs keeps its count since
    // it genuinely varies (and the tab only exists when there's at least one).
    const tabsDef = [
      { id: 'notes', label: 'Notes', count: null },
      { id: 'blocks', label: 'Blocks', count: null },
    ];
    // "Pairs" only appears when there's at least one — an empty tab would just
    // be a dead click, so the tab bar quietly reverts to two tabs.
    if (!this.searchMode && result.strange && result.strange.length > 0) {
      tabsDef.push({ id: 'strange', label: 'Pairs', count: result.strange.length });
    }

    // Strong-match markers: a superscript on the label ("Blocks³") counting rows
    // at/above that tab's threshold. Note-relative view only — search scores are
    // query-vs-note, not note-vs-note, so the thresholds don't carry over.
    const strong = this.searchMode ? null : this.plugin.strongCounts(result);
    const strongMin = { notes: TUNABLES.STRONG_NOTE_MIN, blocks: TUNABLES.STRONG_BLOCK_MIN, strange: TUNABLES.STRONG_PAIR_MIN };
    const strongNoun = { notes: ['note', 'notes'], blocks: ['block', 'blocks'], strange: ['pair', 'pairs'] };

    const tabs = (this._header || container).createDiv({ cls: 'lc-tabs' });
    for (const def of tabsDef) {
      const tab = tabs.createEl('button', {
        cls: 'lc-tab' + (this.activeTab === def.id ? ' lc-tab-active' : ''),
      });
      // Label and superscript share one span so the exponent hugs the word
      // instead of sitting a flex-gap away from it.
      const label = tab.createSpan({ cls: 'lc-tab-label', text: def.label });
      const n = strong ? strong[def.id] : 0;
      if (n > 0) {
        label.createEl('sup', { cls: 'lc-tab-strong', text: String(n) });
        const noun = strongNoun[def.id][n === 1 ? 0 : 1];
        const what = def.id === 'strange' ? ' with body agreement' : '';
        tab.setAttr('title', `${n} ${noun}${what} ≥ ${strongMin[def.id].toFixed(TUNABLES.SCORE_DECIMALS)}`);
      }
      if (def.count != null) tab.createSpan({ cls: 'lc-tab-count', text: String(def.count) });
      tab.addEventListener('click', () => {
        if (this.activeTab !== def.id) { this.activeTab = def.id; this.render(); }
      });
    }

    const body = container.createDiv({ cls: 'lc-tab-body' });
    if (this.activeTab === 'blocks') {
      this.renderBlocksTab(body, result.blocks, sourceFile, linkedSet);
    } else if (this.activeTab === 'strange' && result.strange && result.strange.length > 0) {
      this.renderStrangeTab(body, result.strange, sourceFile, linkedSet);
    } else {
      // Covers 'notes', and 'strange' falling back once its tab has vanished
      // (e.g. the note's outgoing links changed and the last pair got excluded).
      if (this.activeTab === 'strange') this.activeTab = 'notes';
      this.renderNotesTab(body, result.notes, sourceFile, linkedSet, gravity || null);
    }
  }

  toggleSearch() {
    this.searchMode = !this.searchMode;
    // Search results never have a Strange pairs tab; land on Notes instead of
    // a tab bar with nothing highlighted.
    if (this.searchMode && this.activeTab === 'strange') {
      this.activeTab = 'notes';
    }
    // Leaving search mode clears the query, results, and any rows expanded while
    // searching, so reopening search starts clean and the note-relative view
    // isn't left holding search-time expansions.
    if (!this.searchMode) {
      this.searchQuery = '';
      this.searchResults = null;
      this.searchExclude = null;
      this.searching = false;
      this.searchToken = (this.searchToken || 0) + 1; // a search still running must not draw
      this.resetExpansions();
      this.notePath = null; // force a fresh context on the next note render
    }
    this.render();
  }

  // Search for given text right away (from "Semantically search this"):
  // switches the panel into search mode if it isn't already.
  searchFor(q, opts) {
    if (!this.searchMode) {
      this.searchMode = true;
      if (this.activeTab === 'strange') this.activeTab = 'notes'; // search has no Pairs tab
    }
    this.runSearch(q, opts);
  }

  async runSearch(query, opts) {
    this.searchQuery = query;
    this.searchExclude = opts && opts.exclude ? opts.exclude : null;
    const token = this.searchToken = (this.searchToken || 0) + 1; // only the latest search draws
    const q = (query || '').trim();
    if (!q) { this.searchResults = null; this.render(); return; }
    if (!this.plugin.hasFolders()) { this.searchResults = null; this.render(); return; }
    // Capture the current note's outgoing links so matching results can be
    // marked as "already linked from the note you're reading".
    const active = this.plugin.app.workspace.getActiveFile();
    let linked = new Set();
    if (active && active.extension === 'md') {
      try {
        linked = this.plugin.linkedTargetsFor(await this.plugin.app.vault.cachedRead(active));
      } catch (e) { /* no-op: just means no highlighting */ }
    }
    this.searchLinked = linked;
    this.searching = true;
    this.render();
    try {
      const results = await this.plugin.searchByText(q, { exclude: this.searchExclude });
      if (token !== this.searchToken) return;
      this.searchResults = results;
    } catch (e) {
      if (token !== this.searchToken) return;
      this.searchResults = null;
      new Notice(`Local Connections: search failed — ${e.message || e}`);
    } finally {
      if (token === this.searchToken) {
        this.searching = false;
        this.render();
      }
    }
  }

  // ----- Semantic search view (in-panel, keeps the current note untouched) -----
  renderSearch(container) {
    const bar = (this._header || container).createDiv({ cls: 'lc-search-bar' });

    const input = bar.createEl('input', {
      cls: 'lc-search-input',
      attr: { type: 'text', placeholder: 'Search by meaning… (press Enter)' },
    });
    input.value = this.searchQuery;
    input.addEventListener('keydown', (evt) => {
      if (evt.key === 'Enter') { evt.preventDefault(); this.runSearch(input.value); }
    });
    // Focus without stealing the cursor mid-typing on unrelated re-renders: only
    // (re)focus when this is a fresh entry into search mode or right after a run.
    setTimeout(() => { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }, 0);

    if (this.searching) {
      container.createDiv({ cls: 'lc-banner', text: 'Searching…' });
      return;
    }
    if (!this.searchResults) {
      container.createDiv({
        cls: 'lc-empty',
        text: 'Type a sentence or phrase and press Enter to find the closest notes and blocks by meaning.',
      });
      return;
    }

    if (this.searchExclude) {
      container.createDiv({ cls: 'lc-search-note', text: 'Not counting the note the text came from.' });
    }
    const sourceFile = this.plugin.app.workspace.getActiveFile() || { path: '' };
    this.renderResultTabs(container, this.searchResults, sourceFile, this.searchLinked, null);
  }

  // ----- Similar notes tab: rows with an expandable dropdown -----
  renderNotesTab(body, notes, currentFile, linkedSet, gravity) {
    const hasGravity = !this.searchMode && gravity && gravity.length > 0;
    if (notes.length === 0 && !hasGravity) {
      body.createDiv({ cls: 'lc-empty', text: 'No similar notes (or all are already linked).' });
      return;
    }
    const list = body.createDiv({ cls: 'lc-list' });

    // Gravity: which notes your recent thinking keeps circling, surfaced above
    // the regular ranking as normal expandable rows. Skipped in search mode
    // (no "current note" context) and whenever there's nothing to show —
    // computeGravity() already excludes the current note and anything already
    // linked from it, so every hit here is genuinely new.
    //
    // All hits share ONE labelled box rather than repeating a label per row:
    // the grouping is what carries the meaning, and the per-row counts live in
    // each row's tooltip so the section stays visually quiet.
    if (hasGravity) {
      const collapsed = this.gravityCollapsed;
      const cage = list.createDiv({ cls: 'lc-gravity-cage' });
      // The label doubles as the fold control. When collapsed the cage stays
      // put (same width, just the label's height) so the section never
      // disappears entirely — it's still there to click open again.
      const label = cage.createDiv({ cls: 'lc-gravity-label' });
      label.createSpan({ cls: 'lc-gravity-caret', text: collapsed ? '\u25B7' : '\u25BD' });
      label.createSpan({ cls: 'lc-gravity-label-text', text: 'Gravity' });
      if (collapsed) {
        label.createSpan({ cls: 'lc-gravity-hidden-count', text: String(gravity.length) });
      }
      label.setAttr(
        'title',
        collapsed
          ? 'Notes your recent thinking keeps circling. Click to show them.'
          : 'Notes your recent thinking keeps circling: they recur among the nearest neighbours of your most recently edited notes. Click to hide.'
      );
      label.addEventListener('click', () => {
        this.gravityCollapsed = !this.gravityCollapsed;
        this.render();
      });
      if (!collapsed) {
        for (const hit of gravity) {
          const nb = hit.count === 1 ? 'neighbourhood' : 'neighbourhoods';
          const row = this._renderNoteRow(cage, hit, currentFile, linkedSet, 'lc-gravity-row', { scope: 'gravity' });
          if (row) row.setAttr('title', `In ${hit.count} recent ${nb}`);
        }
      }
    }

    for (const r of notes) {
      this._renderNoteRow(list, r, currentFile, linkedSet, null);
    }
  }

  // Render one expandable note row (score, title, copy button, expand caret +
  // dropdown). Shared by the normal Notes list, the Gravity rows above it, and
  // the Pairs tab, so all three look and behave identically. `extraWrapClass`
  // adds a marker class to the row's wrapper. `opts` lets a caller override the
  // score text/tooltip and add an always-visible sub-line under the row (Pairs
  // uses this to show its delta and the body/title breakdown). `opts.scope`
  // names the list the row belongs to ('gravity' | 'notes' | 'pairs'), so each
  // list keeps its own expanded rows. Returns the row element so callers can
  // annotate it (Gravity puts its count in a tooltip).
  _renderNoteRow(list, r, currentFile, linkedSet, extraWrapClass, opts) {
    opts = opts || {};
    const key = `${opts.scope || 'notes'}:${r.file.path}`;
    const linked = this.isResultLinked(r.file, linkedSet);
    const item = list.createDiv({ cls: 'lc-item-wrap' + (extraWrapClass ? ' ' + extraWrapClass : '') });
    const row = item.createDiv({ cls: 'lc-item' + (linked ? ' lc-linked' : '') });

    // expand/collapse caret
    const isOpen = this.expanded.has(key);
    const caret = row.createSpan({ cls: 'lc-caret', text: isOpen ? '\u25BD' : '\u25B7' });
    caret.setAttr('title', isOpen ? 'Collapse' : 'Expand title & body');

    const scoreEl = row.createSpan({
      cls: 'lc-score',
      text: opts.scoreText != null ? opts.scoreText : this.plugin.formatScore(r.raw, r.scaled),
    });
    if (opts.scoreTitle) scoreEl.setAttr('title', opts.scoreTitle);

    const name = row.createSpan({
      cls: 'lc-name',
      text: truncate(r.file.basename, TUNABLES.NOTE_TITLE_MAX_CHARS),
    });
    name.setAttr('title', r.file.path);
    if (linked) {
      const dot = name.createSpan({ cls: 'lc-linked-dot' });
      dot.setAttr('title', 'Already linked from the note you searched from');
    }
    name.addEventListener('click', (evt) => {
      this.plugin.app.workspace.openLinkText(r.file.path, '', evt.ctrlKey || evt.metaKey);
    });

    this.makeCopyButton(row, r.file, currentFile);

    // Optional always-visible sub-line (e.g. the Pairs "body X \u00B7 title Y" line),
    // sitting between the row and its dropdown.
    if (opts.subText) {
      item.createDiv({ cls: 'lc-strange-sub', text: opts.subText });
    }

    // clicking the caret toggles the dropdown
    const toggle = async () => {
      if (this.expanded.has(key)) {
        this.expanded.delete(key);
        this.titleExpanded.delete(key); // collapse resets the title too
      } else {
        this.expanded.add(key);
      }
      this.render();
    };
    caret.addEventListener('click', (evt) => { evt.stopPropagation(); toggle(); });

    if (isOpen) {
      const drop = item.createDiv({ cls: 'lc-dropdown' });
      // Title, capped at NOTE_TITLE_MAX_CHARS. If it doesn't fit, clicking it
      // toggles the full title — long note names are common here and the
      // truncated form often hides the part that says what the note is about.
      const fullTitle = r.file.basename.replace(/\s+/g, ' ').trim();
      const shortTitle = truncate(r.file.basename, TUNABLES.NOTE_TITLE_MAX_CHARS);
      const clipped = shortTitle !== fullTitle;
      const titleOpen = this.titleExpanded.has(key);
      const titleEl = drop.createDiv({
        cls: 'lc-drop-title' + (clipped ? ' lc-drop-title-clipped' : ''),
        text: titleOpen ? fullTitle : shortTitle,
      });
      if (clipped) {
        titleEl.setAttr('title', titleOpen ? 'Click to shorten' : 'Click to show the full title');
        titleEl.addEventListener('click', (evt) => {
          evt.stopPropagation();
          if (titleOpen) this.titleExpanded.delete(key);
          else this.titleExpanded.add(key);
          this.render();
        });
      }
      // body preview (loaded async)
      const bodyEl = drop.createDiv({ cls: 'lc-drop-body', text: 'Loading\u2026' });
      this.plugin.app.vault.cachedRead(r.file).then((content) => {
        const clean = noteBodyForEmbedding(content);
        bodyEl.setText(truncate(clean, TUNABLES.NOTE_EXPANDED_MAX_CHARS));
      }).catch(() => bodyEl.setText('(could not read note)'));
    }
    return row;
  }

  // ----- Strange pairs tab: same substance, different framing -----
  // Same expandable row as the Notes tab (title/body dropdown on the caret) \u2014
  // the only difference is the score shown (the strangeness delta) and an
  // always-visible sub-line with the body/title breakdown.
  renderStrangeTab(body, strange, currentFile, linkedSet) {
    if (!strange || strange.length === 0) {
      body.createDiv({
        cls: 'lc-empty',
        text: 'No strange pairs right now: nothing agrees in substance while disagreeing in framing.',
      });
      return;
    }
    this.buildStrangeSort(body);

    const list = body.createDiv({ cls: 'lc-list' });
    const dec = TUNABLES.SCORE_DECIMALS;
    // The sort button only reorders the rows \u2014 the displayed numbers stay put:
    // the difference (strangeness) sits top-left, body/title on the sub-line.
    for (const r of this.sortedStrange(strange)) {
      this._renderNoteRow(list, r, currentFile, linkedSet, 'lc-strange-row', {
        scope: 'pairs',
        scoreText: r.delta.toFixed(dec),
        scoreTitle: 'Strangeness: how much more the bodies agree than the titles',
        // No "diff" here: it's already the top-left number, whatever the sort.
        subText: `body ${r.raw.toFixed(dec)} \u00b7 title ${r.titleRaw.toFixed(dec)}`,
      });
    }
  }

  // Small "Sort: [Difference ▾]" dropdown at the top of the Pairs tab. The
  // selected option is what the rows are ordered by.
  buildStrangeSort(body) {
    const row = body.createDiv({ cls: 'lc-strange-sortbar' });
    row.createSpan({ cls: 'lc-strange-sortlabel', text: 'Sort' });
    const select = row.createEl('select', { cls: 'lc-strange-sortselect' });
    const opts = [['delta', 'Difference'], ['body', 'Body'], ['title', 'Title']];
    for (const [id, label] of opts) {
      const opt = select.createEl('option', { text: label, attr: { value: id } });
      if (this.strangeSort === id) opt.setAttr('selected', 'selected');
    }
    select.value = this.strangeSort;
    select.addEventListener('change', (evt) => {
      const val = evt && evt.target ? evt.target.value : select.value;
      if (this.strangeSort !== val) { this.strangeSort = val; this.render(); }
    });
  }

  // ----- Similar blocks tab: flat ranked blocks -----
  renderBlocksTab(body, blocks, currentFile, linkedSet) {
    if (blocks.length === 0) {
      body.createDiv({ cls: 'lc-empty', text: 'No similar blocks (or all are in already-linked notes).' });
      return;
    }
    const list = body.createDiv({ cls: 'lc-list lc-block-list' });
    blocks.forEach((r, i) => {
      const linked = this.isResultLinked(r.file, linkedSet);
      const row = list.createDiv({ cls: 'lc-block-item' + (linked ? ' lc-linked' : '') });

      const top = row.createDiv({ cls: 'lc-block-top' });
      // Show the score the list is actually ranked by (the gate-adjusted
      // block × note score), so the numbers descend top-to-bottom. Falls back to
      // the pure block cosine when `combined` isn't present (older data / tests).
      const shownScore = r.combined != null ? r.combined : r.raw;
      top.createSpan({ cls: 'lc-score', text: this.plugin.formatScore(shownScore, r.scaled) });
      const name = top.createSpan({
        cls: 'lc-name',
        text: truncate(r.file.basename, TUNABLES.BLOCK_TITLE_MAX_CHARS),
      });
      name.setAttr('title', r.file.path);
      if (linked) {
        const dot = name.createSpan({ cls: 'lc-linked-dot' });
        dot.setAttr('title', 'Already linked from the note you searched from');
      }
      name.addEventListener('click', (evt) => {
        this.plugin.app.workspace.openLinkText(r.file.path, '', evt.ctrlKey || evt.metaKey);
      });
      this.makeCopyButton(top, r.file, currentFile);

      // Each paragraph expands INDEPENDENTLY: clicking the suggested block grows
      // only it; clicking your matched block grows only that. Capped at
      // BLOCK_EXPANDED_MAX_CHARS so a giant transcript paragraph can't flood the
      // panel. Only clickable when there's more text than the preview shows.
      const HUGE = Number.MAX_SAFE_INTEGER;
      const hasMore = (text) =>
        truncate(text, TUNABLES.BLOCK_PREVIEW_CHARS) !== truncate(text, HUGE);
      // `suffix` ('o' = other/suggested, 'c' = current/yours) keeps the two
      // halves of one row on separate expansion keys.
      const renderExpandable = (el, text, suffix) => {
        const key = r.file.path + '\u0000' + i + '\u0000' + suffix;
        const open = this.blockExpanded.has(key);
        const cap = open ? TUNABLES.BLOCK_EXPANDED_MAX_CHARS : TUNABLES.BLOCK_PREVIEW_CHARS;
        el.setText(truncate(text, cap));
        if (hasMore(text)) {
          el.addClass('lc-block-expandable');
          el.setAttr('title', open ? 'Click to collapse' : 'Click to expand this paragraph');
          el.addEventListener('click', () => {
            if (this.blockExpanded.has(key)) this.blockExpanded.delete(key);
            else this.blockExpanded.add(key);
            this.render();
          });
        }
      };

      const textEl = row.createDiv({ cls: 'lc-block-text' });
      renderExpandable(textEl, r.otherBlock, 'o');

      if (TUNABLES.SHOW_CURRENT_BLOCK && r.currentBlock) {
        const cur = row.createDiv({ cls: 'lc-current-block' });
        cur.createSpan({ cls: 'lc-current-label', text: 'matched your: ' });
        const curText = cur.createSpan({ cls: 'lc-current-text' });
        renderExpandable(curText, r.currentBlock, 'c');
      }
    });
  }
}

// ---------- drift modal ----------

class DriftModal extends Modal {
  constructor(app, plugin, file) {
    super(app);
    this.plugin = plugin;
    this.file = file;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('lc-drift-modal');

    const d = this.plugin.computeDrift(this.file);

    contentEl.createEl('h3', { cls: 'lc-drift-title', text: 'Title drift' });
    contentEl.createEl('div', { cls: 'lc-drift-note', text: this.file.basename });

    if (!d.ready) {
      contentEl.createEl('div', { cls: 'lc-drift-empty', text: d.reason });
      return;
    }

    const dec = TUNABLES.SCORE_DECIMALS;

    // Headline: title vs body
    const headline = contentEl.createDiv({ cls: 'lc-drift-headline' });
    headline.createSpan({ cls: 'lc-drift-label', text: 'Title \u2194 body' });
    headline.createSpan({
      cls: 'lc-drift-score-big',
      text: d.titleBody == null ? '\u2014' : d.titleBody.toFixed(dec),
    });

    contentEl.createEl('div', {
      cls: 'lc-drift-hint',
      text: 'Higher = title matches content. Compare blocks below relative to each other; a low outlier is a paragraph that wandered from the title.',
    });

    // Per-block, document order
    const list = contentEl.createDiv({ cls: 'lc-drift-list' });
    if (d.blocks.length === 0) {
      list.createDiv({ cls: 'lc-drift-empty', text: 'No blocks in this note.' });
    }
    for (const b of d.blocks) {
      const row = list.createDiv({ cls: 'lc-drift-row' });
      const head = row.createDiv({ cls: 'lc-drift-row-head' });
      head.createSpan({ cls: 'lc-drift-idx', text: `#${b.index + 1}` });
      head.createSpan({ cls: 'lc-drift-score', text: b.score.toFixed(dec) });
      row.createDiv({
        cls: 'lc-drift-block-text',
        text: truncate(b.text, TUNABLES.DRIFT_BLOCK_PREVIEW_CHARS),
      });
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

// ---------- search window ----------

// A large search window in the middle of the screen. One card per note:
// score, title, folder, how the note and its paragraphs scored, and its best
// matching paragraphs. Keyboard: Enter searches (or opens the selected note
// once results are shown), Up/Down move, Ctrl/Cmd+Enter opens in a new tab,
// Esc closes. The last search is kept for the session, so reopening the
// window brings you back to where you were.
class SearchModal extends Modal {
  constructor(app, plugin, initialQuery, opts) {
    super(app);
    this.plugin = plugin;
    this.initial = initialQuery ? { query: initialQuery, opts: opts || {} } : null;
    const last = plugin.lastSearchWindow || null;
    this.query = this.initial ? initialQuery : (last ? last.query : '');
    this.data = last ? last.data : null; // { query, results, searched }
    this.selected = last ? last.selected || 0 : 0;
    this.searching = false;
    this.error = null;
    this.token = 0;
  }

  onOpen() {
    this.modalEl.addClass('lc-search-modal');
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('lc-sm');

    const bar = contentEl.createDiv({ cls: 'lc-sm-bar' });
    this.input = bar.createEl('input', {
      cls: 'lc-sm-input',
      attr: { type: 'text', placeholder: 'Search your notes by meaning\u2026', spellcheck: 'false' },
    });
    this.input.value = this.query;
    this.status = contentEl.createDiv({ cls: 'lc-sm-status' });
    this.list = contentEl.createDiv({ cls: 'lc-sm-results' });
    this.footer = contentEl.createDiv({
      cls: 'lc-sm-footer',
      text: 'Enter search \u00B7 \u2191\u2193 move \u00B7 Enter open \u00B7 Ctrl/Cmd+Enter open in new tab \u00B7 Esc close',
    });

    this.input.addEventListener('keydown', (evt) => this.onKey(evt));
    this.input.addEventListener('input', () => this.renderStatus());
    this.linked = new Set();
    this.renderAll();
    setTimeout(() => { this.input.focus(); this.input.select(); }, 0);
    this.loadLinked();
    if (this.initial) this.searchFor(this.initial.query, this.initial.opts);
  }

  // Search for given text right away (from "Semantically search this").
  searchFor(q, opts) {
    if (!this.input) return;
    this.input.value = q;
    this.run(q, opts);
  }

  // Notes the open note already links to, for the "linked" badge.
  async loadLinked() {
    const active = this.plugin.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') return;
    try {
      this.linked = this.plugin.linkedTargetsFor(await this.plugin.app.vault.cachedRead(active));
      if (this.list) this.renderResults();
    } catch (e) { /* no badges, nothing else lost */ }
  }

  onKey(evt) {
    const n = this.data ? this.data.results.length : 0;
    if (evt.key === 'ArrowDown' || evt.key === 'ArrowUp') {
      if (!n) return;
      evt.preventDefault();
      this.select(this.selected + (evt.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    if (evt.key !== 'Enter' || evt.isComposing) return;
    evt.preventDefault();
    const q = this.input.value.trim();
    // Same query as the results on screen: Enter opens the selected note.
    if (n && this.data && q === this.data.query) {
      this.openResult(this.data.results[this.selected], evt.ctrlKey || evt.metaKey);
    } else {
      this.run(q);
    }
  }

  async run(q, opts) {
    if (!q) return;
    const exclude = opts && opts.exclude ? opts.exclude : null;
    if (!this.plugin.hasFolders()) { this.error = null; this.data = null; this.renderAll(); return; }
    const token = ++this.token; // only the latest search may draw its results
    this.searching = true;
    this.error = null;
    this.renderStatus();
    try {
      const data = await this.plugin.searchGrouped(q, { exclude });
      if (token !== this.token) return;
      this.data = data;
      this.selected = 0;
      this.remember();
    } catch (e) {
      if (token !== this.token) return;
      this.error = (e && e.message) || String(e);
    } finally {
      if (token === this.token) {
        this.searching = false;
        this.renderAll();
      }
    }
  }

  remember() {
    this.plugin.lastSearchWindow = { query: this.data ? this.data.query : '', data: this.data, selected: this.selected };
  }

  select(i) {
    const n = this.data ? this.data.results.length : 0;
    if (!n) return;
    this.selected = Math.max(0, Math.min(n - 1, i));
    this.remember();
    this.cards.forEach((c, j) => c.toggleClass('is-selected', j === this.selected));
    const el = this.cards[this.selected];
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
  }

  openResult(r, newTab) {
    if (!r) return;
    this.close();
    this.plugin.app.workspace.openLinkText(r.file.path, '', !!newTab);
  }

  renderAll() {
    this.renderStatus();
    this.renderResults();
  }

  renderStatus() {
    const s = this.status;
    if (!s) return;
    s.empty();
    s.removeClass('lc-sm-error');
    if (this.searching) { s.setText('Searching\u2026'); return; }
    if (this.error) {
      s.addClass('lc-sm-error');
      s.setText(`Search failed: ${this.error}. Is Ollama running with "${TUNABLES.MODEL}"?`);
      return;
    }
    if (!this.plugin.hasFolders()) { s.setText('No folders are indexed yet.'); return; }
    if (!this.data) { s.setText('Type a sentence or a question and press Enter.'); return; }
    const n = this.data.results.length;
    let text = n === 0
      ? `Nothing matched in ${this.data.searched.toLocaleString('en-US')} notes.`
      : `Top ${n} of ${this.data.searched.toLocaleString('en-US')} notes for \u201C${truncate(this.data.query, 80)}\u201D`;
    if (this.data.excluded) text += ' \u00B7 not counting the note it came from';
    if (this.input && this.input.value.trim() !== this.data.query) text += ' \u00B7 press Enter to search again';
    if (this.plugin.embedding) text += ' \u00B7 indexing is still running, so results may be incomplete';
    s.setText(text);
  }

  renderResults() {
    const list = this.list;
    if (!list) return;
    list.empty();
    this.cards = [];
    if (!this.plugin.hasFolders()) {
      const box = list.createDiv({ cls: 'lc-sm-empty' });
      box.createDiv({ text: 'Choose which folders to index first.' });
      const b = box.createEl('button', { cls: 'mod-cta', text: 'Choose folders' });
      b.addEventListener('click', () => { this.close(); this.plugin.openFolderPrompt(); });
      return;
    }
    if (!this.data || this.data.results.length === 0) return;

    const active = this.plugin.app.workspace.getActiveFile();
    const linked = this.linked || new Set();
    const isLinked = (f) => linked.has(f.basename.toLowerCase()) || linked.has(f.path.replace(/\.md$/i, '').toLowerCase());
    const fmt = (raw, scaled) => this.plugin.formatScore(raw, scaled);

    this.data.results.forEach((r, i) => {
      const card = list.createDiv({ cls: 'lc-sm-card' + (i === this.selected ? ' is-selected' : '') });
      this.cards.push(card);
      card.addEventListener('mouseenter', () => { if (this.selected !== i) this.select(i); });
      card.addEventListener('click', (evt) => this.openResult(r, evt.ctrlKey || evt.metaKey));

      const head = card.createDiv({ cls: 'lc-sm-head' });
      head.createSpan({ cls: 'lc-sm-score', text: fmt(r.raw, r.scaled) });
      const title = head.createSpan({ cls: 'lc-sm-title', text: r.file.basename });
      title.setAttr('title', r.file.path);
      if (active && active.path === r.file.path) head.createSpan({ cls: 'lc-sm-badge', text: 'open now' });
      else if (isLinked(r.file)) head.createSpan({ cls: 'lc-sm-badge', text: 'linked' });
      const copy = head.createEl('button', { cls: 'lc-sm-copy', text: 'Copy link' });
      copy.addEventListener('click', async (evt) => {
        evt.stopPropagation();
        const src = active ? active.path : '';
        await navigator.clipboard.writeText(`[[${this.plugin.app.metadataCache.fileToLinktext(r.file, src)}]]`);
        copy.setText('Copied \u2713');
        setTimeout(() => copy.setText('Copy link'), 1200);
      });

      const folder = r.file.parent && r.file.parent.path && r.file.parent.path !== '/' ? r.file.parent.path : 'Vault root';
      const parts = [folder];
      parts.push(r.noteRaw == null ? 'note too long to score as a whole' : `whole note ${fmt(r.noteRaw, r.noteScaled)}`);
      if (r.paragraphs.length) parts.push(`best paragraph ${fmt(r.paragraphs[0].raw, r.paragraphs[0].scaled)}`);
      parts.push(`${r.paragraphCount} ${r.paragraphCount === 1 ? 'paragraph' : 'paragraphs'}`);
      card.createDiv({ cls: 'lc-sm-meta', text: parts.join(' \u00B7 ') });

      for (const p of r.paragraphs) {
        const row = card.createDiv({ cls: 'lc-sm-para' });
        row.createSpan({ cls: 'lc-sm-para-score', text: fmt(p.raw, p.scaled) });
        row.createSpan({ cls: 'lc-sm-para-text', text: truncate(p.text, TUNABLES.BLOCK_PREVIEW_CHARS) });
      }
    });
  }

  onClose() {
    this.token++; // a search still running must not draw into a closed window
    this.contentEl.empty();
    if (this.plugin.searchModal === this) this.plugin.searchModal = null;
  }
}

// ---------- settings ----------

// ---------- folder tree (settings + pop-up) ----------

// Checkbox tree of every folder in the vault, with note counts. Ticking a
// folder includes everything below it, so its subfolders show ticked and
// locked. "Entire vault" is stored as "/". Saves nothing itself: it reads the
// selection from getSelected() and hands a new list to onChange().
class FolderTree {
  constructor(app, el, { getSelected, onChange, expanded, suggested }) {
    this.app = app;
    this.suggested = suggested || null;
    this.el = el;
    this.getSelected = getSelected;
    this.onChange = onChange;
    this.expanded = expanded || new Set();
    el.addClass('lc-folder-tree');
  }

  // Open the branches leading to the ticked folders, so you can see your
  // selection without digging for it.
  static expandedFor(selected) {
    const out = new Set();
    for (const f of selected || []) {
      const parts = f.split('/');
      for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join('/'));
    }
    return out;
  }

  static summary(selected) {
    if (!selected || selected.length === 0) return 'Choose folders';
    if (selected.includes('/')) return 'Entire vault';
    if (selected.length === 1) return selected[0].split('/').pop();
    return `${selected.length} folders`;
  }

  // The ticked folder that covers `path` (itself or an ancestor), if any.
  coveredBy(path) {
    const sel = this.getSelected();
    if (sel.includes('/')) return '/';
    for (const f of sel) if (path === f || path.startsWith(f + '/')) return f;
    return null;
  }

  toggle(path, on) {
    let next = this.getSelected().filter((f) => f !== path);
    if (on) {
      // A tick makes ticks below it redundant; "Entire vault" replaces all.
      next = path === '/' ? [] : next.filter((f) => !f.startsWith(path + '/'));
      next.push(path);
    }
    this.onChange(next);
  }

  render() {
    const vault = this.app.vault;
    // Notes per folder, counting everything below it. Recounted on each render
    // so the numbers follow notes added while the tree is open.
    this.counts = new Map();
    for (const f of vault.getMarkdownFiles()) {
      for (let dir = f.parent; dir; dir = dir.parent) {
        this.counts.set(dir.path, (this.counts.get(dir.path) || 0) + 1);
      }
    }
    this.el.empty();
    // Ticked folders that no longer exist (deleted, or renamed outside
    // Obsidian) come first, so they can be unticked.
    for (const f of this.getSelected()) {
      if (f === '/' || vault.getAbstractFileByPath(f) instanceof TFolder) continue;
      this.addRow({ path: f, label: f, depth: 0, hasKids: false, count: null, missing: true });
    }
    const root = vault.getRoot();
    this.addRow({ path: '/', label: 'Entire vault', depth: 0, hasKids: false, count: this.counts.get(root.path) || 0 });
    for (const k of this.subfolders(root)) this.addFolder(k, 0);
  }

  subfolders(folder) {
    return (folder.children || [])
      .filter((c) => c instanceof TFolder)
      .sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true, sensitivity: 'base' }));
  }

  addFolder(folder, depth) {
    const kids = this.subfolders(folder);
    const open = this.addRow({
      path: folder.path, label: folder.name, depth, hasKids: kids.length > 0,
      count: this.counts.get(folder.path) || 0,
    });
    if (open) for (const k of kids) this.addFolder(k, depth + 1);
  }

  addRow({ path, label, depth, hasKids, count, missing }) {
    const row = this.el.createDiv({ cls: 'lc-folder-row' + (missing ? ' lc-folder-missing' : '') });
    row.style.paddingLeft = `${6 + depth * 18}px`;
    const caret = row.createSpan({ cls: 'lc-folder-caret' });
    const open = hasKids && this.expanded.has(path);
    if (hasKids) {
      caret.setText(open ? '\u25BE' : '\u25B8');
      caret.addClass('lc-folder-caret-active');
      caret.addEventListener('click', () => {
        if (open) this.expanded.delete(path); else this.expanded.add(path);
        this.render();
      });
    }
    const labelEl = row.createEl('label', { cls: 'lc-folder-label' });
    const box = labelEl.createEl('input', { attr: { type: 'checkbox' } });
    const by = this.coveredBy(path);
    box.checked = !!by;
    if (by && by !== path) {
      box.disabled = true;
      labelEl.setAttr('title', by === '/' ? 'Included: Entire vault is ticked' : `Included through \u201C${by}\u201D`);
    }
    box.addEventListener('change', () => this.toggle(path, box.checked));
    labelEl.createSpan({ cls: 'lc-folder-name', text: label });
    if (missing) labelEl.createSpan({ cls: 'lc-folder-note', text: 'not found' });
    if (path === this.suggested) labelEl.createSpan({ cls: 'lc-folder-tag', text: 'open note' });
    if (count != null) row.createSpan({ cls: 'lc-folder-count', text: String(count) });
    return open;
  }
}

// Pop-up asking which folders to index, for when nothing is picked: opened
// automatically on the very first launch, and by the Paused button, the
// panel's "Choose folders" button or the command. Ticks are a draft until
// "Start indexing"; closing it any other way changes nothing.
class FolderPromptModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.draft = (TUNABLES.INCLUDED_FOLDERS || []).slice();
    this.confirmed = false;
    // Suggest the folder of the note that's open, pre-ticked. Not for a note
    // at the vault root: the only folder covering it is the entire vault.
    this.suggested = null;
    const active = app.workspace.getActiveFile();
    const parent = active && active.parent;
    if (this.draft.length === 0 && parent && parent.path && parent.path !== '/'
        && app.vault.getAbstractFileByPath(parent.path) instanceof TFolder) {
      this.suggested = parent.path;
      this.draft = [parent.path];
    }
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('lc-folder-modal');
    if (this.titleEl) this.titleEl.setText('Choose folders to index');
    contentEl.createEl('p', {
      cls: 'lc-folder-modal-text',
      text: 'Local Connections only looks at the folders you tick here. Subfolders are included. '
        + 'You can change this any time in the plugin\u2019s settings.',
    });
    if (this.suggested) {
      contentEl.createEl('p', {
        cls: 'lc-folder-modal-text',
        text: `\u201C${this.suggested}\u201D is ticked because the note you have open is in it.`,
      });
    }

    const treeEl = contentEl.createDiv();
    const footer = contentEl.createDiv({ cls: 'lc-folder-modal-footer' });
    const status = footer.createSpan({ cls: 'lc-folder-modal-status' });
    const later = footer.createEl('button', { text: 'Not now' });
    const start = footer.createEl('button', { cls: 'mod-cta', text: 'Start indexing' });

    const update = () => {
      const n = this.draft.length;
      start.disabled = n === 0;
      status.setText(n === 0 ? 'Tick at least one folder.' : FolderTree.summary(this.draft));
    };
    const tree = new FolderTree(this.app, treeEl, {
      expanded: FolderTree.expandedFor(this.draft),
      suggested: this.suggested,
      getSelected: () => this.draft,
      onChange: (next) => { this.draft = next; tree.render(); update(); },
    });
    tree.render();
    update();

    later.addEventListener('click', () => this.close());
    start.addEventListener('click', () => this.confirm());
  }

  async confirm() {
    if (this.confirmed || this.draft.length === 0) return;
    this.confirmed = true;
    const item = SETTINGS_ITEMS.find((i) => i.key === 'INCLUDED_FOLDERS');
    TUNABLES.INCLUDED_FOLDERS = coerceSetting(item, this.draft, []);
    this.close();
    try { await this.plugin.saveSettings(); } catch (e) { /* still index; it'll save next time */ }
    // "Start indexing" means go: if the plugin was paused, resume (which runs
    // the owed vault pass); otherwise just start the pass.
    if (this.plugin.paused) {
      this.plugin.vaultScanOwed = true;
      await this.plugin.togglePause();
    } else {
      this.plugin.requestVaultScan();
    }
  }

  onClose() {
    this.contentEl.empty();
    if (this.plugin.folderModal === this) this.plugin.folderModal = null;
    this.plugin.refreshView();
  }
}

class LocalConnectionsSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    // Coalesce rapid changes (a dragged slider, a typed number) into one save +
    // one panel refresh, rather than firing on every tick.
    this.applyDebounced = debounce(() => {
      this.plugin.saveSettings();
      this.plugin.refreshView();
    }, 350, false);
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('lc-settings');

    // One quiet line: how much is indexed right now.
    const stats = this.plugin.storeStats();
    containerEl.createDiv({
      cls: 'setting-item-description lc-index-stats',
      text: stats.notes > 0 ? stats.text : 'Nothing indexed yet.',
    });

    this.buildGlossary(containerEl);

    // The everyday settings are always visible; everything else folds away
    // under "Advanced settings" so the page opens short.
    for (const cat of SETTINGS_SCHEMA) if (!cat.advanced) this.buildCategory(containerEl, cat);

    const adv = this.buildFold(containerEl, 'Advanced settings', 'advancedOpen', 'lc-advanced');
    for (const cat of SETTINGS_SCHEMA) if (cat.advanced) this.buildCategory(adv, cat);
    this.buildReset(adv);
  }

  // A collapsible section (<details>). Its open/closed state lives on this tab
  // instance under `stateKey`, so re-rendering (e.g. after Reset) keeps it.
  buildFold(parent, label, stateKey, cls) {
    const fold = parent.createEl('details', { cls: 'lc-fold' + (cls ? ' ' + cls : '') });
    if (this[stateKey]) fold.setAttr('open', '');
    fold.createEl('summary', { cls: 'lc-fold-summary', text: label });
    fold.addEventListener('toggle', () => { this[stateKey] = fold.open; });
    return fold;
  }

  buildCategory(parent, cat) {
    new Setting(parent).setName(cat.name).setHeading();
    if (cat.desc) {
      parent.createEl('div', { cls: 'setting-item-description lc-cat-desc', text: cat.desc });
    }
    for (const item of cat.items) this.buildSetting(parent, item);
    if (cat.reembedButton) this.buildReembed(parent);
  }

  buildReset(parent) {
    new Setting(parent)
      .setName('Reset all settings')
      .setDesc('Back to the defaults. Your folders and index are kept.')
      .addButton((b) => b.setButtonText('Reset').setWarning().onClick(async () => {
        await this.plugin.resetSettings();
        this.plugin.refreshView();
        this.display(); // re-render so the controls show the defaults
        new Notice('Local Connections: settings reset to defaults.');
      }));
  }

  // Short explainer, folded by default.
  buildGlossary(containerEl) {
    const box = this.buildFold(containerEl, 'How it works', 'glossaryOpen', 'lc-about');

    box.createEl('p', {
      text: 'Every note and every paragraph in the folders you pick is turned into an embedding by a '
        + 'model running in Ollama on your computer. Notes and paragraphs with similar meaning get '
        + 'similar embeddings, and the panel ranks them by how close they are. Nothing leaves your machine.',
    });

    const dl = box.createEl('dl', { cls: 'lc-about-dl' });
    const terms = [
      ['Score', 'How alike two things are, from about 0 (unrelated) to 1 (the same).'],
      ['Notes', 'Whole notes about the same thing as the one you’re reading.'],
      ['Blocks', 'Single paragraphs from anywhere in the vault that match one of your paragraphs.'],
      ['Pairs', 'Notes whose content agrees even though their titles don’t. Often the most surprising links.'],
      ['Strong-match marker', 'The small number on a tab (Blocks³): how many of its results reach your “strong” score.'],
      ['Gravity', 'Notes your recent writing keeps returning to, at the top of the Notes tab.'],
      ['Drift', 'How well a note’s title still fits its content. Click it to see which paragraphs wander.'],
      ['Re-embed', 'Rebuild the whole index. Only needed after changing the model or the length rules.'],
    ];
    for (const [term, def] of terms) {
      dl.createEl('dt', { cls: 'lc-about-term', text: term });
      dl.createEl('dd', { cls: 'lc-about-def', text: def });
    }
  }

  // Index the folder changes once the user is done clicking: a short while
  // after the last change, or right away when the settings window closes.
  // One vault pass for a burst of ticks, rather than one per tick.
  scheduleRescan(ms) {
    if (this.rescanTimer) clearTimeout(this.rescanTimer);
    this.rescanTimer = setTimeout(() => {
      this.rescanTimer = null;
      this.plugin.requestVaultScan();
    }, ms);
  }

  hide() {
    if (this.rescanTimer) {
      clearTimeout(this.rescanTimer);
      this.rescanTimer = null;
      this.plugin.requestVaultScan();
    }
  }

  // ----- folder picker -----
  // A button that opens the folder tree right below the setting. Ticks save
  // immediately; indexing waits until the clicking stops (scheduleRescan).
  buildFolderPicker(containerEl, item) {
    const s = new Setting(containerEl).setName(item.name).setDesc(this.descFor(item));
    if (s.settingEl) s.settingEl.addClass('lc-setting-folders');
    let button = null;
    s.addButton((b) => {
      button = b;
      b.onClick(() => { this.folderTreeOpen = !this.folderTreeOpen; render(); });
    });
    const panel = containerEl.createDiv();
    if (!this.folderExpanded) this.folderExpanded = FolderTree.expandedFor(TUNABLES.INCLUDED_FOLDERS);
    const tree = new FolderTree(this.app, panel, {
      expanded: this.folderExpanded,
      getSelected: () => TUNABLES.INCLUDED_FOLDERS,
      onChange: (next) => {
        TUNABLES.INCLUDED_FOLDERS = coerceSetting(item, next, []);
        this.applyDebounced();     // save + refresh the panel
        this.scheduleRescan(1500); // index / prune once the clicking stops
        render();
      },
    });
    const render = () => {
      const open = !!this.folderTreeOpen;
      if (button) button.setButtonText(`${FolderTree.summary(TUNABLES.INCLUDED_FOLDERS)} ${open ? '\u25B4' : '\u25BE'}`);
      panel.toggleClass('lc-hidden', !open);
      if (open) tree.render(); else panel.empty();
    };
    render();
  }

  descFor(item) {
    const frag = document.createDocumentFragment();
    item.desc.split('\n').forEach((line, i) => {
      if (i) frag.appendChild(document.createElement('br'));
      frag.appendChild(document.createTextNode(line));
    });
    if (item.reembed) {
      frag.appendChild(document.createElement('br'));
      const note = document.createElement('span');
      note.className = 'lc-reembed-note';
      note.textContent = '⟳ Needs a re-embed to apply.';
      frag.appendChild(note);
    }
    return frag;
  }

  // Persist a changed value: coerce it, write it into TUNABLES, and apply the
  // right effect. Folders re-index on blur; re-embed settings just save (the
  // reminder tells the user to re-embed); everything else saves + refreshes.
  commit(item, raw, immediate) {
    TUNABLES[item.key] = coerceSetting(item, raw, TUNABLE_DEFAULTS[item.key]);
    if (immediate) {
      this.plugin.saveSettings();
      this.plugin.refreshView();
    } else {
      this.applyDebounced();
    }
  }

  buildSetting(containerEl, item) {
    if (item.type === 'folders') return this.buildFolderPicker(containerEl, item);
    const s = new Setting(containerEl).setName(item.name).setDesc(this.descFor(item));
    const val = TUNABLES[item.key];

    switch (item.type) {
      case 'text':
        s.addText((t) => t.setValue(val == null ? '' : String(val))
          .onChange((v) => this.commit(item, v)));
        break;
      case 'toggle':
        s.addToggle((t) => t.setValue(!!val)
          .onChange((v) => this.commit(item, v, true)));
        break;
      case 'select':
        s.addDropdown((d) => {
          for (const [k, label] of Object.entries(item.options)) d.addOption(k, label);
          d.setValue(String(val)).onChange((v) => this.commit(item, v, true));
        });
        break;
      case 'slider': {
        // Obsidian sliders only show their value while dragged; keep a small
        // readout beside each one so you can see where it's set at a glance.
        const fmt = (v) => Number(v).toFixed(item.step < 0.1 ? 2 : 1);
        const start = coerceSetting(item, val, item.min);
        const readout = s.controlEl.createSpan({ cls: 'lc-slider-value', text: fmt(start) });
        s.addSlider((sl) => sl.setLimits(item.min, item.max, item.step)
          .setValue(start).setDynamicTooltip()
          .onChange((v) => { readout.setText(fmt(v)); this.commit(item, v); }));
        break;
      }
      case 'int':
        s.addText((t) => {
          if (t.inputEl) t.inputEl.type = 'number';
          t.setValue(String(val)).onChange((v) => this.commit(item, v));
        });
        break;
      default:
        break;
    }
  }

  buildReembed(containerEl) {
    new Setting(containerEl)
      .setName('Re-embed entire vault')
      .setDesc('Rebuild the index from scratch. Only needed after changing the model or a length rule (marked \u27F3).')
      .addButton((b) => b.setButtonText('Re-embed').onClick(() => {
        if (this.plugin.reembedAll()) new Notice('Local Connections: re-embedding the vault.');
      }));
  }
}
