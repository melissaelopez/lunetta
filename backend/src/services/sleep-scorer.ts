import type { NanitCalendarEntry } from '../types/nanit.js';
import type { SleepAnnotation, SleepOverrideInterval, SleepScoreBreakdown } from '../types/app.js';
import { classifyWakes, findCheckIns, wakeCounts, type WakeDetail, type WindowActivity } from './night-activity.js';

// ===== AGE-ADJUSTED EXPECTATIONS =====
// All keyed by adjusted age in months

interface AgeExpectations {
  nightSleepHours: { min: number; ideal: number; max: number };
  expectedWakes: number;      // Normal number of night wakes
  maxNormalWakes: number;     // Above this is genuinely disruptive
  normalWakeDuration: number; // Minutes - a feeding wake is expected to last this long
  maxNormalWakeDuration: number; // Minutes - beyond this is excessive
  idealBedtimeRange: [number, number]; // Hour range (e.g. [18.5, 20.5])
}

const AGE_EXPECTATIONS: { maxMonths: number; expectations: AgeExpectations }[] = [
  {
    maxMonths: 1, // 0-1 month adjusted
    expectations: {
      nightSleepHours: { min: 7, ideal: 8.5, max: 10 },
      expectedWakes: 4,
      maxNormalWakes: 6,
      normalWakeDuration: 30,
      maxNormalWakeDuration: 60,
      idealBedtimeRange: [19, 23], // Very flexible for newborns
    },
  },
  {
    maxMonths: 2, // 1-2 months adjusted
    expectations: {
      nightSleepHours: { min: 8, ideal: 9.5, max: 11 },
      expectedWakes: 3,
      maxNormalWakes: 5,
      normalWakeDuration: 25,
      maxNormalWakeDuration: 50,
      idealBedtimeRange: [19, 22],
    },
  },
  {
    maxMonths: 3, // 2-3 months adjusted
    expectations: {
      nightSleepHours: { min: 8, ideal: 10, max: 12 },
      expectedWakes: 3,
      maxNormalWakes: 4,
      normalWakeDuration: 20,
      maxNormalWakeDuration: 45,
      idealBedtimeRange: [18.5, 21],
    },
  },
  {
    maxMonths: 4, // 3-4 months adjusted
    expectations: {
      nightSleepHours: { min: 9, ideal: 10.5, max: 12 },
      expectedWakes: 2,
      maxNormalWakes: 4,
      normalWakeDuration: 20,
      maxNormalWakeDuration: 40,
      idealBedtimeRange: [18.5, 20.5],
    },
  },
  {
    maxMonths: 6, // 4-6 months adjusted
    expectations: {
      nightSleepHours: { min: 9, ideal: 11, max: 12 },
      expectedWakes: 2,
      maxNormalWakes: 3,
      normalWakeDuration: 15,
      maxNormalWakeDuration: 30,
      idealBedtimeRange: [18, 20],
    },
  },
  {
    maxMonths: 9, // 6-9 months adjusted
    expectations: {
      nightSleepHours: { min: 9.5, ideal: 11, max: 12 },
      expectedWakes: 1,
      maxNormalWakes: 2,
      normalWakeDuration: 10,
      maxNormalWakeDuration: 20,
      idealBedtimeRange: [18, 20],
    },
  },
  {
    maxMonths: 12, // 9-12 months adjusted
    expectations: {
      nightSleepHours: { min: 10, ideal: 11, max: 12 },
      expectedWakes: 1,
      maxNormalWakes: 2,
      normalWakeDuration: 10,
      maxNormalWakeDuration: 15,
      idealBedtimeRange: [18, 19.5],
    },
  },
  {
    maxMonths: 24, // 12-24 months
    expectations: {
      nightSleepHours: { min: 10, ideal: 11.5, max: 12.5 },
      expectedWakes: 0,
      maxNormalWakes: 1,
      normalWakeDuration: 5,
      maxNormalWakeDuration: 15,
      idealBedtimeRange: [18, 19.5],
    },
  },
  {
    maxMonths: 999, // 24+ months
    expectations: {
      nightSleepHours: { min: 9.5, ideal: 11, max: 12 },
      expectedWakes: 0,
      maxNormalWakes: 1,
      normalWakeDuration: 5,
      maxNormalWakeDuration: 10,
      idealBedtimeRange: [18.5, 20],
    },
  },
];

function getExpectations(adjustedAgeMonths: number): AgeExpectations {
  for (const entry of AGE_EXPECTATIONS) {
    if (adjustedAgeMonths < entry.maxMonths) return entry.expectations;
  }
  return AGE_EXPECTATIONS[AGE_EXPECTATIONS.length - 1].expectations;
}

/**
 * Adjusted age in months, accounting for prematurity, as of `asOf`
 * (defaults to now). Pass the night's date so historical nights are scored
 * against the expectations that applied at the time.
 */
export function getAdjustedAgeMonths(birthdateStr: string, prematureWeeks: number, asOf: Date = new Date()): number {
  const birthdate = new Date(birthdateStr);
  const chronologicalMonths = (asOf.getUTCFullYear() - birthdate.getUTCFullYear()) * 12 +
    (asOf.getUTCMonth() - birthdate.getUTCMonth()) +
    (asOf.getUTCDate() - birthdate.getUTCDate()) / 30;
  return Math.max(0, chronologicalMonths - prematureWeeks / 4.33);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

// ===== NIGHT SUMMARY =====

export interface NightSummary {
  night_start: number;
  night_end: number;
  total_duration_minutes: number;
  sleep_segments: NanitCalendarEntry[];
  gap_count: number;
  gaps: { start: number; end: number; duration_minutes: number }[];
  longest_stretch_minutes: number;
}

/** Gap between two sleep segments (minutes) above which they belong to different nights. */
export const NIGHT_SPLIT_MINUTES = 120;

export function buildNightSummaries(sleepEntries: NanitCalendarEntry[]): NightSummary[] {
  if (sleepEntries.length === 0) return [];

  const sorted = [...sleepEntries].sort((a, b) => a.begin_ts - b.begin_ts);
  const nights: NightSummary[] = [];
  let currentNight: NanitCalendarEntry[] = [sorted[0]];
  let currentNightEnd = sorted[0].end_ts;

  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i];
    const gapMinutes = (curr.begin_ts - currentNightEnd) / 60;

    if (gapMinutes > NIGHT_SPLIT_MINUTES) {
      nights.push(summarizeNight(currentNight));
      currentNight = [curr];
      currentNightEnd = curr.end_ts;
    } else {
      currentNight.push(curr);
      currentNightEnd = Math.max(currentNightEnd, curr.end_ts);
    }
  }
  nights.push(summarizeNight(currentNight));

  return nights;
}

function summarizeNight(segments: NanitCalendarEntry[]): NightSummary {
  const sorted = [...segments].sort((a, b) => a.begin_ts - b.begin_ts);
  const nightStart = sorted[0].begin_ts;

  const gaps: { start: number; end: number; duration_minutes: number }[] = [];
  let maxEnd = sorted[0].end_ts;
  let mergedStart = sorted[0].begin_ts;
  let mergedEnd = sorted[0].end_ts;
  let totalSleepSeconds = 0;

  for (let i = 1; i < sorted.length; i++) {
    const seg = sorted[i];
    if (seg.begin_ts > maxEnd) {
      gaps.push({ start: maxEnd, end: seg.begin_ts, duration_minutes: (seg.begin_ts - maxEnd) / 60 });
      totalSleepSeconds += mergedEnd - mergedStart;
      mergedStart = seg.begin_ts;
      mergedEnd = seg.end_ts;
    } else {
      mergedEnd = Math.max(mergedEnd, seg.end_ts);
    }
    maxEnd = Math.max(maxEnd, seg.end_ts);
  }
  totalSleepSeconds += mergedEnd - mergedStart;

  const nightEnd = maxEnd;
  const totalDuration = totalSleepSeconds / 60;
  const longestStretch = Math.max(...sorted.map(s => (s.end_ts - s.begin_ts) / 60));

  return {
    night_start: nightStart,
    night_end: nightEnd,
    total_duration_minutes: totalDuration,
    sleep_segments: sorted,
    gap_count: gaps.length,
    gaps,
    longest_stretch_minutes: longestStretch,
  };
}

/** Of several nights found in one window, the "main" one is the one with the most sleep. */
export function pickMainNight(nights: NightSummary[]): NightSummary {
  return nights.reduce((best, n) => (n.total_duration_minutes > best.total_duration_minutes ? n : best), nights[0]);
}

// ===== MANUAL ADJUSTMENTS =====

/**
 * Normalize parent-marked asleep intervals: floor to integer unix seconds,
 * discard invalid/empty ranges, sort chronologically, and merge overlapping or
 * touching ranges.
 */
export function normalizeSleepOverrides(
  intervals?: SleepOverrideInterval[] | null,
): SleepOverrideInterval[] {
  if (!Array.isArray(intervals) || intervals.length === 0) return [];
  const valid = intervals
    .filter(
      i =>
        i &&
        typeof i.start === 'number' &&
        typeof i.end === 'number' &&
        Number.isFinite(i.start) &&
        Number.isFinite(i.end),
    )
    .map(i => ({ start: Math.floor(i.start), end: Math.floor(i.end) }))
    .filter(i => i.end > i.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (valid.length === 0) return [];

  const merged: SleepOverrideInterval[] = [valid[0]];
  for (let i = 1; i < valid.length; i++) {
    const prev = merged[merged.length - 1];
    if (valid[i].start <= prev.end) {
      prev.end = Math.max(prev.end, valid[i].end);
    } else {
      merged.push(valid[i]);
    }
  }
  return merged;
}

/** Merge overlapping or touching sleep segments so the timeline and gap math stay clean. */
function mergeOverlappingSegments(segments: NanitCalendarEntry[]): NanitCalendarEntry[] {
  if (segments.length <= 1) return segments;
  const sorted = [...segments].sort((a, b) => a.begin_ts - b.begin_ts || a.end_ts - b.end_ts);
  const merged: NanitCalendarEntry[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr.begin_ts <= prev.end_ts) {
      prev.end_ts = Math.max(prev.end_ts, curr.end_ts);
      prev.duration = prev.end_ts - prev.begin_ts;
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

/** Sub-minute sliver threshold (seconds) when snapping a manual split to an adjacent sleep edge. */
const SLIVER_SNAP_SEC = 60;

/**
 * Max brief sleep bridge (seconds) between consecutive parent-assisted wakes to
 * auto-cluster them into a single wake session (e.g. multiple check-ins / put-downs
 * within ~15-20 minutes counting as 1 wake and 1 penalty).
 */
export const PARENT_WAKE_CLUSTER_BRIDGE_SEC = 15 * 60;

/**
 * Subtract parent-marked awake intervals from merged sleep segments.
 * Near-edge boundaries (<60s from a segment's start or end) snap to the edge
 * so minute-level edits never leave phantom 0m sleep slivers.
 */
function subtractAwakeOverrides(
  segments: NanitCalendarEntry[],
  awakeOverrides: SleepOverrideInterval[],
): NanitCalendarEntry[] {
  let current = segments;
  for (const ov of awakeOverrides) {
    const next: NanitCalendarEntry[] = [];
    for (const seg of current) {
      if (ov.end <= seg.begin_ts || ov.start >= seg.end_ts) {
        next.push(seg);
        continue;
      }
      let s = Math.max(ov.start, seg.begin_ts);
      let e = Math.min(ov.end, seg.end_ts);
      if (s > seg.begin_ts && s - seg.begin_ts < SLIVER_SNAP_SEC) s = seg.begin_ts;
      if (e < seg.end_ts && seg.end_ts - e < SLIVER_SNAP_SEC) e = seg.end_ts;

      if (s > seg.begin_ts) {
        next.push({
          ...seg,
          begin_ts: seg.begin_ts,
          end_ts: s,
          duration: s - seg.begin_ts,
        });
      }
      if (e < seg.end_ts) {
        next.push({
          ...seg,
          uid: `${seg.uid}-after-${e}`,
          begin_ts: e,
          end_ts: seg.end_ts,
          duration: seg.end_ts - e,
          time: e,
        });
      }
    }
    current = next;
  }
  return current;
}

/**
 * Re-slice a night to a parent-supplied window and/or apply manual asleep
 * (`sleep_overrides`) and awake (`awake_overrides`) intervals:
 *  - segments outside custom start/end are dropped, straddling ones are trimmed
 *  - if the custom start is earlier than the first detected segment (Nanit
 *    missed the beginning of the night), the first segment is extended back
 *    to it; likewise the last segment is extended to a later custom end
 *  - manual `sleep_overrides` are clamped to the night window, snapped to
 *    adjacent segment edges when within <60s, and coalesced into sleep
 *  - manual `awake_overrides` are carved out of sleep segments (with <60s
 *    edge snapping) to create or expand wakes; guarded so a night never empties
 *  - duration, wakes, gaps, and longest stretch are all recomputed
 */
export function applyAnnotation(night: NightSummary, annotation?: SleepAnnotation | null): NightSummary {
  if (!annotation) return night;
  const hasStart = typeof annotation.custom_start_time === 'number';
  const hasEnd = typeof annotation.custom_end_time === 'number';
  const sleepOverrides = normalizeSleepOverrides(annotation.sleep_overrides);
  const awakeOverrides = normalizeSleepOverrides(annotation.awake_overrides);
  if (!hasStart && !hasEnd && sleepOverrides.length === 0 && awakeOverrides.length === 0) return night;

  const start = hasStart ? annotation.custom_start_time! : night.night_start;
  const end = hasEnd ? annotation.custom_end_time! : night.night_end;
  if (end <= start) return night;

  let segs = night.sleep_segments
    .filter(s => s.end_ts > start && s.begin_ts < end)
    .map(s => ({ ...s, begin_ts: Math.max(s.begin_ts, start), end_ts: Math.min(s.end_ts, end) }));

  if (segs.length === 0) {
    // Nothing detected inside the parent's window: trust the parent, one continuous stretch
    segs = [{ ...night.sleep_segments[0], begin_ts: start, end_ts: end }];
  } else {
    if (hasStart && segs[0].begin_ts > start) segs[0] = { ...segs[0], begin_ts: start };
    const last = segs.length - 1;
    if (hasEnd && segs[last].end_ts < end) segs[last] = { ...segs[last], end_ts: end };
  }

  if (sleepOverrides.length > 0) {
    const baseMerged = mergeOverlappingSegments(segs);
    const template = baseMerged[0] ?? night.sleep_segments[0];
    const additions: NanitCalendarEntry[] = [];
    for (const ov of sleepOverrides) {
      let s = Math.max(ov.start, start);
      let e = Math.min(ov.end, end);
      if (e <= s) continue;
      // Snap near-edge boundaries (<60s) to adjacent sleep segments so minute-level edits never leave phantom 0m wakes
      for (const seg of baseMerged) {
        if (s > seg.end_ts && s - seg.end_ts < SLIVER_SNAP_SEC) {
          s = seg.end_ts;
        }
        if (e < seg.begin_ts && seg.begin_ts - e < SLIVER_SNAP_SEC) {
          e = seg.begin_ts;
        }
      }
      if (e > s) {
        additions.push({
          ...template,
          uid: `manual-asleep-${s}-${e}`,
          begin_ts: s,
          end_ts: e,
          duration: e - s,
          type: 'auto_sleep',
          time: s,
        });
      }
    }
    if (additions.length > 0) {
      segs = mergeOverlappingSegments([...baseMerged, ...additions]);
    }
  }

  if (awakeOverrides.length > 0) {
    const mergedBeforeCarve = mergeOverlappingSegments(segs);
    const clampedAwake = awakeOverrides
      .map(ov => ({ start: Math.max(ov.start, start), end: Math.min(ov.end, end) }))
      .filter(ov => ov.end > ov.start);
    if (clampedAwake.length > 0) {
      const carved = subtractAwakeOverrides(mergedBeforeCarve, clampedAwake);
      // Guard: never let an awake override wipe out the entire night's sleep segments
      if (carved.length > 0) {
        segs = carved;
      }
    }
  }

  segs = segs.map(s => ({ ...s, duration: s.end_ts - s.begin_ts }));
  return summarizeNight(segs);
}

function isParentAssistedWake(wake: WakeDetail): boolean {
  return (
    wake.response === 'parent_visit' ||
    wake.response === 'taken_out' ||
    (wake.response === 'false_start' && (wake.visit_times.length > 0 || wake.source === 'parent'))
  );
}

/**
 * Auto-cluster fragmented parent-assisted wake sessions:
 * when consecutive parent-assisted wakes are separated only by a brief sleep
 * bridge (<= 15 minutes), merge them into a single wake block so a multi-step
 * settling session counts as 1 wake and 1 penalty instead of 2–3.
 *
 * Respects parent intent: never merges across a bridge that overlaps an
 * explicit `sleep_overrides` interval (so manually splitting a block stays split).
 */
export function prepareNight(
  rawNight: NightSummary,
  annotation?: SleepAnnotation | null,
  activity?: WindowActivity | null,
): { night: NightSummary; clusterCounts: Map<number, number> } {
  const baseNight = applyAnnotation(rawNight, annotation);
  const clusterCounts = new Map<number, number>();
  if (baseNight.gaps.length < 2 || !activity?.covered) {
    return { night: baseNight, clusterCounts };
  }

  const initialWakes = classifyWakes(baseNight.gaps, activity, annotation?.wake_overrides, baseNight.night_start);
  const explicitSleepOverrides = normalizeSleepOverrides(annotation?.sleep_overrides);
  const bridgesToAbsorb: SleepOverrideInterval[] = [];

  let i = 0;
  while (i < initialWakes.length) {
    if (!isParentAssistedWake(initialWakes[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < initialWakes.length && isParentAssistedWake(initialWakes[j + 1])) {
      const bridgeStart = initialWakes[j].end;
      const bridgeEnd = initialWakes[j + 1].start;
      const bridgeSec = bridgeEnd - bridgeStart;
      if (bridgeSec <= 0 || bridgeSec > PARENT_WAKE_CLUSTER_BRIDGE_SEC) break;
      const explicitlyMarkedAsleep = explicitSleepOverrides.some(
        ov => ov.end > bridgeStart && ov.start < bridgeEnd,
      );
      if (explicitlyMarkedAsleep) break;
      bridgesToAbsorb.push({ start: bridgeStart, end: bridgeEnd });
      j++;
    }
    if (j > i) {
      clusterCounts.set(Math.round(initialWakes[i].start), j - i + 1);
    }
    i = j + 1;
  }

  if (bridgesToAbsorb.length === 0) {
    return { night: baseNight, clusterCounts };
  }

  const mergedBase = mergeOverlappingSegments(baseNight.sleep_segments);
  const clusteredSegs = subtractAwakeOverrides(mergedBase, bridgesToAbsorb);
  if (clusteredSegs.length === 0) {
    return { night: baseNight, clusterCounts: new Map() };
  }
  const normalized = clusteredSegs.map(s => ({ ...s, duration: s.end_ts - s.begin_ts }));
  return { night: summarizeNight(normalized), clusterCounts };
}

// ===== SCORING =====

export interface ScoreOptions {
  birthdate: string;
  prematureWeeks?: number;
  annotation?: SleepAnnotation | null;
  /** Client getTimezoneOffset(): minutes behind UTC (240 for EDT). */
  tzOffset?: number;
  /** The parent's configured bedtime hour; widens the ideal bedtime range if outside the age table. */
  bedtimeHour?: number;
  /** Parent-configured normal night wake duration (minutes); null/undefined uses the age-based default. */
  normalWakeMinutes?: number | null;
  /** Nanit state events (VISIT, REMOVED, ...) for the night, used to tell self-settled wakes from parent visits. */
  activity?: WindowActivity | null;
}

export interface LongestStretch {
  /** Start of the first sleep segment in the stretch (unix seconds). */
  start: number;
  /** End of the last sleep segment in the stretch (unix seconds). */
  end: number;
  /** Wall-clock duration in minutes without parent intervention (includes bridged self-settled wakes). */
  duration_minutes: number;
}

/**
 * Finds the longest stretch of unattended sleep (wall-clock time without a parent visit):
 *  - Any wake classified as `self_settled` or corrected to `asleep` bridges adjacent
 *    sleep segments rather than breaking the stretch, and its wall-clock time is
 *    included in the stretch duration (so longest stretch can exceed total sleep).
 *  - Wakes requiring intervention (`parent_visit`, `taken_out`) or `unknown` wakes break a stretch.
 */
export function findLongestStretch(night: NightSummary, wakes: WakeDetail[]): LongestStretch | null {
  if (night.sleep_segments.length === 0) return null;
  const bridgedStarts = new Set(
    wakes
      .filter(w => w.response === 'self_settled' || w.response === 'asleep')
      .map(w => Math.round(w.start)),
  );
  const segs = [...night.sleep_segments].sort((a, b) => a.begin_ts - b.begin_ts);

  let bestSeconds = -1;
  let bestStart = segs[0].begin_ts;
  let bestEnd = segs[0].end_ts;

  let runStart = segs[0].begin_ts;
  let runEnd = segs[0].end_ts;

  const finishRun = () => {
    const total = runEnd - runStart;
    if (total > bestSeconds) {
      bestSeconds = total;
      bestStart = runStart;
      bestEnd = runEnd;
    }
  };

  for (let i = 1; i < segs.length; i++) {
    const seg = segs[i];
    if (seg.begin_ts <= runEnd || bridgedStarts.has(Math.round(runEnd))) {
      runEnd = Math.max(runEnd, seg.end_ts);
    } else {
      finishRun();
      runStart = seg.begin_ts;
      runEnd = seg.end_ts;
    }
  }

  finishRun();
  return {
    start: bestStart,
    end: bestEnd,
    duration_minutes: Math.max(0, bestSeconds) / 60,
  };
}

export function longestStretchMinutes(night: NightSummary, wakes: WakeDetail[]): number {
  return findLongestStretch(night, wakes)?.duration_minutes ?? 0;
}

/** Expected longest stretch (hours) by adjusted age. */
function expectedStretchHours(adjAge: number): number {
  return adjAge < 1 ? 2.5 : adjAge < 3 ? 3 : adjAge < 6 ? 4 : adjAge < 9 ? 6 : 8;
}

/** Continuity deduction per false start (awake block starting within the first hour of the night). */
export const FALSE_START_PENALTY_POINTS = 2;

export function scoreNight(rawNight: NightSummary, opts: ScoreOptions): SleepScoreBreakdown {
  const { birthdate, prematureWeeks = 0, annotation, tzOffset = 0, bedtimeHour, normalWakeMinutes: customNormalWakeMinutes, activity } = opts;
  const { night, clusterCounts } = prepareNight(rawNight, annotation, activity);
  const wakes = classifyWakes(night.gaps, activity, annotation?.wake_overrides, night.night_start).map(w => {
    const count = clusterCounts.get(Math.round(w.start));
    return count && count > 1 ? { ...w, clustered_count: count } : w;
  });
  const counts = wakeCounts(wakes);

  // Score against the age the baby was on that night, not today
  const adjAge = getAdjustedAgeMonths(birthdate, prematureWeeks, new Date(night.night_start * 1000));
  const expect = getExpectations(adjAge);
  const hasCustomNormalWake = typeof customNormalWakeMinutes === 'number' && Number.isFinite(customNormalWakeMinutes) && customNormalWakeMinutes > 0;
  const normalWakeMinutes = hasCustomNormalWake ? Math.round(customNormalWakeMinutes!) : expect.normalWakeDuration;

  // Gaps the parent corrected to "Baby asleep" are false wakes: count them as sleep, not wakes.
  // False starts (within the 1st hour or marked by parent) are awake time, not counted as true night wakes.
  const falseWakeMinutes = wakes
    .filter(w => w.response === 'asleep')
    .reduce((sum, w) => sum + w.duration_minutes, 0);
  const falseStarts = wakes.filter(w => w.response === 'false_start');
  const realWakes = wakes.filter(w => w.response !== 'asleep' && w.response !== 'false_start');

  const actualSleepMinutes = night.total_duration_minutes + falseWakeMinutes;
  const targetMinutes = expect.nightSleepHours.ideal * 60;

  // === 1. DURATION SCORE (0-30) ===
  const durationRatio = actualSleepMinutes / targetMinutes;
  let durationScore: number;
  if (durationRatio >= 0.95) durationScore = 30;
  else if (durationRatio >= 0.85) durationScore = 26;
  else if (durationRatio >= 0.75) durationScore = 22;
  else if (durationRatio >= 0.65) durationScore = 18;
  else if (durationRatio >= 0.50) durationScore = 14;
  else durationScore = Math.round(durationRatio * 26);

  // === 2. CONTINUITY SCORE (0-40) ===
  // Every parent-assisted wake (parent_visit, taken_out, or unknown when camera
  // activity wasn't covered) counts progressively against Continuity so night
  // quality for parents and progress over time show up clearly:
  //   1st = -5, 2nd = -10 (-15 total), 3rd = -15 (-30 total), 4th = -20 (-50 -> floor 0)
  // Self-settled wakes carry 0 visit penalty, and running long costs half.
  // False starts (waking within the first hour of the night) are not counted as
  // true wakes and carry a flat -2 pt penalty each instead of the progressive wake penalty.
  let continuityScore = 40;

  const totalWakes = realWakes.length;
  const disruptiveWakes = totalWakes - counts.self_settled;
  const rawAssistedPenalty = (5 * disruptiveWakes * (disruptiveWakes + 1)) / 2;
  const excessWakePenalty = Math.min(rawAssistedPenalty, 40);
  const falseStartPenalty = falseStarts.length * FALSE_START_PENALTY_POINTS;
  continuityScore -= excessWakePenalty + falseStartPenalty;

  // -1 per 5 minutes a wake runs past the normal duration, capped at -5 per wake
  let longWakePenalty = 0;
  for (const wake of realWakes) {
    const excessMinutes = Math.max(0, wake.duration_minutes - normalWakeMinutes);
    if (excessMinutes > 0) {
      const penalty = Math.min(Math.floor(excessMinutes / 5), 5);
      longWakePenalty += wake.response === 'self_settled' ? Math.floor(penalty / 2) : penalty;
    }
  }
  continuityScore = Math.max(0, continuityScore - longWakePenalty);

  // === 3. LONGEST STRETCH SCORE (0-20) ===
  const longestStretchSpan = findLongestStretch(night, wakes);
  const longestStretch = longestStretchSpan?.duration_minutes ?? 0;
  const longestHours = longestStretch / 60;
  const expectedStretch = expectedStretchHours(adjAge);
  const stretchRatio = longestHours / expectedStretch;
  let stretchScore: number;
  if (stretchRatio >= 1.0) stretchScore = 20;
  else if (stretchRatio >= 0.8) stretchScore = 16;
  else if (stretchRatio >= 0.6) stretchScore = 12;
  else if (stretchRatio >= 0.4) stretchScore = 8;
  else stretchScore = 4;

  // === 4. TIMING SCORE (0-10) ===
  // The age table gives an evidence-based range; a deliberately chosen family
  // bedtime outside it widens the range rather than being penalized.
  const bedtimeLocalMs = night.night_start * 1000 - tzOffset * 60 * 1000;
  const bedtimeDate = new Date(bedtimeLocalMs);
  const bedtimeLocalHour = bedtimeDate.getUTCHours() + bedtimeDate.getUTCMinutes() / 60;
  let [idealStart, idealEnd] = expect.idealBedtimeRange;
  if (typeof bedtimeHour === 'number') {
    idealStart = Math.min(idealStart, bedtimeHour - 0.5);
    idealEnd = Math.max(idealEnd, bedtimeHour + 1);
  }

  let timingScore: number;
  if (bedtimeLocalHour >= idealStart && bedtimeLocalHour <= idealEnd) {
    timingScore = 10;
  } else {
    const distance = bedtimeLocalHour < idealStart
      ? idealStart - bedtimeLocalHour
      : bedtimeLocalHour - idealEnd;
    timingScore = Math.max(0, 10 - Math.round(distance * 4));
  }

  const totalScore = durationScore + continuityScore + stretchScore + timingScore;
  const hasCustomStart = typeof annotation?.custom_start_time === 'number';
  const hasCustomEnd = typeof annotation?.custom_end_time === 'number';

  return {
    total_score: clamp(totalScore, 0, 100),
    duration_score: durationScore,
    continuity_score: continuityScore,
    onset_score: stretchScore,
    timing_score: timingScore,
    details: {
      total_sleep_minutes: Math.round(actualSleepMinutes),
      target_sleep_minutes: Math.round(targetMinutes),
      wake_count: totalWakes,
      longest_stretch_minutes: Math.round(longestStretch),
      ...(longestStretchSpan && {
        longest_stretch: {
          start: longestStretchSpan.start,
          end: longestStretchSpan.end,
          duration_minutes: Math.round(longestStretchSpan.duration_minutes),
        },
      }),
      bedtime: new Date(night.night_start * 1000).toISOString(),
      wake_time: new Date(night.night_end * 1000).toISOString(),
      ...(hasCustomStart && { custom_bedtime: new Date(annotation!.custom_start_time! * 1000).toISOString() }),
      ...(hasCustomEnd && { custom_wake_time: new Date(annotation!.custom_end_time! * 1000).toISOString() }),
      adjusted: hasCustomStart || hasCustomEnd,
      wakes,
      check_ins: findCheckIns(night, wakes, activity),
    },
    // Everything the score was judged against, so the UI can show its work
    expectations: {
      adjusted_age_months: Math.round(adjAge * 10) / 10,
      ideal_sleep_hours: expect.nightSleepHours.ideal,
      expected_wakes: expect.expectedWakes,
      normal_wake_minutes: normalWakeMinutes,
      normal_wake_minutes_custom: hasCustomNormalWake,
      expected_stretch_hours: expectedStretch,
      ideal_bedtime_range: [idealStart, idealEnd],
      excess_wake_penalty: excessWakePenalty,
      long_wake_penalty: longWakePenalty,
      false_start_penalty: falseStartPenalty,
      self_settled_wakes: counts.self_settled,
      parent_visit_wakes: counts.parent_visit + counts.taken_out,
      false_start_wakes: counts.false_start,
      unknown_wakes: counts.unknown,
    },
  };
}
