// Tests for the weekly burn-pace estimator.
//
// Every case here is a failure that actually shipped. The estimator cannot
// crash — it is wrapped in try/catch and the status bar must never break over
// it — so the only way it fails is by rendering a plausible wrong number, which
// nothing notices. That is what these pin down.
//
// Plain node, no framework: run with `npm test`.

const assert = require('assert');
const pace = require('../out/pace.js');

const HOUR = 3600e3;
const MIN = 60e3;

let passed = 0;
const failures = [];

function test(name, fn) {
  try { fn(); passed++; }
  catch (e) { failures.push([name, e]); }
}

const near = (actual, expected, tol, what) =>
  assert.ok(Math.abs(actual - expected) <= tol,
    `${what}: expected ${expected} ±${tol}, got ${actual}`);

// ── Sample synthesis ──

// Builds a run of samples. `w` and `h` are functions of the elapsed hours, so a
// case can describe a shape (climbing, flat, sawtooth) instead of a list.
function run({ from, hours, pollSec = 120, w, h = () => 0, r, jitterMs = 0 }) {
  const out = [];
  const step = pollSec * 1000;
  for (let t = from; t <= from + hours * HOUR; t += step) {
    const el = (t - from) / HOUR;
    const s = { t, w: Math.floor(w(el)), h: Math.floor(h(el)) };
    if (r !== undefined) {
      // Sub-second noise, the way the API actually stamps resets_at.
      s.r = r + (jitterMs ? Math.floor(Math.random() * jitterMs) - (jitterMs >> 1) : 0);
    }
    out.push(s);
  }
  return out;
}

const T0 = Date.UTC(2026, 8, 1, 6, 0, 0);
const RESET_A = T0 + 7 * 24 * HOUR;

// ── Burn: window identity ──

test('microsecond noise in resets_at does not zero the burn', () => {
  // The shipped bug: resets_at comes back as …59.715019 on one call and
  // …59.714992 on the next, so comparing raw values made every sample its own
  // window and the net-per-window burn came out a flat zero.
  const samples = run({
    from: T0, hours: 30, w: el => el, r: RESET_A, jitterMs: 1000,
  });
  const span = pace.measureSpan(samples, T0, T0 + 30 * HOUR);
  near(span.burn, 30, 1, 'burn across a single jittery window');
});

test('a real window rollover starts a new segment', () => {
  const a = run({ from: T0, hours: 20, w: el => el, r: RESET_A });
  const b = run({ from: T0 + 21 * HOUR, hours: 10, w: el => el, r: RESET_A + 7 * 24 * HOUR });
  const span = pace.measureSpan([...a, ...b], T0, T0 + 31 * HOUR);
  near(span.burn, 30, 1, 'burn across two windows');
});

// ── Burn: resets vs revisions ──

test('an out-of-band reset inside a window keeps the burn before it', () => {
  // Observed 04.09.2026: 48% → 0% with resets_at untouched. The quota was
  // handed back, but the work happened — it must stay in the rate.
  const before = run({ from: T0, hours: 24, w: el => el * 2, r: RESET_A });
  const after = run({ from: T0 + 25 * HOUR, hours: 10, w: el => el, r: RESET_A });
  const span = pace.measureSpan([...before, ...after], T0, T0 + 35 * HOUR);
  near(span.burn, 58, 2, 'burn across a mid-window reset (48 + 10)');
});

test('a downward revision is absorbed, not counted as burn', () => {
  // Observed 01.09.2026: 6% → 2% mid-window during continuous work. Summing
  // upward ticks would keep the inflated reading in the total forever.
  const climb = run({ from: T0, hours: 6, w: el => el, r: RESET_A });
  const corrected = run({ from: T0 + 7 * HOUR, hours: 6, w: el => 2 + el, r: RESET_A });
  const span = pace.measureSpan([...climb, ...corrected], T0, T0 + 13 * HOUR);
  near(span.burn, 8, 1, 'net burn after a 6% -> 2% revision');
});

test('a revision is not mistaken for a reset', () => {
  const a = run({ from: T0, hours: 6, w: () => 6, r: RESET_A });
  const b = run({ from: T0 + 7 * HOUR, hours: 6, w: () => 2, r: RESET_A });
  const span = pace.measureSpan([...a, ...b], T0, T0 + 13 * HOUR);
  assert.strictEqual(span.burn, 0, 'a pure downward revision burns nothing');
});

// ── Work time ──

test('work time bridges the polls between ticks', () => {
  // Utilization is a whole percent, so a tick is a quantization event, not the
  // moment work happened. Crediting one poll gap per tick measured
  // (number of 1% steps) x (poll interval): six hours of continuous work read
  // as two. The credited time must track the real elapsed time instead.
  const samples = run({
    from: T0, hours: 6, pollSec: 60,
    w: () => 0,
    h: el => el * 20,   // the 5h counter ticks every 3 minutes
    r: RESET_A,
  });
  const span = pace.measureSpan(samples, T0, T0 + 6 * HOUR);
  near(span.activeMs / HOUR, 6, 0.3, 'active hours during six hours of work');
});

test('a week of steady work does not read as three active hours', () => {
  // The shape of the 199% report: 158 hours covered, 50 hours worked, measured
  // as 3.3 — which put the rate at 24%/hour and the projection at 3x.
  const samples = run({
    from: T0, hours: 24, pollSec: 120,
    w: el => el * 0.5,
    h: el => (el * 15) % 100,
    r: RESET_A,
  });
  const span = pace.measureSpan(samples, T0, T0 + 24 * HOUR);
  assert.ok(span.activeMs / HOUR > 12,
    `24h of continuous work must read as most of a day, got ${(span.activeMs / HOUR).toFixed(1)}h`);
});

test('an unsampled gap is capped, not counted as work', () => {
  const a = run({ from: T0, hours: 1, pollSec: 60, w: () => 0, h: el => el * 20, r: RESET_A });
  const b = run({ from: T0 + 6 * HOUR, hours: 1, pollSec: 60, w: () => 0, h: el => 20 + el * 20, r: RESET_A });
  const span = pace.measureSpan([...a, ...b], T0, T0 + 8 * HOUR);
  // 1h + capped bridge (20 min) + 1h
  near(span.activeMs / HOUR, 2.33, 0.3, 'active hours around a five-hour gap');
});

test('idle time is not work', () => {
  const samples = run({ from: T0, hours: 10, w: () => 5, h: () => 3, r: RESET_A });
  const span = pace.measureSpan(samples, T0, T0 + 10 * HOUR);
  assert.strictEqual(span.activeMs, 0, 'flat counters mean no work');
});

// ── Projection ──

test('a short span is not extrapolated across a week', () => {
  // Three active hours is not a base for a 145-hour projection: on a live
  // history one intense night crossing MIN_ACTIVE_MS jumped the estimate from
  // 104% to 174% in a single tick, and the week went on to land near 90%.
  const now = T0 + 8 * HOUR;
  const samples = run({ from: T0, hours: 8, w: el => el, h: el => (el * 12) % 100, r: RESET_A });
  const p = pace.computePace(8, RESET_A, now, samples);
  assert.ok(p.provisional, 'an eight-hour history must stay provisional');
});

test('a day of history is enough to measure a rate', () => {
  const now = T0 + 30 * HOUR;
  const samples = run({ from: T0, hours: 30, w: el => el * 0.5, h: el => (el * 12) % 100, r: RESET_A });
  const p = pace.computePace(15, RESET_A, now, samples);
  assert.ok(!p.provisional, 'a 30-hour history must yield a measured rate');
  assert.ok(p.activeFraction > 0.05,
    `the work-share floor must not bind on a real history, got ${p.activeFraction}`);
});

test('landing agrees with dryAt', () => {
  const now = T0 + 48 * HOUR;
  const samples = run({ from: T0, hours: 48, w: el => el * 0.9, h: el => (el * 12) % 100, r: RESET_A });
  const p = pace.computePace(43, RESET_A, now, samples);
  if (p.landing > 100) {
    assert.ok(p.dryAt !== null && p.dryAt > now && p.dryAt < RESET_A,
      'a landing above 100% must name a moment inside the week');
  } else {
    assert.strictEqual(p.dryAt, null, 'a landing under 100% must not name one');
  }
});

test('an idle week projects flat, not upward', () => {
  const now = T0 + 96 * HOUR;
  const samples = run({ from: T0, hours: 96, w: () => 20, h: () => 0, r: RESET_A });
  const p = pace.computePace(20, RESET_A, now, samples);
  near(p.landing, 20, 1, 'landing with no burn in the history');
});

test('the estimate survives a reset without spiking', () => {
  // The 199% report: after a reset the weekly figure is ~0 but the trailing
  // rate is unchanged, so the projection must land near a normal week's total.
  const weekEnd = T0 + 7 * 24 * HOUR;
  const before = run({ from: T0, hours: 160, w: el => el * 0.45, h: el => (el * 12) % 100, r: weekEnd });
  const after = run({ from: weekEnd + 5 * MIN, hours: 3, w: () => 0, h: el => el * 10, r: weekEnd + 7 * 24 * HOUR });
  const now = weekEnd + 3 * HOUR;
  const p = pace.computePace(0, weekEnd + 7 * 24 * HOUR, now, [...before, ...after]);
  assert.ok(p.landing < 130,
    `a normal week must not project past 130% straight after a reset, got ${Math.round(p.landing)}%`);
});

// ── Thresholds ──

test('level thresholds', () => {
  assert.strictEqual(pace.levelFor(99), 'green');
  assert.strictEqual(pace.levelFor(100), 'orange');
  assert.strictEqual(pace.levelFor(114), 'orange');
  assert.strictEqual(pace.levelFor(115), 'red');
});

test('computePace refuses nonsense', () => {
  assert.strictEqual(pace.computePace(NaN, RESET_A, T0), null);
  assert.strictEqual(pace.computePace(10, NaN, T0), null);
  assert.strictEqual(pace.computePace(10, RESET_A, RESET_A + HOUR), null, 'past the reset');
});

// ── Report ──

for (const [name, e] of failures) {
  console.log(`FAIL  ${name}\n      ${e.message}`);
}
console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
