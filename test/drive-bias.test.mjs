// Drive Bias (Peter, 2026-12-10: "add the bias control"): tanh(u + B) - tanh(B), B = bias * 0.6, antialiased, then a
// 10 Hz DC blocker. Bias 0 renders as before (astrid-parity / bass-parity hold that bit for bit); bias adds even
// harmonics, no DC, in Smooth and Acid, through the fixed chain and the slot chain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFxDsp, FX_PARAM as P, FX_NPARAMS } from '../src/dsp.js';
import { compile, describeParams, PARAM_INDEX, NPARAMS } from '../src/params.js';

const SR = 48000, F0 = 375; // 128 samples per cycle at 48 kHz
const state = (dials) => ({ v: 1, chain: [{ type: 'drive', bypass: false, dials }] });

/** Render 1 s of a sine at amp through the fixed chain; return the last 0.5 s (settled). */
function render(dials, amp = 0.5) {
  const fx = createFxDsp(SR, { limiter: 'off' });
  fx.load(compile(state(dials)), 0, true);
  const L = new Float32Array(128), R = new Float32Array(128), out = [];
  for (let f = 0; f < SR; f += 128) {
    for (let i = 0; i < 128; i++) L[i] = R[i] = Math.sin((2 * Math.PI * F0 * (f + i)) / SR) * amp;
    fx.process(L, R, L, R, 128, f);
    if (f >= SR / 2) out.push(...L);
  }
  return Float64Array.from(out);
}
/** Magnitude of harmonic h (DFT bin at h * F0). */
function harm(x, h) {
  let re = 0, im = 0;
  for (let i = 0; i < x.length; i++) { const w = (2 * Math.PI * F0 * h * i) / SR; re += x[i] * Math.cos(w); im -= x[i] * Math.sin(w); }
  return (2 * Math.hypot(re, im)) / x.length;
}
const mean = (x) => x.reduce((a, b) => a + b, 0) / x.length;

test('Bias is engine parameter 27, dial "bias" 0–100 (default 0) in Drive', () => {
  assert.equal(P.DRIVE_BIAS, 27); assert.equal(FX_NPARAMS, 28); assert.equal(NPARAMS, 28);
  assert.equal(PARAM_INDEX.drive.bias, 27);
  const d = describeParams().find((x) => x.effect === 'drive' && x.key === 'bias');
  assert.ok(d && d.min === 0 && d.max === 100 && d.default === 0 && d.index === 27);
});

for (const curve of [0, 1]) {
  const name = curve ? 'Acid' : 'Smooth';
  test(`${name}: bias adds even harmonics and no DC; bias 0 has none`, () => {
    const flat = render({ drive_db: 12, curve });
    const warm = render({ drive_db: 12, curve, bias: 50 });
    const h1 = harm(flat, 1), h2flat = harm(flat, 2), h2 = harm(warm, 2), h3 = harm(warm, 3);
    assert.ok(h2flat < h1 * 1e-4, `symmetric: no 2nd harmonic (${(h2flat / h1).toExponential(2)})`);
    assert.ok(h2 > harm(warm, 1) * 0.02, `bias 50: 2nd harmonic at ${((20 * Math.log10(h2 / harm(warm, 1))) | 0)} dB`);
    assert.ok(h3 > 0, 'odd harmonics stay');
    assert.ok(Math.abs(mean(warm)) < 1e-3, `no DC after the blocker (${mean(warm).toExponential(2)})`);
    for (const v of warm) assert.ok(Number.isFinite(v));
  });
}

test('more bias, more 2nd harmonic', () => {
  const r = (b) => { const x = render({ drive_db: 12, bias: b }); return harm(x, 2) / harm(x, 1); };
  const a = r(20), b = r(60), c = r(100);
  assert.ok(a < b && b < c, `${a.toFixed(4)} < ${b.toFixed(4)} < ${c.toFixed(4)}`);
});

test('bias back to 0: the DC blocker settles and the drive renders as with no bias', () => {
  const fx = createFxDsp(SR, { limiter: 'off' }), ref = createFxDsp(SR, { limiter: 'off' });
  fx.load(compile(state({ drive_db: 12, bias: 80 })), 0, true);
  ref.load(compile(state({ drive_db: 12 })), 0, true);
  const L = new Float32Array(128), R = new Float32Array(128), L2 = new Float32Array(128), R2 = new Float32Array(128);
  let f = 0;
  const run = (n) => { for (let k = 0; k < n; k++, f += 128) { for (let i = 0; i < 128; i++) L[i] = R[i] = L2[i] = R2[i] = Math.sin((2 * Math.PI * F0 * (f + i)) / SR) * 0.5; fx.process(L, R, L, R, 128, f); ref.process(L2, R2, L2, R2, 128, f); } };
  run(200);
  fx.set(P.DRIVE_BIAS, 0, f);
  run(200);
  let worst = 0;
  for (let i = 0; i < 128; i++) worst = Math.max(worst, Math.abs(L[i] - L2[i]));
  assert.ok(worst < 2e-3, `close to the unbiased drive once settled (${worst.toExponential(2)})`);
});

test('slot chain (the Mix, NYX): the bias dial reaches the drive', async () => {
  const { createFxChainDsp } = await import('../src/chain.js');
  const { newSlot, slotProgram } = await import('../src/slots.js');
  const mk = (bias) => {
    const fx = createFxChainDsp(SR, { bypassMode: 'run', limiter: 'off' });
    fx.add(1, 'drive', 0);
    const slot = newSlot('drive');
    slot.dials.drive_db = 12; slot.dials.bias = bias; slot.bypass = false;
    for (const [k, v] of slotProgram(slot)) fx.set(1, k, v, 0, true);
    fx.set(1, 0, 1, 0, true);
    fx.order([1], 0, true);
    return fx;
  };
  const out = (fx) => {
    const L = new Float32Array(128), R = new Float32Array(128), o = [];
    for (let f = 0; f < SR; f += 128) { for (let i = 0; i < 128; i++) L[i] = R[i] = Math.sin((2 * Math.PI * F0 * (f + i)) / SR) * 0.5; fx.process(L, R, L, R, 128, f); if (f >= SR / 2) o.push(...L); }
    return Float64Array.from(o);
  };
  const flat = out(mk(0)), warm = out(mk(60));
  assert.ok(harm(flat, 2) < harm(flat, 1) * 1e-4, 'bias 0: no 2nd harmonic');
  assert.ok(harm(warm, 2) > harm(warm, 1) * 0.02, `bias 60: a 2nd harmonic (${(harm(warm, 2) / harm(warm, 1)).toFixed(3)})`);
});

// Peter, 2026-12-11: "moving the bias adjuster results in a lot of noisy crackling". The antialiasing state must use
// the bias of the sample it divides with; a moving bias must render as smoothly as a still one.
test('Smooth: moving the bias does not crackle (no output spikes while it sweeps)', () => {
  const fx = createFxDsp(SR, { limiter: 'off' });
  fx.load(compile(state({ drive_db: 18, bias: 0 })), 0, true);
  const L = new Float32Array(128), R = new Float32Array(128);
  let peak = 0, prev = 0, jump = 0;
  for (let f = 0, n = 0; f < SR; f += 128, n++) {
    // a hand on the slider: a new value every block, 0 -> 100 -> 0
    const b = f < SR / 2 ? (200 * f) / SR : 200 - (200 * f) / SR;
    fx.load(compile(state({ drive_db: 18, bias: Math.round(b) })), f, false);
    for (let i = 0; i < 128; i++) L[i] = R[i] = Math.sin((2 * Math.PI * 110 * (f + i)) / SR) * 0.5;
    fx.process(L, R, L, R, 128, f);
    for (let i = 0; i < 128; i++) {
      peak = Math.max(peak, Math.abs(L[i]));
      if (f + i > 0) jump = Math.max(jump, Math.abs(L[i] - prev));
      prev = L[i];
    }
  }
  assert.ok(peak < 1.5, `peak ${peak.toFixed(3)}`);
  assert.ok(jump < 0.1, `largest sample-to-sample step ${jump.toFixed(3)} (a 110 Hz drive moves < 0.1)`);
});
