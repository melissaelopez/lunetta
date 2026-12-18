import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAllTimeTrendSeries, computeAllTimeRecords, shiftDateStr } from '../src/services/sleep-records.js';
import { nightWindowFromDateStr, parseHourParam } from '../src/services/night-windows.js';

test('computeAllTimeRecords returns null metrics for empty history', () => {
  const res = computeAllTimeRecords([], 12345);
  assert.deepEqual(res, {
    highest_score: null,
    longest_stretch_minutes: null,
    most_sleep_minutes: null,
    nights_analyzed: 0,
    earliest_date: null,
    latest_date: null,
    updated_at: 12345,
  });
});

test('computeAllTimeRecords finds highest score, longest stretch, and most sleep across nights and breaks ties toward newest date', () => {
  const res = computeAllTimeRecords([
    { date: '2026-10-15', score: 94, longest_stretch_minutes: 340, total_sleep_minutes: 615 },
    { date: '2026-10-28', score: 86, longest_stretch_minutes: 425, total_sleep_minutes: 600 },
    { date: '2026-11-05', score: 94, longest_stretch_minutes: 380, total_sleep_minutes: 675 },
    { date: '2026-11-18', score: 91, longest_stretch_minutes: 425, total_sleep_minutes: 640 },
  ], 999);

  assert.deepEqual(res.highest_score, { value: 94, date: '2026-11-05' });
  assert.deepEqual(res.longest_stretch_minutes, { value: 425, date: '2026-11-18' });
  assert.deepEqual(res.most_sleep_minutes, { value: 675, date: '2026-11-05' });
  assert.equal(res.nights_analyzed, 4);
  assert.equal(res.earliest_date, '2026-10-15');
  assert.equal(res.latest_date, '2026-11-18');
  assert.equal(res.updated_at, 999);
});

test('shiftDateStr crosses month, year, and leap day boundaries accurately', () => {
  assert.equal(shiftDateStr('2026-01-01', -1), '2025-12-31');
  assert.equal(shiftDateStr('2024-03-01', -1), '2024-02-29');
  assert.equal(shiftDateStr('2026-11-23', 10), '2026-12-03');
});

test('nightWindowFromDateStr and parseHourParam support half-hour increments accurately', () => {
  assert.equal(parseHourParam('19.5', 19), 19.5);
  assert.equal(parseHourParam('7.5', 8), 7.5);
  assert.equal(parseHourParam('bad', 19), 19);

  // Night of 2026-11-22 in UTC (tzOffset = 0): 19:30 -> next day 11:30 (7.5 + 4h buffer)
  const w = nightWindowFromDateStr('2026-11-22', 19.5, 7.5, 0);
  assert.equal(new Date(w.start * 1000).toISOString(), '2026-11-22T19:30:00.000Z');
  assert.equal(new Date(w.end * 1000).toISOString(), '2026-11-23T11:30:00.000Z');
});

test('buildAllTimeTrendSeries spans earliest recorded night through endDate with null rows for missing nights', () => {
  const series = buildAllTimeTrendSeries(
    {
      '2026-11-20': {
        date: '2026-11-20',
        score: 88,
        longest_stretch_minutes: 390,
        total_sleep_minutes: 620,
        wake_count: 2,
        self_settled_wakes: 1,
        parent_visit_wakes: 1,
        unknown_wakes: 0,
      },
      '2026-11-22': {
        date: '2026-11-22',
        score: 95,
        longest_stretch_minutes: 480,
        total_sleep_minutes: 660,
        wake_count: 1,
        self_settled_wakes: 1,
        parent_visit_wakes: 0,
        unknown_wakes: 0,
      },
    },
    '2026-11-23',
  );

  assert.equal(series.length, 4);
  assert.deepEqual(series.map(s => s.date), ['2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23']);
  assert.equal(series[0].score, 88);
  assert.equal(series[0].parent_visit_wakes, 1);
  assert.equal(series[1].score, null);
  assert.equal(series[1].total_sleep_minutes, null);
  assert.equal(series[2].score, 95);
  assert.equal(series[2].self_settled_wakes, 1);
  assert.equal(series[3].score, null);
});
