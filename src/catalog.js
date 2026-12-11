// nc-fx catalog: every effect as plain data (JSON-safe), the one source the panel and any host UI (the Studio Mix's
// FX cards, ASTRID's Hacks panel) are generated from.
// nc-fx was created by Peter Semmelhack (https://psem.me/). MIT License.
//
// Labels, ranges, defaults, options, dial laws and readouts are ASTRID's (Hall and Ensemble, marked `own`, are nc-fx's) (psemmelhack/NetComposer-Synth 7292c57,
// lib/synth-audio/src/hacks.ts: HACK_DEFINITIONS, hackParams, the formatters), which copied them from the site's
// create/hacks/stack.js. test/catalog.test.mjs checks every dial and every readout against ASTRID's own hacks.ts.
// nc-fx's additions (drive Curve/Tone/accent depths, delay Tone/Low cut/Mode/Send/Free time, the 1/32 note) are
// marked `more: true` (shown under "More") and default to ASTRID's sound. One rename: the delay's `wet` dial is `mix`
// here (`astridKey: 'wet'`), like every other effect's.
//
// A dial: { key, label, min, max, default, step (null for option dials), k (its engine param: src/units.js),
//   unit, options?, more?, dsp?, format, ... }.
//   dsp    how the dial becomes the engine value: absent = as is; { div: n } = value / n (+ add, if given); { law } = law(value).
//   law    { pow: [a, b], div } = a * b^(v / div), or { exp2: [a, m], div } = a * 2^(m * v / div); then
//          { round: true } = Math.round, or { fixed: n } = +x.toFixed(n); { zeroNull: true }: v <= 0 gives null.
//   format the readout (formatDial() renders it; hosts may too): { fmt, ... } with fmt one of
//          db (signed, U+2212 minus; zero: text at 0), pct, wet ('% wet'), signedPct, num (v + suffix),
//          fixed (((v / div) + add).toFixed(digits) + suffix), hz (law(v) in Hz; astrid: kHz above 1000 as hacks.ts
//          fmtHz; zero: text when the law gives null or v is 0; off: text at or above `offAt`), q ('Q ' + law
//          to 1 decimal), khz (law(v) in kHz to 1 decimal: '26.0 kHz'), ratio (law to 1 decimal + ':1'), rate (hacks.ts fmtRate), balance, option (the option's
//          label), stages (v + ' stages'), tempoMs (the delay time in ms at the tempo), freeBeats (beats_free), offsetMs (the delay's
//          offset: 'off', or the right side's extra time at the tempo, 'right +16 ms').

var NOTES = [[0.125, '1/32'], [0.25, '1/16'], [0.5, '1/8'], [0.75, '1/8 dotted'], [1, '1/4'], [1.5, '1/4 dotted'], [2, '1/2']];
/** ASTRID's delay notes (hacks.ts NOTES): nc-fx adds 1/32. */
export var ASTRID_NOTES = [0.25, 0.5, 0.75, 1, 1.5, 2];
export var MAX_DELAY_S = 4.9;

// The laws of hacks.ts, as data.
var L = {
  cutoff: { pow: [20000, 150 / 20000], div: 100, round: true, zeroNull: true }, // hackCutoffHz (lowpass)
  hpHz: { pow: [20, 100], div: 100, round: true, zeroNull: true },
  hpQ: { pow: [0.7071, 8 / 0.7071], div: 100, fixed: 3 },
  bpHz: { pow: [100, 80], div: 100, round: true },
  bpQ: { pow: [0.4, 20], div: 100, fixed: 2 },
  midHz: { pow: [200, 25], div: 100, round: true },
  eqQ: { pow: [0.3, 20], div: 100, fixed: 2 },
  ratio: { pow: [1, 20], div: 100, fixed: 2 }, // ratioOf
  rate: { pow: [0.05, 200], div: 100, fixed: 3 }, // hackRateHz
  driveTone: { exp2: [500, 5], div: 99, round: true }, // Bass's drive tone (500 Hz * 2^(5t), t = v / 99)
  delayTone: { exp2: [800, 4], div: 99, round: true }, // Bass's delay tone (800 Hz * 2^(4t))
  hallTone: { exp2: [1500, 3.7], div: 100, round: true }, // Hall's tone: 1.5 kHz at 0, 7.0 kHz at 60, 19 kHz at 100
  crunchRate: { pow: [4000, 44100 / 4000], div: 100, round: true } // Crunch's rate: 4 kHz at 0, 26 kHz at 78, 44.1 kHz (clean) at 100
};
var WET = { fmt: 'wet' }, PCT = { fmt: 'pct' }, DB = { fmt: 'db' }, SPCT = { fmt: 'signedPct' }, MS = { fmt: 'num', suffix: ' ms' };
var C100 = { div: 100 };
function d(key, label, min, max, value, k, format, extra) {
  var o = { key: key, label: label, min: min, max: max, default: value, step: 1, k: k, unit: null, format: format };
  if (extra) for (var x in extra) o[x] = extra[x];
  return o;
}
function opts(list) { return list.map(function (p) { return { value: p[0], label: p[1] }; }); }

/** Every effect, in ASTRID's HACK_DEFINITIONS order, with nc-fx's own (`own`: Hall, Ensemble, Gate, Crunch) after Reverb.
 * `hidden`: loads, plays and shows, but isn't offered in "Add". `fixed`: also one of createFxDsp's fixed chain
 * (drive -> delay -> plate). */
export var CATALOG = [
  { type: 'lowpass', label: 'Low-pass filter', hidden: true, dials: [
    d('cutoff', 'Cutoff', 0, 100, 0, 1, { fmt: 'hz', law: L.cutoff, astrid: true, zero: 'open' })] },
  { type: 'highpass', label: 'High-pass filter', hidden: true, dials: [
    d('cutoff', 'Cutoff', 0, 100, 0, 1, { fmt: 'hz', law: L.hpHz, astrid: true, zero: 'off' }),
    d('q', 'Resonance', 0, 100, 0, 2, { fmt: 'q', law: L.hpQ }, { dsp: { law: L.hpQ } })] },
  { type: 'bandpass', label: 'Band-pass filter', hidden: true, dials: [
    d('centre_hz', 'Centre', 0, 100, 53, 1, { fmt: 'hz', law: L.bpHz, astrid: true }, { dsp: { law: L.bpHz } }),
    d('q', 'Q', 0, 100, 0, 2, { fmt: 'q', law: L.bpQ }, { dsp: { law: L.bpQ } }),
    d('mix', 'Mix', 0, 100, 100, 3, WET, { dsp: C100, unit: '%' })] },
  { type: 'delay', label: 'Delay', fixed: true, tempoSynced: true, dials: [
    d('delay_beats', 'Timing', 0.125, 2, 0.75, 1, { fmt: 'tempoMs' }, { step: null, unit: 'beats', options: opts(NOTES), overriddenBy: 'beats_free', tempoSynced: true }),
    d('feedback', 'Feedback', 0, 90, 35, 2, PCT, { dsp: C100, unit: '%' }),
    d('mix', 'Wet/dry', 0, 100, 0, 3, WET, { dsp: C100, unit: '%', astridKey: 'wet' }),
    // Added for Bass; the defaults are ASTRID's sound. tone: a one-pole low-pass at 800 Hz * 2^(4t), t = v / 99; 100 = off.
    d('tone', 'Tone', 0, 100, 100, 4, { fmt: 'hz', law: L.delayTone, offAt: 100 }, { dsp: { div: 99 }, more: true }),
    d('low_cut', 'Low cut', 0, 1000, 0, 5, { fmt: 'hz', zero: 'off' }, { unit: 'Hz', curve: 'log', more: true }),
    d('mode', 'Mode', 0, 1, 0, 6, { fmt: 'option' }, { step: null, options: opts([[0, 'Insert'], [1, 'Send']]), more: true }),
    d('send', 'Send', 0, 100, 100, 7, PCT, { dsp: C100, unit: '%', more: true }),
    d('mod_send', 'Accent → send', -100, 100, 0, 8, SPCT, { dsp: C100, unit: '%', more: true }),
    // beats_free: 0 = off (the Timing select plays); otherwise any 0.125-2 beats, kept exactly (Bass's division).
    d('beats_free', 'Free time', 0, 2, 0, 9, { fmt: 'freeBeats' }, { step: 0.001, exact: true, minOn: 0.125, unit: 'beats', tempoSynced: true, more: true }),
    // Left-right (Peter, 2026-11-30, mockup approved "Approved - go"). Defaults are the delay as it was, bit for bit.
    // pingpong: the echoes bounce left -> right -> left (the input summed to the left line, the lines feeding each
    // other). offset: the right side's echoes come later, 0-100 % of a 1/32 note at the tempo. width: the echoes from
    // centred (0) through as they are (100) to extra wide (200); the dry sound is not touched.
    d('pingpong', 'Ping-pong', 0, 1, 0, 10, { fmt: 'option' }, { step: null, options: opts([[0, 'Off'], [1, 'On']]), more: true }),
    d('offset', 'Offset', 0, 100, 0, 11, { fmt: 'offsetMs' }, { dsp: C100, unit: '%', tempoSynced: true, more: true }),
    // width's engine value is the change from 100 % (-1 ... +1), so 0, an older program's missing value, is as it was.
    d('width', 'Width', 0, 200, 100, 12, PCT, { dsp: { div: 100, add: -1 }, unit: '%', more: true })] },
  { type: 'plate', label: 'Reverb', fixed: true, dials: [
    d('predelay', 'Pre-delay', 0, 200, 0, 1, MS, { dsp: { div: 1000 }, unit: 'ms' }),
    d('size', 'Size', 0, 100, 50, 2, { fmt: 'fixed', div: 100, add: 0.5, digits: 2, suffix: '×' }, { dsp: C100, unit: '%' }),
    d('decay', 'Decay', 0, 100, 50, 3, PCT, { dsp: C100, unit: '%' }),
    d('damping', 'Damping', 0, 100, 0, 4, PCT, { dsp: C100, unit: '%' }),
    d('mix', 'Mix', 0, 100, 0, 5, WET, { dsp: C100, unit: '%' })] },
  // nc-fx's own (2026-11-05, Peter's mockup), not ASTRID's: `own`, so ASTRID's parity tests skip them and ASTRID's
  // saves never hold them. Offered in Add right after Reverb.
  { type: 'hall', label: 'Hall', own: true, dials: [
    d('size', 'Size', 0, 100, 60, 1, PCT, { dsp: C100, unit: '%' }),
    d('decay', 'Decay', 5, 120, 35, 2, { fmt: 'fixed', div: 10, add: 0, digits: 1, suffix: ' s' }, { dsp: { div: 10 }, unit: 's' }),
    d('predelay', 'Pre-delay', 0, 250, 20, 3, MS, { dsp: { div: 1000 }, unit: 'ms' }),
    d('tone', 'Tone', 0, 100, 60, 4, { fmt: 'hz', law: L.hallTone, astrid: true }, { dsp: { law: L.hallTone } }),
    d('mix', 'Mix', 0, 100, 25, 5, WET, { dsp: C100, unit: '%' }),
    d('low_cut', 'Low cut', 0, 1000, 120, 6, { fmt: 'hz', zero: 'off' }, { unit: 'Hz', curve: 'log', more: true }),
    d('width', 'Width', 0, 100, 100, 7, PCT, { dsp: C100, unit: '%', more: true }),
    d('motion', 'Motion', 0, 100, 30, 8, PCT, { dsp: C100, unit: '%', more: true })] },
  { type: 'ensemble', label: 'Ensemble', own: true, dials: [
    d('rate', 'Rate', 0, 100, 35, 1, { fmt: 'rate', law: L.rate }, { dsp: { law: L.rate } }),
    d('depth', 'Depth', 0, 100, 60, 2, PCT, { dsp: C100, unit: '%' }),
    d('width', 'Width', 0, 100, 80, 3, PCT, { dsp: C100, unit: '%' }),
    d('mix', 'Mix', 0, 100, 50, 4, WET, { dsp: C100, unit: '%' }),
    d('voices', 'Voices', 3, 6, 3, 5, { fmt: 'option' }, { step: null, options: opts([[3, '3'], [6, '6']]), more: true }),
    d('vibrato', 'Vibrato', 0, 100, 20, 6, PCT, { dsp: C100, unit: '%', more: true })] },
  // nc-fx's own (2026-11-06, Peter's go): Gate, a tempo-synced step shaper. `pattern`: the slot also carries
  // { levels, shapes } (src/gate.js), played through engine params 10-15. Starts on Ducker (GATE_PATTERNS).
  { type: 'gate', label: 'Gate', own: true, tempoSynced: true, pattern: true, dials: [
    d('rate', 'Rate', 4, 16, 4, 1, { fmt: 'option' }, { step: null, options: opts([[4, '1/4'], [8, '1/8'], [16, '1/16'], [12, '1/8T']]) }),
    d('swing', 'Swing', 0, 100, 0, 3, PCT, { dsp: C100, unit: '%' }),
    d('depth', 'Depth', 0, 100, 90, 4, PCT, { dsp: C100, unit: '%' }),
    d('mix', 'Mix', 0, 100, 100, 5, WET, { dsp: C100, unit: '%' }),
    d('steps', 'Steps', 8, 16, 8, 2, { fmt: 'option' }, { step: null, options: opts([[8, '8'], [16, '16']]), more: true }),
    d('mode', 'Mode', 0, 1, 0, 6, { fmt: 'option' }, { step: null, options: opts([[0, 'Volume'], [1, 'Filter']]), more: true }),
    d('smooth', 'Smooth', 1, 20, 4, 7, MS, { unit: 'ms', more: true }),
    d('spread', 'Spread', 0, 100, 0, 8, PCT, { dsp: C100, unit: '%', more: true }),
    d('res', 'Resonance', 0, 100, 20, 9, PCT, { dsp: C100, unit: '%', more: true })] },
  // nc-fx's own (2026-11-23, NYX's break tools): Crunch, an old sampler's converter (src/units.js unitCrunch). Rate
  // and Bits at the top (44.1 kHz, 16-bit) play the input exactly. Starts SP-1200-ish: 26 kHz, 12-bit.
  { type: 'crunch', label: 'Crunch', own: true, note: 'Rate with no filter, then Bits: the S950 / SP-1200 grit.', dials: [
    d('rate', 'Rate', 0, 100, 78, 1, { fmt: 'khz', law: L.crunchRate }, { step: 0.1, dsp: { law: L.crunchRate } }),
    d('bits', 'Bits', 4, 16, 12, 2, { fmt: 'num', suffix: '-bit' }, { unit: 'bits' }),
    d('hold', 'Steps', 0, 1, 0, 3, { fmt: 'option' }, { step: null, options: opts([[0, 'Hard'], [1, 'Smooth']]), more: true })] },
  // ASTRID's own (hacks-astrid/mod.js).
  { type: 'flanger', label: 'Flanger', dials: [
    d('rate', 'Rate', 0, 100, 26, 1, { fmt: 'rate', law: L.rate }, { dsp: { law: L.rate } }),
    d('depth', 'Depth', 0, 100, 70, 2, PCT, { dsp: C100, unit: '%' }),
    d('feedback', 'Feedback', -90, 90, 50, 3, SPCT, { dsp: C100, unit: '%' }),
    d('mix', 'Mix', 0, 100, 50, 4, WET, { dsp: C100, unit: '%' })] },
  { type: 'chorus', label: 'Chorus', dials: [
    d('rate', 'Rate', 0, 100, 52, 1, { fmt: 'rate', law: L.rate }, { dsp: { law: L.rate } }),
    d('depth', 'Depth', 0, 100, 50, 2, PCT, { dsp: C100, unit: '%' }),
    d('spread', 'Spread', 0, 100, 70, 3, PCT, { dsp: C100, unit: '%' }),
    d('mix', 'Mix', 0, 100, 40, 4, WET, { dsp: C100, unit: '%' })] },
  { type: 'phaser', label: 'Phaser', dials: [
    d('rate', 'Rate', 0, 100, 39, 1, { fmt: 'rate', law: L.rate }, { dsp: { law: L.rate } }),
    d('depth', 'Depth', 0, 100, 70, 2, PCT, { dsp: C100, unit: '%' }),
    d('stages', 'Stages', 4, 8, 6, 3, { fmt: 'stages' }, { step: null, options: opts([[4, '4'], [6, '6'], [8, '8']]) }),
    d('feedback', 'Feedback', 0, 90, 30, 4, PCT, { dsp: C100, unit: '%' }),
    d('mix', 'Mix', 0, 100, 50, 5, WET, { dsp: C100, unit: '%' })] },
  // Five bands since 2026-11-28 (Peter: "show all five bands and make them editable"): the low and high shelves move,
  // and a Low-mid and a High-mid bell join the Mid. The new dials are nc-fx's (`more`), each at 0 dB / ASTRID's
  // 150 Hz and 6 kHz by default, so every older EQ plays exactly as before. `fold`: the graph is the control; every
  // dial sits under one fold with that title (hosts put them all in the kit card's `more`, moreLabel = fold).
  { type: 'eq', label: 'EQ', note: 'Drag a dot: up and down for gain, sideways for frequency, the wheel for Q.', fold: 'Values', dials: [
    d('low_db', 'Low', -18, 18, 0, 1, DB, { unit: 'dB' }),
    d('mid_db', 'Mid', -18, 18, 0, 2, DB, { unit: 'dB' }),
    d('mid_hz', 'Mid at', 0, 100, 50, 3, { fmt: 'hz', law: L.midHz, astrid: true }, { dsp: { law: L.midHz } }),
    d('mid_q', 'Mid Q', 0, 100, 40, 5, { fmt: 'q', law: L.eqQ }, { dsp: { law: L.eqQ } }),
    d('high_db', 'High', -18, 18, 0, 4, DB, { unit: 'dB' }),
    d('low_hz', 'Low at', 30, 600, 150, 6, { fmt: 'hz', astrid: true }, { unit: 'Hz', curve: 'log', more: true }),
    d('lm_db', 'Low-mid', -18, 18, 0, 8, DB, { unit: 'dB', more: true }),
    d('lm_hz', 'Low-mid at', 60, 1500, 400, 9, { fmt: 'hz', astrid: true }, { unit: 'Hz', curve: 'log', more: true }),
    d('lm_q', 'Low-mid Q', 0, 100, 40, 10, { fmt: 'q', law: L.eqQ }, { dsp: { law: L.eqQ }, more: true }),
    d('hm_db', 'High-mid', -18, 18, 0, 11, DB, { unit: 'dB', more: true }),
    d('hm_hz', 'High-mid at', 800, 12000, 3500, 12, { fmt: 'hz', astrid: true }, { unit: 'Hz', curve: 'log', more: true }),
    d('hm_q', 'High-mid Q', 0, 100, 40, 13, { fmt: 'q', law: L.eqQ }, { dsp: { law: L.eqQ }, more: true }),
    d('high_hz', 'High at', 2000, 16000, 6000, 7, { fmt: 'hz', astrid: true }, { unit: 'Hz', curve: 'log', more: true })] },
  { type: 'drive', label: 'Drive', fixed: true, dials: [
    // drive_db: whole dB in Smooth (ASTRID); 0.1 dB in Acid, so Bass's amounts round-trip (stepWhen).
    d('drive_db', 'Drive', 0, 24, 0, 1, { fmt: 'db', zero: 'clean' }, { unit: 'dB', stepWhen: [{ key: 'curve', value: 1, step: 0.1 }] }),
    d('output_db', 'Output', -12, 12, 0, 2, DB, { unit: 'dB' }),
    d('mix', 'Mix', 0, 100, 100, 3, WET, { dsp: C100, unit: '%' }),
    // Added for Bass; the defaults are ASTRID's sound, so old states are unchanged.
    d('curve', 'Curve', 0, 1, 0, 4, { fmt: 'option' }, { step: null, options: opts([[0, 'Smooth'], [1, 'Acid']]), more: true }),
    d('tone', 'Tone', 0, 100, 100, 5, { fmt: 'hz', law: L.driveTone, offAt: 100 }, { dsp: { div: 99 }, more: true }),
    // Bias (Peter, 2026-12-10): an asymmetric curve, so the drive adds even harmonics, the warmer side of saturation.
    // 0 is the curve as before.
    d('bias', 'Bias', 0, 100, 0, 8, PCT, { dsp: C100, unit: '%', more: true }),
    d('mod_drive', 'Accent → drive', -100, 100, 0, 6, SPCT, { dsp: C100, unit: '%', more: true }),
    d('mod_tone', 'Accent → tone', -100, 100, 0, 7, SPCT, { dsp: C100, unit: '%', more: true })] },
  { type: 'compressor', label: 'Compressor', dials: [
    d('threshold_db', 'Threshold', -60, 0, 0, 1, DB, { unit: 'dB' }),
    d('ratio', 'Ratio', 0, 100, 0, 2, { fmt: 'ratio', law: L.ratio }, { dsp: { law: L.ratio } }),
    d('attack_ms', 'Attack', 1, 100, 10, 3, MS, { unit: 'ms' }),
    d('release_ms', 'Release', 10, 1000, 150, 4, MS, { unit: 'ms' }),
    d('makeup_db', 'Makeup', 0, 24, 0, 5, DB, { unit: 'dB' })] },
  { type: 'width', label: 'Width', note: 'A mono sound has no sides, so width leaves it as it is.', dials: [
    d('width', 'Width', 0, 200, 100, 1, PCT, { dsp: C100, unit: '%' }),
    d('balance', 'Balance', -100, 100, 0, 2, { fmt: 'balance' }, { dsp: C100 })] }
];
/** Every type that loads (older files included), in catalog order. */
export var CATALOG_TYPES = CATALOG.map(function (e) { return e.type; });
/** What "Add" offers: everything not hidden, in ASTRID's order with Hall, Ensemble, Gate and Crunch after Reverb (Delay,
 * Reverb, Hall, Ensemble, Gate, Crunch, Flanger, Chorus, Phaser, EQ, Drive, Compressor, Width). */
export var CATALOG_MENU = CATALOG.filter(function (e) { return !e.hidden; }).map(function (e) { return e.type; });

var ALIAS = { reverb: 'plate' };
// Plugins (src/plugin.js, docs/plugins.md): entries added at run time, one per registered plugin, type
// 'plugin:<id>', in the same shape as CATALOG's (plus `plugin`, its manifest's facts). They are never in CATALOG,
// CATALOG_TYPES or CATALOG_MENU, so the built-in catalog stays as it is; catalogType() and catalogEntry() find them.
var PLUGIN_ENTRIES = {}, PLUGIN_ORDER = [], PLUGIN_LISTENERS = [];
/** Add (or replace) a plugin's catalog entry; listeners hear its type. Used by src/plugin.js registerPlugin(). */
export function addPluginEntry(entry) {
  if (!PLUGIN_ENTRIES[entry.type]) PLUGIN_ORDER.push(entry.type);
  PLUGIN_ENTRIES[entry.type] = entry;
  for (var i = 0; i < PLUGIN_LISTENERS.length; i++) {
    try { PLUGIN_LISTENERS[i](entry.type); } catch (e) { if (typeof console !== 'undefined') console.error(e); }
  }
}
/** The registered plugins' catalog entries, in registration order. */
export function pluginEntries() { return PLUGIN_ORDER.map(function (t) { return PLUGIN_ENTRIES[t]; }); }
/** cb(type) after each plugin registers. Returns an unsubscribe function. */
export function onPluginEntry(cb) {
  PLUGIN_LISTENERS.push(cb);
  return function () { var i = PLUGIN_LISTENERS.indexOf(cb); if (i >= 0) PLUGIN_LISTENERS.splice(i, 1); };
}
/** A plugin type ('plugin:<id>'), registered or not. */
export function isPluginType(t) { return typeof t === 'string' && /^plugin:[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(t) && t.length <= 71; }
/** A catalog type for a name ('reverb' is 'plate'; a registered plugin's 'plugin:<id>'), or null. */
export function catalogType(t) {
  var x = ALIAS[t] || t;
  if (CATALOG_TYPES.indexOf(x) >= 0) return x;
  return typeof x === 'string' && PLUGIN_ENTRIES[x] ? x : null;
}
export function catalogEntry(type) {
  var t = catalogType(type);
  for (var i = 0; i < CATALOG.length; i++) if (CATALOG[i].type === t) return CATALOG[i];
  return t && PLUGIN_ENTRIES[t] ? PLUGIN_ENTRIES[t] : null;
}
export function catalogDial(type, key) {
  var e = catalogEntry(type);
  if (!e) return null;
  for (var i = 0; i < e.dials.length; i++) if (e.dials[i].key === key) return e.dials[i];
  return null;
}

/** A law (see the header) at dial value v. */
export function lawValue(law, v) {
  if (law.zeroNull && v <= 0) return null;
  var x = law.pow ? law.pow[0] * Math.pow(law.pow[1], v / law.div) : law.exp2[0] * Math.pow(2, law.exp2[1] * v / law.div);
  return law.fixed !== undefined ? +x.toFixed(law.fixed) : law.round ? Math.round(x) : x;
}
/** A dial value (UI units, already clamped) to its engine value. */
export function dialDsp(dial, v) {
  var s = dial.dsp;
  if (!s) return v;
  if (s.div) return s.add ? v / s.div + s.add : v / s.div;
  var x = lawValue(s.law, v);
  return x === null ? 0 : x;
}

/** The delay time in seconds for a note length at a tempo (hacks.ts delayS). */
export function delaySeconds(beats, bpm) { return Math.min(MAX_DELAY_S, beats * 60 / (bpm > 0 ? bpm : 120)); }
var minus = function (v) { return v > 0 ? '+' : v < 0 ? '−' : ''; };
/** hacks.ts fmtHz. */
function fmtHz(h) { return h == null ? 'open' : h >= 1000 ? (h / 1000).toFixed(h >= 10000 ? 0 : 1) + ' kHz' : h + ' Hz'; }

/** The readout for a dial at value v (bpm for tempo-synced dials). */
export function formatDial(dial, v, bpm) {
  var f = dial.format, h;
  switch (f.fmt) {
    case 'db': return v === 0 && f.zero ? f.zero : minus(v) + Math.abs(v) + ' dB';
    case 'pct': return v + '%';
    case 'wet': return v + '% wet';
    case 'signedPct': return minus(v) + Math.abs(v) + '%';
    case 'num': return v + f.suffix;
    case 'fixed': return (f.add + v / f.div).toFixed(f.digits) + f.suffix;
    case 'hz':
      if (f.offAt !== undefined && v >= f.offAt) return 'off';
      if (!f.law) return v === 0 && f.zero ? f.zero : f.astrid ? fmtHz(v) : v + ' Hz';
      h = lawValue(f.law, v);
      if (h === null) return f.zero || 'open';
      return f.astrid ? fmtHz(h) : h + ' Hz';
    case 'khz': return (lawValue(f.law, v) / 1000).toFixed(1) + ' kHz';
    case 'q': return 'Q ' + lawValue(f.law, v).toFixed(1);
    case 'ratio': return lawValue(f.law, v).toFixed(1) + ':1';
    case 'rate': h = lawValue(f.law, v); return (h < 1 ? h.toFixed(2) : h < 10 ? h.toFixed(1) : h.toFixed(0)) + ' Hz';
    case 'balance': return v === 0 ? 'centre' : v < 0 ? 'L ' + (-v) : 'R ' + v;
    case 'stages': return v + ' stages';
    case 'option':
      for (var i = 0; i < dial.options.length; i++) if (dial.options[i].value === v) return dial.options[i].label;
      return String(v);
    case 'tempoMs': return Math.round(delaySeconds(v, bpm) * 1000) + ' ms';
    case 'offsetMs': return v === 0 ? 'off' : 'right +' + Math.round(delaySeconds((0.125 * v) / 100, bpm) * 1000) + ' ms';
    case 'freeBeats': return v === 0 ? 'off' : 'free ' + +v.toFixed(3) + ' beats · ' + Math.round(delaySeconds(v, bpm) * 1000) + ' ms';
  }
  return String(v);
}

/** The catalog as JSON (a deep copy: hosts can keep or change it freely). Plugins: pluginEntries(). */
export function describeCatalog() { return JSON.parse(JSON.stringify(CATALOG)); }
