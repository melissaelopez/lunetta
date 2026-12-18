import type { CheckIn, WakeDetail, WakeResponse } from '../services/night-activity.js';

export interface SleepScoreBreakdown {
  total_score: number;
  duration_score: number;
  continuity_score: number;
  onset_score: number; // longest-stretch score (historical name)
  timing_score: number;
  details: {
    total_sleep_minutes: number;
    target_sleep_minutes: number;
    wake_count: number;
    longest_stretch_minutes: number;
    /** Exact start/end timestamps (unix seconds) and asleep duration of the longest stretch. */
    longest_stretch?: {
      start: number;
      end: number;
      duration_minutes: number;
    };
    bedtime: string;
    wake_time: string;
    custom_bedtime?: string;
    custom_wake_time?: string;
    /** true when a manual annotation changed the night window */
    adjusted: boolean;
    /** Each wake with whether a parent responded (from Nanit VISIT/REMOVED events or the parent's override). */
    wakes: WakeDetail[];
    /** Parent visits while the baby was asleep. */
    check_ins: CheckIn[];
  };
  expectations: {
    adjusted_age_months: number;
    ideal_sleep_hours: number;
    expected_wakes: number;
    normal_wake_minutes: number;
    /** true when normal_wake_minutes was customized by the parent instead of using the age default. */
    normal_wake_minutes_custom?: boolean;
    expected_stretch_hours: number;
    ideal_bedtime_range: [number, number];
    excess_wake_penalty: number;
    long_wake_penalty: number;
    false_start_penalty: number;
    /** Deprecated: all self-settled wakes are now excluded from breaking the longest stretch. */
    brief_wake_minutes?: number;
    self_settled_wakes: number;
    parent_visit_wakes: number;
    false_start_wakes: number;
    unknown_wakes: number;
  };
}

export interface SleepOverrideInterval {
  /** Unix timestamp (seconds), start of the parent-marked asleep interval. */
  start: number;
  /** Unix timestamp (seconds), end of the parent-marked asleep interval (must be > start). */
  end: number;
}

export interface SleepAnnotation {
  session_id: string;
  baby_uid: string;
  custom_start_time?: number;
  custom_end_time?: number;
  notes?: string;
  /** Parent corrections to wake labels, keyed by the wake's start (unix seconds). */
  wake_overrides?: Record<string, WakeResponse>;
  /** Parent-marked asleep intervals (unix seconds) that split or trim bundled awake blocks. */
  sleep_overrides?: SleepOverrideInterval[];
  /** Parent-marked awake intervals (unix seconds) that carve out wakes inside asleep blocks. */
  awake_overrides?: SleepOverrideInterval[];
  /** Parent-logged sleep factors for this night (e.g. swaddle/sleep sack type, dream feed, white noise). */
  sleep_factors?: string[];
  /** Date (YYYY-MM-DD) these factors were carried over from; cleared once explicitly edited on this night. */
  sleep_factors_inherited_from?: string;
  updated_at: number;
}

export interface ApiError {
  error: string;
  message: string;
  status: number;
}
