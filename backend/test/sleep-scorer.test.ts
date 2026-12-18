import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { applyAnnotation, buildNightSummaries, longestStretchMinutes, normalizeSleepOverrides, prepareNight, scoreNight } from '../src/services/sleep-scorer.js';
import { classifyWakes, type WindowActivity } from '../src/services/night-activity.js';
import type { NanitCalendarEntry } from '../src/types/nanit.js';
import type { SleepAnnotation } from '../src/types/app.js';

interface FixtureFile {
  baby: {
    uid: string;
    birthdate: string;
    premature_weeks: number;
    tz_offset: number;
    bedtime_hour: number;
  };
  scenarios: Record<string, {
    description: string;
    birthdate?: string;
    calendar: NanitCalendarEntry[];
    activity: WindowActivity;
    annotation?: SleepAnnotation;
    expected?: Record<string, number>;
    expected_without_override?: Record<string, number>;
    expected_with_override?: Record<string, number>;
    expected_raw?: Record<string, number>;
    expected_annotated?: Record<string, number>;
    expected_default?: Record<string, number>;
    expected_custom_45?: Record<string, number>;
    expected_custom_60?: Record<string, number>;
  }>;
}

const fixturePath = resolve(import.meta.dirname, '../../tests/fixtures/sleep_scoring_longest_stretch.json');
const fixture: FixtureFile = JSON.parse(readFileSync(fixturePath, 'utf8'));

function baseScoreOpts(activity: WindowActivity, annotation?: SleepAnnotation | null) {
  return {
    birthdate: fixture.baby.birthdate,
    prematureWeeks: fixture.baby.premature_weeks,
    tzOffset: fixture.baby.tz_offset,
    bedtimeHour: fixture.baby.bedtime_hour,
    activity,
    annotation,
  };
}

test('brief self-settled wake bridges segments and includes wall-clock awake time in stretch', () => {
  const s = fixture.scenarios.brief_self_settled_wake;
  const [night] = buildNightSummaries(s.calendar);
  const wakes = classifyWakes(night.gaps, s.activity);
  const scored = scoreNight(night, baseScoreOpts(s.activity));

  assert.equal(longestStretchMinutes(night, wakes), s.expected!.longest_stretch_minutes);
  assert.equal(scored.details.total_sleep_minutes, s.expected!.total_sleep_minutes);
  assert.equal(scored.details.longest_stretch_minutes, s.expected!.longest_stretch_minutes);
  assert.ok(scored.details.longest_stretch_minutes > scored.details.total_sleep_minutes);
  assert.equal(scored.details.wake_count, s.expected!.wake_count);
  assert.equal(scored.expectations.self_settled_wakes, s.expected!.self_settled_wakes);
});

test('self-settled wakes longer than 5 minutes do not break longest stretch and include wall-clock gap time', () => {
  const s = fixture.scenarios.long_self_settled_wake_over_5_min;
  const [night] = buildNightSummaries(s.calendar);
  const scored = scoreNight(night, baseScoreOpts(s.activity));

  assert.equal(scored.details.total_sleep_minutes, s.expected!.total_sleep_minutes);
  assert.equal(scored.details.longest_stretch_minutes, s.expected!.longest_stretch_minutes);
  assert.deepEqual(scored.details.longest_stretch, {
    start: s.calendar[0].begin_ts,
    end: s.calendar[1].end_ts,
    duration_minutes: s.expected!.longest_stretch_minutes,
  });
  assert.equal(scored.onset_score, s.expected!.onset_score);
  assert.equal(scored.details.wake_count, s.expected!.wake_count);
  assert.equal(scored.expectations.self_settled_wakes, s.expected!.self_settled_wakes);
  assert.equal(scored.expectations.parent_visit_wakes, s.expected!.parent_visit_wakes);
});

test('all-self-settled night includes self-settled wakes in wall-clock longest stretch, surpassing total sleep', () => {
  const s = fixture.scenarios.all_self_settled_night;
  const [night] = buildNightSummaries(s.calendar);
  const scored = scoreNight(night, baseScoreOpts(s.activity));

  assert.equal(scored.details.total_sleep_minutes, s.expected!.total_sleep_minutes);
  assert.equal(scored.details.longest_stretch_minutes, s.expected!.longest_stretch_minutes);
  assert.ok(scored.details.longest_stretch_minutes > scored.details.total_sleep_minutes);
  assert.equal(
    scored.details.longest_stretch_minutes,
    Math.round((s.calendar[2].end_ts - s.calendar[0].begin_ts) / 60),
  );
  assert.equal(scored.expectations.self_settled_wakes, s.expected!.self_settled_wakes);
  assert.equal(scored.expectations.parent_visit_wakes, s.expected!.parent_visit_wakes);
});

test('mixed night bridges self-settled wakes on each side of a taken_out wake and picks the longer stretch', () => {
  const s = fixture.scenarios.mixed_self_settled_and_taken_out;
  const [night] = buildNightSummaries(s.calendar);
  const scored = scoreNight(night, baseScoreOpts(s.activity));

  assert.equal(scored.details.total_sleep_minutes, s.expected!.total_sleep_minutes);
  assert.equal(scored.details.longest_stretch_minutes, s.expected!.longest_stretch_minutes);
  assert.equal(scored.details.wake_count, s.expected!.wake_count);
  assert.equal(scored.expectations.self_settled_wakes, s.expected!.self_settled_wakes);
  assert.equal(scored.expectations.parent_visit_wakes, s.expected!.parent_visit_wakes);
});

test('unknown wakes from uncovered activity break the longest stretch', () => {
  const s = fixture.scenarios.uncovered_activity_breaks_stretch;
  const [night] = buildNightSummaries(s.calendar);
  const scored = scoreNight(night, baseScoreOpts(s.activity));

  assert.equal(scored.details.total_sleep_minutes, s.expected!.total_sleep_minutes);
  assert.equal(scored.details.longest_stretch_minutes, s.expected!.longest_stretch_minutes);
  assert.equal(scored.expectations.unknown_wakes, s.expected!.unknown_wakes);
});

test('parent wake overrides govern whether a wake bridges or breaks the longest stretch', () => {
  const s = fixture.scenarios.parent_wake_overrides;
  const [night] = buildNightSummaries(s.calendar);

  const withoutOverride = scoreNight(night, baseScoreOpts(s.activity));
  assert.equal(withoutOverride.details.longest_stretch_minutes, s.expected_without_override!.longest_stretch_minutes);
  assert.deepEqual(withoutOverride.details.longest_stretch, {
    start: s.calendar[1].begin_ts,
    end: s.calendar[2].end_ts,
    duration_minutes: s.expected_without_override!.longest_stretch_minutes,
  });

  const withOverride = scoreNight(night, baseScoreOpts(s.activity, s.annotation));
  assert.equal(withOverride.details.longest_stretch_minutes, s.expected_with_override!.longest_stretch_minutes);
  assert.deepEqual(withOverride.details.longest_stretch, {
    start: s.calendar[0].begin_ts,
    end: s.calendar[1].end_ts,
    duration_minutes: s.expected_with_override!.longest_stretch_minutes,
  });
});

test('overlapping segments and manual window annotations do not double-count or break stretches', () => {
  const s = fixture.scenarios.overlapping_and_annotated_segments;
  const [night] = buildNightSummaries(s.calendar);

  const rawScored = scoreNight(night, baseScoreOpts(s.activity));
  assert.equal(rawScored.details.total_sleep_minutes, s.expected_raw!.total_sleep_minutes);
  assert.equal(rawScored.details.longest_stretch_minutes, s.expected_raw!.longest_stretch_minutes);
  assert.equal(rawScored.details.wake_count, s.expected_raw!.wake_count);

  const annotatedScored = scoreNight(night, baseScoreOpts(s.activity, s.annotation));
  assert.equal(annotatedScored.details.total_sleep_minutes, s.expected_annotated!.total_sleep_minutes);
  assert.equal(annotatedScored.details.longest_stretch_minutes, s.expected_annotated!.longest_stretch_minutes);
  assert.deepEqual(annotatedScored.details.longest_stretch, {
    start: s.annotation!.custom_start_time,
    end: s.annotation!.custom_end_time,
    duration_minutes: s.expected_annotated!.longest_stretch_minutes,
  });
  assert.equal(annotatedScored.details.wake_count, s.expected_annotated!.wake_count);
  assert.equal(annotatedScored.details.adjusted, true);
});

test('correcting an awake block to Baby asleep adds its time to sleep and longest stretch and removes it from wake count', () => {
  const s = fixture.scenarios.false_wake_corrected_to_asleep;
  const [night] = buildNightSummaries(s.calendar);

  const withoutOverride = scoreNight(night, baseScoreOpts(s.activity));
  assert.equal(withoutOverride.details.total_sleep_minutes, s.expected_without_override!.total_sleep_minutes);
  assert.equal(withoutOverride.details.longest_stretch_minutes, s.expected_without_override!.longest_stretch_minutes);
  assert.equal(withoutOverride.details.wake_count, s.expected_without_override!.wake_count);
  assert.deepEqual(withoutOverride.details.longest_stretch, {
    start: s.calendar[1].begin_ts,
    end: s.calendar[2].end_ts,
    duration_minutes: s.expected_without_override!.longest_stretch_minutes,
  });

  const withAsleep = scoreNight(night, baseScoreOpts(s.activity, s.annotation));
  assert.equal(withAsleep.details.total_sleep_minutes, s.expected_with_override!.total_sleep_minutes);
  assert.equal(withAsleep.details.longest_stretch_minutes, s.expected_with_override!.longest_stretch_minutes);
  assert.equal(withAsleep.details.wake_count, s.expected_with_override!.wake_count);
  assert.equal(withAsleep.expectations.self_settled_wakes, s.expected_with_override!.self_settled_wakes);
  assert.equal(withAsleep.expectations.parent_visit_wakes, s.expected_with_override!.parent_visit_wakes);
  assert.deepEqual(withAsleep.details.longest_stretch, {
    start: s.calendar[0].begin_ts,
    end: s.calendar[2].end_ts,
    duration_minutes: s.expected_with_override!.longest_stretch_minutes,
  });
  // Corrected wake remains present in details.wakes so the parent can inspect or revert it on the timeline
  assert.equal(withAsleep.details.wakes.find(w => w.start === 1757989800)?.response, 'asleep');
});

test('custom normalWakeMinutes overrides age default long-wake penalty for newborn feeds', () => {
  const s = fixture.scenarios.custom_normal_wake_minutes_newborn;
  const [night] = buildNightSummaries(s.calendar);
  const base = {
    ...baseScoreOpts(s.activity),
    birthdate: s.birthdate!,
  };

  const withDefault = scoreNight(night, base);
  assert.equal(withDefault.expectations.normal_wake_minutes, s.expected_default!.normal_wake_minutes);
  assert.equal(withDefault.expectations.normal_wake_minutes_custom, false);
  assert.equal(withDefault.expectations.long_wake_penalty, s.expected_default!.long_wake_penalty);
  assert.equal(withDefault.continuity_score, s.expected_default!.continuity_score);

  const withCustom45 = scoreNight(night, { ...base, normalWakeMinutes: 45 });
  assert.equal(withCustom45.expectations.normal_wake_minutes, s.expected_custom_45!.normal_wake_minutes);
  assert.equal(withCustom45.expectations.normal_wake_minutes_custom, true);
  assert.equal(withCustom45.expectations.long_wake_penalty, s.expected_custom_45!.long_wake_penalty);
  assert.equal(withCustom45.continuity_score, s.expected_custom_45!.continuity_score);

  const withCustom60 = scoreNight(night, { ...base, normalWakeMinutes: 60 });
  assert.equal(withCustom60.expectations.normal_wake_minutes, s.expected_custom_60!.normal_wake_minutes);
  assert.equal(withCustom60.expectations.normal_wake_minutes_custom, true);
  assert.equal(withCustom60.expectations.long_wake_penalty, s.expected_custom_60!.long_wake_penalty);
  assert.equal(withCustom60.continuity_score, s.expected_custom_60!.continuity_score);
});

test('Option A continuity deducts progressively (-5, -10, -15, -20) for any parent-assisted wake under 30/40/20/10 weights', () => {
  const s = fixture.scenarios.progressive_parent_assisted_wakes;
  const [night] = buildNightSummaries(s.calendar);

  // 0 parent-assisted wakes (all 4 self-settled): full 30/40/20/10 = 100
  const zeroVisits = scoreNight(night, baseScoreOpts(s.activity));
  assert.equal(zeroVisits.duration_score, 30);
  assert.equal(zeroVisits.continuity_score, 40);
  assert.equal(zeroVisits.onset_score, 20);
  assert.equal(zeroVisits.timing_score, 10);
  assert.equal(zeroVisits.total_score, 100);
  assert.equal(zeroVisits.expectations.excess_wake_penalty, 0);

  // 1 parent-assisted wake (VISIT) -> -5 -> 35/40
  const oneVisit = scoreNight(night, baseScoreOpts({
    covered: true,
    events: [...s.activity.events, { key: 'VISIT', time: 1757986900 }],
  }));
  assert.equal(oneVisit.expectations.parent_visit_wakes, 1);
  assert.equal(oneVisit.expectations.excess_wake_penalty, 5);
  assert.equal(oneVisit.continuity_score, 35);

  // 2 parent-assisted wakes (1 VISIT + 1 REMOVED) -> -5 -10 = -15 -> 25/40
  const twoVisits = scoreNight(night, baseScoreOpts({
    covered: true,
    events: [
      ...s.activity.events,
      { key: 'VISIT', time: 1757986900 },
      { key: 'REMOVED', time: 1757994700 },
    ],
  }));
  assert.equal(twoVisits.expectations.parent_visit_wakes, 2);
  assert.equal(twoVisits.expectations.excess_wake_penalty, 15);
  assert.equal(twoVisits.continuity_score, 25);

  // 3 parent-assisted wakes -> -5 -10 -15 = -30 -> 10/40
  const threeVisits = scoreNight(night, baseScoreOpts({
    covered: true,
    events: [
      ...s.activity.events,
      { key: 'VISIT', time: 1757986900 },
      { key: 'REMOVED', time: 1757994700 },
      { key: 'VISIT', time: 1758002500 },
    ],
  }));
  assert.equal(threeVisits.expectations.parent_visit_wakes, 3);
  assert.equal(threeVisits.expectations.excess_wake_penalty, 30);
  assert.equal(threeVisits.continuity_score, 10);

  // 4 parent-assisted wakes -> -5 -10 -15 -20 = -50 -> floored at 0/40
  const fourVisits = scoreNight(night, baseScoreOpts({
    covered: true,
    events: [
      ...s.activity.events,
      { key: 'VISIT', time: 1757986900 },
      { key: 'REMOVED', time: 1757994700 },
      { key: 'VISIT', time: 1758002500 },
      { key: 'REMOVED', time: 1758010300 },
    ],
  }));
  assert.equal(fourVisits.expectations.parent_visit_wakes, 4);
  assert.equal(fourVisits.expectations.excess_wake_penalty, 40);
  assert.equal(fourVisits.continuity_score, 0);
});

test('sleep_overrides splits a bundled awake block in the middle into independent wakes and recomputes sleep/stretch/score', () => {
  const s = fixture.scenarios.split_bundled_awake_block;
  const [night] = buildNightSummaries(s.calendar);
  const gapStart = s.calendar[0].end_ts; // 1757993400 (4h after bedtime)
  const gapEnd = s.calendar[1].begin_ts; // 1757998800 (5h30m after bedtime)

  // Baseline before split: 1 giant 90m parent_visit wake
  const baseline = scoreNight(night, baseScoreOpts(s.activity));
  assert.equal(baseline.details.total_sleep_minutes, 480);
  assert.equal(baseline.details.longest_stretch_minutes, 240);
  assert.equal(baseline.details.wake_count, 1);
  assert.equal(baseline.expectations.parent_visit_wakes, 1);
  assert.equal(baseline.expectations.long_wake_penalty, 5);

  // Split middle: mark +15m..+70m (55m) as asleep -> 15m self_settled wake + 55m asleep + 20m parent_visit wake
  const splitAnnotation: SleepAnnotation = {
    session_id: 'fixture-baby-001:2025-09-15',
    baby_uid: 'fixture-baby-001',
    sleep_overrides: [{ start: gapStart + 15 * 60, end: gapStart + 70 * 60 }],
    updated_at: 1758020000000,
  };
  const adjusted = applyAnnotation(night, splitAnnotation);
  assert.equal(adjusted.sleep_segments.length, 3);
  assert.equal(adjusted.gaps.length, 2);

  const split = scoreNight(night, baseScoreOpts(s.activity, splitAnnotation));
  assert.equal(split.details.total_sleep_minutes, 535);
  assert.equal(split.details.wake_count, 2);
  assert.equal(split.expectations.self_settled_wakes, 1);
  assert.equal(split.expectations.parent_visit_wakes, 1);
  assert.equal(split.details.wakes[0].response, 'self_settled');
  assert.equal(split.details.wakes[0].duration_minutes, 15);
  assert.equal(split.details.wakes[1].response, 'parent_visit');
  assert.equal(split.details.wakes[1].duration_minutes, 20);
  // Longest stretch bridges seg1 (240m) + self-settled wake (15m) + manual asleep slice (55m) = 310m
  assert.equal(split.details.longest_stretch_minutes, 310);
  assert.deepEqual(split.details.longest_stretch, {
    start: s.calendar[0].begin_ts,
    end: gapStart + 70 * 60,
    duration_minutes: 310,
  });

  // Subsequent wake_override on one of the split wakes works independently
  const withWakeOverride: SleepAnnotation = {
    ...splitAnnotation,
    wake_overrides: { [String(gapStart + 70 * 60)]: 'taken_out' },
  };
  const splitAndOverridden = scoreNight(night, baseScoreOpts(s.activity, withWakeOverride));
  assert.equal(splitAndOverridden.details.wakes[1].response, 'taken_out');
  assert.equal(splitAndOverridden.details.wakes[1].source, 'parent');
  assert.equal(gapEnd - (gapStart + 70 * 60), 20 * 60);
});

test('sleep_overrides trims start or end of an awake block cleanly and snaps sub-minute slivers', () => {
  const s = fixture.scenarios.split_bundled_awake_block;
  const [night] = buildNightSummaries(s.calendar);
  const gapStart = s.calendar[0].end_ts;
  const gapEnd = s.calendar[1].begin_ts;

  // Trim start: baby was actually still asleep for the first 70m of the 90m block
  const trimStartAnnotation: SleepAnnotation = {
    session_id: 'fixture-baby-001:2025-09-15',
    baby_uid: 'fixture-baby-001',
    sleep_overrides: [{ start: gapStart, end: gapStart + 70 * 60 }],
    updated_at: 1758020000000,
  };
  const trimmedStart = scoreNight(night, baseScoreOpts(s.activity, trimStartAnnotation));
  assert.equal(trimmedStart.details.total_sleep_minutes, 550);
  assert.equal(trimmedStart.details.wake_count, 1);
  assert.equal(trimmedStart.details.wakes[0].start, gapStart + 70 * 60);
  assert.equal(trimmedStart.details.wakes[0].duration_minutes, 20);
  assert.equal(trimmedStart.details.wakes[0].response, 'parent_visit');
  assert.equal(trimmedStart.details.longest_stretch_minutes, 310);

  // Trim end 30s shy of gapEnd: sub-minute sliver (<60s) snaps cleanly to gapEnd with no phantom 0m wake,
  // and the VISIT at +72m becomes a check-in while asleep.
  const trimEndSliverAnnotation: SleepAnnotation = {
    session_id: 'fixture-baby-001:2025-09-15',
    baby_uid: 'fixture-baby-001',
    sleep_overrides: [{ start: gapStart + 20 * 60, end: gapEnd - 30 }],
    updated_at: 1758020000000,
  };
  const trimmedEnd = scoreNight(night, baseScoreOpts(s.activity, trimEndSliverAnnotation));
  assert.equal(trimmedEnd.details.total_sleep_minutes, 550);
  assert.equal(trimmedEnd.details.wake_count, 1);
  assert.equal(trimmedEnd.details.wakes[0].start, gapStart);
  assert.equal(trimmedEnd.details.wakes[0].duration_minutes, 20);
  assert.equal(trimmedEnd.details.wakes[0].response, 'self_settled');
  assert.equal(trimmedEnd.details.check_ins.length, 1);
  assert.equal(trimmedEnd.details.longest_stretch_minutes, 570);
});

test('normalizeSleepOverrides sorts, deduplicates, filters invalid ranges, and merges touching/overlapping intervals', () => {
  const normalized = normalizeSleepOverrides([
    { start: 2000, end: 2500 },
    { start: 1000, end: 1500 },
    { start: 1500, end: 1800 },
    { start: 2400, end: 2900 },
    { start: 3000, end: 3000 }, // invalid empty
    { start: 4000, end: 3500 }, // invalid reversed
  ]);
  assert.deepEqual(normalized, [
    { start: 1000, end: 1800 },
    { start: 2000, end: 2900 },
  ]);
});

test('awake_overrides carves a missed wake out of an asleep block, classifies camera VISITs, and updates sleep/stretch/score', () => {
  const s = fixture.scenarios.carve_awake_from_asleep_block;
  const [night] = buildNightSummaries(s.calendar);
  const seg1Start = s.calendar[0].begin_ts; // 1757979000
  const seg1End = s.calendar[0].end_ts; // 1758000600 (+6h)

  // Baseline: 6h asleep + 15m self-settled wake + 3h asleep; VISIT at +2h05m looks like a check-in while asleep
  const baseline = scoreNight(night, baseScoreOpts(s.activity));
  assert.equal(baseline.details.total_sleep_minutes, 540);
  assert.equal(baseline.details.wake_count, 1);
  assert.equal(baseline.details.check_ins.length, 1);
  assert.equal(baseline.details.longest_stretch_minutes, 555);

  // Carve out +2h..+2h20m (20m) as awake -> VISIT at +2h05m is now inside the carved wake!
  const carveStart = seg1Start + 120 * 60;
  const carveEnd = seg1Start + 140 * 60;
  const carveAnnotation: SleepAnnotation = {
    session_id: 'fixture-baby-001:2025-09-15',
    baby_uid: 'fixture-baby-001',
    awake_overrides: [{ start: carveStart, end: carveEnd }],
    updated_at: 1758020000000,
  };
  const carved = scoreNight(night, baseScoreOpts(s.activity, carveAnnotation));
  assert.equal(carved.details.total_sleep_minutes, 520);
  assert.equal(carved.details.wake_count, 2);
  assert.equal(carved.details.check_ins.length, 0);
  assert.equal(carved.details.wakes[0].start, carveStart);
  assert.equal(carved.details.wakes[0].duration_minutes, 20);
  assert.equal(carved.details.wakes[0].response, 'parent_visit');
  assert.equal(carved.details.wakes[1].response, 'self_settled');
  // Longest stretch is now [carveEnd .. seg2End] = 220m + 15m self-settled + 180m = 415m
  assert.equal(carved.details.longest_stretch_minutes, 415);

  // Edge trim with <60s sliver: marking [seg1End - 25m .. seg1End - 30s] as awake snaps to seg1End,
  // expanding the adjacent 15m wake to 40m with no phantom 30s sleep sliver.
  const expandWakeAnnotation: SleepAnnotation = {
    session_id: 'fixture-baby-001:2025-09-15',
    baby_uid: 'fixture-baby-001',
    awake_overrides: [{ start: seg1End - 25 * 60, end: seg1End - 30 }],
    updated_at: 1758020000000,
  };
  const adjusted = applyAnnotation(night, expandWakeAnnotation);
  assert.equal(adjusted.sleep_segments.length, 2);
  assert.equal(adjusted.gaps.length, 1);
  assert.equal(adjusted.gaps[0].duration_minutes, 40);

  // Guard: an awake_override spanning the entire night does not crash or empty sleep segments
  const fullNightGuard: SleepAnnotation = {
    session_id: 'fixture-baby-001:2025-09-15',
    baby_uid: 'fixture-baby-001',
    awake_overrides: [{ start: seg1Start, end: s.calendar[1].end_ts }],
    updated_at: 1758020000000,
  };
  const guarded = applyAnnotation(night, fullNightGuard);
  assert.ok(guarded.sleep_segments.length > 0);
});

test('awake block within first hour auto-classifies as false_start (-2 pts, excluded from wake_count) and can be manually overridden', () => {
  const s = fixture.scenarios.false_start_within_first_hour;
  const [night] = buildNightSummaries(s.calendar);
  const falseStartTs = s.calendar[0].end_ts; // +40m after bedtime
  const trueWakeTs = s.calendar[1].end_ts;   // +4h after bedtime

  // Default: +40m block is auto-classified as false_start (-2 pts, no long-wake penalty), +4h is 1st true wake (-5 pts)
  const scored = scoreNight(night, baseScoreOpts(s.activity));
  assert.equal(scored.details.wakes[0].response, 'false_start');
  assert.equal(scored.details.wakes[0].source, 'nanit');
  assert.equal(scored.details.wakes[1].response, 'parent_visit');
  assert.equal(scored.details.wake_count, 1);
  assert.equal(scored.details.check_ins.length, 0);
  assert.equal(scored.expectations.false_start_wakes, 1);
  assert.equal(scored.expectations.false_start_penalty, 2);
  assert.equal(scored.expectations.parent_visit_wakes, 1);
  assert.equal(scored.expectations.excess_wake_penalty, 5);
  assert.equal(scored.expectations.long_wake_penalty, 0);
  assert.equal(scored.continuity_score, 33); // 40 - 5 - 2

  // Parent manually overrides false start to parent_visit -> counts as 2nd true wake (-15) + long-wake penalty (-3 for 25m vs 10m normal)
  const overriddenToWake = scoreNight(night, baseScoreOpts(s.activity, {
    session_id: 'fixture-baby-001:2025-09-15',
    baby_uid: 'fixture-baby-001',
    wake_overrides: { [String(falseStartTs)]: 'parent_visit' },
    updated_at: 1758020000000,
  }));
  assert.equal(overriddenToWake.details.wakes[0].response, 'parent_visit');
  assert.equal(overriddenToWake.details.wakes[0].source, 'parent');
  assert.equal(overriddenToWake.details.wake_count, 2);
  assert.equal(overriddenToWake.expectations.false_start_wakes, 0);
  assert.equal(overriddenToWake.expectations.false_start_penalty, 0);
  assert.equal(overriddenToWake.expectations.excess_wake_penalty, 15);
  assert.equal(overriddenToWake.expectations.long_wake_penalty, 3);
  assert.equal(overriddenToWake.continuity_score, 22);

  // Parent manually overrides a later wake to false_start -> 0 true wakes, 2 false starts (-4 pts)
  const overriddenToFalseStart = scoreNight(night, baseScoreOpts(s.activity, {
    session_id: 'fixture-baby-001:2025-09-15',
    baby_uid: 'fixture-baby-001',
    wake_overrides: { [String(trueWakeTs)]: 'false_start' },
    updated_at: 1758020000000,
  }));
  assert.equal(overriddenToFalseStart.details.wake_count, 0);
  assert.equal(overriddenToFalseStart.expectations.false_start_wakes, 2);
  assert.equal(overriddenToFalseStart.expectations.false_start_penalty, 4);
  assert.equal(overriddenToFalseStart.expectations.excess_wake_penalty, 0);
  assert.equal(overriddenToFalseStart.continuity_score, 36);

  // Early wake within 1st hour WITHOUT parent intervention classifies as self_settled (0 penalty, bridges stretch)
  const noVisitActivity: WindowActivity = {
    covered: true,
    events: s.activity.events.filter(e => e.key !== 'VISIT'),
  };
  const selfSettledEarly = scoreNight(night, baseScoreOpts(noVisitActivity));
  assert.equal(selfSettledEarly.details.wakes[0].response, 'self_settled');
  assert.equal(selfSettledEarly.expectations.false_start_wakes, 0);
  assert.equal(selfSettledEarly.expectations.false_start_penalty, 0);
  assert.equal(selfSettledEarly.expectations.excess_wake_penalty, 0);
  assert.equal(selfSettledEarly.details.longest_stretch_minutes, Math.round((s.calendar[2].end_ts - s.calendar[0].begin_ts) / 60));

  // Exact 60-minute boundary: +60m with VISIT -> false_start, +60m without VISIT -> self_settled, +61m with VISIT -> parent_visit
  const nightStart = 1757979000;
  const boundaryWithVisit = classifyWakes(
    [
      { start: nightStart + 3600, end: nightStart + 4200, duration_minutes: 10 },
      { start: nightStart + 3660, end: nightStart + 4260, duration_minutes: 10 },
    ],
    {
      covered: true,
      events: [
        { key: 'VISIT', time: nightStart + 3660 },
      ],
    },
    null,
    nightStart,
  );
  assert.equal(boundaryWithVisit[0].response, 'false_start');
  assert.equal(boundaryWithVisit[1].response, 'parent_visit');

  const boundaryNoVisit = classifyWakes(
    [{ start: nightStart + 3600, end: nightStart + 4200, duration_minutes: 10 }],
    { covered: true, events: [{ key: 'FELL_ASLEEP', time: nightStart }] },
    null,
    nightStart,
  );
  assert.equal(boundaryNoVisit[0].response, 'self_settled');
});

test('consecutive parent-assisted wakes separated by <=15m auto-cluster into 1 wake while >15m stay separate and manual splits/merges are respected', () => {
  const s = fixture.scenarios.clustered_parent_visit_session;
  const [night] = buildNightSummaries(s.calendar);

  // Three mini-wakes separated by 6m and 7m auto-cluster into 1 (24m, taken_out due to REMOVED),
  // while the 4th wake after a 20m bridge stays separate -> 2 total wakes instead of 4!
  const { night: prepared } = prepareNight(night, null, s.activity);
  assert.equal(prepared.gaps.length, 2);
  assert.equal(prepared.gaps[0].duration_minutes, 24);
  assert.equal(prepared.gaps[1].duration_minutes, 6);

  const scored = scoreNight(night, baseScoreOpts(s.activity));
  assert.equal(scored.details.wake_count, 2);
  assert.equal(scored.expectations.parent_visit_wakes, 2);
  assert.equal(scored.expectations.excess_wake_penalty, 15); // 2 wakes (-5 -10), NOT 4 wakes (-40)
  assert.equal(scored.details.wakes[0].clustered_count, 3);
  assert.equal(scored.details.wakes[0].response, 'taken_out');
  assert.equal(scored.details.wakes[0].visit_times.length, 3);
  assert.equal(scored.details.wakes[1].clustered_count, undefined);
  assert.equal(scored.details.wakes[1].response, 'parent_visit');

  // Explicit manual split (`sleep_overrides` on the 6m bridge) prevents auto-clustering across that bridge
  const keepSplitAnnotation: SleepAnnotation = {
    session_id: 'fixture-baby-001:2025-09-15',
    baby_uid: 'fixture-baby-001',
    sleep_overrides: [{ start: s.calendar[1].begin_ts, end: s.calendar[1].end_ts }],
    updated_at: 1758020000000,
  };
  const keptSplit = scoreNight(night, baseScoreOpts(s.activity, keepSplitAnnotation));
  assert.equal(keptSplit.details.wake_count, 3);
  assert.equal(keptSplit.details.wakes[0].clustered_count, undefined);
  assert.equal(keptSplit.details.wakes[1].clustered_count, 2);

  // Manual merge (`awake_overrides` covering the 20m bridge) combines the remaining separate wake into 1 single wake (-5)
  const manualMergeAnnotation: SleepAnnotation = {
    session_id: 'fixture-baby-001:2025-09-15',
    baby_uid: 'fixture-baby-001',
    awake_overrides: [{ start: s.calendar[3].begin_ts, end: s.calendar[3].end_ts }],
    updated_at: 1758020000000,
  };
  const manuallyMerged = scoreNight(night, baseScoreOpts(s.activity, manualMergeAnnotation));
  assert.equal(manuallyMerged.details.wake_count, 1);
  assert.equal(manuallyMerged.expectations.parent_visit_wakes, 1);
  assert.equal(manuallyMerged.expectations.excess_wake_penalty, 5);
});
