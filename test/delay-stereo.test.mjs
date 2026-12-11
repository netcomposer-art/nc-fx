// The delay's left-right controls (Peter, 2026-11-30, mockup approved "Approved - go"): Ping-pong, Offset, Width.
// Their defaults (Off, 0, 100 %) render what the delay rendered before, sample for sample, in Insert and in Send.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFxDsp } from '../src/dsp.js';
import { compile, defaultState } from '../src/params.js';
import { SR, identical } from './helpers.mjs';

function program(dials) { const s = defaultState(); s.chain[1].bypass = false; Object.assign(s.chain[1].dials, dials); return compile(s); }
function run(prog, inL, inR, bpm = 120) {
  const fx = createFxDsp(SR); fx.setTempo(bpm, 0, true); fx.load(prog, 0, true);
  const n = inL.length, oL = new Float32Array(n), oR = new Float32Array(n);
  for (let o = 0; o < n; o += 128) {
    const e = Math.min(n, o + 128);
    fx.process(inL.subarray(o, e), inR.subarray(o, e), oL.subarray(o, e), oR.subarray(o, e), e - o, o, null);
  }
  return [oL, oR];
}
const impulse = (n, at = 0) => { const x = new Float32Array(n); x[at] = 0.5; return x; };
const sine = (n, hz) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin(2 * Math.PI * hz * i / SR));
const peakAt = (o, a, b) => { let k = a, m = 0; for (let i = a; i < b; i++) if (Math.abs(o[i]) > m) { m = Math.abs(o[i]); k = i; } return [k, m]; };
const energy = (o, a, b) => { let s = 0; for (let i = a; i < b; i++) s += o[i] * o[i]; return s; };

test('the defaults are the delay as it was: an older (24-value) program renders the same samples, Insert and Send', () => {
  const l = sine(48000, 220), r = sine(48000, 330);
  for (const mode of [0, 1]) {
    const p = program({ mode, mix: 50, feedback: 60, tone: 60, low_cut: 120 });
    assert.deepEqual(Array.from(p.slice(24)), [0, 0, 0, 0]); // + DRIVE_BIAS (27) at 0
    const old = p.slice(0, 24);
    const [aL, aR] = run(p, l, r), [bL, bR] = run(old, l, r);
    assert.ok(identical(aL, bL) && identical(aR, bR), `mode ${mode}`);
  }
});

test('Ping-pong: a hit bounces left, right, left at the delay time (1/8 at 120 bpm = 12000 samples)', () => {
  const x = impulse(60000);
  for (const mode of [0, 1]) {
    const [l, r] = run(program({ mode, mix: 100, feedback: 60, delay_beats: 0.5, pingpong: 1 }), x, x);
    const win = (k) => [k * 12000 - 200, k * 12000 + 200];
    assert.ok(peakAt(l, ...win(1))[1] > 0.2 && peakAt(r, ...win(1))[1] < 1e-4, `first echo on the left only (mode ${mode})`);
    assert.ok(peakAt(r, ...win(2))[1] > 0.1 && peakAt(l, ...win(2))[1] < 1e-4, `second on the right only (mode ${mode})`);
    assert.ok(peakAt(l, ...win(3))[1] > 0.05 && peakAt(r, ...win(3))[1] < 1e-4, `third on the left (mode ${mode})`);
  }
});

test('Offset: the right echo comes later by its share of a 1/32 note (100 % at 120 bpm = 3000 samples)', () => {
  const x = impulse(40000);
  for (const [offset, extra, mode] of [[100, 3000, 1], [50, 1500, 1], [100, 3000, 0]]) {
    const [l, r] = run(program({ mode, mix: 100, feedback: 0, delay_beats: 0.5, offset }), x, x);
    assert.equal(peakAt(l, 10000, 20000)[0], 12000);
    assert.equal(peakAt(r, 10000, 20000)[0], 12000 + extra, `offset ${offset}`);
  }
});

test('Width: 0 % puts the echoes in the centre, 200 % spreads them, and the dry sound is untouched', () => {
  const l = sine(48000, 220), r = sine(48000, 330);
  const side = ([a, b]) => { let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2; return s; };
  const wet = (width) => run(program({ mode: 1, mix: 100, feedback: 30, width }), new Float32Array(48000).map((_, i) => (i < 6000 ? l[i] : 0)), new Float32Array(48000).map((_, i) => (i < 6000 ? r[i] : 0)));
  const [nL, nR] = wet(0);
  // After the dry burst (it ends at 6000), only echoes: with width 0 they are the same on both sides.
  let d = 0;
  for (let i = 7000; i < 48000; i++) d = Math.max(d, Math.abs(nL[i] - nR[i]));
  assert.ok(d < 1e-6, `width 0: ${d}`);
  const tail = (o) => [o[0].subarray(7000), o[1].subarray(7000)];
  assert.ok(side(tail(wet(200))) > 1.8 * side(tail(wet(100))));
  // The dry burst itself is the same at any width.
  const [a] = wet(200), [b] = wet(100);
  assert.ok(energy(a, 0, 6000) > 0 && Math.abs(energy(a, 0, 6000) - energy(b, 0, 6000)) < 1e-9);
});
