// Weekly burn-pace estimator.
//
// The status bar already answers "how much have I used". This answers the
// question that actually drives planning: *at the rate I am working, do I run
// out of weekly quota before it resets?*
//
// The naive way to answer it is `utilization ÷ fraction of the week elapsed`.
// That reading is wrong in a specific and dangerous way: weekly quota accrues
// on wall-clock time, but you only burn it while you work. Sleep eight hours
// and the naive number improves on its own, so the same 14% reads 152% at
// midnight and 102% at breakfast — it tells you to relax precisely when
// nothing has changed.
//
// So the rate here is measured per hour *of actual work*, recovered from the
// sample history, and projected forward over the share of the week this user
// actually spends working. That number is stable across a night's sleep.
//
// Both halves of that measurement live in `measureSpan`, and both of them are
// easy to get subtly wrong — utilization arrives as a whole percent, and the
// weekly window's identity arrives with per-request noise in it. See the
// comments there; the failure mode is not a crash but a plausible-looking
// number that is off by a factor of three.
//
// This module is deliberately free of any vscode import so it can be unit
// tested in plain node.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const HISTORY_PATH = path.join(os.tmpdir(), 'claude', 'statusline-usage-history.jsonl');

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// A gap longer than this cannot honestly be called work time: nothing was
// sampling, so we do not know when inside it the quota moved. The interval
// still contributes its burn, but only this much attributed work time — which
// biases the rate upward (redder), the safe direction.
const ACTIVE_GAP_CAP_MS = 20 * 60 * 1000;

// A weekly window is identified by the `resets_at` it reported, but the API
// stamps that timestamp with per-request microsecond noise — the same window
// comes back as …05:59:59.715019 on one call and …05:59:59.714992 on the next.
// Comparing the raw values makes every sample its own window: measured on a
// live history, 1346 distinct ids for the two windows that actually existed,
// which collapsed the net-per-window burn below to a flat zero. A minute is
// orders of magnitude above that noise and below any real window spacing.
const WINDOW_BUCKET_MS = 60 * 1000;

// Anthropic also zeroes the weekly counter *inside* a window, leaving
// `resets_at` untouched (observed 04.09.2026, 48% → 0%). That is a real reset,
// not a revision, and the two need opposite handling: a revision must be
// absorbed, a reset must close the segment so the burn before it stays in the
// total. They are distinguishable by shape — a reset returns to zero from a
// materially higher reading, a revision is a partial correction (6% → 2%).
const RESET_TO_PCT = 1;
const RESET_DROP_PCT = 5;

// Below this much recorded work time, a rate is noise, not a measurement.
const MIN_ACTIVE_MS = 3 * HOUR_MS;

// Nothing at all can be said before the week has run this long.
const MIN_ELAPSED_MS = 30 * 60 * 1000;

// A rate per *active* hour is already normalised for how much you worked, so a
// span covering one day/night cycle is enough to measure one. Anything shorter
// is a single session extrapolated across a week.
const MIN_RATE_COVERAGE_MS = 24 * HOUR_MS;

// The share of wall-clock time spent working is a different quantity and needs
// a longer span: it is exactly the day/night/day-off rhythm, so a history that
// happens to cover one marathon day reads 44% and stays there. Three days is
// the shortest span that can contain a slow one.
const MIN_FRACTION_COVERAGE_MS = 3 * 24 * HOUR_MS;
const DEFAULT_ACTIVE_FRACTION = 0.30;

// Backstop for a history whose work-time measurement has degraded — a run of
// samples with no five-hour figure, say, leaving only the coarse weekly counter
// to tick. It must never bind in normal operation: this floor multiplies the
// whole projection by `floor ÷ measured`, so applying it to a routine reading
// inflates the estimate silently. That is exactly how a real week of work read
// 199% (measured share 1.8%, floored to 5%, a 2.8× lift) before the work-time
// measurement in `measureSpan` was fixed.
const MIN_ACTIVE_FRACTION = 0.05;

const HISTORY_KEEP_MS = 21 * 24 * 60 * 60 * 1000;
const PRUNE_AT_BYTES = 2 * 1024 * 1024;
const TAIL_READ_BYTES = 4096;

export interface Sample {
  t: number;  // epoch ms of the sensor reading (shared cache `fetchedAt`)
  w: number;  // seven_day utilization %
  h: number;  // five_hour utilization %
  r?: number; // epoch ms of the weekly resets_at this reading belonged to
}

export type PaceLevel = 'green' | 'orange' | 'red';

export interface Pace {
  landing: number;              // projected seven_day utilization at reset, %
  level: PaceLevel;
  dryAt: number | null;         // epoch ms the quota hits 100%, null if it never does
  provisional: boolean;         // true = no usable history yet, wall-clock estimate
  ratePerActiveHour: number;    // % of weekly quota burned per hour of work
  activeHours: number;          // hours of work recorded this week
  activeFraction: number;       // share of wall-clock time spent working
}

// ── Recording ──

export function recordSample(
  fetchedAt: number,
  weeklyPct: number,
  fiveHourPct: number,
  weekResetsAtMs?: number,
): void {
  try {
    if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) { return; }
    if (!Number.isFinite(weeklyPct)) { return; }

    // Every window reads the same shared cache, so `fetchedAt` is a natural
    // dedup key: whichever instance sees a new sensor reading first records it.
    const last = lastRecordedT();
    if (last !== null && fetchedAt <= last) { return; }

    fs.mkdirSync(path.dirname(HISTORY_PATH), { recursive: true });
    const row: Sample = {
      t: Math.round(fetchedAt),
      w: round2(weeklyPct),
      h: round2(Number.isFinite(fiveHourPct) ? fiveHourPct : 0),
    };
    // Recording which weekly window a reading belonged to is what lets the
    // estimator tell a real reset apart from the server revising the number
    // downward mid-week. Guessing from the value alone cannot: 6% dropping to
    // 2% looks exactly like a reset if you only watch the percentage.
    if (Number.isFinite(weekResetsAtMs)) { row.r = Math.round(weekResetsAtMs as number); }
    const line = JSON.stringify(row);
    fs.appendFileSync(HISTORY_PATH, line + '\n');
    maybePrune();
  } catch { /* history is best-effort; the status bar must never break over it */ }
}

function lastRecordedT(): number | null {
  try {
    const fd = fs.openSync(HISTORY_PATH, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      if (size === 0) { return null; }
      const len = Math.min(TAIL_READ_BYTES, size);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n').filter(l => l.trim());
      for (let i = lines.length - 1; i >= 0; i--) {
        const s = parseLine(lines[i]);
        if (s) { return s.t; }
      }
      return null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function maybePrune(): void {
  try {
    if (fs.statSync(HISTORY_PATH).size < PRUNE_AT_BYTES) { return; }
    const cutoff = Date.now() - HISTORY_KEEP_MS;
    const kept = fs.readFileSync(HISTORY_PATH, 'utf8')
      .split('\n')
      .filter(l => { const s = parseLine(l); return s !== null && s.t >= cutoff; });
    const tmp = HISTORY_PATH + '.tmp';
    fs.writeFileSync(tmp, kept.join('\n') + '\n');
    fs.renameSync(tmp, HISTORY_PATH);
  } catch { /* best-effort */ }
}

// ── Reading ──

export function readHistory(sinceT: number, historyPath: string = HISTORY_PATH): Sample[] {
  let raw: string;
  try { raw = fs.readFileSync(historyPath, 'utf8'); } catch { return []; }

  const byT = new Map<number, Sample>();
  for (const line of raw.split('\n')) {
    const s = parseLine(line);
    if (s && s.t >= sinceT) { byT.set(s.t, s); }
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

function parseLine(line: string): Sample | null {
  const trimmed = line.trim();
  if (!trimmed) { return null; }
  try {
    const o = JSON.parse(trimmed);
    if (!Number.isFinite(o?.t) || !Number.isFinite(o?.w)) { return null; }
    const s: Sample = { t: o.t, w: o.w, h: Number.isFinite(o.h) ? o.h : 0 };
    if (Number.isFinite(o.r)) { s.r = o.r; }
    return s;
  } catch { return null; }
}

// ── Measurement ──

interface Span {
  burn: number;
  activeMs: number;
  coveredMs: number;  // wall-clock actually spanned by samples, not the window width
  samples: number;
}

// Bucketed window identity. `null` means the sample did not carry one — the
// API omits `resets_at` for a few minutes either side of a rollover — and a
// sample with no identity inherits the segment it landed in rather than
// disabling the whole measurement.
function windowId(r: number | undefined): number | null {
  return Number.isFinite(r) ? Math.round((r as number) / WINDOW_BUCKET_MS) : null;
}

function isReset(prev: Sample, cur: Sample): boolean {
  return cur.w <= RESET_TO_PCT && prev.w - cur.w >= RESET_DROP_PCT;
}

// Walks consecutive samples inside a span, measuring work time and burn.
//
// ── Work time ──
//
// Utilization is reported as a whole percent, so the moment it ticks up is a
// quantization event, not the moment the work happened. Crediting only the
// single poll interval that ends on a tick therefore measures
// (number of 1% steps) × (poll interval) — a quantity the user's actual hours
// never enter, and one that gets *smaller* the faster you poll. Measured on a
// live history it found 3.3 hours of work in a 158-hour week, which put the
// rate at 24%/hour and the projection at three times its true value.
//
// So a tick credits the time since the *previous tick*, bridging the polls in
// between: work continuously and the ticks arrive every few minutes, so the
// credited time converges on the real elapsed time. Same history, same cap:
// 50 hours of work in that week, a 31.6% share of the clock — within a point
// of the 30% this module already assumed as its cold-start default.
//
// The five-hour figure is the finer sensor by an order of magnitude (~460 ticks
// a week against the weekly figure's ~60), so either counter moving marks the
// interval as work.
//
// ── Burn ──
//
// Net change inside each segment, not the sum of every upward tick, because the
// server can revise the weekly figure downward mid-window (observed 01.09.2026,
// 6% → 2% with the reset timestamp unchanged and the user working throughout).
// Summing upward ticks would keep the inflated reading in the total and ignore
// the correction, leaving the estimated rate permanently too high.
//
// A segment ends when the weekly window changes, or when the counter is reset
// out of band inside one. Both hand the quota back, so the burn before the
// break stays counted and the burn after it starts from zero.
export function measureSpan(samples: Sample[], fromT: number, toT: number): Span {
  const inSpan = samples.filter(s => s.t >= fromT && s.t <= toT);

  let activeMs = 0;
  let lastTickT: number | null = null;
  for (let i = 1; i < inSpan.length; i++) {
    const prev = inSpan[i - 1];
    const cur = inSpan[i];
    if (cur.t <= prev.t) { continue; }
    if (cur.w > prev.w || cur.h > prev.h) {
      activeMs += Math.min(cur.t - (lastTickT ?? prev.t), ACTIVE_GAP_CAP_MS);
      lastTickT = cur.t;
    }
  }

  let burn = 0;
  let segFirst: Sample | null = null;
  let segLast: Sample | null = null;
  let segWindow: number | null = null;

  for (const s of inSpan) {
    const wid = windowId(s.r);
    const rolled = wid !== null && segWindow !== null && wid !== segWindow;
    const reset = segLast !== null && isReset(segLast, s);

    if (segFirst === null || rolled || reset) {
      if (segFirst && segLast) { burn += Math.max(0, segLast.w - segFirst.w); }
      segFirst = s;
      segWindow = wid;
    } else if (wid !== null) {
      segWindow = wid;
    }
    segLast = s;
  }
  if (segFirst && segLast) { burn += Math.max(0, segLast.w - segFirst.w); }

  const coveredMs = inSpan.length >= 2 ? inSpan[inSpan.length - 1].t - inSpan[0].t : 0;
  return { burn, activeMs, coveredMs, samples: inSpan.length };
}

// ── Projection ──

export function computePace(
  weeklyPct: number,
  weekResetsAtMs: number,
  now: number,
  samples?: Sample[],
): Pace | null {
  if (!Number.isFinite(weeklyPct) || !Number.isFinite(weekResetsAtMs)) { return null; }

  const weekStart = weekResetsAtMs - WEEK_MS;
  const elapsedMs = now - weekStart;
  const remainingMs = weekResetsAtMs - now;
  if (elapsedMs < MIN_ELAPSED_MS || remainingMs <= 0) { return null; }

  const hist = samples ?? readHistory(now - 3 * WEEK_MS);
  const thisWeek = measureSpan(hist, weekStart, now);
  const trailing = measureSpan(hist, now - WEEK_MS, now);

  // How much of the wall clock this user actually works. Measured over the
  // trailing seven days so it survives the reset boundary, which is exactly
  // when this week's own sample count is too small to say anything.
  //
  // Divide by the span the samples actually cover, NOT by the window width:
  // a history that is only 13 hours old has not observed a night yet, and
  // dividing 6 recorded work hours by a full 168 would claim this user works
  // 3.6% of the week and paint every runaway pace green.
  let activeFraction = DEFAULT_ACTIVE_FRACTION;
  if (trailing.coveredMs >= MIN_FRACTION_COVERAGE_MS && trailing.activeMs > 0) {
    activeFraction = trailing.activeMs / trailing.coveredMs;
  }
  activeFraction = Math.min(1, Math.max(MIN_ACTIVE_FRACTION, activeFraction));

  let ratePerActiveHour: number;
  let provisional: boolean;

  // A rate is only extrapolated over the rest of the week if the span behind it
  // covers a day/night cycle as well as enough work time. Three active hours
  // alone is not a base for a 145-hour projection: on a live history, one
  // intense overnight session crossing MIN_ACTIVE_MS jumped the estimate from
  // 104% to 174% in a single tick, and the week went on to land near 90%.
  //
  // A span that burned nothing at all is a measurement too, not a missing one:
  // a day off has to project flat rather than fall back on the wall-clock
  // average of quota that was spent before the history even starts.
  const usable = (s: Span) =>
    s.coveredMs >= MIN_RATE_COVERAGE_MS && (s.burn === 0 || s.activeMs >= MIN_ACTIVE_MS);
  const rateOf = (s: Span) => s.activeMs > 0 ? s.burn / (s.activeMs / HOUR_MS) : 0;

  if (usable(thisWeek)) {
    ratePerActiveHour = rateOf(thisWeek);
    provisional = false;
  } else if (usable(trailing)) {
    // Early in the week: keep using the rhythm the previous days established
    // rather than dividing by a denominator of a few hours.
    ratePerActiveHour = rateOf(trailing);
    provisional = false;
  } else {
    // Cold start — the history file is new or empty. Fall back to the
    // wall-clock average, re-expressed per active hour so the projection below
    // stays one formula. Algebraically this reproduces the naive number
    // exactly, which is why it is flagged provisional.
    const wallRatePerHour = weeklyPct / (elapsedMs / HOUR_MS);
    ratePerActiveHour = wallRatePerHour / activeFraction;
    provisional = true;
  }

  const futureActiveHours = activeFraction * (remainingMs / HOUR_MS);
  const landing = weeklyPct + futureActiveHours * ratePerActiveHour;

  let dryAt: number | null = null;
  if (landing > 100 && ratePerActiveHour > 0 && weeklyPct < 100) {
    const activeHoursLeft = (100 - weeklyPct) / ratePerActiveHour;
    dryAt = now + (activeHoursLeft / activeFraction) * HOUR_MS;
  } else if (weeklyPct >= 100) {
    dryAt = now;
  }

  return {
    landing,
    level: levelFor(landing),
    dryAt,
    provisional,
    ratePerActiveHour,
    activeHours: thisWeek.activeMs / HOUR_MS,
    activeFraction,
  };
}

// Thresholds are derived from the consequence, not picked for roundness.
// A landing of L% runs the quota dry at 100/L of the way through the week,
// i.e. 168 × (1 − 100/L) hours before the reset:
//   105% →  8h early     115% → 22h early     150% → 56h early
// So 115 is the line between losing an evening and losing a full working day.
export function levelFor(landing: number): PaceLevel {
  if (landing < 100) { return 'green'; }
  if (landing < 115) { return 'orange'; }
  return 'red';
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
