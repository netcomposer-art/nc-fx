// nc-fx effect units: one instance per effect, so a chain can hold any effect in any slot (and two of a kind).
// nc-fx was created by Peter Semmelhack (https://psem.me/). MIT License.
//
// Pure ES2019, no imports: scripts/build.mjs inlines this file into dist/worklet.js (after src/mod.js, before
// src/dsp.js). Every unit allocates all of its memory when it is made (createFxDsp / createFxChainDsp do that on the
// control path, never inside process()), and nothing in step(), set(), block() or the clear helpers allocates.
//
// The arithmetic is ASTRID's, in ASTRID's order (psemmelhack/NetComposer-Synth 7292c57, lib/synth-audio/src:
// hacks-vendor/dsp.js, the site's create/hacks/dsp.js @ 3fb61f5, and hacks-astrid/mod.js), so a unit renders the
// samples ASTRID's hack renders for the same params: test/astrid-parity.test.mjs and test/astrid-catalog-parity.test.mjs
// run ASTRID's own worklet code against these. Drive, delay and plate also carry the dials nc-fx added for Bass
// (Acid, tones, Send, mod depths); at their defaults those run the ASTRID code paths exactly.
//
// The contract (all numbers cross through typed arrays, never call arguments or return values, so V8 never boxes
// a double on the audio path):
//   E.IO[0], E.IO[1]   the stereo sample in and out of step(i)   (i = sample index in the block, for the mod CV)
//   E.V[0]             the value for set(k, snap); set() writes back the value it stored (clamped / snapped)
//   E.T[0]             the tempo (bpm), for the delay's retarget()
//   E.FC[1]            clear({fadeMs})'s wet gain (1 otherwise)
//   E.mod              this block's CV (Float32Array) or null; read by block()
// k = 0 is always the unit's on flag (1 on, 0 bypassed); the others are the unit's dials in DSP units.
//
// A unit is { type, step(i), set(k, snap), retarget(snap), ctl(op, a), reset() }. ctl() holds every other control
// path (OP_* below) in one function, so the per-block calls (settle, block, sleep) keep it optimised and the rare
// ones (clear, the fade-clear steps) run there too: V8 runs a rarely called function unoptimised, and unoptimised
// code boxes (allocates) every double it touches. The engines also call set(-1) and retarget(-1) once per block,
// which return at once, for the same reason.

export var FS = 29761;
export var PI = 3.141592653589793;
export var HALFPI = 1.5707963267948966;
export var TWOPI = 6.283185307179586;
export var BW = 0.9995;
// Bypass crossfade: the on/off smoother b runs 0..1 (20 ms one-pole); outside 0.001..0.999 the stage is exactly
// dry or exactly wet. In between the equal-power gains follow smoothstep((b - 0.001) / 0.998), so they reach
// the endpoints with zero slope instead of ASTRID's step of cos(0.999 * pi / 2) = 0.0016 (about -56 dB).
export var XF = 1 / 0.998;
export var CLEAR_CHUNK = 4096;
export var SNAP_EPS = 1e-30; // smoothers snap onto their target this close: only a 0 target gets here, long before subnormals (2.2e-308)
// LP states flush to 0 below this: far above subnormal doubles (2.2e-308), far below anything a float32 output can
// show (1.4e-45), so it keeps subnormals out and every output sample equal to Bass's (which never flushes).
export var LP_FLUSH = 1e-200;
export var MAX_DELAY_S = 4.9;
// Dattorro's line lengths at FS (0 is the pre-delay, sized separately).
var PLATE_PAPER = [0, 142, 107, 379, 277, 672, 908, 4453, 4217, 1800, 2656, 3720, 3163];
var L_PRE = 0, L_IN = 1, L_AP1 = 5, L_D1 = 7, L_AP2 = 9, L_D2 = 11, N_LINES = 13;
var PLATE_IG = [0.75, 0.75, 0.625, 0.625];

/** Unit type codes (the engine's numbers for the catalog's types). */
export var UNIT = { drive: 0, delay: 1, plate: 2, eq: 3, compressor: 4, width: 5, flanger: 6, chorus: 7, phaser: 8, lowpass: 9, highpass: 10, bandpass: 11, hall: 12, ensemble: 13, gate: 14, crunch: 15 };
export var UNIT_TYPES = ['drive', 'delay', 'plate', 'eq', 'compressor', 'width', 'flanger', 'chorus', 'phaser', 'lowpass', 'highpass', 'bandpass', 'hall', 'ensemble', 'gate', 'crunch'];
/** Params per unit (k = 0 is the on flag). */
export var UNIT_NPARAMS = [9, 13, 6, 14, 6, 3, 5, 5, 6, 2, 3, 4, 9, 7, 16, 4];

/** ctl() ops. Results are small integers (1 = true), never doubles. */
export var OP_NONE = 0, OP_CLEAR = 1, OP_FADE_BEGIN = 2, OP_FADE_WORK = 3, OP_FADE_DONE = 4, OP_FADE_IDLE = 5,
  OP_SLEEP = 6, OP_BLOCK = 7, OP_MOD_ON = 8, OP_GRID_ON = 9, OP_GRID = 10, OP_SETTLE = 11, OP_RESET = 12;

export function fxCoef(seconds, sr) { return 1 - Math.exp(-1 / (seconds * sr)); }

/** The shared scratch a set of units works in (one per engine). */
export function createFxEnv(sampleRate, opts) {
  var o = opts || {};
  var sr = +sampleRate > 0 ? +sampleRate : 48000;
  var maxDelay = typeof o.maxDelaySeconds === 'number' && o.maxDelaySeconds > 0 ? (o.maxDelaySeconds < 60 ? o.maxDelaySeconds : 60) : MAX_DELAY_S;
  var E = {
    sr: sr, hold: o.bypassMode === 'hold', maxDelay: maxDelay,
    kFast: fxCoef(0.02, sr), kSlow: fxCoef(0.08, sr),
    IO: new Float64Array(2), V: new Float64Array(3), // V: 0 the value for set(), 1-2 bounds for take()
    T: new Float64Array(5), // 0 bpm, 1 next frame, 2 peakL, 3 peakR, 4 due-up-to frame (the engine's clock)
    // The beat clock (Gate): 0 anchor beat, 1 anchor frame, 2 beats per frame, 3 this block's first frame,
    // 4 line-ups so far (a host anchor that moved the beat: Play), 5 locked (1 after setBeat, 0 free-running),
    // 6 changes so far (the worklet reports the clock when it moves), 7 beats per bar.
    // beat(frame) = B[0] + (frame - B[1]) * B[2]. It runs from construction at the tempo, so a Gate moves while the
    // transport is stopped (free-running), and lines up when the host sends a beat (Play).
    B: new Float64Array(8),
    FC: new Float64Array(3), // clear({fadeMs}): 0 phase (0 off, 1 fading out, 2 clearing, 3 fading in), 1 wet gain, 2 step
    mod: null
  };
  E.T[0] = 120;
  E.B[1] = o.startFrame > 0 ? Math.round(o.startFrame) : 0; E.B[2] = 2 / sr; E.B[3] = E.B[1]; E.B[7] = 4;
  E.FC[1] = 1;
  return E;
}

/** Snap a smoother (state A[s], target A[s + 1]) onto its target once within SNAP_EPS (no subnormals). */
export function settle(A, s) {
  var d = A[s + 1] - A[s];
  if (d < SNAP_EPS && d > -SNAP_EPS) A[s] = A[s + 1];
}
/** Clamp V[0] to V[1]..V[2] (NaN: refused, returns false). The bounds come through V, not as arguments: V8 boxes
 * (allocates) a double that crosses a call it doesn't inline, and a clamp mixing tagged bounds boxes the value. */
function take(E) {
  var V = E.V, v = V[0];
  if (v !== v) return false;
  V[0] = v < V[1] ? V[1] : v > V[2] ? V[2] : v;
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Drive (ncDrive*: tanh with first-order antiderivative antialiasing, level kept at -12 dBFS), plus Bass's Acid
// curve, tone and accent depths. k: 0 on, 1 drive_db, 2 output_db, 3 mix 0-1, 4 curve (0 Smooth, 1 Acid),
// 5 tone (t = dial / 99, > 1 = off), 6 accent -> drive depth -1..1, 7 accent -> tone depth -1..1.
export function unitDrive(E) {
  var sr = E.sr, hold = E.hold, IO = E.IO;
  // 0 u0, 1 u1, 2 f0, 3 f1, 4 driveS, 5 driveT, 6 outS, 7 outT, 8 mixS, 9 mixT, 10 on, 11 onT,
  // 12 curve (0 Smooth, 1 Acid), 13 toneT (> 1 = off), 14 lpL, 15 lpR, 16 tone LP coefficient, 17 amount mod depth
  // this block (0 = off), 18 tone mod depth this block, 19 Acid amount for 20 (the driveS it was computed from),
  // 21 tanh(k) for 19, 22 toneS (block-rate smoothed), 23 the tone mod sample in use, 24 amount depth dial, 25 tone depth dial,
  // 26 biasS, 27 biasT (0..1; Peter 2026-12-10: an asymmetric curve, even harmonics), 28 dc x1L, 29 dc x1R, 30 dc y1L, 31 dc y1R
  var DR = new Float64Array(33); // 32: the bias the antialiasing state DR[2], DR[3] was worked out with
  // Bias: the curve is tanh(u + B) - tanh(B), B = bias * BIAS_MAX; a 10 Hz DC blocker takes out what the asymmetry adds.
  var BIAS_MAX = 0.6, dcR = 1 - (TWOPI * 10) / sr;
  DR[8] = 1; DR[9] = 1; DR[13] = 100 / 99; DR[22] = 1; DR[20] = -1;
  var modBuf = null; // this block's CV while a depth is set (E.mod: the CV, or silence when there is none)
  toneCoef(); // the coefficient for tone 1.0, so a tone switched on between grid frames starts from a real filter
  DR0 = DR.slice();
  function clear() { ctl(1, 0); }
  // Drive tone: Bass's one-pole LP law, 500 Hz * 2^(5t), t = toneS (+ the tone mod), in Bass's order of operations.
  function toneCoef() {
    var t = DR[22] + DR[18] * DR[23];
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    var fc = 500 * Math.pow(2, t * 5);
    DR[16] = 1 - Math.exp((-TWOPI * fc) / sr);
  }
  function set(k, snap) {
    var x;
    if (k === 0) { x = E.V[0] ? 1 : 0; E.V[0] = x; if (x && DR[11] === 0) clear(); DR[11] = x; if (snap) DR[10] = x; return true; }
    switch (k) {
      case 1: if (!(E.V[1] = 0, E.V[2] = 24, take(E))) return false; x = E.V[0]; DR[5] = x; if (snap) DR[4] = x; return true;
      case 2: if (!(E.V[1] = -12, E.V[2] = 12, take(E))) return false; x = E.V[0]; DR[7] = x; if (snap) DR[6] = x; return true;
      case 3: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; x = E.V[0]; DR[9] = x; if (snap) DR[8] = x; return true;
      case 4: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; x = E.V[0] >= 0.5 ? 1 : 0; E.V[0] = x; if (x !== DR[12]) { DR[0] = 0; DR[1] = 0; DR[2] = 0; DR[3] = 0; DR[32] = 0; } DR[12] = x; return true;
      case 5: if (!(E.V[1] = 0, E.V[2] = 2, take(E))) return false; x = E.V[0]; DR[13] = x; if (snap) { DR[22] = x > 1 ? 1 : x; toneCoef(); } return true;
      case 6: if (!(E.V[1] = -1, E.V[2] = 1, take(E))) return false; DR[24] = E.V[0]; return true;
      case 7: if (!(E.V[1] = -1, E.V[2] = 1, take(E))) return false; DR[25] = E.V[0]; return true;
      case 8: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; x = E.V[0]; DR[27] = x; if (snap) DR[26] = x; return true;
    }
    return false;
  }
  /** Block start: the depths in use and the CV (E.mod) for this block. */
  var DR0; // the starting state, for OP_RESET (taken above, once DR was set up)
  function ctl(op, j) {
    switch (op) {
      case 12: DR.set(DR0); return 1;
      case 1: DR[0] = 0; DR[1] = 0; DR[2] = 0; DR[3] = 0; DR[32] = 0; DR[14] = 0; DR[15] = 0; DR[28] = 0; DR[29] = 0; DR[30] = 0; DR[31] = 0; return 1; // clear
      case 7: DR[17] = DR[24]; DR[18] = DR[25]; modBuf = E.mod; return 1; // block start: depths and CV in use
      case 8: return DR[24] !== 0 || DR[25] !== 0 ? 1 : 0; // mod on
      case 9: return DR[13] <= 1 || DR[18] !== 0 ? 1 : 0; // grid on (tone in use)
      case 10: // block-rate tone update at sample j (an absolute frame on the 128 grid): Bass's per-block smoothing
        var tT = DR[13] > 1 ? 1 : DR[13]; // off counts as 1.0 for the tone mod
        DR[22] += (tT - DR[22]) * 0.25;
        var c = modBuf !== null ? modBuf[j] : 0;
        if (c !== c || c === Infinity || c === -Infinity) c = 0; // a NaN would stick in the LP state (and everything after)
        DR[23] = c;
        toneCoef();
        return 1;
      case 11: settle(DR, 4); settle(DR, 6); settle(DR, 8); settle(DR, 10); settle(DR, 26); return 1;
      case 5: return 1; // fade-clear idle: no tail here
    }
    return op === 3 ? j : 0; // fade work: nothing to clear, the budget passes on
  }
  /** The biased curve for one channel, antialiased: state u at DR[iu], antiderivative at DR[iF]. */
  /** The biased curve's antiderivative: logcosh(u + B) - tanh(B) u. */
  function fB(u, B, tb) {
    var v = u + B, ab = v < 0 ? -v : v;
    return ab + Math.log(1 + Math.exp(-2 * ab)) - 0.6931471805599453 - tb * u;
  }
  function shapeB(u, B, tb, iu, iF) {
    var F = fB(u, B, tb);
    var d = u - DR[iu];
    var a = d > 1e-5 || d < -1e-5 ? (F - DR[iF]) / d : Math.tanh(0.5 * (u + DR[iu]) + B) - tb;
    DR[iu] = u; DR[iF] = F;
    return a;
  }
  /** A 10 Hz one-pole DC blocker (x1 at DR[ix], y1 at DR[iy]), blended in by w (0..1). */
  function dcBlock(x, ix, iy, w) {
    var y = x - DR[ix] + dcR * DR[iy];
    if (y > -1e-15 && y < 1e-15) y = 0; // no denormals in the state
    DR[ix] = x; DR[iy] = y;
    return w === 1 ? y : x + (y - x) * w;
  }
  function step(i) {
    var xL = IO[0], xR = IO[1];
    var k = E.kFast;
    DR[10] += (DR[11] - DR[10]) * k;
    var b = DR[10];
    if (hold && DR[11] === 0 && b <= 0.001) return;
    var oL, oR;
    DR[4] += (DR[5] - DR[4]) * k;
    DR[6] += (DR[7] - DR[6]) * k;
    DR[8] += (DR[9] - DR[8]) * k;
    if (Math.abs(DR[5] - DR[4]) < 1e-5) DR[4] = DR[5];
    if (Math.abs(DR[7] - DR[6]) < 1e-5) DR[6] = DR[7];
    if (Math.abs(DR[9] - DR[8]) < 1e-6) DR[8] = DR[9];
    if (DR[27] !== DR[26]) { DR[26] += (DR[27] - DR[26]) * k; if (Math.abs(DR[27] - DR[26]) < 1e-6) DR[26] = DR[27]; }
    var B = DR[26] * BIAS_MAX; // 0: the curve as it always was (none of the bias code below runs)
    // the DC blocker runs while there is bias, blended in with it (full from 5% bias), so bias back to 0 fades it out
    // without a step; at 0 its state clears and the original curve below runs
    var dcOn = B !== 0, dcW = B >= BIAS_MAX * 0.05 ? 1 : B / (BIAS_MAX * 0.05);
    if (!dcOn && (DR[28] !== 0 || DR[30] !== 0)) { DR[28] = 0; DR[29] = 0; DR[30] = 0; DR[31] = 0; }
    var trim = DR[6] === 0 ? 1 : Math.pow(10, DR[6] / 20);
    var lpOn = DR[13] <= 1 || DR[18] !== 0; // tone LP in use (a tone below 100, or the tone mod on)
    var m, sL, sR;
    if (DR[12] === 1) {
      // Acid: Bass's drive (ASTRID-Bass 3608858 apps/bass/src/modules/fx/fx-dsp.ts, FxChainDsp.drive), its arithmetic
      // in its order: amount = (k - 1) / 9 with k = 10^(drive_db / 20), plus the amount mod per sample, clamped 0..1;
      // tanh(x k) / tanh(k) * 0.9; the tone LP on the shaped signal; x + (lp - x) * mix. Input is the chain input
      // (drive is first), already float32. test/bass-parity.test.mjs holds it bit-exact.
      if (DR[4] !== DR[20]) { DR[20] = DR[4]; DR[19] = (Math.pow(10, DR[4] / 20) - 1) / 9; var a0 = DR[19]; a0 = a0 < 0 ? 0 : a0 > 1 ? 1 : a0; DR[21] = Math.tanh(1 + a0 * 9); }
      var kk, tk;
      if (DR[17] !== 0) {
        var cv = modBuf[i];
        if (cv !== cv || cv === Infinity || cv === -Infinity) cv = 0; // like the audio input: a bad CV sample is 0
        var amt = DR[19] + DR[17] * cv;
        amt = amt < 0 ? 0 : amt > 1 ? 1 : amt;
        kk = 1 + amt * 9; tk = Math.tanh(kk);
      } else {
        var am = DR[19];
        am = am < 0 ? 0 : am > 1 ? 1 : am;
        kk = 1 + am * 9; tk = DR[21];
      }
      if (dcOn) {
        var tbA = Math.tanh(B);
        sL = dcBlock((Math.tanh(xL * kk + B) - tbA) / tk * 0.9, 28, 30, dcW);
        sR = dcBlock((Math.tanh(xR * kk + B) - tbA) / tk * 0.9, 29, 31, dcW);
      } else {
        sL = (Math.tanh(xL * kk) / tk) * 0.9;
        sR = xR === xL ? sL : (Math.tanh(xR * kk) / tk) * 0.9;
      }
      if (lpOn) {
        var ca = DR[16], lL = DR[14], lR = DR[15];
        lL += (sL - lL) * ca;
        lR += (sR - lR) * ca;
        if (lL > -LP_FLUSH && lL < LP_FLUSH) lL = 0;
        if (lR > -LP_FLUSH && lR < LP_FLUSH) lR = 0;
        DR[14] = lL; DR[15] = lR;
        sL = lL; sR = lR;
      }
      m = DR[8];
      // Bass parity: Bass's stages pass Float32Array buffers, so its drive output is float32. Acid path only.
      oL = Math.fround(trim * (xL + (sL - xL) * m));
      oR = Math.fround(trim * (xR + (sR - xR) * m));
    } else if (DR[4] === 0 && DR[17] === 0) {
      DR[0] = 0; DR[1] = 0; DR[2] = 0; DR[3] = 0; DR[32] = 0;
      oL = xL * trim; oR = xR * trim;
    } else {
      var db = DR[4];
      if (DR[17] !== 0) {
        // Smooth + amount mod: +-24 dB at full depth. Floored at 0.01 dB (not 0) so the antialiasing state keeps
        // running: resetting it on every accent would replay the one-sample dip on enable (a tick per note).
        var cs = modBuf[i];
        if (cs !== cs || cs === Infinity || cs === -Infinity) cs = 0;
        db += DR[17] * cs * 24;
        db = db < 0.01 ? 0.01 : db > 24 ? 24 : db;
      }
      var g = Math.pow(10, db / 20) - 1;
      var comp = 0.25 / Math.tanh(0.25 * g) / g;
      if (dcOn) {
        // Bias: tanh(u + B) - tanh(B), antialiased like the rest (its antiderivative: logcosh(u + B) - tanh(B) u),
        // then the DC blocker; tone and mix as below.
        var tb = Math.tanh(B);
        // The antialiasing divides F(u) - F(u_prev) by u - u_prev, so both must use this sample's bias: while the bias
        // moves (or right after the unbiased curve), the previous sample's F is worked out again with it. Without
        // this the mismatch is divided by tiny input steps near the peaks: loud crackle (Peter, 2026-12-11).
        if (B !== DR[32]) { DR[2] = fB(DR[0], B, tb); DR[3] = fB(DR[1], B, tb); DR[32] = B; }
        var wL = g * comp * shapeB(g * xL, B, tb, 0, 2), wR = g * comp * shapeB(g * xR, B, tb, 1, 3);
        wL = dcBlock(wL, 28, 30, dcW); wR = dcBlock(wR, 29, 31, dcW);
        m = DR[8];
        if (lpOn) {
          var cb = DR[16];
          wL = DR[14] + (wL - DR[14]) * cb; wR = DR[15] + (wR - DR[15]) * cb;
          if (wL > -LP_FLUSH && wL < LP_FLUSH) wL = 0;
          if (wR > -LP_FLUSH && wR < LP_FLUSH) wR = 0;
          DR[14] = wL; DR[15] = wR;
        }
        oL = trim * ((1 - m) * xL + m * wL);
        oR = trim * ((1 - m) * xR + m * wR);
      } else {
      var u = g * xL, ab = u < 0 ? -u : u, f = ab + Math.log(1 + Math.exp(-2 * ab)) - 0.6931471805599453, d = u - DR[0];
      var a = (d > 1e-5 || d < -1e-5) ? (f - DR[2]) / d : Math.tanh(0.5 * (u + DR[0]));
      DR[0] = u; DR[2] = f; DR[32] = 0;
      u = g * xR; ab = u < 0 ? -u : u; f = ab + Math.log(1 + Math.exp(-2 * ab)) - 0.6931471805599453; d = u - DR[1];
      var c = (d > 1e-5 || d < -1e-5) ? (f - DR[3]) / d : Math.tanh(0.5 * (u + DR[1]));
      DR[1] = u; DR[3] = f;
      m = DR[8];
      if (lpOn) {
        var ca2 = DR[16], pL2 = DR[14] + (g * comp * a - DR[14]) * ca2, pR2 = DR[15] + (g * comp * c - DR[15]) * ca2;
        if (pL2 > -LP_FLUSH && pL2 < LP_FLUSH) pL2 = 0;
        if (pR2 > -LP_FLUSH && pR2 < LP_FLUSH) pR2 = 0;
        DR[14] = pL2; DR[15] = pR2;
        oL = trim * ((1 - m) * xL + m * pL2);
        oR = trim * ((1 - m) * xR + m * pR2);
      } else {
        oL = trim * ((1 - m) * xL + m * g * comp * a);
        oR = trim * ((1 - m) * xR + m * g * comp * c);
      }
      }
    }
    if (b >= 0.999) { IO[0] = oL; IO[1] = oR; return; }
    if (b <= 0.001) return;
    var xt = (b - 0.001) * XF, xs = xt * xt * (3 - 2 * xt); // smoothstep: lands on 0 and 1 with zero slope
    var dryG = Math.cos(xs * HALFPI), wetG = Math.sin(xs * HALFPI);
    IO[0] = dryG * xL + wetG * oL;
    IO[1] = dryG * xR + wetG * oR;
  }
  return { type: 0, step: step, set: set, ctl: ctl, retarget: noRetarget,
    reset: function () { ctl(12, 0); } };
}
function noop() { }
function noRetarget(snap) { return snap; }
// OP_RESET (a fresh unit for the slot engine's add): every unit copies its state arrays back to a snapshot taken
// when it was made (typed-array copies: no double is materialised) and clears its buffers, inside ctl(), which
// the per-block work keeps optimised.

// ---------------------------------------------------------------------------------------------------------------
// Delay (ncDelay*: one stereo tap, linear interpolation, equal-power wet/dry) plus Bass's tone, low cut, Send mode,
// send and Free time. k: 0 on, 1 beats (tempo-synced), 2 feedback 0-0.9, 3 mix 0-1, 4 tone (t = dial / 99, > 1 = off),
// 5 low cut Hz (0 = off), 6 mode (0 Insert, 1 Send), 7 send 0-1, 8 accent -> send depth -1..1, 9 free beats (0 = off).
export function unitDelay(E) {
  var sr = E.sr, hold = E.hold, IO = E.IO, maxDelay = E.maxDelay;
  var dn = Math.ceil(maxDelay * sr) + 8;
  var dBufL = new Float32Array(dn), dBufR = new Float32Array(dn);
  // 0 w, 1 dlyS, 2 dlyT, 3 fbS, 4 fbT, 5 wetS, 6 wetT, 7 on, 8 onT, 9 beats, 10 clearPos, 11 sleep (0 awake, 1 clearing, 2 clear),
  // 12 beats_free (0 off), 13 modeS, 14 modeT (0 Insert, 1 Send), 15 sendS, 16 sendT, 17 send mod depth (this block),
  // 18 toneT (> 1 off), 19 toneS, 20 tone coef, 21 lowCutT (Hz, 0 off), 22 lowCutS, 23 low-cut coef, 24 lpL, 25 lpR, 26 hpL, 27 hpR,
  // 28 send depth dial, 29 fade-clear position, 30 retarget scratch,
  // 31 ping-pong (0 off, 1 on), 32 offset (0-1 of a 1/32 note), 33 offset now (samples), 34 its target, 35 width now,
  // 36 width target (0-2, 1 = as the taps are). At 0 / 0 / 1 the delay runs its earlier code, sample for sample.
  var DL = new Float64Array(37);
  var DT = new Float64Array(2); // the delay taps on their way through delayFilters()
  var modBuf = null;
  function init() {
    DL.fill(0);
    DL[1] = 0.75 * sr; DL[2] = 0.75 * sr; DL[3] = 0.35; DL[4] = 0.35; DL[9] = 0.75;
    DL[15] = 1; DL[16] = 1; DL[18] = 100 / 99; DL[19] = 1;
    DL[20] = 1 - Math.exp((-TWOPI * 12800) / sr); // tone coef at toneS = 1 (delayCoefs(), before it is defined)
    DL[35] = 1; DL[36] = 1;
  }
  init();
  // Delay tone / low cut (Bass's FxChainDsp.delay laws and order of operations): LP at 800 Hz * 2^(4t), HP at the cut in Hz.
  function delayCoefs() {
    DL[20] = 1 - Math.exp((-TWOPI * (800 * Math.pow(2, DL[19] * 4))) / sr);
    DL[23] = 1 - Math.exp((-TWOPI * DL[22]) / sr);
  }
  function filtersOn() { return DL[18] <= 1 || DL[21] > 0 || DL[22] !== 0 || DL[26] !== 0 || DL[27] !== 0; }
  function clear() { ctl(1, 0); }
  /** Delay target in samples from beats and tempo (hacks.ts: +delayS(beats, tempo).toFixed(4)). snap -1: compute
   * only (into DL[30]), which the engines call every block to keep this hot. */
  function retarget(snap) {
    // Free time skips ASTRID's 0.1 ms rounding: Bass's d = division * 60 / bpm * sr, in that order.
    var bpm = E.T[0], free = DL[12] > 0, s = (free ? DL[12] : DL[9]) * 60 / (bpm > 0 ? bpm : 120);
    if (s > maxDelay) s = maxDelay;
    if (!free) s = Math.round(s * 1e4) / 1e4;
    if (!(s > 0)) s = 0;
    if (s > maxDelay) s = maxDelay;
    var smp = s * sr;
    if (smp < 1) smp = 1;
    if (smp > dn - 4) smp = dn - 4;
    if (snap === -1) { DL[30] = smp; return; }
    DL[2] = smp;
    if (snap) DL[1] = smp;
    offsetTarget(snap);
  }
  /** The right side's extra time in samples (a share of a 1/32 note at the tempo), kept inside the line. */
  function offsetTarget(snap) {
    var bpm = E.T[0];
    var o = DL[32] > 0 ? DL[32] * 0.125 * 60 / (bpm > 0 ? bpm : 120) * sr : 0;
    if (o > dn - 8 - DL[2]) o = dn - 8 - DL[2];
    if (!(o > 0)) o = 0;
    DL[34] = o;
    if (snap) DL[33] = o;
  }
  function set(k, snap) {
    var x;
    if (k === 0) { x = E.V[0] ? 1 : 0; E.V[0] = x; if (x) { if (DL[11] === 1) clear(); DL[11] = 0; } DL[8] = x; if (snap) DL[7] = x; return true; }
    switch (k) {
      case 1: if (!(E.V[1] = 0.0625, E.V[2] = 8, take(E))) return false; DL[9] = E.V[0]; retarget(snap); return true;
      case 2: if (!(E.V[1] = 0, E.V[2] = 0.9, take(E))) return false; x = E.V[0]; DL[4] = x; if (snap) DL[3] = x; return true;
      case 3: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; x = E.V[0]; DL[6] = x; if (snap) DL[5] = x; return true;
      case 4: if (!(E.V[1] = 0, E.V[2] = 2, take(E))) return false; x = E.V[0]; DL[18] = x; if (snap) { DL[19] = x > 1 ? 1 : x; delayCoefs(); } return true;
      case 5: if (!(E.V[1] = 0, E.V[2] = 1000, take(E))) return false; x = E.V[0]; DL[21] = x; if (snap) { DL[22] = x; delayCoefs(); } return true;
      case 6: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; x = E.V[0] >= 0.5 ? 1 : 0; E.V[0] = x; DL[14] = x; if (snap) DL[13] = x; return true;
      case 7: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; x = E.V[0]; DL[16] = x; if (snap) DL[15] = x; return true;
      case 8: if (!(E.V[1] = -1, E.V[2] = 1, take(E))) return false; DL[28] = E.V[0]; return true;
      // beats_free: 0 = off (the select's beats play); otherwise 0.125-2 beats, through the same retarget and glide.
      case 9: if (!(E.V[1] = 0, E.V[2] = 2, take(E))) return false; x = E.V[0]; DL[12] = x > 0 ? (x < 0.125 ? 0.125 : x) : 0; retarget(snap); return true;
      case 10: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; x = E.V[0] >= 0.5 ? 1 : 0; E.V[0] = x; DL[31] = x; return true;
      case 11: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; DL[32] = E.V[0]; offsetTarget(snap); return true;
      // width: the change from as-is (-1 ... +1; 0 = the taps as they are, an older program's value).
      case 12: if (!(E.V[1] = -1, E.V[2] = 1, take(E))) return false; x = 1 + E.V[0]; DL[36] = x; if (snap) DL[35] = x; return true;
    }
    return false;
  }
  var DL0 = DL.slice(); // the starting state, for OP_RESET
  function ctl(op, a) {
    var p, end;
    switch (op) {
      case 12: DL.set(DL0); dBufL.fill(0); dBufR.fill(0); return 1;
      case 1: dBufL.fill(0); dBufR.fill(0); DL[0] = 0; DL[10] = 0; DL[24] = 0; DL[25] = 0; DL[26] = 0; DL[27] = 0; return 1; // clear
      case 2: DL[29] = 0; return 1; // fade-clear begins
      case 3: // fade-clear: zero up to `a` samples of the line, return what is left of the budget
        p = DL[29] | 0;
        if (p < dn && a > 0) {
          end = p + a;
          if (end > dn) end = dn;
          dBufL.fill(0, p, end); dBufR.fill(0, p, end);
          a -= end - p;
          DL[29] = end;
        }
        return a;
      case 4: DL[0] = 0; DL[24] = 0; DL[25] = 0; DL[26] = 0; DL[27] = 0; return 1; // fade-clear done
      case 5: return DL[29] >= dn ? 1 : 0;
      case 6: // 'hold' bypass clears the tail a piece per block while the effect sleeps, so no block pays for a big fill
        if (DL[11] !== 1) return 0;
        p = DL[10] | 0; end = p + CLEAR_CHUNK;
        if (end >= dn) { ctl(1, 0); DL[11] = 2; } else { dBufL.fill(0, p, end); dBufR.fill(0, p, end); DL[10] = end; }
        return 1;
      case 7: DL[17] = DL[28]; modBuf = E.mod; return 1;
      case 8: return DL[28] !== 0 ? 1 : 0;
      case 9: return filtersOn() ? 1 : 0;
      case 10: // block-rate filter update on the 128 grid: Bass's per-block smoothing (x 0.25), so a still dial is exact
        var tT = DL[18] > 1 ? 1 : DL[18];
        DL[19] += (tT - DL[19]) * 0.25;
        DL[22] += (DL[21] - DL[22]) * 0.25;
        if (DL[21] === 0 && DL[22] < 0.01) DL[22] = 0;
        delayCoefs();
        return 1;
      case 11: settle(DL, 1); settle(DL, 3); settle(DL, 5); settle(DL, 7); settle(DL, 13); settle(DL, 15); settle(DL, 33); settle(DL, 35); return 1;
    }
    return 0;
  }
  function step(i) {
    var xL = IO[0], xR = IO[1];
    var kf = E.kFast, ks = E.kSlow;
    DL[7] += (DL[8] - DL[7]) * kf;
    var b = DL[7];
    if (hold && DL[8] === 0 && b <= 0.001) { if (DL[11] === 0) { DL[11] = 1; DL[10] = 0; } return; }
    DL[1] += (DL[2] - DL[1]) * ks;
    DL[3] += (DL[4] - DL[3]) * kf;
    DL[5] += (DL[6] - DL[5]) * kf;
    var tg = E.FC[1]; // 1 except during clear({fadeMs}); x * 1 is exact, so this changes no sample otherwise
    var fb = DL[3];
    var w = DL[0];
    var dL, dR, oL, oR;
    var ms = DL[13];
    // Mode and send glide (20 ms) and land exactly, so a settled Send / send 100 runs the exact paths below.
    if (ms !== DL[14]) { ms += (DL[14] - ms) * kf; if (ms - DL[14] < 1e-6 && ms - DL[14] > -1e-6) ms = DL[14]; DL[13] = ms; }
    if (DL[15] !== DL[16]) { var sd = DL[16] - DL[15]; DL[15] = sd < 1e-9 && sd > -1e-9 ? DL[16] : DL[15] + sd * kf; }
    var amt = DL[15];
    if (DL[17] !== 0 && modBuf !== null) {
      var cv = modBuf[i];
      if (cv !== cv || cv === Infinity || cv === -Infinity) cv = 0; // a bad CV sample is 0 (PR B review, P2-b)
      amt += DL[17] * cv; amt = amt < 0 ? 0 : amt > 1 ? 1 : amt;
    }
    var filt = filtersOn();
    // Left-right (2026-11-30): offset glides with the time, width with the levels; ping-pong switches.
    var off = DL[33];
    if (off !== DL[34]) { off += (DL[34] - off) * ks; if (off - DL[34] < 1e-6 && off - DL[34] > -1e-6) off = DL[34]; DL[33] = off; }
    var wd = DL[35];
    if (wd !== DL[36]) { wd += (DL[36] - wd) * kf; if (wd - DL[36] < 1e-9 && wd - DL[36] > -1e-9) wd = DL[36]; DL[35] = wd; }
    var pp = DL[31];
    var eL, eR, md;
    if (ms === 1) {
      // Send (Bass's FxChainDsp.delay, operation for operation, so Bass states render bit-exact): fractional read at
      // wp - d, tone LP and low-cut HP on the tap inside the loop, line = x * send + wet * fb, out = x + mix * wet.
      var d = DL[1];
      if (d < 1) d = 1; else if (d > dn - 2) d = dn - 2;
      var rp = w - d;
      if (rp < 0) rp += dn;
      var j0 = rp | 0, fr = rp - j0, j1 = j0 + 1 >= dn ? 0 : j0 + 1;
      dL = (dBufL[j0] + (dBufL[j1] - dBufL[j0]) * fr) * tg;
      if (off === 0) dR = (dBufR[j0] + (dBufR[j1] - dBufR[j0]) * fr) * tg;
      else {
        rp = w - d - off;
        while (rp < 0) rp += dn;
        j0 = rp | 0; fr = rp - j0; j1 = j0 + 1 >= dn ? 0 : j0 + 1;
        dR = (dBufR[j0] + (dBufR[j1] - dBufR[j0]) * fr) * tg;
      }
      if (filt) { DT[0] = dL; DT[1] = dR; delayFilters(); dL = DT[0]; dR = DT[1]; } // through DT: no double crosses a call
      // The line is float32 (as Bass's); no 1e-15 flush here, the float32 store ends a tail at its own floor.
      if (pp === 0) {
        dBufL[w] = xL * tg * amt + dL * fb;
        dBufR[w] = xR * tg * amt + dR * fb;
      } else {
        // Ping-pong: the input (both sides) into the left line; each line feeds the other.
        dBufL[w] = (xL + xR) * 0.5 * tg * amt + dR * fb;
        dBufR[w] = dL * fb;
      }
      eL = dL; eR = dR;
      if (wd !== 1) { md = (dL + dR) * 0.5; eL = md + (dL - md) * wd; eR = md + (dR - md) * wd; }
      var m = DL[5];
      oL = Math.fround(xL + eL * m); oR = Math.fround(xR + eR * m); // Bass's output buffer is float32
    } else {
      // Insert (ASTRID): equal-power wet/dry. With tone/low cut off, send 100 and no send mod this is the 0.1.0 code.
      var ago = DL[1];
      var i0 = Math.floor(ago);
      var f = ago - i0;
      if (i0 < 1) { i0 = 1; f = 0; }
      var max = dn - 3;
      if (i0 > max) { i0 = max; f = 0; }
      var aL = (w - i0) % dn;
      if (aL < 0) aL += dn;
      var bL = aL === 0 ? dn - 1 : aL - 1;
      dL = (dBufL[aL] * (1 - f) + dBufL[bL] * f) * tg;
      if (off === 0) dR = (dBufR[aL] * (1 - f) + dBufR[bL] * f) * tg;
      else {
        var agoR = ago + off;
        var r0 = Math.floor(agoR), fR = agoR - r0;
        if (r0 > max) { r0 = max; fR = 0; }
        var aR = (w - r0) % dn;
        if (aR < 0) aR += dn;
        var bR = aR === 0 ? dn - 1 : aR - 1;
        dR = (dBufR[aR] * (1 - fR) + dBufR[bR] * fR) * tg;
      }
      if (filt) { DT[0] = dL; DT[1] = dR; delayFilters(); dL = DT[0]; dR = DT[1]; } // through DT: no double crosses a call
      var wl, wr;
      if (pp !== 0) { wl = (xL + xR) * 0.5 * tg * amt + fb * dR; wr = fb * dL; } // ping-pong: in on the left, crossed
      else if (amt === 1) { wl = xL * tg + fb * dL; wr = xR * tg + fb * dR; } else { wl = xL * tg * amt + fb * dL; wr = xR * tg * amt + fb * dR; }
      dBufL[w] = (wl > -1e-15 && wl < 1e-15) ? 0 : wl;
      dBufR[w] = (wr > -1e-15 && wr < 1e-15) ? 0 : wr;
      eL = dL; eR = dR;
      if (wd !== 1) { md = (dL + dR) * 0.5; eL = md + (dL - md) * wd; eR = md + (dR - md) * wd; }
      var wet = DL[5];
      var dg = Math.cos(wet * HALFPI), wg = Math.sin(wet * HALFPI);
      oL = dg * xL + wg * eL; oR = dg * xR + wg * eR;
      if (ms !== 0) { // switching mode: a 20 ms crossfade to (or from) Send's x + mix * wet
        oL += ms * (xL + eL * wet - oL); oR += ms * (xR + eR * wet - oR);
      }
    }
    w++;
    DL[0] = w >= dn ? 0 : w;
    if (b >= 0.999) { IO[0] = oL; IO[1] = oR; return; }
    if (b <= 0.001) return;
    var xt = (b - 0.001) * XF, xs = xt * xt * (3 - 2 * xt); // smoothstep: lands on 0 and 1 with zero slope
    var dryG = Math.cos(xs * HALFPI), wetG = Math.sin(xs * HALFPI);
    IO[0] = dryG * xL + wetG * oL;
    IO[1] = dryG * xR + wetG * oR;
  }
  // Tone LP then low-cut HP on the taps in DT (Bass: lp += (tap - lp) * toneA; hp += (lp - hp) * cutA; wet = lp - hp).
  // Off/off skips this. Tone off passes the tap; low cut off lets the HP state fade out (no step), then stops.
  function delayFilters() {
    for (var c = 0; c < 2; c++) {
      var x = DT[c], lp = x;
      if (DL[18] <= 1) { lp = DL[24 + c] + (x - DL[24 + c]) * DL[20]; if (lp > -LP_FLUSH && lp < LP_FLUSH) lp = 0; }
      DL[24 + c] = lp;
      var hp = DL[26 + c];
      if (DL[22] !== 0) hp += (lp - hp) * DL[23];
      if (DL[21] === 0) hp -= hp * E.kFast;
      if (hp > -LP_FLUSH && hp < LP_FLUSH) hp = 0;
      DL[26 + c] = hp;
      DT[c] = lp - hp;
    }
  }
  return { type: 1, step: step, set: set, ctl: ctl, retarget: retarget, reset: function () { ctl(12, 0); } };
}

// ---------------------------------------------------------------------------------------------------------------
// Plate (ncPlate*: Dattorro, JAES 1997, "Effect Design Part 1"). k: 0 on, 1 predelay s (0-0.2), 2 size, 3 decay,
// 4 damping, 5 mix (0-1). The helpers take their numbers through S, not as arguments or return values: the plate is
// too big for V8 to paste them in place, and a double crossing a call boundary is boxed (allocated).
export function unitPlate(E) {
  var sr = E.sr, hold = E.hold, IO = E.IO;
  var PB = [], PN = new Int32Array(N_LINES), PW = new Int32Array(N_LINES);
  var kMax = (sr / FS) * 1.5;
  for (var li = 0; li < N_LINES; li++) {
    var n;
    if (li === L_PRE) n = Math.ceil(0.2 * sr) + 8;
    else { n = Math.ceil(PLATE_PAPER[li] * kMax + 8 * (sr / FS) + 16); if (n < 16) n = 16; }
    PN[li] = n;
    PB.push(new Float32Array(n));
  }
  // 0 preS, 1 preT, 2 sizeS, 3 sizeT, 4 decayS, 5 decayT, 6 dampS, 7 dampT, 8 mixS, 9 mixT, 10 on, 11 onT,
  // 12 bw, 13 damp0, 14 damp1, 15 leftEnd, 16 rightEnd, 17 phase, 18 clear line, 19 clear pos, 20 sleep (as the delay's),
  // 21 fade-clear line, 22 fade-clear position
  var PL = new Float64Array(23);
  function init() { PL.fill(0); PL[2] = 0.5; PL[3] = 0.5; PL[4] = 0.5; PL[5] = 0.5; }
  init();
  // S: 0 read position (samples ago), 1 result, 2 x, 3 g, 4 scale, 5 g2, 6 modulated length.
  var S = new Float64Array(7);
  function readFrac(li) {
    var ago = S[0];
    if (ago < 1) ago = 1;
    var n = PN[li];
    var max = n - 2;
    if (ago > max) ago = max;
    var i0 = Math.floor(ago);
    var f = ago - i0;
    var a = (PW[li] - i0) % n;
    if (a < 0) a += n;
    var b = a === 0 ? n - 1 : a - 1;
    var buf = PB[li];
    S[1] = buf[a] * (1 - f) + buf[b] * f;
  }
  function write(li) {
    PB[li][PW[li]] = S[2];
    var w = PW[li] + 1;
    PW[li] = w >= PN[li] ? 0 : w;
  }
  /** x in S[2], g in S[3], length in S[0]; result in S[1]. */
  function lattice(li) {
    var x = S[2], g = S[3];
    readFrac(li);
    var d = S[1];
    var v = x - g * d;
    if (v > -1e-15 && v < 1e-15) v = 0;
    var y = g * v + d;
    if (y > -1e-15 && y < 1e-15) y = 0;
    S[2] = v;
    write(li);
    S[1] = y;
  }
  /** x in S[2], modulated length in S[6], scale in S[4], g2 in S[5]; result in S[1]. */
  function tank(side) {
    var scale = S[4];
    S[0] = S[6]; S[3] = -0.7;
    lattice(L_AP1 + side);
    var x = S[1];
    S[0] = PLATE_PAPER[L_D1 + side] * scale;
    readFrac(L_D1 + side);
    var d = S[1];
    S[2] = x;
    write(L_D1 + side);
    var dmp = PL[6];
    var y = (1 - dmp) * d + dmp * PL[13 + side];
    if (y > -1e-15 && y < 1e-15) y = 0;
    PL[13 + side] = y;
    S[2] = y; S[3] = S[5]; S[0] = PLATE_PAPER[L_AP2 + side] * scale;
    lattice(L_AP2 + side);
    x = S[1];
    S[0] = PLATE_PAPER[L_D2 + side] * scale;
    readFrac(L_D2 + side);
    d = S[1];
    S[2] = x;
    write(L_D2 + side);
    S[1] = d;
  }
  function clearState() {
    for (var i = 0; i < N_LINES; i++) PW[i] = 0;
    PL[12] = 0; PL[13] = 0; PL[14] = 0; PL[15] = 0; PL[16] = 0; PL[17] = 0; PL[18] = 0; PL[19] = 0;
  }
  function clear() { ctl(1, 0); }
  function set(k, snap) {
    var x;
    if (k === 0) { x = E.V[0] ? 1 : 0; E.V[0] = x; if (x) { if (PL[20] === 1) clear(); PL[20] = 0; } PL[11] = x; if (snap) PL[10] = x; return true; }
    if (k < 1 || k > 5) return false;
    if (k === 1 ? !(E.V[1] = 0, E.V[2] = 0.2, take(E)) : !(E.V[1] = 0, E.V[2] = 1, take(E))) return false;
    x = E.V[0];
    PL[2 * k - 1] = x; if (snap) PL[2 * k - 2] = x;
    return true;
  }
  var PL0 = PL.slice(); // the starting state, for OP_RESET
  function ctl(op, a) {
    var li, pos, n, end, left;
    switch (op) {
      case 12: PL.set(PL0); for (li = 0; li < N_LINES; li++) PB[li].fill(0); clearState(); return 1;
      case 1: for (li = 0; li < N_LINES; li++) PB[li].fill(0); clearState(); return 1; // clear
      case 2: PL[21] = 0; PL[22] = 0; return 1; // fade-clear begins
      case 3: // fade-clear: zero up to `a` samples, line by line; return what is left of the budget
        while (a > 0 && PL[21] < N_LINES) {
          li = PL[21] | 0; pos = PL[22] | 0; n = PN[li];
          end = pos + a;
          if (end > n) end = n;
          PB[li].fill(0, pos, end);
          a -= end - pos;
          if (end >= n) { PL[21] = li + 1; PL[22] = 0; } else PL[22] = end;
        }
        return a;
      case 4: clearState(); return 1; // fade-clear done
      case 5: return PL[21] >= N_LINES ? 1 : 0;
      case 6: // 'hold' bypass clears the tail a piece per block while the effect sleeps
        left = CLEAR_CHUNK;
        while (PL[20] === 1 && left > 0) {
          li = PL[18] | 0; pos = PL[19] | 0; n = PN[li];
          end = pos + left;
          if (end > n) end = n;
          PB[li].fill(0, pos, end);
          left -= end - pos;
          if (end >= n) {
            PW[li] = 0;
            if (li + 1 >= N_LINES) { ctl(1, 0); PL[20] = 2; break; }
            PL[18] = li + 1; PL[19] = 0;
          } else PL[19] = end;
        }
        return 1;
      case 11: settle(PL, 0); settle(PL, 2); settle(PL, 4); settle(PL, 6); settle(PL, 8); settle(PL, 10); return 1;
    }
    return op === 3 ? a : 0;
  }
  function step() {
    var xL = IO[0], xR = IO[1];
    var kf = E.kFast, ks = E.kSlow;
    PL[10] += (PL[11] - PL[10]) * kf;
    var b = PL[10];
    if (hold && PL[11] === 0 && b <= 0.001) { if (PL[20] === 0) { PL[20] = 1; PL[18] = 0; PL[19] = 0; } return; }
    PL[0] += (PL[1] - PL[0]) * kf;
    PL[2] += (PL[3] - PL[2]) * ks;
    PL[4] += (PL[5] - PL[4]) * kf;
    PL[6] += (PL[7] - PL[6]) * kf;
    PL[8] += (PL[9] - PL[8]) * kf;
    var tg = E.FC[1];
    var mono = 0.5 * (xL + xR) * tg;
    var preSamps = PL[0] * sr;
    var preOut;
    if (preSamps < 1) {
      var pn = PN[L_PRE], pi = (PW[L_PRE] - 1) % pn;
      if (pi < 0) pi += pn;
      preOut = mono * (1 - preSamps) + PB[L_PRE][pi] * preSamps;
    } else { S[0] = preSamps; readFrac(L_PRE); preOut = S[1]; }
    S[2] = mono;
    write(L_PRE);
    var bw = BW * preOut + (1 - BW) * PL[12];
    if (bw > -1e-15 && bw < 1e-15) bw = 0;
    PL[12] = bw;
    var scale = (0.5 + PL[2]) * (sr / FS);
    S[2] = bw;
    for (var i = 0; i < 4; i++) { S[3] = PLATE_IG[i]; S[0] = PLATE_PAPER[L_IN + i] * scale; lattice(L_IN + i); S[2] = S[1]; }
    var x = S[2];
    var decay = PL[4];
    if (decay < 0) decay = 0;
    if (decay > 1) decay = 1;
    var fb = decay > 0.97 ? 0.97 : decay;
    var g2 = decay + 0.15;
    if (g2 < 0.25) g2 = 0.25;
    if (g2 > 0.5) g2 = 0.5;
    var exc = 8 * (sr / FS);
    var phase = PL[17];
    var modL = PLATE_PAPER[L_AP1] * scale + exc * Math.sin(phase);
    var modR = PLATE_PAPER[L_AP1 + 1] * scale + exc * Math.cos(phase);
    if (modL < 1) modL = 1;
    if (modR < 1) modR = 1;
    S[4] = scale; S[5] = g2;
    var leftIn = x + fb * PL[16];
    if (leftIn > -1e-15 && leftIn < 1e-15) leftIn = 0;
    S[2] = leftIn; S[6] = modL;
    tank(0);
    var leftEnd = S[1];
    var rightIn = x + fb * leftEnd;
    if (rightIn > -1e-15 && rightIn < 1e-15) rightIn = 0;
    S[2] = rightIn; S[6] = modR;
    tank(1);
    var rightEnd = S[1];
    PL[15] = leftEnd;
    PL[16] = rightEnd;
    phase += TWOPI / sr;
    if (phase >= TWOPI) phase -= TWOPI;
    PL[17] = phase;
    // Same taps, same order of additions as ncPlateStep.
    var acc;
    S[0] = 266 * scale; readFrac(L_D1 + 1); acc = S[1];
    S[0] = 2974 * scale; readFrac(L_D1 + 1); acc = acc + S[1];
    S[0] = 1913 * scale; readFrac(L_AP2 + 1); acc = acc - S[1];
    S[0] = 1996 * scale; readFrac(L_D2 + 1); acc = acc + S[1];
    S[0] = 1990 * scale; readFrac(L_D1); acc = acc - S[1];
    S[0] = 187 * scale; readFrac(L_AP2); acc = acc - S[1];
    S[0] = 1066 * scale; readFrac(L_D2); acc = acc - S[1];
    var yl = 0.6 * acc;
    S[0] = 353 * scale; readFrac(L_D1); acc = S[1];
    S[0] = 3627 * scale; readFrac(L_D1); acc = acc + S[1];
    S[0] = 1228 * scale; readFrac(L_AP2); acc = acc - S[1];
    S[0] = 2673 * scale; readFrac(L_D2); acc = acc + S[1];
    S[0] = 2111 * scale; readFrac(L_D1 + 1); acc = acc - S[1];
    S[0] = 335 * scale; readFrac(L_AP2 + 1); acc = acc - S[1];
    S[0] = 121 * scale; readFrac(L_D2 + 1); acc = acc - S[1];
    var yr = 0.6 * acc * tg;
    yl *= tg;
    var m = PL[8];
    var dg = Math.cos(m * HALFPI), wg = Math.sin(m * HALFPI);
    var oL = dg * xL + wg * yl, oR = dg * xR + wg * yr;
    if (b >= 0.999) { IO[0] = oL; IO[1] = oR; return; }
    if (b <= 0.001) return;
    var xt = (b - 0.001) * XF, xs = xt * xt * (3 - 2 * xt); // smoothstep: lands on 0 and 1 with zero slope
    var dryG = Math.cos(xs * HALFPI), wetG = Math.sin(xs * HALFPI);
    IO[0] = dryG * xL + wetG * oL;
    IO[1] = dryG * xR + wetG * oR;
  }
  return { type: 2, step: step, set: set, ctl: ctl, retarget: noRetarget, reset: function () { ctl(12, 0); } };
}

// ---------------------------------------------------------------------------------------------------------------
// The rest of ASTRID's hacks. Each keeps ASTRID's state in one Float64Array (A) and ASTRID's step in its order; the
// on/off crossfade is nc-fx's (smoothstep, as the three above), and 'hold' bypass skips the work once fully off
// (switching back on then starts from cleared state, as the delay and plate do). Smoothers ASTRID never snaps
// (lowpass open, modulation rate/depth/feedback, every on/off) snap onto their target within SNAP_EPS once per
// block, so silence can't decay into subnormals; settle() in each unit lists them.

// The on flag (k 0) of the units below, written in each set(): A[0] on smoother, A[1] target, A[2] slept in 'hold'
// (switching on after a 'hold' sleep starts from cleared state). Written in place, not as a shared helper: a helper
// that only runs on events runs unoptimised, and unoptimised code allocates.

// RBJ biquads (Bristow-Johnson, "Audio EQ Cookbook"): F holds b0 b1 b2 a1 a2 z1L z2L z1R z2R at offset o.
// ncBiquadSet kind 0 low shelf, 1 peak, 2 high shelf; P holds 0 hz, 1 dB, 2 q, 3 sample rate (no double crosses a call).
function biquadSet(F, o, kind, P) {
  var hz = P[0], db = P[1], q = P[2], sr = P[3];
  var A = Math.pow(10, db / 40);
  var w0 = 6.283185307179586 * hz / sr;
  var c = Math.cos(w0), s = Math.sin(w0);
  var b0, b1, b2, a0, a1, a2, alpha;
  if (kind === 0) {
    alpha = s / 2 * Math.SQRT2;
    var sq = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) - (A - 1) * c + sq);
    b1 = 2 * A * ((A - 1) - (A + 1) * c);
    b2 = A * ((A + 1) - (A - 1) * c - sq);
    a0 = (A + 1) + (A - 1) * c + sq;
    a1 = -2 * ((A - 1) + (A + 1) * c);
    a2 = (A + 1) + (A - 1) * c - sq;
  } else if (kind === 2) {
    alpha = s / 2 * Math.SQRT2;
    var sq2 = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) + (A - 1) * c + sq2);
    b1 = -2 * A * ((A - 1) + (A + 1) * c);
    b2 = A * ((A + 1) + (A - 1) * c - sq2);
    a0 = (A + 1) - (A - 1) * c + sq2;
    a1 = 2 * ((A - 1) - (A + 1) * c);
    a2 = (A + 1) - (A - 1) * c - sq2;
  } else {
    alpha = s / (2 * q);
    b0 = 1 + alpha * A;
    b1 = -2 * c;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * c;
    a2 = 1 - alpha / A;
  }
  F[o] = b0 / a0; F[o + 1] = b1 / a0; F[o + 2] = b2 / a0; F[o + 3] = a1 / a0; F[o + 4] = a2 / a0;
}
/** ncPassSet: hp (kind 0) or bp (kind 1) coefficients into F at o; P holds 0 hz, 2 q, 3 sample rate. */
function passSet(F, o, kind, P) {
  var hz = P[0], q = P[2], sr = P[3];
  var w0 = 6.283185307179586 * hz / sr;
  var c = Math.cos(w0), s = Math.sin(w0);
  var alpha = s / (2 * q), a0 = 1 + alpha;
  if (kind === 0) {
    F[o] = (1 + c) * 0.5 / a0; F[o + 1] = -(1 + c) / a0; F[o + 2] = (1 + c) * 0.5 / a0;
  } else {
    F[o] = alpha / a0; F[o + 1] = 0; F[o + 2] = -alpha / a0;
  }
  F[o + 3] = -2 * c / a0; F[o + 4] = (1 - alpha) / a0;
}
/** ncBiquadStep on IO in place (with ncFlush on the state). */
function biquadStep(F, o, IO) {
  var xL = IO[0], xR = IO[1];
  var yL = F[o] * xL + F[o + 5];
  var z = F[o + 1] * xL - F[o + 3] * yL + F[o + 6];
  F[o + 5] = (z > -1e-15 && z < 1e-15) ? 0 : z;
  z = F[o + 2] * xL - F[o + 4] * yL;
  F[o + 6] = (z > -1e-15 && z < 1e-15) ? 0 : z;
  var yR = F[o] * xR + F[o + 7];
  z = F[o + 1] * xR - F[o + 3] * yR + F[o + 8];
  F[o + 7] = (z > -1e-15 && z < 1e-15) ? 0 : z;
  z = F[o + 2] * xR - F[o + 4] * yR;
  F[o + 8] = (z > -1e-15 && z < 1e-15) ? 0 : z;
  IO[0] = yL; IO[1] = yR;
}
function biquadClear(F, o) { F[o + 5] = 0; F[o + 6] = 0; F[o + 7] = 0; F[o + 8] = 0; }
function biquadInit(F, o) { F[o] = 1; F[o + 1] = 0; F[o + 2] = 0; F[o + 3] = 0; F[o + 4] = 0; biquadClear(F, o); }

/** The end of every step below: equal-power on/off crossfade from the dry input (in D) to the wet in IO, by A[0]. */
function finish(IO, D, A) {
  var b = A[0];
  if (b >= 0.999) return;
  if (b <= 0.001) { IO[0] = D[0]; IO[1] = D[1]; return; }
  var xt = (b - 0.001) * XF, xs = xt * xt * (3 - 2 * xt); // smoothstep: lands on 0 and 1 with zero slope
  var dryG = Math.cos(xs * HALFPI), wetG = Math.sin(xs * HALFPI);
  IO[0] = dryG * D[0] + wetG * IO[0];
  IO[1] = dryG * D[1] + wetG * IO[1];
}
// Every unit below keeps its dry input in D (Float64Array(2)) and its on/off smoother in A[0] (target A[1]);
// begin() advances that smoother and says whether to skip the work ('hold', fully off).
function begin(E, A, D) {
  D[0] = E.IO[0]; D[1] = E.IO[1];
  A[0] += (A[1] - A[0]) * E.kFast;
  if (E.hold && A[1] === 0 && A[0] <= 0.001) { A[2] = 1; return false; }
  return true;
}
/** A unit with no tail to fade-clear and no grid or mod work: ctl() runs clear() and settle(); fade work passes on. */
function unitBase(type, step, set, clear, arrays, settleAll) {
  var saved = arrays.map(function (x) { return x.slice(); });
  function ctl(op, a) {
    if (op === 11) { settleAll(); return 1; }
    if (op === 12) { for (var i = 0; i < arrays.length; i++) arrays[i].set(saved[i]); clear(); return 1; }
    if (op === 1) { clear(); return 1; }
    return op === 3 ? a : op === 5 ? 1 : 0;
  }
  return { type: type, step: step, set: set, ctl: ctl, retarget: noRetarget, reset: function () { ctl(12, 0); } };
}

// EQ (ncEq*): a low shelf (150 Hz), a bell, a high shelf (6 kHz) as ASTRID's widgets (low_hz 150, high_hz 6000,
// mid_q, +-18 dB); since 2026-11-28 also a Low-mid and a High-mid bell, and both shelves move (Peter: five bands). All
// bands at 0 dB is the dry signal, passed through untouched. A Low-mid or High-mid at exactly 0 dB is skipped (its
// filter never runs), and the shelves sit on their exact Hz once settled, so an EQ that never touches the new dials
// renders ASTRID's samples bit for bit. Coefficients follow moving dials every 16 samples, then once more when they
// settle. k: 1 low dB, 2 mid dB, 3 mid Hz, 4 high dB, 5 mid Q, 6 low Hz, 7 high Hz, 8 low-mid dB, 9 low-mid Hz,
// 10 low-mid Q, 11 high-mid dB, 12 high-mid Hz, 13 high-mid Q.
export function unitEq(E) {
  var sr = E.sr, IO = E.IO, D = new Float64Array(2);
  // 0 on, 1 onT, 2 slept, 3 lowS, 4 lowT, 5 midS, 6 midT, 7 hiS, 8 hiT, 9 logHzS, 10 logHzT, 11 lowHz, 12 highHz,
  // 13 midQ, 14 range, 15 flat, 16 dirty, 17 tick,
  // 18 lmS, 19 lmT, 20 lmLogS, 21 lmLogT, 22 lmQ, 23 hmS, 24 hmT, 25 hmLogS, 26 hmLogT, 27 hmQ,
  // 28 lowLogS, 29 lowLogT, 30 lowHzT (exact), 31 hiLogS, 32 hiLogT, 33 highHzT (exact), 34 lmOn, 35 hmOn
  var A = new Float64Array(36), F = new Float64Array(45), P = new Float64Array(4);
  P[3] = sr;
  function init() {
    A.fill(0);
    A[9] = 6.907755278982137; A[10] = 6.907755278982137; A[11] = 150; A[12] = 6000; A[13] = 0.9; A[14] = 18; A[15] = 1; A[16] = 1;
    A[20] = A[21] = Math.log(400); A[22] = 0.9; A[25] = A[26] = Math.log(3500); A[27] = 0.9;
    A[28] = A[29] = Math.log(150); A[30] = 150; A[31] = A[32] = Math.log(6000); A[33] = 6000;
    biquadInit(F, 0); biquadInit(F, 9); biquadInit(F, 18); biquadInit(F, 27); biquadInit(F, 36);
  }
  init();
  function clear() { biquadClear(F, 0); biquadClear(F, 9); biquadClear(F, 18); biquadClear(F, 27); biquadClear(F, 36); }
  function set(k, snap) {
    var x0;
    if (k === 0) { x0 = E.V[0] ? 1 : 0; E.V[0] = x0; if (x0 && A[2] === 1) { clear(); A[2] = 0; } A[1] = x0; if (snap) A[0] = x0; return true; }
    var x;
    if (k === 1 || k === 2 || k === 4 || k === 8 || k === 11) {
      if (!(E.V[1] = -18, E.V[2] = 18, take(E))) return false; // A[14]: ASTRID's widgets always carry low_hz/high_hz/mid_q, so +-18 dB
      x = E.V[0]; var s = k === 1 ? 3 : k === 2 ? 5 : k === 4 ? 7 : k === 8 ? 18 : 23;
      A[s + 1] = x; if (snap) A[s] = x;
    } else if (k === 3) {
      if (!(E.V[1] = 200, E.V[2] = 5000, take(E))) return false;
      A[10] = Math.log(E.V[0]); if (snap) A[9] = A[10];
    } else if (k === 5 || k === 10 || k === 13) {
      if (!(E.V[1] = 0.3, E.V[2] = 6, take(E))) return false;
      A[k === 5 ? 13 : k === 10 ? 22 : 27] = E.V[0];
    } else if (k === 6 || k === 7) {
      if (!(E.V[1] = k === 6 ? 30 : 2000, E.V[2] = k === 6 ? 600 : 16000, take(E))) return false;
      var t = k === 6 ? 29 : 32;
      A[t] = Math.log(E.V[0]); A[t + 1] = E.V[0];
      if (snap) { A[t - 1] = A[t]; A[k === 6 ? 11 : 12] = E.V[0]; }
    } else if (k === 9 || k === 12) {
      if (!(E.V[1] = k === 9 ? 60 : 800, E.V[2] = k === 9 ? 1500 : 12000, take(E))) return false;
      var u = k === 9 ? 21 : 26;
      A[u] = Math.log(E.V[0]); if (snap) A[u - 1] = A[u];
    } else return false;
    A[16] = 1;
    return true;
  }
  function settleAll() { settle(A, 0); }
  function glide(s, k, eps) {
    A[s] += (A[s + 1] - A[s]) * k;
    if (Math.abs(A[s + 1] - A[s]) < eps) A[s] = A[s + 1];
  }
  function step() {
    if (!begin(E, A, D)) return;
    var k = E.kFast;
    var moving = A[3] !== A[4] || A[5] !== A[6] || A[7] !== A[8] || A[9] !== A[10];
    if (moving) {
      A[3] += (A[4] - A[3]) * k;
      A[5] += (A[6] - A[5]) * k;
      A[7] += (A[8] - A[7]) * k;
      A[9] += (A[10] - A[9]) * k;
      if (Math.abs(A[4] - A[3]) < 1e-4) A[3] = A[4];
      if (Math.abs(A[6] - A[5]) < 1e-4) A[5] = A[6];
      if (Math.abs(A[8] - A[7]) < 1e-4) A[7] = A[8];
      if (Math.abs(A[10] - A[9]) < 1e-5) A[9] = A[10];
    }
    // The five-band additions: their own glides (never touched by an older EQ, so they stay still there).
    var more = A[18] !== A[19] || A[20] !== A[21] || A[23] !== A[24] || A[25] !== A[26] || A[28] !== A[29] || A[31] !== A[32];
    if (more) {
      glide(18, k, 1e-4); glide(20, k, 1e-5); glide(23, k, 1e-4); glide(25, k, 1e-5);
      if (A[28] !== A[29]) { glide(28, k, 1e-5); A[11] = A[28] === A[29] ? A[30] : Math.exp(A[28]); }
      if (A[31] !== A[32]) { glide(31, k, 1e-5); A[12] = A[31] === A[32] ? A[33] : Math.exp(A[31]); }
      moving = true;
    }
    var flat = A[3] === 0 && A[5] === 0 && A[7] === 0 && A[18] === 0 && A[23] === 0;
    if (flat) {
      if (A[15] === 0) { clear(); A[15] = 1; A[34] = 0; A[35] = 0; }
      finish(IO, D, A);
      return;
    }
    if (A[15] === 1) { A[15] = 0; A[16] = 1; A[17] = 0; }
    var redo = false;
    if (moving) { A[16] = 1; redo = (A[17] & 15) === 0; A[17]++; }
    else if (A[16] === 1) { redo = true; A[16] = 0; A[17] = 0; }
    // A new bell at exactly 0 dB is skipped; it starts from a clean filter when it comes on.
    var lm = A[18] !== 0, hm = A[23] !== 0;
    if (lm && A[34] === 0) { biquadClear(F, 27); A[34] = 1; redo = true; } else if (!lm) A[34] = 0;
    if (hm && A[35] === 0) { biquadClear(F, 36); A[35] = 1; redo = true; } else if (!hm) A[35] = 0;
    if (redo) {
      P[0] = A[11]; P[1] = A[3]; P[2] = 0.7071; biquadSet(F, 0, 0, P);
      P[0] = Math.exp(A[9]); P[1] = A[5]; P[2] = A[13]; biquadSet(F, 9, 1, P);
      P[0] = A[12]; P[1] = A[7]; P[2] = 0.7071; biquadSet(F, 18, 2, P);
      if (lm) { P[0] = Math.exp(A[20]); P[1] = A[18]; P[2] = A[22]; biquadSet(F, 27, 1, P); }
      if (hm) { P[0] = Math.exp(A[25]); P[1] = A[23]; P[2] = A[27]; biquadSet(F, 36, 1, P); }
    }
    biquadStep(F, 0, IO);
    if (lm) biquadStep(F, 27, IO);
    biquadStep(F, 9, IO);
    if (hm) biquadStep(F, 36, IO);
    biquadStep(F, 18, IO);
    finish(IO, D, A);
  }
  return unitBase(3, step, set, clear, [A, F], settleAll);
}

// Compressor (ncComp*): feed-forward, stereo-linked peak detector, soft knee 6 dB, smooth branching in dB
// (Giannoulis, Massberg, Reiss, JAES 2012). Ratio 1:1 with 0 dB makeup is dry.
// k: 1 threshold dB, 2 ratio, 3 attack ms, 4 release ms, 5 makeup dB.
export function unitCompressor(E) {
  var sr = E.sr, IO = E.IO, D = new Float64Array(2);
  // 0 on, 1 onT, 2 slept, 3 yl, 4 gr, 5 thrS, 6 thrT, 7 ratioS, 8 ratioT, 9 mkS, 10 mkT, 11 att, 12 rel, 13 aA, 14 aR
  var A = new Float64Array(15);
  // The most gain reduction (dB, 0 or more) since the chain's last takeMeter() read and cleared it (the level gauge).
  var G = new Float64Array(1);
  function init() { A.fill(0); A[7] = 1; A[8] = 1; A[11] = 10; A[12] = 150; A[13] = fxCoef(0.010, sr); A[14] = fxCoef(0.150, sr); }
  init();
  function clear() { A[3] = 0; A[4] = 0; }
  function set(k, snap) {
    var x0;
    if (k === 0) { x0 = E.V[0] ? 1 : 0; E.V[0] = x0; if (x0 && A[2] === 1) { clear(); A[2] = 0; } A[1] = x0; if (snap) A[0] = x0; return true; }
    switch (k) {
      case 1: if (!(E.V[1] = -60, E.V[2] = 0, take(E))) return false; A[6] = E.V[0]; if (snap) A[5] = A[6]; return true;
      case 2: if (!(E.V[1] = 1, E.V[2] = 20, take(E))) return false; A[8] = E.V[0]; if (snap) A[7] = A[8]; return true;
      // ncCoef(att / 1000, sr), written in place (a call would box the double)
      case 3: if (!(E.V[1] = 0.1, E.V[2] = 100, take(E))) return false; A[11] = E.V[0]; A[13] = 1 - Math.exp(-1 / ((A[11] / 1000) * sr)); return true;
      case 4: if (!(E.V[1] = 10, E.V[2] = 1000, take(E))) return false; A[12] = E.V[0]; A[14] = 1 - Math.exp(-1 / ((A[12] / 1000) * sr)); return true;
      case 5: if (!(E.V[1] = 0, E.V[2] = 24, take(E))) return false; A[10] = E.V[0]; if (snap) A[9] = A[10]; return true;
    }
    return false;
  }
  function settleAll() { settle(A, 0); }
  function step() {
    if (!begin(E, A, D)) return;
    var xL = D[0], xR = D[1];
    var k = E.kFast;
    A[5] += (A[6] - A[5]) * k;
    A[7] += (A[8] - A[7]) * k;
    A[9] += (A[10] - A[9]) * k;
    if (Math.abs(A[8] - A[7]) < 1e-6) A[7] = A[8];
    if (Math.abs(A[10] - A[9]) < 1e-6) A[9] = A[10];
    if (Math.abs(A[6] - A[5]) < 1e-6) A[5] = A[6];
    if (A[7] === 1 && A[9] === 0 && A[3] === 0) { finish(IO, D, A); return; }
    var aL = xL < 0 ? -xL : xL, aR = xR < 0 ? -xR : xR;
    var peak = aL > aR ? aL : aR;
    var xg = peak > 1e-6 ? 8.685889638065035 * Math.log(peak) : -120;
    var T = A[5], R = A[7], W = 6, over = xg - T, yg;
    if (2 * over < -W) yg = xg;
    else if (2 * over > W) yg = T + over / R;
    else { var t = over + W / 2; yg = xg + (1 / R - 1) * t * t / (2 * W); }
    var want = xg - yg;
    var yl = A[3];
    yl += (want - yl) * (want > yl ? A[13] : A[14]);
    if (yl < 1e-9) yl = 0;
    A[3] = yl;
    A[4] = yl;
    if (A[1] === 1 && yl > G[0]) G[0] = yl; // switched off it still listens (to fade back in), but takes nothing off
    var g = Math.exp((A[9] - yl) * 0.11512925464970229);
    IO[0] = xL * g; IO[1] = xR * g;
    finish(IO, D, A);
  }
  var u = unitBase(4, step, set, clear, [A], settleAll);
  u.gr = G;
  return u;
}

// Width (ncWidth*): mid/side. M = (L+R)/2, S = (L-R)/2, S times width. A mono source has no side, so width cannot
// change it. Balance tilts left/right without touching the centre. 100% and centre are dry. k: 1 width 0-2, 2 balance.
export function unitWidth(E) {
  var IO = E.IO, D = new Float64Array(2);
  var A = new Float64Array(7); // 0 on, 1 onT, 2 slept, 3 wS, 4 wT, 5 balS, 6 balT
  function init() { A.fill(0); A[3] = 1; A[4] = 1; }
  init();
  function set(k, snap) {
    var x0;
    if (k === 0) { x0 = E.V[0] ? 1 : 0; E.V[0] = x0; A[2] = 0; A[1] = x0; if (snap) A[0] = x0; return true; }
    if (k === 1) { if (!(E.V[1] = 0, E.V[2] = 2, take(E))) return false; A[4] = E.V[0]; if (snap) A[3] = A[4]; return true; }
    if (k === 2) { if (!(E.V[1] = -1, E.V[2] = 1, take(E))) return false; A[6] = E.V[0]; if (snap) A[5] = A[6]; return true; }
    return false;
  }
  function settleAll() { settle(A, 0); }
  function step() {
    if (!begin(E, A, D)) return;
    var xL = D[0], xR = D[1];
    var k = E.kFast;
    A[3] += (A[4] - A[3]) * k;
    A[5] += (A[6] - A[5]) * k;
    if (Math.abs(A[4] - A[3]) < 1e-6) A[3] = A[4];
    if (Math.abs(A[6] - A[5]) < 1e-6) A[5] = A[6];
    var yL = xL, yR = xR;
    if (A[3] !== 1) {
      var m = 0.5 * (xL + xR), s = 0.5 * (xL - xR) * A[3];
      yL = m + s; yR = m - s;
    }
    var b = A[5];
    if (b > 0) yL *= 1 - b;
    else if (b < 0) yR *= 1 + b;
    IO[0] = yL; IO[1] = yR;
    finish(IO, D, A);
  }
  return unitBase(5, step, set, noop, [A], settleAll);
}

// Modulation (hacks-astrid/mod.js, ASTRID's own): A holds 0 on, 1 onT, 2 slept, 3 rateS, 4 rateT, 5 depthS, 6 depthT,
// 7 fbS, 8 fbT, 9 mixS, 10 mixT, 11 w, 12 ph, 13 spreadS, 14 spreadT, 15 stages, 16 yL, 17 yR (phaser).
// k: 1 rate Hz, 2 depth 0-1, then flanger 3 feedback -0.9..0.9, 4 mix; chorus 3 spread, 4 mix;
// phaser 3 stages (4, 6, 8), 4 feedback 0-0.9, 5 mix.
function modInit(A, rate, depth, fb, mix) {
  A.fill(0);
  A[3] = rate; A[4] = rate; A[5] = depth; A[6] = depth; A[7] = fb; A[8] = fb; A[9] = mix; A[10] = mix;
}
// asModApply, per param, is written in each modulation unit's set(): rate 0.01-20 Hz (A 3/4), depth 0-1 (5/6),
// feedback 0 (flanger -0.9) to 0.9 (7/8), mix 0-1 (9/10). In place, not a shared helper (see the on flag above).
/** asSmooth: rate, depth, feedback and mix; only mix snaps (within 1e-6). */
function modSmooth(A, E) {
  var k = E.kFast;
  A[3] += (A[4] - A[3]) * k;
  A[5] += (A[6] - A[5]) * k;
  A[7] += (A[8] - A[7]) * k;
  A[9] += (A[10] - A[9]) * k;
  if (Math.abs(A[10] - A[9]) < 1e-6) A[9] = A[10];
}
function modSettle(A) { settle(A, 0); settle(A, 3); settle(A, 5); settle(A, 7); settle(A, 13); }
function modAdvance(A, E) {
  var ph = A[12] + A[3] / E.sr;
  A[12] = ph >= 1 ? ph - 1 : ph;
}
/** asTap: R[2] samples back (fractional, linear) from a ring of n whose next write is at R[1]; result in R[0]. */
function tap(buf, n, R) {
  var w = R[1], ago = R[2];
  if (ago < 1) ago = 1;
  if (ago > n - 2) ago = n - 2;
  var p = w - ago;
  if (p < 0) p += n;
  var i0 = Math.floor(p);
  var f = p - i0;
  var i1 = i0 + 1;
  if (i1 >= n) i1 = 0;
  R[0] = buf[i0] * (1 - f) + buf[i1] * f;
}

// Flanger: one short swept delay (0.3-5.3 ms) with feedback. The right side sweeps a quarter-cycle behind the left.
// Mix is equal-power like the Delay; 50% weighs dry and wet alike, which gives the deepest notches.
export function unitFlanger(E) {
  var sr = E.sr, IO = E.IO, D = new Float64Array(2), R = new Float64Array(3);
  var n = Math.ceil(0.008 * sr) + 4, bufL = new Float32Array(n), bufR = new Float32Array(n);
  var A = new Float64Array(18);
  function init() { modInit(A, 0.2, 0.7, 0.5, 0.5); clear(); }
  function clear() { bufL.fill(0); bufR.fill(0); A[11] = 0; }
  init();
  function set(k, snap) {
    var x0;
    if (k === 0) { x0 = E.V[0] ? 1 : 0; E.V[0] = x0; if (x0 && A[2] === 1) { clear(); A[2] = 0; } A[1] = x0; if (snap) A[0] = x0; return true; }
    switch (k) {
      case 1: if (!(E.V[1] = 0.01, E.V[2] = 20, take(E))) return false; A[4] = E.V[0]; if (snap) A[3] = A[4]; return true;
      case 2: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[6] = E.V[0]; if (snap) A[5] = A[6]; return true;
      case 3: if (!(E.V[1] = -0.9, E.V[2] = 0.9, take(E))) return false; A[8] = E.V[0]; if (snap) A[7] = A[8]; return true;
      case 4: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[10] = E.V[0]; if (snap) A[9] = A[10]; return true;
    }
    return false;
  }
  function step() {
    if (!begin(E, A, D)) return;
    var xL = D[0], xR = D[1];
    modSmooth(A, E);
    var ms = sr / 1000, w = A[11];
    var dL = (0.3 + A[5] * 5 * (0.5 + 0.5 * Math.sin(TWOPI * A[12]))) * ms;
    var dR = (0.3 + A[5] * 5 * (0.5 + 0.5 * Math.sin(TWOPI * (A[12] + 0.25)))) * ms;
    R[1] = w; R[2] = dL; tap(bufL, n, R); var wL = R[0];
    R[2] = dR; tap(bufR, n, R); var wR = R[0];
    var y = xL + A[7] * wL;
    bufL[w] = (y > -1e-15 && y < 1e-15) ? 0 : y;
    y = xR + A[7] * wR;
    bufR[w] = (y > -1e-15 && y < 1e-15) ? 0 : y;
    A[11] = w + 1 >= n ? 0 : w + 1;
    modAdvance(A, E);
    var dg = Math.cos(A[9] * HALFPI), wg = Math.sin(A[9] * HALFPI);
    IO[0] = dg * xL + wg * wL;
    IO[1] = dg * xR + wg * wR;
    finish(IO, D, A);
  }
  return unitBase(6, step, set, clear, [A], function () { modSettle(A); });
}

// Chorus: three voices swept 10-18 ms, a third of a cycle apart, spread left/centre/right by Spread. Each side's
// wet is power-normalised (at most sqrt(3) x the input).
export function unitChorus(E) {
  var sr = E.sr, IO = E.IO, D = new Float64Array(2), R = new Float64Array(3);
  var n = Math.ceil(0.022 * sr) + 4, bufL = new Float32Array(n), bufR = new Float32Array(n);
  var A = new Float64Array(18);
  function init() { modInit(A, 0.8, 0.5, 0, 0.4); A[13] = 0.7; A[14] = 0.7; clear(); }
  function clear() { bufL.fill(0); bufR.fill(0); A[11] = 0; }
  init();
  function set(k, snap) {
    var x0;
    if (k === 0) { x0 = E.V[0] ? 1 : 0; E.V[0] = x0; if (x0 && A[2] === 1) { clear(); A[2] = 0; } A[1] = x0; if (snap) A[0] = x0; return true; }
    switch (k) {
      case 1: if (!(E.V[1] = 0.01, E.V[2] = 20, take(E))) return false; A[4] = E.V[0]; if (snap) A[3] = A[4]; return true;
      case 2: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[6] = E.V[0]; if (snap) A[5] = A[6]; return true;
      case 3: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[14] = E.V[0]; if (snap) A[13] = A[14]; return true;
      case 4: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[10] = E.V[0]; if (snap) A[9] = A[10]; return true;
    }
    return false;
  }
  function step() {
    if (!begin(E, A, D)) return;
    var xL = D[0], xR = D[1];
    var k = E.kFast;
    modSmooth(A, E);
    A[13] += (A[14] - A[13]) * k;
    var ms = sr / 1000;
    bufL[A[11]] = (xL > -1e-15 && xL < 1e-15) ? 0 : xL;
    bufR[A[11]] = (xR > -1e-15 && xR < 1e-15) ? 0 : xR;
    var w = A[11] + 1 >= n ? 0 : A[11] + 1;
    var sumL = 0, sumR = 0, gl = 0, gr = 0, i, ago, pan, a, b;
    for (i = 0; i < 3; i++) {
      ago = (10 + A[5] * 8 * (0.5 + 0.5 * Math.sin(TWOPI * (A[12] + i / 3)))) * ms;
      pan = (i - 1) * A[13];               // -1 left ... +1 right
      a = Math.cos((pan + 1) * 0.25 * PI); // equal power
      b = Math.sin((pan + 1) * 0.25 * PI);
      R[1] = w; R[2] = ago; tap(bufL, n, R); sumL += a * R[0];
      tap(bufR, n, R); sumR += b * R[0];
      gl += a * a; gr += b * b;
    }
    A[11] = w;
    modAdvance(A, E);
    var dg = Math.cos(A[9] * HALFPI), wg = Math.sin(A[9] * HALFPI);
    IO[0] = dg * xL + wg * (gl > 0 ? sumL / Math.sqrt(gl) : 0);
    IO[1] = dg * xR + wg * (gr > 0 ? sumR / Math.sqrt(gr) : 0);
    finish(IO, D, A);
  }
  return unitBase(7, step, set, clear, [A], function () { modSettle(A); });
}

// Phaser: 4, 6 or 8 first-order all-passes swept 150 Hz up to five octaves, with feedback around the set. Right side
// a quarter-cycle behind. Mix 50% for the notches.
export function unitPhaser(E) {
  var sr = E.sr, IO = E.IO, D = new Float64Array(2);
  var zL = new Float64Array(8), zR = new Float64Array(8);
  var A = new Float64Array(18);
  function init() { modInit(A, 0.4, 0.7, 0.3, 0.5); A[15] = 6; clear(); }
  function clear() { zL.fill(0); zR.fill(0); A[16] = 0; A[17] = 0; }
  init();
  function set(k, snap) {
    var x0;
    if (k === 0) { x0 = E.V[0] ? 1 : 0; E.V[0] = x0; if (x0 && A[2] === 1) { clear(); A[2] = 0; } A[1] = x0; if (snap) A[0] = x0; return true; }
    switch (k) {
      case 1: if (!(E.V[1] = 0.01, E.V[2] = 20, take(E))) return false; A[4] = E.V[0]; if (snap) A[3] = A[4]; return true;
      case 2: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[6] = E.V[0]; if (snap) A[5] = A[6]; return true;
      case 3: var st = E.V[0]; A[15] = st === 4 || st === 8 ? st : 6; E.V[0] = A[15]; return true;
      case 4: if (!(E.V[1] = 0, E.V[2] = 0.9, take(E))) return false; A[8] = E.V[0]; if (snap) A[7] = A[8]; return true;
      case 5: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[10] = E.V[0]; if (snap) A[9] = A[10]; return true;
    }
    return false;
  }
  function step() {
    if (!begin(E, A, D)) return;
    var xL = D[0], xR = D[1];
    modSmooth(A, E);
    var oct = 5 * A[5], ny = sr * 0.45;
    // asAllpassCoef, written in place: (tan(pi fc / sr) - 1) / (tan(...) + 1), fc capped at 0.45 sr.
    var fc = 150 * Math.pow(2, oct * (0.5 + 0.5 * Math.sin(TWOPI * A[12])));
    if (fc > ny) fc = ny;
    var t = Math.tan(PI * fc / sr);
    var aL = (t - 1) / (t + 1);
    fc = 150 * Math.pow(2, oct * (0.5 + 0.5 * Math.sin(TWOPI * (A[12] + 0.25))));
    if (fc > ny) fc = ny;
    t = Math.tan(PI * fc / sr);
    var aR = (t - 1) / (t + 1);
    var yL = xL + A[7] * A[16], yR = xR + A[7] * A[17], y, z, i, st = A[15];
    for (i = 0; i < st; i++) {
      y = aL * yL + zL[i]; z = yL - aL * y; zL[i] = (z > -1e-15 && z < 1e-15) ? 0 : z; yL = y;
      y = aR * yR + zR[i]; z = yR - aR * y; zR[i] = (z > -1e-15 && z < 1e-15) ? 0 : z; yR = y;
    }
    A[16] = (yL > -1e-15 && yL < 1e-15) ? 0 : yL;
    A[17] = (yR > -1e-15 && yR < 1e-15) ? 0 : yR;
    modAdvance(A, E);
    var dg = Math.cos(A[9] * HALFPI), wg = Math.sin(A[9] * HALFPI);
    IO[0] = dg * xL + wg * yL;
    IO[1] = dg * xR + wg * yR;
    finish(IO, D, A);
  }
  return unitBase(8, step, set, clear, [A], function () { modSettle(A); });
}

// Low-pass (ncLowpass*, hidden: kept for older presets): an RBJ low-pass at Q 0.7071, the cutoff dial 0 (open) to
// 100 sweeps 20 kHz down to 150 Hz, even in pitch. Coefficients every sample, from the smoothed log frequency.
// k: 1 cutoff dial 0-100. (ASTRID's piece-position "filter arrows" (ncApplyGlide) are the site's; ASTRID never sends them.)
export function unitLowpass(E) {
  var sr = E.sr, IO = E.IO, D = new Float64Array(2);
  // 0 on, 1 onT, 2 slept, 3 openS, 4 openT, 5 logS, 6 logT, 7 cutoffT
  var A = new Float64Array(8), F = new Float64Array(9);
  function init() { A.fill(0); A[3] = 1; A[4] = 1; A[5] = 6.907755278982137; A[6] = 6.907755278982137; biquadInit(F, 0); }
  init();
  function clear() { biquadClear(F, 0); }
  function set(k, snap) {
    var x0;
    if (k === 0) { x0 = E.V[0] ? 1 : 0; E.V[0] = x0; if (x0 && A[2] === 1) { clear(); A[2] = 0; } A[1] = x0; if (snap) A[0] = x0; return true; }
    if (k !== 1) return false;
    if (!(E.V[1] = 0, E.V[2] = 100, take(E))) return false;
    var c = E.V[0];
    A[7] = c;
    if (c <= 0) A[4] = 1;
    else {
      A[4] = 0;
      var hz = c <= 0 ? 0 : Math.round(20000 * Math.pow(150 / 20000, c / 100)); // ncCutoffHz (hacks.ts hackCutoffHz)
      var ny = sr * 0.49;
      if (hz > ny) hz = ny;
      if (hz < 20) hz = 20;
      A[6] = Math.log(hz);
    }
    if (snap) { A[3] = A[4]; A[5] = A[6]; }
    return true;
  }
  function settleAll() { settle(A, 0); settle(A, 3); }
  function step() {
    if (!begin(E, A, D)) return;
    var xL = D[0], xR = D[1];
    var k = E.kFast;
    A[3] += (A[4] - A[3]) * k;
    A[5] += (A[6] - A[5]) * k;
    if (A[3] > 0.9999 && A[4] > 0.5) {
      F[5] = 0; F[6] = 0; F[7] = 0; F[8] = 0;
      finish(IO, D, A);
      return;
    }
    // ncLowpassCoeffs, in place.
    var w0 = TWOPI * Math.exp(A[5]) / sr;
    var c = Math.cos(w0);
    var s = Math.sin(w0);
    var alpha = s / (2 * 0.7071067811865476);
    var b0 = (1 - c) * 0.5;
    var b1 = 1 - c;
    var a0 = 1 + alpha;
    F[0] = b0 / a0; F[1] = b1 / a0; F[2] = b0 / a0; F[3] = (-2 * c) / a0; F[4] = (1 - alpha) / a0;
    biquadStep(F, 0, IO);
    var o = A[3];
    IO[0] = o * xL + (1 - o) * IO[0];
    IO[1] = o * xR + (1 - o) * IO[1];
    finish(IO, D, A);
  }
  return unitBase(9, step, set, clear, [A, F], settleAll);
}

// High-pass and band-pass (ncPass*, hidden): RBJ biquads, coefficients follow the dials every 16 samples while they
// move. High-pass dial 0 is off (dry); 1-100 sweeps 20 Hz-2 kHz on a log scale. Band-pass has no off: centre
// 100 Hz-8 kHz, Q from wide (0.4) to narrow (8), and a dry/wet mix.
// highpass k: 1 cutoff dial 0-100, 2 Q. bandpass k: 1 centre Hz, 2 Q, 3 mix.
function unitPass(E, hp) {
  var sr = E.sr, IO = E.IO, D = new Float64Array(2);
  // 0 on, 1 onT, 2 slept, 3 openS, 4 openT, 5 logS, 6 logT, 7 qS, 8 qT, 9 mixS, 10 mixT, 11 tick, 12 dirty
  var A = new Float64Array(13), F = new Float64Array(9), P = new Float64Array(4);
  P[3] = sr;
  function init() {
    A.fill(0);
    A[3] = hp ? 1 : 0; A[4] = A[3];
    A[5] = hp ? 2.995732273553991 : 6.907755278982137; A[6] = A[5];
    A[7] = hp ? 0.7071 : 0.7; A[8] = A[7]; A[9] = 1; A[10] = 1; A[12] = 1;
    biquadInit(F, 0);
  }
  init();
  function clear() { biquadClear(F, 0); }
  function set(k, snap) {
    var x0;
    if (k === 0) { x0 = E.V[0] ? 1 : 0; E.V[0] = x0; if (x0 && A[2] === 1) { clear(); A[2] = 0; } A[1] = x0; if (snap) A[0] = x0; return true; }
    var ny = sr * 0.45, hz;
    if (hp && k === 1) {
      if (!(E.V[1] = 0, E.V[2] = 100, take(E))) return false;
      var c = E.V[0];
      A[4] = c <= 0 ? 1 : 0;
      if (c > 0) {
        hz = Math.round(20 * Math.pow(100, c / 100)); // hacks.ts hpHz, as ASTRID sends cutoff_hz
        hz = hz < 20 ? 20 : hz > 2000 ? 2000 : hz;
        A[6] = Math.log(hz > ny ? ny : hz);
      }
    } else if (!hp && k === 1) {
      if (!(E.V[1] = 100, E.V[2] = 8000, take(E))) return false;
      hz = E.V[0];
      A[6] = Math.log(hz > ny ? ny : hz);
    } else if (k === 2) {
      if (hp ? !(E.V[1] = 0.5, E.V[2] = 8, take(E)) : !(E.V[1] = 0.4, E.V[2] = 8, take(E))) return false;
      A[8] = E.V[0];
    } else if (!hp && k === 3) {
      if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false;
      A[10] = E.V[0];
    } else return false;
    A[12] = 1;
    if (snap) { A[3] = A[4]; A[5] = A[6]; A[7] = A[8]; A[9] = A[10]; }
    return true;
  }
  function settleAll() { settle(A, 0); }
  function step() {
    if (!begin(E, A, D)) return;
    var xL = D[0], xR = D[1];
    var k = E.kFast;
    var moving = A[3] !== A[4] || A[5] !== A[6] || A[7] !== A[8] || A[9] !== A[10];
    if (moving) {
      A[3] += (A[4] - A[3]) * k;
      A[5] += (A[6] - A[5]) * k;
      A[7] += (A[8] - A[7]) * k;
      A[9] += (A[10] - A[9]) * k;
      if (Math.abs(A[4] - A[3]) < 1e-4) A[3] = A[4];
      if (Math.abs(A[6] - A[5]) < 1e-5) A[5] = A[6];
      if (Math.abs(A[8] - A[7]) < 1e-5) A[7] = A[8];
      if (Math.abs(A[10] - A[9]) < 1e-6) A[9] = A[10];
    }
    if (A[3] === 1) {
      F[5] = 0; F[6] = 0; F[7] = 0; F[8] = 0;
      A[12] = 1;
      finish(IO, D, A);
      return;
    }
    var redo = false;
    if (moving) { A[12] = 1; redo = (A[11] & 15) === 0; A[11]++; }
    else if (A[12] === 1) { redo = true; A[12] = 0; A[11] = 0; }
    if (redo) { P[0] = Math.exp(A[5]); P[2] = A[7]; passSet(F, 0, hp ? 0 : 1, P); }
    biquadStep(F, 0, IO);
    var o = hp ? A[3] : 1 - A[9];
    if (o > 0) {
      IO[0] = o * xL + (1 - o) * IO[0];
      IO[1] = o * xR + (1 - o) * IO[1];
    }
    finish(IO, D, A);
  }
  return unitBase(hp ? 10 : 11, step, set, clear, [A, F], settleAll);
}
export function unitHighpass(E) { return unitPass(E, true); }
export function unitBandpass(E) { return unitPass(E, false); }

// ---------------------------------------------------------------------------------------------------------------
// nc-fx's own effects (not ASTRID's: no parity reference). Both always sleep when fully bypassed (as bypassMode
// 'hold', whatever the chain's mode: a hall costs the most of any effect), and start from silence when switched
// back on.

// Hall: a large, smooth hall. Pre-delay, then four series all-passes per side (diffusion, so a hit becomes a wash,
// not echoes), into an 8-line feedback delay network: a Hadamard mix (lossless, every line feeds every line), a
// one-pole low-pass per line (Tone: the tail darkens as it decays, as in a real room), a gain per line for the Decay
// time (RT60) at that line's length, and each line's length swept by its own slow sine (Motion), so the modes keep
// moving and no metallic ring builds up. The wet then has a 12 dB/oct low cut and a mid/side width; the mix is
// equal-power, as the plate's. k: 0 on, 1 size 0-1, 2 decay s (0.5-12), 3 pre-delay s (0-0.25), 4 tone Hz
// (1000-20000), 5 mix 0-1, 6 low cut Hz (0 off, up to 1000), 7 width 0-1, 8 motion 0-1.
// Line lengths at size 1 in ms (no two share a factor that matters; the shortest 38 ms, the longest 97 ms); size 0
// is 40% of them. Diffusers: Dattorro's input lengths at 48 kHz, a little different per side.
var HALL_MS = [38.3, 44.9, 51.7, 57.1, 64.3, 72.9, 83.9, 97.1];
var HALL_DIFF = [229, 173, 611, 447, 241, 163, 593, 461];
var HALL_DIFF_G = [0.75, 0.75, 0.625, 0.625];
// LFO rates (Hz) of the line sweeps, spread so they never line up; their phases start spread too.
var HALL_LFO = [0.11, 0.17, 0.23, 0.29, 0.37, 0.43, 0.53, 0.61];
var HALL_MOD_S = 0.0004; // the sweep at Motion 100%: +-0.4 ms (a few cents of drift on the tail)
var HALL_EARLY = 0.35;    // the diffused input in the output (the hall's first ~30 ms)
var N_HALL = 18;          // buffers: 0-7 the lines, 8-15 the diffusers (8-11 left, 12-15 right), 16-17 pre-delay L, R
var HALL_WET = 0.98;      // the wet's level: at the defaults the wet alone is as loud as the dry, so the equal-power mix keeps the level
export function unitHall(E) {
  var sr = E.sr, IO = E.IO;
  var HB = [], HN = new Int32Array(N_HALL), HW = new Int32Array(N_HALL);
  var kr = sr / 48000, i0;
  for (i0 = 0; i0 < N_HALL; i0++) {
    var n0;
    if (i0 < 8) n0 = Math.ceil((HALL_MS[i0] / 1000 + HALL_MOD_S) * sr) + 8;
    else if (i0 < 16) n0 = Math.ceil(HALL_DIFF[i0 - 8] * kr) + 2;
    else n0 = Math.ceil(0.25 * sr) + 8;
    HN[i0] = n0;
    HB.push(new Float32Array(n0));
  }
  // H: 0 on, 1 onT, 2 sleep (0 awake, 1 clearing, 2 clear), 3 sizeS, 4 sizeT, 5 decayS, 6 decayT, 7 preS (samples),
  // 8 preT, 9 toneS (Hz), 10 toneT, 11 mixS, 12 mixT, 13 lowCutT (Hz), 14 widthS, 15 widthT, 16 motionS, 17 motionT,
  // 18 tick (coefficients every 16 samples), 19 damping coef, 20 low-cut coef, 21-24 HP states (L1, R1, L2, R2),
  // 25 clear buffer, 26 clear position, 27 fade-clear buffer, 28 fade-clear position, 29 lowCutS, 30 wet level
  var H = new Float64Array(31);
  // Per line: G gain, LEN length (samples, before the sweep), Z damping state, C/S the sweep's sine (rotating), CW/SW
  // its step; X the lines' outputs this sample; Y scratch for the mix.
  var G = new Float64Array(8), LEN = new Float64Array(8), Z = new Float64Array(8);
  var C = new Float64Array(8), S = new Float64Array(8), CW = new Float64Array(8), SW = new Float64Array(8);
  var X = new Float64Array(8), Y = new Float64Array(8);
  for (i0 = 0; i0 < 8; i0++) { CW[i0] = Math.cos(TWOPI * HALL_LFO[i0] / sr); SW[i0] = Math.sin(TWOPI * HALL_LFO[i0] / sr); }
  function init() {
    H.fill(0);
    H[3] = 0.6; H[4] = 0.6; H[5] = 3.5; H[6] = 3.5; H[7] = 0.02 * sr; H[8] = H[7]; H[9] = 7000; H[10] = 7000;
    H[11] = 0.25; H[12] = 0.25; H[13] = 120; H[29] = 120; H[14] = 1; H[15] = 1; H[16] = 0.3; H[17] = 0.3;
    phases();
    coefs();
  }
  function phases() {
    for (var i = 0; i < 8; i++) { C[i] = Math.cos(i * 0.785398); S[i] = Math.sin(i * 0.785398); Z[i] = 0; }
  }
  /** Lengths, gains and filter coefficients from the smoothed dials (every 16 samples, and on a snap). */
  function coefs() {
    var sc = 0.4 + 0.6 * H[3], t60 = H[5] * sr, i;
    // The damping low-pass also takes a little off every pass at mid frequencies: the gains make that back at 500 Hz,
    // so Decay is the time a mid sound takes to fall 60 dB; lows ring at most twice as long, highs die sooner.
    var a = 1 - Math.exp(-TWOPI * H[9] / sr), wr = TWOPI * 500 / sr;
    var re = 1 - (1 - a) * Math.cos(wr), im = (1 - a) * Math.sin(wr), mag = a / Math.sqrt(re * re + im * im), g, cap;
    for (i = 0; i < 8; i++) {
      LEN[i] = HALL_MS[i] * 0.001 * sr * sc;
      g = Math.exp(-6.907755278982137 * LEN[i] / t60) / mag;
      cap = Math.exp(-6.907755278982137 * LEN[i] / (2 * t60));
      G[i] = g < cap ? g : cap;
    }
    H[19] = a;
    H[20] = Math.exp(-TWOPI * H[29] / sr);
    // Longer decays ring louder; this takes back about half of that (in dB), so the default is the reference.
    H[30] = HALL_WET * Math.pow(3.5 / H[5], 0.25);
  }
  init();
  function clearState() {
    for (var i = 0; i < N_HALL; i++) HW[i] = 0;
    for (i = 0; i < 8; i++) Z[i] = 0;
    H[21] = 0; H[22] = 0; H[23] = 0; H[24] = 0; H[25] = 0; H[26] = 0;
  }
  function clear() { for (var i = 0; i < N_HALL; i++) HB[i].fill(0); clearState(); }
  function set(k, snap) {
    var x;
    if (k === 0) { x = E.V[0] ? 1 : 0; E.V[0] = x; if (x) { if (H[2] !== 0) clear(); H[2] = 0; } H[1] = x; if (snap) H[0] = x; return true; }
    switch (k) {
      case 1: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; H[4] = E.V[0]; if (snap) { H[3] = H[4]; coefs(); } return true;
      case 2: if (!(E.V[1] = 0.5, E.V[2] = 12, take(E))) return false; H[6] = E.V[0]; if (snap) { H[5] = H[6]; coefs(); } return true;
      case 3: if (!(E.V[1] = 0, E.V[2] = 0.25, take(E))) return false; H[8] = E.V[0] * sr; if (snap) H[7] = H[8]; return true;
      case 4: if (!(E.V[1] = 1000, E.V[2] = 20000, take(E))) return false; H[10] = E.V[0]; if (snap) { H[9] = H[10]; coefs(); } return true;
      case 5: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; H[12] = E.V[0]; if (snap) H[11] = H[12]; return true;
      case 6: if (!(E.V[1] = 0, E.V[2] = 1000, take(E))) return false; H[13] = E.V[0]; if (snap) { H[29] = H[13]; coefs(); } return true;
      case 7: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; H[15] = E.V[0]; if (snap) H[14] = H[15]; return true;
      case 8: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; H[17] = E.V[0]; if (snap) H[16] = H[17]; return true;
    }
    return false;
  }
  var H0 = H.slice();
  function ctl(op, a) {
    var li, pos, n, end, left;
    switch (op) {
      case 12: H.set(H0); clear(); phases(); coefs(); return 1;
      case 1: clear(); return 1;
      case 2: H[27] = 0; H[28] = 0; return 1;
      case 3:
        while (a > 0 && H[27] < N_HALL) {
          li = H[27] | 0; pos = H[28] | 0; n = HN[li];
          end = pos + a;
          if (end > n) end = n;
          HB[li].fill(0, pos, end);
          a -= end - pos;
          if (end >= n) { H[27] = li + 1; H[28] = 0; } else H[28] = end;
        }
        return a;
      case 4: clearState(); return 1;
      case 5: return H[27] >= N_HALL ? 1 : 0;
      case 6: // asleep: clear the tail a piece per block, so switching back on starts from silence and no block pays for it all
        left = CLEAR_CHUNK;
        while (H[2] === 1 && left > 0) {
          li = H[25] | 0; pos = H[26] | 0; n = HN[li];
          end = pos + left;
          if (end > n) end = n;
          HB[li].fill(0, pos, end);
          left -= end - pos;
          if (end >= n) {
            if (li + 1 >= N_HALL) { clearState(); H[2] = 2; break; }
            H[25] = li + 1; H[26] = 0;
          } else H[26] = end;
        }
        return 1;
      case 11: settle(H, 0); settle(H, 3); settle(H, 5); settle(H, 9); settle(H, 11); settle(H, 14); settle(H, 16); return 1;
    }
    return op === 3 ? a : 0;
  }
  function step() {
    var xL = IO[0], xR = IO[1];
    var kf = E.kFast, ks = E.kSlow, i, j, d, p, q, f, v, y, w, buf, n;
    H[0] += (H[1] - H[0]) * kf;
    var b = H[0];
    if (H[1] === 0 && b <= 0.001) { if (H[2] === 0) { H[2] = 1; H[25] = 0; H[26] = 0; } return; }
    H[3] += (H[4] - H[3]) * ks;
    H[5] += (H[6] - H[5]) * kf;
    H[7] += (H[8] - H[7]) * kf;
    H[9] += (H[10] - H[9]) * kf;
    H[11] += (H[12] - H[11]) * kf;
    H[14] += (H[15] - H[14]) * kf;
    H[16] += (H[17] - H[16]) * kf;
    H[29] += (H[13] - H[29]) * kf;
    if (H[29] < 0.01 && H[13] === 0) H[29] = 0;
    H[18] += 1;
    if (H[18] >= 16) { H[18] = 0; coefs(); }
    var tg = E.FC[1];
    // Pre-delay (integer read is enough at these lengths), both sides.
    var pre = H[7] | 0, dl = 0, dr = 0; // numbers from the start: an undefined start kept them boxed (an allocation each sample)
    for (j = 0; j < 2; j++) {
      buf = HB[16 + j]; n = HN[16 + j]; w = HW[16 + j];
      v = (j === 0 ? xL : xR) * tg;
      buf[w] = (v > -1e-15 && v < 1e-15) ? 0 : v;
      p = w - pre;
      if (p < 0) p += n;
      y = buf[p];
      HW[16 + j] = w + 1 >= n ? 0 : w + 1;
      // Four series all-passes (Schroeder lattice, as the plate's): x - g * d into the line, g * v + d out.
      for (i = 0; i < 4; i++) {
        buf = HB[8 + 4 * j + i]; n = HN[8 + 4 * j + i]; w = HW[8 + 4 * j + i];
        d = buf[w + 1 >= n ? 0 : w + 1]; // the oldest sample: a delay of n - 1
        v = y - HALL_DIFF_G[i] * d;
        if (v > -1e-15 && v < 1e-15) v = 0;
        buf[w] = v;
        y = HALL_DIFF_G[i] * v + d;
        HW[8 + 4 * j + i] = w + 1 >= n ? 0 : w + 1;
      }
      if (j === 0) dl = y; else dr = y;
    }
    // The network: read each line at its swept length (linear interpolation), damp, scale by its decay gain.
    var depth = H[16] * HALL_MOD_S * sr, damp = H[19];
    for (i = 0; i < 8; i++) {
      // The sweep: a rotating sine (renormalised below).
      var c = C[i], s = S[i];
      C[i] = c * CW[i] - s * SW[i];
      S[i] = s * CW[i] + c * SW[i];
      buf = HB[i]; n = HN[i]; w = HW[i];
      d = LEN[i] + depth * S[i];
      if (d < 2) d = 2;
      if (d > n - 2) d = n - 2;
      p = w - d;
      if (p < 0) p += n;
      j = p | 0;
      f = p - j;
      y = buf[j] + (buf[j + 1 >= n ? 0 : j + 1] - buf[j]) * f;
      X[i] = y;
      v = Z[i] + (y - Z[i]) * damp;
      if (v > -LP_FLUSH && v < LP_FLUSH) v = 0;
      Z[i] = v;
      Y[i] = v * G[i];
    }
    // Hadamard 8 (three butterfly stages), scaled by 1 / sqrt(8): lossless.
    for (i = 0; i < 8; i += 2) { p = Y[i]; q = Y[i + 1]; Y[i] = p + q; Y[i + 1] = p - q; }
    for (i = 0; i < 8; i += 4) { p = Y[i]; q = Y[i + 2]; Y[i] = p + q; Y[i + 2] = p - q; p = Y[i + 1]; q = Y[i + 3]; Y[i + 1] = p + q; Y[i + 3] = p - q; }
    for (i = 0; i < 4; i++) { p = Y[i]; q = Y[i + 4]; Y[i] = p + q; Y[i + 4] = p - q; }
    for (i = 0; i < 8; i++) {
      v = Y[i] * 0.35355339059327373 + ((i & 1) === 0 ? dl : dr) * ((i & 2) === 0 ? 0.5 : -0.5);
      if (v > -1e-15 && v < 1e-15) v = 0;
      w = HW[i];
      HB[i][w] = v;
      HW[i] = w + 1 >= HN[i] ? 0 : w + 1;
    }
    // Each time line 1 wraps, pull the sines back onto the unit circle (rounding drifts them slowly).
    if (HW[0] === 0) for (i = 0; i < 8; i++) { p = 1.5 - 0.5 * (C[i] * C[i] + S[i] * S[i]); C[i] *= p; S[i] *= p; }
    // Two decorrelated outputs (orthogonal sign patterns over the lines), plus the diffused input itself, so the
    // hall starts right after the pre-delay instead of after its shortest line.
    var yl = (X[0] - X[1] + X[2] - X[3] + X[4] - X[5] + X[6] - X[7]) * 0.35355339059327373 + HALL_EARLY * dl;
    var yr = (X[0] + X[1] - X[2] - X[3] + X[4] + X[5] - X[6] - X[7]) * 0.35355339059327373 + HALL_EARLY * dr;
    // Low cut: two one-pole high-passes (12 dB/oct; hp = x - lp, lp += (1 - a) * (x - lp)); off once its glide lands at 0.
    var cut = H[29] !== 0 ? H[20] : 1;
    var lpL1 = H[21], lpR1 = H[22], lpL2 = H[23], lpR2 = H[24];
    if (cut !== 1) {
      lpL1 += (1 - cut) * (yl - lpL1); yl -= lpL1;
      lpR1 += (1 - cut) * (yr - lpR1); yr -= lpR1;
      lpL2 += (1 - cut) * (yl - lpL2); yl -= lpL2;
      lpR2 += (1 - cut) * (yr - lpR2); yr -= lpR2;
      if (lpL1 > -LP_FLUSH && lpL1 < LP_FLUSH) lpL1 = 0;
      if (lpR1 > -LP_FLUSH && lpR1 < LP_FLUSH) lpR1 = 0;
      if (lpL2 > -LP_FLUSH && lpL2 < LP_FLUSH) lpL2 = 0;
      if (lpR2 > -LP_FLUSH && lpR2 < LP_FLUSH) lpR2 = 0;
    } else { lpL1 = 0; lpR1 = 0; lpL2 = 0; lpR2 = 0; }
    H[21] = lpL1; H[22] = lpR1; H[23] = lpL2; H[24] = lpR2;
    // Width (mid/side on the wet), level, then the equal-power mix.
    var mid = 0.5 * (yl + yr), side = 0.5 * (yl - yr) * H[14], lev = H[30] * tg;
    yl = (mid + side) * lev; yr = (mid - side) * lev;
    var m = H[11];
    var dg = Math.cos(m * HALFPI), wg = Math.sin(m * HALFPI);
    var oL = dg * xL + wg * yl, oR = dg * xR + wg * yr;
    if (b >= 0.999) { IO[0] = oL; IO[1] = oR; return; }
    var xt = (b - 0.001) * XF, xs = xt * xt * (3 - 2 * xt);
    var dryG = Math.cos(xs * HALFPI), wetG = Math.sin(xs * HALFPI);
    IO[0] = dryG * xL + wetG * oL;
    IO[1] = dryG * xR + wetG * oR;
  }
  return { type: 12, step: step, set: set, ctl: ctl, retarget: noRetarget, reset: function () { ctl(12, 0); } };
}

// Ensemble: the string machine's chorus (the Solina's, and the ARP and Roland ensembles after it). Three voices of
// the input (each side through its own line, so a stereo sound keeps its image), each a short delay (7 ms) swept by a slow LFO (Rate) plus a fast one (Vibrato, about 18 times faster,
// at most 12 Hz), the voices a third of a cycle (120 degrees) apart, panned left, centre, right by Width. Six voices
// add a second set, longer (9.5 ms) and 60 degrees on, panned the other way round: thicker. The wet has a gentle low
// cut (100 Hz, as the string machines' delay lines did), and the mix is equal-power, so turning it on at 50% keeps
// the level.
// k: 0 on, 1 rate Hz (0.01-20), 2 depth 0-1, 3 width 0-1, 4 mix 0-1, 5 voices (3 or 6), 6 vibrato 0-1.
var ENS_BASE_MS = [7, 9.5];
var ENS_SLOW_MS = 3;      // the slow sweep at depth 100%: +-3 ms
var ENS_FAST_MS = 0.35;   // the fast one at vibrato 100%: +-0.35 ms
var ENS_WET = 1.15;      // the wet's level: at the defaults, turning it on keeps the level (pads, noise) within 0.5 dB
var ENS_HP = 100;        // the wet's low cut (Hz): the voices' lows add up in phase, the dry's bass stays clean
var ENS_PAN = [-1, 0, 1, 1, -0.5, -1];
var ENS_SIN = [0, 0.8660254037844386, -0.8660254037844386, 0.5, 1, -0.5]; // sin and cos of each voice's offset:
var ENS_COS = [1, -0.5, -0.5, 0.8660254037844386, 0, -0.8660254037844387]; // 0, 120, 240, then 60, 180... on (60, 180, 300 deg)
export function unitEnsemble(E) {
  var sr = E.sr, IO = E.IO, D = new Float64Array(2);
  var n = Math.ceil((ENS_BASE_MS[1] + ENS_SLOW_MS + ENS_FAST_MS + 2) * 0.001 * sr) + 4;
  var bufL = new Float32Array(n), bufR = new Float32Array(n); // each side has its own line, so stereo stays stereo
  // A: 0 on, 1 onT, 2 slept, 3 rateS, 4 rateT, 5 depthS, 6 depthT, 7 widthS, 8 widthT, 9 mixS, 10 mixT, 11 voices
  // (target, 3 or 6), 12 vibS, 13 vibT, 14 w, 15 tick, 16 six (0..1, the second set's gain), 17-18 slow cos/sin,
  // 19-20 slow step cos/sin, 21-22 fast cos/sin, 23-24 fast step cos/sin, 25 left norm, 26 right norm, 27-28 the wet's
  // low-cut states (L, R), 29 its coefficient
  var A = new Float64Array(30);
  var PL = new Float64Array(6), PR = new Float64Array(6); // each voice's pan gains
  function init() {
    A.fill(0);
    var r = 0.05 * Math.pow(200, 0.35);
    A[3] = r; A[4] = r; A[5] = 0.6; A[6] = 0.6; A[7] = 0.8; A[8] = 0.8; A[9] = 0.5; A[10] = 0.5; A[11] = 3;
    A[12] = 0.2; A[13] = 0.2; A[29] = 1 - Math.exp(-TWOPI * ENS_HP / sr);
    clear();
    coefs();
  }
  function clear() { bufL.fill(0); bufR.fill(0); A[14] = 0; A[27] = 0; A[28] = 0; A[17] = 1; A[18] = 0; A[21] = 1; A[22] = 0; }
  /** LFO steps and pan gains from the smoothed dials (every 16 samples, and on a snap). */
  function coefs() {
    var ws = TWOPI * A[3] / sr, f = A[3] * 18;
    if (f > 12) f = 12;
    var wf = TWOPI * f / sr, i, a, b, gl = 0, gr = 0, g;
    A[19] = Math.cos(ws); A[20] = Math.sin(ws); A[23] = Math.cos(wf); A[24] = Math.sin(wf);
    for (i = 0; i < 6; i++) {
      a = Math.cos((ENS_PAN[i] * A[7] + 1) * 0.25 * PI);
      b = Math.sin((ENS_PAN[i] * A[7] + 1) * 0.25 * PI);
      g = i < 3 ? 1 : A[16];
      PL[i] = a * g; PR[i] = b * g;
      gl += a * a * g * g; gr += b * b * g * g;
    }
    A[25] = gl > 0 ? 1 / Math.sqrt(gl) : 0;
    A[26] = gr > 0 ? 1 / Math.sqrt(gr) : 0;
  }
  init();
  function set(k, snap) {
    var x0;
    if (k === 0) { x0 = E.V[0] ? 1 : 0; E.V[0] = x0; if (x0 && A[2] === 1) { clear(); A[2] = 0; } A[1] = x0; if (snap) A[0] = x0; return true; }
    switch (k) {
      case 1: if (!(E.V[1] = 0.01, E.V[2] = 20, take(E))) return false; A[4] = E.V[0]; if (snap) { A[3] = A[4]; coefs(); } return true;
      case 2: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[6] = E.V[0]; if (snap) A[5] = A[6]; return true;
      case 3: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[8] = E.V[0]; if (snap) { A[7] = A[8]; coefs(); } return true;
      case 4: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[10] = E.V[0]; if (snap) A[9] = A[10]; return true;
      case 5: if (!(E.V[1] = 3, E.V[2] = 6, take(E))) return false; x0 = E.V[0] >= 4.5 ? 6 : 3; E.V[0] = x0; A[11] = x0; if (snap) { A[16] = x0 === 6 ? 1 : 0; coefs(); } return true;
      case 6: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[13] = E.V[0]; if (snap) A[12] = A[13]; return true;
    }
    return false;
  }
  function settleAll() { settle(A, 0); settle(A, 3); settle(A, 5); settle(A, 7); settle(A, 9); settle(A, 12); }
  function step() {
    D[0] = IO[0]; D[1] = IO[1];
    var kf = E.kFast;
    A[0] += (A[1] - A[0]) * kf;
    if (A[1] === 0 && A[0] <= 0.001) { A[2] = 1; return; }
    var xL = D[0], xR = D[1];
    A[3] += (A[4] - A[3]) * kf;
    A[5] += (A[6] - A[5]) * kf;
    A[7] += (A[8] - A[7]) * kf;
    A[9] += (A[10] - A[9]) * kf;
    A[12] += (A[13] - A[12]) * kf;
    var six = A[11] === 6 ? 1 : 0;
    if (A[16] !== six) { A[16] += (six - A[16]) * kf; if (A[16] - six < 1e-6 && A[16] - six > -1e-6) A[16] = six; }
    A[15] += 1;
    if (A[15] >= 16) { A[15] = 0; coefs(); }
    var w = A[14] | 0;
    var tg = E.FC[1], x = xL * tg;
    bufL[w] = (x > -1e-15 && x < 1e-15) ? 0 : x;
    x = xR * tg;
    bufR[w] = (x > -1e-15 && x < 1e-15) ? 0 : x;
    // The two LFOs, rotating; each voice's offset is a fixed rotation of them.
    var sc = A[17], ss = A[18], fc = A[21], fs = A[22];
    A[17] = sc * A[19] - ss * A[20]; A[18] = ss * A[19] + sc * A[20];
    A[21] = fc * A[23] - fs * A[24]; A[22] = fs * A[23] + fc * A[24];
    if (w === 0) { // now and then, back onto the unit circle
      var r1 = 1.5 - 0.5 * (A[17] * A[17] + A[18] * A[18]), r2 = 1.5 - 0.5 * (A[21] * A[21] + A[22] * A[22]);
      A[17] *= r1; A[18] *= r1; A[21] *= r2; A[22] *= r2;
    }
    var ms = 0.001 * sr, slow = A[5] * ENS_SLOW_MS * ms, fast = A[12] * ENS_FAST_MS * ms;
    var sumL = 0, sumR = 0, last = six === 1 || A[16] > 0 ? 6 : 3, i, ago, p, j, q, f, y;
    for (i = 0; i < last; i++) {
      ago = ENS_BASE_MS[i < 3 ? 0 : 1] * ms
        + slow * (ss * ENS_COS[i] + sc * ENS_SIN[i])
        + fast * (fs * ENS_COS[i] + fc * ENS_SIN[i]);
      p = w - ago;
      if (p < 0) p += n;
      j = p | 0;
      f = p - j;
      q = j + 1 >= n ? 0 : j + 1;
      y = bufL[j] + (bufL[q] - bufL[j]) * f;
      sumL += PL[i] * y;
      y = bufR[j] + (bufR[q] - bufR[j]) * f;
      sumR += PR[i] * y;
    }
    A[14] = w + 1 >= n ? 0 : w + 1;
    var m = A[9];
    var dg = Math.cos(m * HALFPI), wg = Math.sin(m * HALFPI);
    sumL *= A[25]; sumR *= A[26];
    var hc = A[29];
    A[27] += hc * (sumL - A[27]); sumL -= A[27];
    A[28] += hc * (sumR - A[28]); sumR -= A[28];
    if (A[27] > -LP_FLUSH && A[27] < LP_FLUSH) A[27] = 0;
    if (A[28] > -LP_FLUSH && A[28] < LP_FLUSH) A[28] = 0;
    IO[0] = dg * xL + wg * sumL * ENS_WET;
    IO[1] = dg * xR + wg * sumR * ENS_WET;
    finish(IO, D, A);
  }
  return unitBase(13, step, set, clear, [A, PL, PR], settleAll);
}

// ---------------------------------------------------------------------------------------------------------------
// Gate (nc-fx's own, Peter's go 2026-11-06): a tempo-synced step shaper. A pattern of 8 or 16 steps, each a level
// (0-100 %) and a shape, plays on the engine's beat clock (E.B): free-running at the tempo while the transport is
// stopped, lined up with the bar on Play (a 10 ms glide, as ASTRID's gridded LFOs). Volume mode scales the level;
// Filter mode opens a 12 dB/oct low-pass instead. Every change of gain goes through two one-poles (Smooth, 1-20 ms),
// so no step edge clicks. 1/8T restarts the pattern every bar (12 steps a bar; with 16 steps, 13-16 don't play).
// k: 0 on, 1 rate (steps per bar: 4, 8, 16, or 12 for 1/8T), 2 steps (8, 16), 3 swing 0-1, 4 depth 0-1, 5 mix 0-1,
// 6 mode (0 volume, 1 filter), 7 smooth (ms), 8 spread 0-1 (the right side lags up to half a step), 9 resonance 0-1,
// 10-13 levels (4 steps each, 0-100, base 101), 14-15 shapes (8 steps each, base 5: 0 hard, 1 pump, 2 swell,
// 3 blip, 4 glide).
var GATE_FMIN = 90, GATE_FMAX = 18000, GATE_HANDOFF = 0.01;
export function unitGate(E) {
  var sr = E.sr, IO = E.IO, D = new Float64Array(2), B = E.B;
  // A: 0 on, 1 onT, 2 slept, 3 beats per step, 4 steps, 5 swing (0.5-0.75), 6 depthS, 7 depthT, 8 mixS, 9 mixT,
  // 10 mode, 11 smooth coef, 12 spread, 13 res (k = 1/Q), 14-15 gain L stage 1-2, 16-17 gain R stage 1-2,
  // 18-21 SVF L (ic1, ic2), R (ic1, ic2), 22 filter tick, 23 gL, 24 gR (svf g), 25 line-ups seen, 26 handoff left,
  // 27 handoff coef, 28 smooth ms, 29 triplets (1/8T: counts from the bar)
  var A = new Float64Array(30);
  var LV = new Float64Array(16), SH = new Int32Array(16), G = new Float64Array(3);
  function init() {
    A.fill(0); A[3] = 0.25; A[4] = 16; A[5] = 0.5; A[6] = 1; A[7] = 1; A[8] = 1; A[9] = 1; A[28] = 4;
    A[13] = 1.2; A[27] = fxCoef(GATE_HANDOFF / 3, sr);
    for (var i = 0; i < 16; i++) { LV[i] = 1; SH[i] = 0; }
    smoothCoef(); clear();
  }
  // Two poles of ms/3 each: ~95 % of a jump in `ms`. Written out (not fxCoef): a double passed to a call boxes.
  function smoothCoef() { A[11] = 1 - Math.exp(-3000 / (A[28] * sr)); }
  function clear() { A[14] = 1; A[15] = 1; A[16] = 1; A[17] = 1; A[18] = 0; A[19] = 0; A[20] = 0; A[21] = 0; A[22] = 0; A[23] = 1; A[24] = 1; A[25] = -1; A[26] = 0; } // 25 = -1: take the clock's line-ups as they are (no read of B here: a double read off the audio path boxes)
  init();
  function set(k, snap) {
    var x, i, n, d;
    if (k === 0) { x = E.V[0] ? 1 : 0; E.V[0] = x; if (x && A[2] === 1) { clear(); A[2] = 0; } A[1] = x; if (snap) A[0] = x; return true; }
    switch (k) {
      case 1: if (!(E.V[1] = 4, E.V[2] = 16, take(E))) return false; x = E.V[0]; x = x < 6 ? 4 : x < 10 ? 8 : x < 14 ? 12 : 16; E.V[0] = x; A[3] = 4 / x; A[29] = x === 12 ? 1 : 0; return true;
      case 2: if (!(E.V[1] = 8, E.V[2] = 16, take(E))) return false; x = E.V[0] < 12 ? 8 : 16; E.V[0] = x; A[4] = x; return true;
      case 3: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[5] = 0.5 + 0.25 * E.V[0]; return true;
      case 4: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[7] = E.V[0]; if (snap) A[6] = A[7]; return true;
      case 5: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[9] = E.V[0]; if (snap) A[8] = A[9]; return true;
      case 6: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; x = E.V[0] >= 0.5 ? 1 : 0; E.V[0] = x; if (x !== A[10]) { A[18] = 0; A[19] = 0; A[20] = 0; A[21] = 0; } A[10] = x; return true;
      case 7: if (!(E.V[1] = 1, E.V[2] = 20, take(E))) return false; A[28] = E.V[0]; A[11] = 1 - Math.exp(-3000 / (A[28] * sr)); return true; // inline: smoothCoef() is rare, so unoptimised
      case 8: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[12] = E.V[0]; return true;
      case 9: if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false; A[13] = 1.2 - 1.0 * E.V[0]; return true; // k = 1/Q: Q 0.83..5
      case 10: case 11: case 12: case 13:
        if (!(E.V[1] = 0, E.V[2] = 104060400, take(E))) return false;
        n = Math.round(E.V[0]); E.V[0] = n;
        for (i = 0; i < 4; i++) { d = n % 101; LV[(k - 10) * 4 + i] = d * 0.01; n = (n - d) / 101; }
        return true;
      case 14: case 15:
        if (!(E.V[1] = 0, E.V[2] = 390624, take(E))) return false;
        n = Math.round(E.V[0]); E.V[0] = n;
        for (i = 0; i < 8; i++) { d = n % 5; SH[(k - 14) * 8 + i] = d; n = (n - d) / 5; }
        return true;
    }
    return false;
  }
  function settleAll() { settle(A, 0); settle(A, 6); settle(A, 8); }
  /** The pattern's target (0..1) at beat G[2], into G[c] (the beat crosses in G: a double argument would box). */
  function target(c) {
    // Steps in pairs (swing delays the second of each pair). The pair number wraps at 16 pairs (a whole pattern of
    // 8 or 16 steps), so every index is a small integer however long the clock has run. 1/8T counts from the bar.
    var b = G[2], n = A[4] | 0, last = 31;
    if (A[29] === 1) { var bar = E.B[7]; b -= Math.floor(b / bar) * bar; last = 11; }
    var q = b / A[3] * 0.5, fp = Math.floor(q), f = q - fp, sw = A[5], p;
    var pair = (fp - Math.floor(fp * 0.0625) * 16) | 0, idx;
    if (f < sw) { idx = pair * 2; p = f / sw; } else { idx = pair * 2 + 1; p = (f - sw) / (1 - sw); }
    var s = idx & (n - 1), nx = (idx >= last ? 0 : idx + 1) & (n - 1);
    var L = LV[s], g, c2;
    switch (SH[s]) {
      case 1: c2 = p * 1.6667; if (c2 > 1) c2 = 1; g = L * c2 * (2 - c2); break;          // pump: ducks at the step, back by 60 %
      case 2: g = L * p * p; break;                                                    // swell: rises through the step
      case 3: g = p < 0.12 ? L : L * Math.exp((0.12 - p) * 18); break;                 // blip: a short hit, then gone
      case 4: c2 = p * p * (3 - 2 * p); g = L + (LV[nx] - L) * c2; break;              // glide to the next step
      default: g = L;                                                                  // hard
    }
    G[c] = g;
  }
  function step(i) {
    D[0] = IO[0]; D[1] = IO[1];
    var kf = E.kFast;
    A[0] += (A[1] - A[0]) * kf;
    if (A[1] === 0 && A[0] <= 0.001) { A[2] = 1; return; }
    A[6] += (A[7] - A[6]) * kf;
    A[8] += (A[9] - A[8]) * kf;
    G[2] = B[0] + (B[3] + i - B[1]) * B[2];
    target(0);
    if (A[12] > 0) { G[2] -= A[12] * 0.5 * A[3]; target(1); } else G[1] = G[0];
    // Play moved the beat: glide there over GRID_HANDOFF (ASTRID's line-up), not the step's own ramp.
    if (A[25] !== B[4]) { if (A[25] >= 0) A[26] = GATE_HANDOFF * sr; A[25] = B[4]; }
    var k = A[11];
    if (A[26] > 0) { A[26] -= 1; if (A[27] < k) k = A[27]; }
    A[14] += (G[0] - A[14]) * k; A[15] += (A[14] - A[15]) * k;
    A[16] += (G[1] - A[16]) * k; A[17] += (A[16] - A[17]) * k;
    var d = A[15] - G[0];
    if (d < 1e-12 && d > -1e-12 && A[14] === G[0]) A[15] = G[0];
    d = A[14] - G[0]; if (d < 1e-12 && d > -1e-12) A[14] = G[0];
    d = A[16] - G[1]; if (d < 1e-12 && d > -1e-12) A[16] = G[1];
    d = A[17] - G[1]; if (d < 1e-12 && d > -1e-12 && A[16] === G[1]) A[17] = G[1];
    var xL = D[0], xR = D[1], yL, yR, dep = A[6], m = A[8];
    if (A[10] === 0) {
      yL = xL * (1 - dep * (1 - A[15]));
      yR = xR * (1 - dep * (1 - A[17]));
    } else {
      // Filter: the step opens a 12 dB/oct low-pass (TPT state-variable), cutoff on a log scale; coefs every 8 samples.
      if (A[22] <= 0) {
        A[22] = 8;
        A[23] = Math.tan(PI * GATE_FMAX * Math.pow(GATE_FMIN / GATE_FMAX, dep * (1 - A[15])) / sr);
        A[24] = A[12] > 0 ? Math.tan(PI * GATE_FMAX * Math.pow(GATE_FMIN / GATE_FMAX, dep * (1 - A[17])) / sr) : A[23];
      }
      A[22] -= 1;
      var R = A[13], g = A[23], a1 = 1 / (1 + g * (g + R)), v1, v2;
      v1 = a1 * (A[18] + g * (xL - A[19])); v2 = A[19] + g * v1;
      A[18] = 2 * v1 - A[18]; A[19] = 2 * v2 - A[19]; yL = v2;
      g = A[24]; a1 = 1 / (1 + g * (g + R));
      v1 = a1 * (A[20] + g * (xR - A[21])); v2 = A[21] + g * v1;
      A[20] = 2 * v1 - A[20]; A[21] = 2 * v2 - A[21]; yR = v2;
      if (A[18] > -LP_FLUSH && A[18] < LP_FLUSH) A[18] = 0;
      if (A[19] > -LP_FLUSH && A[19] < LP_FLUSH) A[19] = 0;
      if (A[20] > -LP_FLUSH && A[20] < LP_FLUSH) A[20] = 0;
      if (A[21] > -LP_FLUSH && A[21] < LP_FLUSH) A[21] = 0;
    }
    IO[0] = xL + (yL - xL) * m;
    IO[1] = xR + (yR - xR) * m;
    finish(IO, D, A);
  }
  return unitBase(14, step, set, clear, [A, LV, SH], settleAll);
}

// ---------------------------------------------------------------------------------------------------------------
// Crunch (nc-fx's own, 2026-11-23, for NYX's break tools; Peter: "much better - build it"): an old sampler's
// converter. A phase-accumulator sample-and-hold at Rate with no anti-alias filter (the S950 / SP-1200 grit: what is
// above half the rate folds back down), optionally a first-order hold (Steps: Smooth, a straight line from the last
// held value to the newest, one converter period late), then a mid-tread quantiser to Bits (no dither), then a 5 Hz
// one-pole DC blocker (a coarse quantiser leaves an offset). k: 0 on, 1 rate Hz (44100 and up: no rate reduction),
// 2 bits 4-16 (16: no quantising), 3 steps (0 hard, 1 smooth).
// Click safety: a Bits move crossfades the old depth into the new over 5 ms (no zipper step); a Rate move only
// changes the phase increment (the held value carries on); going from clean (44.1 kHz, 16-bit) to crunched or back
// crossfades the dry signal and the crunched one over 5 ms. Clean (both at the top) is the input exactly: no state,
// no rounding.
export var CRUNCH_FADE_S = 0.005;
export var CRUNCH_DC_HZ = 5;
export function unitCrunch(E) {
  var sr = E.sr, IO = E.IO, D = new Float64Array(2);
  // A: 0 on, 1 onT, 2 slept, 3 inc (rate / sr; 1 = every sample), 4 phase, 5-6 held L R, 7-8 previous held L R,
  // 9 smooth (1) or hard (0), 10 levels now (2^(bits-1); 0 = 16-bit, none), 11 levels before a Bits move, 12 the Bits
  // crossfade 0..1 (1 = done), 13 its step, 14-15 DC x1 L R, 16-17 DC y1 L R, 18 DC coef, 19 active (0 clean .. 1),
  // 20 active target, 21 the active ramp's step
  var A = new Float64Array(22);
  function init() {
    A.fill(0); A[3] = 1; A[12] = 1; A[13] = 1 / (CRUNCH_FADE_S * sr); A[18] = 1 - TWOPI * CRUNCH_DC_HZ / sr; A[21] = A[13];
  }
  init();
  function clear() { A[4] = 0; A[5] = 0; A[6] = 0; A[7] = 0; A[8] = 0; A[14] = 0; A[15] = 0; A[16] = 0; A[17] = 0; A[12] = 1; A[11] = A[10]; A[19] = A[20]; }
  function target() { A[20] = A[3] < 1 || A[10] > 0 ? 1 : 0; }
  function set(k, snap) {
    var x, q;
    if (k === 0) { x = E.V[0] ? 1 : 0; E.V[0] = x; if (x && A[2] === 1) { clear(); A[2] = 0; } A[1] = x; if (snap) A[0] = x; return true; }
    if (k === 1) {
      if (!(E.V[1] = 1000, E.V[2] = 192000, take(E))) return false;
      x = E.V[0];
      A[3] = x >= 44100 || x >= sr ? 1 : x / sr;
      target();
      if (snap) A[19] = A[20];
      return true;
    }
    if (k === 2) {
      if (!(E.V[1] = 4, E.V[2] = 16, take(E))) return false;
      x = Math.round(E.V[0]); E.V[0] = x;
      q = x >= 16 ? 0 : Math.pow(2, x - 1);
      if (q !== A[10]) {
        if (snap) { A[11] = q; A[12] = 1; }
        else { A[11] = A[12] < 1 ? A[11] : A[10]; A[12] = 0; }
        A[10] = q;
      }
      target();
      if (snap) A[19] = A[20];
      return true;
    }
    if (k === 3) {
      if (!(E.V[1] = 0, E.V[2] = 1, take(E))) return false;
      x = E.V[0] >= 0.5 ? 1 : 0; E.V[0] = x; A[9] = x;
      return true;
    }
    return false;
  }
  function settleAll() { settle(A, 0); }
  function step() {
    if (!begin(E, A, D)) return;
    var xL = D[0], xR = D[1];
    var a = A[19];
    if (a !== A[20]) {
      a = A[20] > a ? a + A[21] : a - A[21];
      if (a >= 1) a = 1;
      if (a <= 0) a = 0;
      if ((A[20] === 1 && a === 1) || (A[20] === 0 && a === 0)) a = A[20];
      A[19] = a;
    }
    if (a === 0) {
      // Clean: the input as it is. The converter waits empty, so crunching again starts fresh.
      A[4] = 0; A[5] = xL; A[6] = xR; A[7] = xL; A[8] = xR; A[14] = 0; A[15] = 0; A[16] = 0; A[17] = 0;
      IO[0] = xL; IO[1] = xR;
      finish(IO, D, A);
      return;
    }
    var sL, sR, ph;
    if (A[3] >= 1) { sL = xL; sR = xR; A[5] = xL; A[6] = xR; A[7] = xL; A[8] = xR; A[4] = 0; }
    else {
      ph = A[4] + A[3];
      if (ph >= 1) { ph -= 1; A[7] = A[5]; A[8] = A[6]; A[5] = xL; A[6] = xR; }
      A[4] = ph;
      if (A[9] === 1) { sL = A[7] + (A[5] - A[7]) * ph; sR = A[8] + (A[6] - A[8]) * ph; }
      else { sL = A[5]; sR = A[6]; }
    }
    // Quantise (mid-tread, no dither): round(s * q) / q, kept inside [-1, 1 - 1/q]; q = 0 is 16-bit (as it is).
    var q = A[10], yL = sL, yR = sR, top;
    if (q > 0) {
      top = 1 - 1 / q;
      yL = Math.round(sL * q) / q; if (yL > top) yL = top; else if (yL < -1) yL = -1;
      yR = Math.round(sR * q) / q; if (yR > top) yR = top; else if (yR < -1) yR = -1;
    }
    if (A[12] < 1) {
      // A Bits move: the old depth fades into the new over CRUNCH_FADE_S.
      var o = A[11], oL = sL, oR = sR, f = A[12];
      if (o > 0) {
        top = 1 - 1 / o;
        oL = Math.round(sL * o) / o; if (oL > top) oL = top; else if (oL < -1) oL = -1;
        oR = Math.round(sR * o) / o; if (oR > top) oR = top; else if (oR < -1) oR = -1;
      }
      yL = oL + (yL - oL) * f;
      yR = oR + (yR - oR) * f;
      f += A[13];
      A[12] = f >= 1 ? 1 : f;
    }
    // DC blocker: y = x - x1 + r * y1.
    var r = A[18];
    var dL = yL - A[14] + r * A[16], dR = yR - A[15] + r * A[17];
    A[14] = yL; A[15] = yR;
    if (dL > -LP_FLUSH && dL < LP_FLUSH) dL = 0;
    if (dR > -LP_FLUSH && dR < LP_FLUSH) dR = 0;
    A[16] = dL; A[17] = dR;
    IO[0] = a === 1 ? dL : xL + (dL - xL) * a;
    IO[1] = a === 1 ? dR : xR + (dR - xR) * a;
    finish(IO, D, A);
  }
  return unitBase(15, step, set, clear, [A], settleAll);
}

/** A new unit of type code t (UNIT) on env E. Allocates: call on the control path only. */
export function createUnit(E, t) {
  switch (t) {
    case 0: return unitDrive(E);
    case 1: return unitDelay(E);
    case 2: return unitPlate(E);
    case 3: return unitEq(E);
    case 4: return unitCompressor(E);
    case 5: return unitWidth(E);
    case 6: return unitFlanger(E);
    case 7: return unitChorus(E);
    case 8: return unitPhaser(E);
    case 9: return unitLowpass(E);
    case 10: return unitHighpass(E);
    case 11: return unitBandpass(E);
    case 12: return unitHall(E);
    case 13: return unitEnsemble(E);
    case 14: return unitGate(E);
    case 15: return unitCrunch(E);
  }
  return null;
}
