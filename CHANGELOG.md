# Changelog

## Unreleased

**Drive Bias: no crackle while it moves** (Peter, 2026-12-11: "moving the bias adjuster results in a lot of noisy
crackling"). Smooth's antialiasing divides F(u) − F(u_prev) by u − u_prev; F_prev had been worked out with the previous
sample's bias, so a moving bias (and the tail of its 20 ms smoothing) left a mismatch that tiny input steps near the
peaks blew up into spikes. While the bias changes, F_prev is now worked out again with the current bias (state slot 32).
A still bias, bias 0 and Acid render as before. `test/drive-bias.test.mjs` sweeps the bias under a 110 Hz tone: the
largest sample-to-sample step was 0.586, now under 0.1.

**Drive Bias** (Peter, 2026-12-10: "add the bias control"): a dial under the Drive's More, 0–100 % (default 0), engine
param 27 (`DRIVE_BIAS`; `FX_NPARAMS` 28; the drive unit has 9 params). The curve becomes tanh(u + B) − tanh(B) with
B = bias × 0.6 (antialiased: its antiderivative is logcosh(u + B) − tanh(B)·u), so the drive adds even harmonics, the
warmer, tube- and tape-like side of saturation; a 10 Hz DC blocker, blended in with the bias, takes out the offset the
asymmetry makes. Smooth and Acid. At 12 dB of drive: 2nd harmonic −25 dB at 25 %, −19 dB at 50 %, −13 dB at 100 %;
the level drops 1 dB at most. At 0 the drive runs its earlier code: older programs and saves render sample for sample
(`test/drive-bias.test.mjs`; astrid-parity and bass-parity unchanged).

**Delay left-right** (Peter, 2026-11-30, mockup approved "Approved - go"): three dials under the Delay's More, engine
params 24–26 (`DELAY_PINGPONG`, `DELAY_OFFSET`, `DELAY_WIDTH`; `FX_NPARAMS` 27; the delay unit has 13 params).
- **Ping-pong** (Off / On): the input (both sides summed) goes into the left line and each line feeds the other, so a
  hit bounces left, right, left at the delay time. Insert and Send.
- **Offset** (0–100 %): the right side's echoes come later by that share of a 1/32 note at the tempo (glides with the
  time; readout "right +16 ms").
- **Width** (0–200 %, 100 = as before): the echoes from centred to extra wide (mid/side on the wet only; the dry sound
  and the feedback are untouched). Its engine value is the change from 100 % (−1 … +1), so an older program's missing
  value plays as before.
- At Off / 0 / 100 % the delay runs its earlier code: older programs and saves render sample for sample
  (`test/delay-stereo.test.mjs`). `dsp: { div, add }` is a new dial law form (value / div + add).

**Crunch** (2026-11-23, for NYX's break tools: Peter approved the clips, "much better - build it"): an old sampler's
converter, nc-fx's own, in Add right after Gate (Delay, Reverb, Hall, Ensemble, Gate, Crunch, Flanger, ...). Unit
code 15; plugin unit codes now start at 16 (`PLUGIN_BASE`; run-time only, never saved).

- **Dials:** Rate (0–100 on a log law, 4 kHz … 44.1 kHz; 78 is 26 kHz) and Bits (4–16); under More: Steps (Hard,
  Smooth). A new Crunch starts at 26 kHz, 12-bit (SP-1200-ish).
- **DSP:** a phase-accumulator sample-and-hold at Rate with no anti-alias filter (a 1 kHz sine at 6 kHz folds to 5 kHz,
  14 dB down), Smooth a first-order hold (one converter period late), then a mid-tread quantiser (round, no dither:
  6 dB a bit), then a 5 Hz one-pole DC blocker (under −100 dBFS of offset at 6 kHz / 4-bit).
- **Clean at the top:** 44.1 kHz (at any context rate) and 16-bit play the input exactly, sample for sample.
- **No clicks from the dials:** a Bits move crossfades the old depth into the new over 5 ms; a Rate move only changes
  the phase increment (the held value carries on); clean to crunched and back crossfades over 5 ms. On/off is the
  usual bypass.
- 0 B allocation, no denormal creep; CPU in the table below. A new readout format, `khz` ("26.0 kHz").

**Gate** (Peter's go on the mockups, 2026-11-06): a tempo-synced step volume / filter shaper, nc-fx's own, in Add
right after Ensemble (Delay, Reverb, Hall, Ensemble, Gate, Flanger, ...). Unit code 14; plugin unit codes now start
at 15 (`PLUGIN_BASE`; run-time only, never saved).

- **Dials:** Rate (1/4, 1/8, 1/16, 1/8T), Swing, Depth, Mix; under More: Steps (8 or 16), Mode (Volume or
  Filter), Smooth (1–20 ms), Spread, Resonance. Each of 16 steps has a level (0–100 %) and a shape (Hard, Pump,
  Swell, Blip, Glide).
- **Saves:** a Gate slot carries `pattern: { levels: [16], shapes: [16] }` (`src/gate.js` cleans it: out-of-range
  values clamp, missing ones are Ducker's). Other slots never get one; old saves load exactly as before.
- **Starting patterns** (`GATE_PATTERNS`): Ducker (where a new Gate starts), Tide, Stutter, Lope, Embers, Sieve.
  No make-up gain (Peter: Trim is the answer).
- **1/8T** restarts the pattern every bar (12 steps a bar; with 16 steps, 13–16 don't play).
- **The beat clock.** The slot engine has one: it runs at the tempo from construction (a Gate moves while the
  transport is stopped), `setBeat(beat, at)` lines it up on Play (Gates glide there in 10 ms), `freeRun(at)` lets it
  run free on Stop, `setBar(beats)` sets the bar. `followClock` sends all three. The worklet reports the clock to
  the main thread when it changes (`{t: 'clk'}`); `beatAt(time)` reads it back for a playhead (`gateStepAt`).
- **API:** `setPattern`, `getPattern`, `setGatePattern` on a slot core; the pattern helpers from
  `@netcomposer/nc-fx/gate` and the main entry. The panel (`ui.js`) shows a Pattern select on a Gate card.
- Always sleeps when fully bypassed. 0 B allocation (line-ups and pattern changes included), no denormal creep, about
  4–12 µs per 128-frame block over an empty chain (heaviest: Filter with Spread 100 %).

**Fix found on the way** (no change to any sample):

- **Hall allocated on the audio path:** about 4 KB a block (two boxed numbers a sample: its diffuser outputs started
  as `undefined`). Now 0 B. The heap-delta gate had let it through because it takes the best of its windows.

**Hall and Ensemble** (Peter's mockup, 2026-11-05): two new effects, nc-fx's own (not ASTRID's), in Add right after
Reverb (Delay, Reverb, Hall, Ensemble, Flanger, Chorus, ...). Catalog entries carry `own: true`; ASTRID's saves leave
them out and list them in `lossy` (`toAstridHacks`), as plugins.

- **Hall** (`hall`): Size, Decay 0.5–12 s, Pre-delay 0–250 ms, Tone (shown as a frequency), Mix; under More: Low cut,
  Width, Motion. Defaults Size 60 %, Decay 3.5 s, Pre-delay 20 ms, Tone 7.0 kHz, Mix 25 %, Low cut 120 Hz, Width 100 %,
  Motion 30 %. A diffused, modulated 8-line FDN; Decay is the T60 at 500 Hz.
- **Ensemble** (`ensemble`): Rate, Depth, Width, Mix 50 %; under More: Voices (3 or 6), Vibrato. A string-machine
  ensemble: slow and fast LFOs, voices 120° apart.
- Both always sleep when fully bypassed (as `bypassMode: 'hold'`, whatever the chain's mode) and start from silence
  when switched back on. Engaging either at its default mix changes the level by under 0.5 dB (pads, noise).
- Unit codes 12 (`hall`) and 13 (`ensemble`); plugin unit codes now start at 14 (`PLUGIN_BASE`; run-time only,
  never saved).

**Local plugins and a ceiling** (feat/local-plugins, for the Studio's local plugins):

- `loadPluginFiles(ctx, { manifest, dsp, dspName? }, { moduleUrl, url? })` loads a plugin from its two files'
  text, no network (for files picked on the user's computer). Slots save it as `url: 'local:<id>'`; slot states
  now keep `local:<id>` URLs as well as http(s) ones. `MAX_DSP_BYTES` (256 KB) is exported.
- **Ceiling.** A plugin's output is held within ±4 (+12 dBFS, `PLUGIN_CEILING`, the checker's level limit) on
  top of the guard (throw, NaN, infinity, ±64 runaway). No change for a plugin that passes the checker, and none
  with no plugin in the chain (Peter 2026-11-02: the +12 dBFS cap stays).
- **Loop guard** (Peter 2026-11-02: "yes" to a watchdog). `guardLoops(src)` (`src/loop-guard.js`) adds a
  check to every `while`, `do ... while` and `for` loop in a plugin's DSP before it runs (text inserted only, line
  numbers kept). In the worklet a call that loops past its budget (100 ms for `process`, `set`, `reset`; 1000 ms
  for `create` and top-level code) is stopped: new error code 6 (`PERR_HANG`, "It got stuck in a loop, so it was
  stopped."), the slot becomes a wire and the rest of the mix plays on. The checker runs the same guard and says
  so (`nan-inf` with a loop hint).
- **`watchAudioStall(ctx, opts)`** (`src/watchdog.js`): a main-thread watch for a context whose clock stopped
  (a hang the loop guard can't see). Reports once per stall, never touches the context.
- **Checker time limit** (Peter 2026-11-02: "add a time limit to each check"). `nc-fx-check` runs each check
  that runs the plugin's code in a worker thread (the allocation gate in its child process, the browser check in
  its Chromium page) and stops it after `--timeout` seconds (default 5). A stopped check fails with "Timed out
  after 5 s: the plugin may hang (for example a regular expression that never finishes)", the remaining checks
  still run and the exit code is 1. Before, a hang the loop guard can't see (a backtracking regular expression)
  hung the checker for good. New fixture `test/fixtures/plugins/stuck-regex`.
- **Stale code.** `loadPlugin`, `loadPluginFiles` and `loadListedPlugin` resolve with `stale: true` when the same
  id and version was already loaded with different code (the worklet keeps the first until a reload). A version
  clash throws with `err.reload === true`.

**Insert plugins** (feat/plugins, Peter 2026-11-01: "Do it"):

- **The contract.** A plugin is `plugin.json` (`ncPlugin: 1`, id, name, version, author, licence, params with
  WAM 2.0's field names) and one DSP script for the AudioWorklet that calls `registerNcFxPlugin({ id, version,
  params, create(sampleRate) })`. JSON Schemas in `schema/`, types in `src/plugin.d.ts` and
  `src/plugin-worklet.d.ts`, the guide in `docs/plugins.md`.
- **Main thread** (`src/plugin.js`, also from the index): `validateManifest`, `registerPlugin` (a catalog entry
  `plugin:<id>` in CATALOG's shape: `catalogEntry`, `pluginEntries`, `onPluginEntry`; never in CATALOG or
  CATALOG_MENU), `loadPlugin(ctx, url, { integrity })` (https, or http on localhost; the fetched bytes run from a
  Blob URL), `fetchRegistry`, `validateRegistry`, `loadListedPlugin` (sha256 for both files), `sha256Integrity`,
  `toWamDescriptor`, `toWamParameterInfo`, `PLUGIN_ERRORS`.
- **Slot chain.** A plugin slot keeps `plugin: { id, version, url, name }` in v2 state. A slot whose plugin isn't
  registered loads as saved and plays as a wire (`getChain()[i].plugin.status: 'missing'`), and joins click-free
  when the plugin registers. ASTRID exports leave plugin slots out (reported in `lossy`).
- **Worklet** (`src/plugin-host.js`, `src/chain.js`): a registered plugin is one more unit type. With one in the
  order playing, `renderPlug()` runs the chain stage by stage in runs of up to 128 frames (built-in boxes sample by
  sample, as before; a reorder's swap lands at the end of a run). The plugin unit does the On/Off crossfade
  (bypassed = bit-exact input), `'hold'` sleep, subnormal flush, and a guard: a throw, NaN, infinity or a sample past
  ±64 stops the plugin, passes the slot's input and posts `{ t: 'perr' }` once; the chain reports `status: 'failed'`.
- **Zero cost.** With no plugin in a chain, the worklet renders exactly what 085e5b0 rendered
  (`test/plugin-zero-cost.test.mjs`, against that build's `dist/worklet.js`, through adds, reorders, removes, dials,
  bypass, tempo, clears and meters).
- **Checker:** `nc-fx-check <folder | plugin.json | URL> [--json] [--browser]` (`scripts/check-plugin.mjs`, the
  package's `bin`): manifest, DSP file, registration vs manifest, create/set at every edge, NaN / infinity / level /
  subnormal output over 6 signals x 15 settings, input untouched, runaway tails, clicks on dial jumps, block sizes,
  CPU per block against a budget, denormal slowdown, allocation (heap-delta gate in a child process), bypass
  through the real worklet engine, and (with Playwright) a real AudioWorklet in Chromium. PASS / FAIL lines with a
  fix each; exit 1 on a failure.
- CI runs the checker on the tremolo fixture, in Chromium too.
- Tests: `test/alloc.test.mjs`'s GC-count gate counts only GCs that start while the engine renders (it also heard
  the forced gc() before the window and the test runner after it, and failed on the CI runners on main too); the
  checker's tests run after the main suite (`test/checker/`), not beside its gates.

**EQ graph** (ui/eq-graph, Peter 2026-11-01: "a real-time visualizer ... that shows the frequency cuts and boosts"):

- `@netcomposer/nc-fx/eq` (also from the index): `eqResponse(dials, sampleRate, freqs)` (the combined curve and each
  band's own, in dB, from the engine's own RBJ coefficients; test/eq.test.mjs measures the slot engine's impulse
  response against it within 0.1 dB), `eqBands`, `eqCoefficients`, `eqPatchDials` / `eqResetDials` (a graph drag
  or key as dial values, rounded to their steps), `fxSpectrum(fx)` (one shared AnalyserNode on a chain's output,
  connected only while a graph has it open) and `eqGraph(fx, ref, { id, set, help })`, the nc-ui kit's `eqGraph`
  control as plain data. The audio path is unchanged.

**ASTRID's whole Hacks catalog, movable slots, ASTRID's saves, kit FX cards** (fx/astrid-catalog):

- **Every ASTRID hack.** EQ, compressor, width, flanger, chorus, phaser, and the hidden low-, high- and band-pass
  filters (old presets load, play, show and can be removed; not offered in Add), ported from ASTRID's shipped
  worklet (NetComposer-Synth 7292c57). Bit-identical to it at every type's defaults, dial ends and random dials, in
  40 random three-hack chains, with every dial moved while playing, and through tempo changes.
- **ASTRID's chain model.** `createFxCore(ctx, { slots })` (and `createFxChainDsp` from `/chain`): up to N effects
  (default 3, max 8) of any type in any order; `addEffect`, `removeEffect`, `moveEffect`, `getChain`, `toAstrid`.
  Add, remove and reorder follow ASTRID's `ncChainAdd` / `Order` / `Keep` / `Fade` (a 4 ms chain fade, no click),
  bit-identical to ASTRID fed the same edits, through the real worklet too. The fixed chain is unchanged.
- **State v2** (`/slots`): `{ v: 2, chain }`. Loads ASTRID's saved hacks exactly as `sanitizeHacks` does, its
  widgets and the site's schema-2 documents (laws inverted exactly), and v1; exports back to ASTRID's shape and
  schema 2, losslessly for anything ASTRID can hold (the rest is reported).
- **Catalog** (`/catalog`): every effect's dials as plain data (labels, ranges, defaults, options, laws, readout
  formats including tempo-dependent ones), checked against `hacks.ts` at every dial value; `formatDial`,
  `describeCatalog`, `CATALOG_MENU`. `EFFECTS` is derived from it (all readouts and `describeParams()` unchanged).
- **Panel on the nc-ui kit.** Each effect is the kit's FX card (`.nc-ui-fx`, `role="switch"` On / Off, kit fields,
  "More" for nc-fx's own dials), styled by the live nc-ui sheet; nc-ui is not imported. With `slots`, ASTRID's Hacks
  panel: "Add a hack", ▲ ▼ and × per card, the limiter line. The panel's own CSS is nc-ui custom properties only.
  The On / Off control is now a switch (`aria-checked`, was a button with `aria-pressed`).
- **Module shading (Peter).** The FX stack steps darker top to bottom as ASTRID's VCO → VCF → VCA modules do left to
  right, on nc-ui's stack ramp: the panel (the kit's inset section) is stack-1, the cards stack-2, -3, -4 by position
  (the fixed chain too), re-shading at once on add, remove or move; the Add row and limiter line stay on stack-1.
  The browser tests load a pinned copy of the nc-ui sheet (north-star 0f26793) and check the computed backgrounds.
- **Engine.** Drive, delay and plate are now instantiable units (`src/units.js`) shared by both chains; no change in
  sound (every parity test bit-identical). Heap-delta gates: 0 B for every effect with its dials, bypass and tempo
  moving; adding / reordering costs at most a few boxed numbers per add on the control path, no GC. 60 s denormal
  gates for every effect. `core.limiter` tells the panel which limiter runs.
- Docs: "Differs from ASTRID" covers the new effects and the slot chain's edges.


- Docs: "Differs from ASTRID" now lists that the instant `clear()` leaves the limiter alone (ASTRID's
  `ncChainClear` rebuilds it), and the drive dip is described correctly: it happens when `drive_db` moves off 0
  with the drive on, not when the drive is switched on (Zeta).

## 0.1.0 (unreleased)

API approved by Zeta's review, 2026-10-27. Changes from that review:

- **Transparent defaults.** `limiter` defaults to `'off'` (was `'lookahead'`) and `preGain` to `1` (was `0.8`), so
  both are opt-in. With everything bypassed and default options, the chain is bit-identical to its input, and
  `latencySamples` is 0. The README lists each app's choice (Rhythm `limiter: 'soft'`; ASTRID and Bass
  `limiter: 'lookahead', preGain: 0.8`).
- **`bypassMode: 'run'` is the default** (was `'hold'`): bypassed effects keep running, so tails ring out as in
  ASTRID. `'hold'` is opt-in.
- **Calls before ready are queued.** `setParam`, `setState`, `setTempo` and `clear` made before the worklet is
  ready are replayed in call order when it starts: future times exactly, past or untimed ones clamped to now.
  They are no longer folded into the starting state (or dropped).
- Naming is unchanged: `createFxCore(ctx)` is the node, `createFxDsp(sampleRate)` is the engine.
- Main-thread meters are planned with the next batch of effects.

Changes from Zeta's second review and Petra's performance review (2026-10-28):

- **Allocation-free events.** `set`, `setTempo`, bypass and `clear` no longer allocate on the audio thread (they
  did: about 77, 189 and 37 B per call). The API only stages into typed arrays; the queue work runs in code that
  `process()` keeps optimised. A heap-delta gate holds 0 B per window; the GC-count test stays.
- **Denormals.** Smoothers snap onto their target within 1e-30 once per block, so silence can't decay into
  subnormal doubles (µs/block used to climb 1.7× in `'run'` and 3.3× in `'hold'` after ~15 s of silence).
- **Clock time.** `followClock` takes `{mapper}` (nc-clock's `AudioClockMapper`) or `{toAudioTime}`, gives a late
  joiner the tempo playing now, and on a `'shared'` clock without a mapping applies changes at once with a warning.
  Times more than 600 s ahead are refused everywhere (one warning), and a full engine queue applies its earliest
  events early instead of dropping any. The README example converts with `toContextTime`.
- `clear({at, fadeMs})` fades the wet out and back in; the instant `clear()` no longer resets the limiter, so the
  lookahead keeps its dry signal (it zeroed 72 samples).
- `maxDelaySeconds` option; `describeParams()` and `FORMATS`; `compile` and `dialToDsp` from the main entry;
  `load()` skips unchanged values; the pre-ready queue is capped at 256 (then folds); `mount()` can't leak a
  panel when `dispose()` runs first; `NOTICE.md` is published.

Peter's answers and Zeta's re-review (2026-10-28):

- **`'soft'` limiter has a knee.** Exactly linear (bit-transparent) up to −6 dBFS, then a C1 curve toward −1 dBFS;
  it was a full-range tanh (−0.19 dB at −12 dBFS, −0.66 dB at −6, RMS). The lookahead limiter was checked: it is
  already unity below its ceiling, so it is unchanged.
- **Smooth bypass crossfade.** The fade lands on its endpoint with zero slope (smoothstep) instead of stepping at
  0.999/0.001. Differs from ASTRID only while a bypass change is fading (see the README's "Differs from ASTRID").
- **Full queue.** An event due before the head of a full queue (or now) is applied by itself instead of pushing the
  head out early, which could undo a later change (mix 0.8 at frame 10000, then 0.2 now, used to end at 0.2).
- The drive's one-sample dip when `drive_db` moves off 0 (drive on) stays as in ASTRID (Peter's call).

First cut:

- First cut, extracted from ASTRID (NetComposer-Synth 024f200): drive, tempo-synced delay and plate reverb,
  followed by a lookahead or soft limiter.
- `createFxCore` (Web Audio nodes), `createFx` (the core plus a lazy panel), `createFxDsp` (an engine to embed in
  your own worklet), and the nc-clock tempo adapters.
- State `{v: 1, chain}`, with migration from ASTRID's saved hacks arrays.

After the first merge (main 3242a05), toward what Bass still needs (design approved by Zeta, 2026-10-28):

- **Mod input (plumbing only).** `createFxCore(ctx, { modInput: true })` adds `fx.modInput`, a mono GainNode
  into the worklet's second input, for a control signal such as Bass's accent CV. Engines embedded in your own
  worklet take it as an optional 7th `process()` argument. Nothing is routed from it yet: the output is
  bit-identical with it absent, present and silent, or present and moving, and the default is unchanged (no
  `modInput`, one input). The depth dials come in the next PRs.
- **Acid drive, drive tone, accent depths.** Four new drive dials (engine indexes 14–17; describeParams now lists
  18): `curve` Smooth (ASTRID's, the default) or Acid (ASTRID-Bass's drive, bit-exact against Bass 3608858's
  `fx-dsp.ts`, with float32 rounding at its output for that, Acid only); `tone` 0–100, Bass's one-pole low-pass
  after the shaper, 100 = off (default); `mod_drive` and `mod_tone` −100…+100 %, the depths of mod routes 0 and 1
  (accent → drive per sample, accent → tone at block rate on an absolute 128-frame grid). In Acid, `drive_db` takes
  0.1 dB steps (`stepWhen` in describeParams) so Bass's amounts round-trip within 0.0065; Smooth keeps whole dB, and
  `setParam('drive', 'curve', 0)` re-rounds it (posted and notified). At the defaults the engine runs the old code:
  ASTRID parity is bit-identical and old states load unchanged.
  After Zeta's review of PR B: with depths set, no CV (or one shorter than the block) is read as a silent CV, so it
  sounds exactly like a connected but silent `modInput` (the depths were zeroed instead, which skipped the mod paths);
  a NaN or infinite CV sample counts as 0, like the audio input (one could stick in the tone low-pass and everything
  after it until `clear()`); `load()` of a shorter program fills the remaining indexes with their defaults.
- **Delay: tone, low cut, Send mode, send + accent, 1/32, Free time.** Six new delay dials (engine indexes 18–23;
  describeParams now lists 24): `tone` 0–100 (a one-pole low-pass at 800 Hz·2^(4·tone/99), 100 = off, default) and
  `low_cut` 0–1000 Hz (one-pole high-pass, 0 = off, default), both on the tap inside the feedback loop; `mode` Insert
  (ASTRID's equal-power wet/dry, default) or Send (dry + mix × wet, Bass's); `send` 0–100 % (default 100) and
  `mod_send` −100…+100 % (mod route 2, per sample); `beats_free` 0–2 beats (0 = off, default; otherwise 0.125–2,
  kept exactly, overriding the Timing select through the same 80 ms glide, without ASTRID's 0.1 ms rounding).
  Timing gains 1/32 (so a saved value under 3/16 now lands on 1/32). Send renders ASTRID-Bass 3608858's delay
  bit-exact (its read and interpolation order, float32 line and output). The panel shows Free time as a free value
  and dims Timing while it overrides. At the defaults the engine runs the old code: ASTRID parity is bit-identical.
- **Mod input notes (Zeta's PR A review).** A never-connected `fx.modInput` feeds silence, not `null`, which renders
  bit-identical to no mod at any depth (tested in Node and Chrome); `'discrete'` keeps channel 0 of a stereo source
  (the README shows the splitter wiring). `npm run size` labels KiB and prints exact bytes.
