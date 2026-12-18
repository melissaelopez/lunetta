import type {
  NanitTokens,
  MfaChallenge,
  Baby,
  CalendarEvent,
  NanitMessage,
  ScoredNight,
  SleepAnnotation,
  SleepOverrideInterval,
  WakeResponse,
  DaysResponse,
} from '../types';
import { clearGeminiKey, getGeminiKey } from '../utils/geminiKey';

const BASE = '/api';

export class ApiRequestError extends Error {
  code?: string;
  status?: number;
  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = code;
    this.status = status;
  }
}

function geminiHeaders(): Record<string, string> {
  const key = getGeminiKey();
  return key ? { 'X-Gemini-Api-Key': key } : {};
}

function getToken(): string | null {
  return localStorage.getItem('lunetta_access_token');
}

function setTokens(tokens: NanitTokens) {
  localStorage.setItem('lunetta_access_token', tokens.access_token);
  localStorage.setItem('lunetta_token', tokens.token);
  localStorage.setItem('lunetta_refresh_token', tokens.refresh_token);
}

function clearTokens() {
  localStorage.removeItem('lunetta_access_token');
  localStorage.removeItem('lunetta_token');
  localStorage.removeItem('lunetta_refresh_token');
}

let _authFailureHandled = false;
let _refreshPromise: Promise<string> | null = null;

function forceLogout() {
  if (_authFailureHandled) return;
  _authFailureHandled = true;
  clearTokens();
  // Small delay so any in-flight console errors flush first
  setTimeout(() => {
    if (window.location.pathname !== '/login') {
      window.location.href = '/login';
    }
  }, 50);
}

function fetchWithToken(url: string, options: RequestInit, token: string): Promise<Response> {
  return fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...options.headers,
    },
  });
}

function refreshAccessToken(): Promise<string> {
  if (_refreshPromise) return _refreshPromise;

  _refreshPromise = (async () => {
    const refreshToken = localStorage.getItem('lunetta_refresh_token');
    const accessToken = getToken();
    if (!refreshToken || !accessToken) {
      forceLogout();
      throw new Error('Session expired');
    }

    const refreshRes = await fetch(`${BASE}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_token: accessToken, refresh_token: refreshToken }),
    });
    if (refreshRes.status === 401) {
      // Another tab may have rotated the token while this request was in flight.
      const newerToken = getToken();
      if (newerToken && newerToken !== accessToken) return newerToken;
      forceLogout();
      throw new Error('Session expired');
    }
    if (!refreshRes.ok) throw new Error('Could not refresh session. Please try again.');

    const newTokens = await refreshRes.json() as NanitTokens;
    if (!newTokens.access_token || !newTokens.refresh_token) {
      throw new Error('Could not refresh session. Please try again.');
    }
    setTokens(newTokens);
    return newTokens.access_token;
  })().finally(() => { _refreshPromise = null; });
  return _refreshPromise;
}

async function authFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const token = getToken();
  if (!token) {
    forceLogout();
    throw new Error('Not authenticated');
  }
  if (_authFailureHandled) throw new Error('Session expired');

  const res = await fetchWithToken(url, options, token);

  if (res.status === 401) {
    const currentToken = getToken();
    const replacementToken = currentToken && currentToken !== token
      ? currentToken
      : await refreshAccessToken();
    const retry = await fetchWithToken(url, options, replacementToken);
    if (retry.status === 401) {
      forceLogout();
      throw new Error('Session expired');
    }
    return retry;
  }

  return res;
}

// Auth
export async function login(email: string, password: string): Promise<NanitTokens | MfaChallenge> {
  const res = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });

  const data = await res.json();
  if (res.status === 482 || data.mfa_required) {
    return data as MfaChallenge;
  }
  if (!res.ok) throw new Error(data.message || 'Login failed');

  setTokens(data);
  return data as NanitTokens;
}

export async function loginMfa(
  email: string,
  password: string,
  mfaToken: string,
  mfaCode: string,
  channel: string,
): Promise<NanitTokens> {
  const res = await fetch(`${BASE}/auth/mfa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, mfa_token: mfaToken, mfa_code: mfaCode, channel }),
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'MFA verification failed');

  setTokens(data);
  return data;
}

export function logout() {
  clearTokens();
  clearGeminiKey();
  videoEventsCache.clear();
  window.location.href = '/login';
}

export function isAuthenticated(): boolean {
  return !!getToken();
}

// Babies
export async function getBabies(): Promise<Baby[]> {
  const res = await authFetch(`${BASE}/babies`);
  const data = await res.json();
  return data.babies;
}

// Baby settings + developmental profile (synced server-side, also used in AI prompts)
export interface BabySettings {
  baby_uid: string;
  name?: string;
  pronouns?: 'they' | 'she' | 'he';
  bedtime_hour?: number;
  wake_hour?: number;
  premature_weeks?: number;
  normal_wake_minutes?: number | null;
  custom_sleep_factors?: string[];
  milestones?: {
    rolls_back_to_belly?: boolean;
    rolls_belly_to_back?: boolean;
    sits_unassisted?: boolean;
    pulls_to_stand?: boolean;
  };
  sleepwear?: 'swaddle' | 'sleep_sack' | 'none';
  pacifier?: boolean;
  notes?: string;
  updated_at: number;
}

export async function getBabySettings(babyUid: string): Promise<BabySettings | null> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/settings`);
  const data = await res.json();
  return data.settings ?? null;
}

export async function saveBabySettings(babyUid: string, settings: Omit<BabySettings, 'baby_uid' | 'updated_at'>): Promise<BabySettings> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/settings`, { method: 'PUT', body: JSON.stringify(settings) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Could not save settings');
  return data.settings;
}

// Sleep (derived from calendar auto_sleep entries)
export async function getSleepScore(
  babyUid: string,
  start: number,
  end: number,
  birthdate: string,
  prematureWeeks: number = 0,
  bedtimeHour?: number,
  normalWakeMinutes?: number | null,
): Promise<ScoredNight[]> {
  const params = new URLSearchParams({
    start: String(start),
    end: String(end),
    birthdate,
    premature_weeks: String(prematureWeeks),
    tz_offset: String(new Date().getTimezoneOffset()),
    ...(bedtimeHour !== undefined ? { bedtime_hour: String(bedtimeHour) } : {}),
    ...(normalWakeMinutes === null
      ? { normal_wake_minutes: 'default' }
      : normalWakeMinutes !== undefined
        ? { normal_wake_minutes: String(normalWakeMinutes) }
        : {}),
  });
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/score?${params}`);
  const data = await res.json();
  return data.scores || [];
}

/**
 * Save a manual night adjustment. Pass `null` for both times to clear it.
 * Times are unix seconds.
 */
export async function updateSleepAnnotation(
  babyUid: string,
  nightId: string,
  customStartTime: number | null,
  customEndTime: number | null,
  notes?: string,
): Promise<SleepAnnotation | null> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/${encodeURIComponent(nightId)}`, {
    method: 'PUT',
    body: JSON.stringify({
      custom_start_time: customStartTime,
      custom_end_time: customEndTime,
      notes,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Could not save adjustment');
  return data.annotation ?? null;
}

/** Relabel one wake (null = go back to what the camera detected). */
export async function setWakeOverride(
  babyUid: string,
  nightId: string,
  wakeStart: number,
  response: Exclude<WakeResponse, 'unknown'> | null,
): Promise<SleepAnnotation | null> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/${encodeURIComponent(nightId)}`, {
    method: 'PUT',
    body: JSON.stringify({ wake_override: { start: wakeStart, response } }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Could not save');
  return data.annotation ?? null;
}

/** Save parent-marked asleep/awake split intervals (and optional wake label) in one atomic update. */
export async function setTimelineSplits(
  babyUid: string,
  nightId: string,
  payload: {
    sleep_overrides?: SleepOverrideInterval[] | null;
    awake_overrides?: SleepOverrideInterval[] | null;
    wake_override?: { start: number; response: Exclude<WakeResponse, 'unknown'> | null };
  },
): Promise<SleepAnnotation | null> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/${encodeURIComponent(nightId)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Could not save split');
  return data.annotation ?? null;
}

/** Fetch effective sleep factors (own or carried over from prior night) and note for a date. */
export async function getSleepFactors(
  babyUid: string,
  date: string,
): Promise<{ night_id: string; sleep_factors: string[]; inherited: boolean; inherited_from: string | null; notes: string }> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/factors?date=${encodeURIComponent(date)}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Could not load sleep factors');
  return data;
}

/** Save the parent-selected sleep factors checklist for a night. */
export async function setSleepFactors(
  babyUid: string,
  nightId: string,
  sleepFactors: string[],
): Promise<SleepAnnotation | null> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/${encodeURIComponent(nightId)}`, {
    method: 'PUT',
    body: JSON.stringify({ sleep_factors: sleepFactors }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Could not save sleep factors');
  return data.annotation ?? null;
}

/** Save a qualitative parent note for a night (pass empty string to clear). */
export async function setNightNotes(
  babyUid: string,
  nightId: string,
  notes: string,
): Promise<SleepAnnotation | null> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/${encodeURIComponent(nightId)}`, {
    method: 'PUT',
    body: JSON.stringify({ notes }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Could not save note');
  return data.annotation ?? null;
}

// Whole days: nights + naps + nap stats
export async function getSleepDays(
  babyUid: string,
  birthdate: string,
  prematureWeeks: number,
  days: number,
  bedtimeHour: number,
  wakeHour: number,
): Promise<DaysResponse> {
  const params = new URLSearchParams({
    birthdate,
    premature_weeks: String(prematureWeeks),
    days: String(days),
    bedtime_hour: String(bedtimeHour),
    wake_hour: String(wakeHour),
    tz_offset: String(new Date().getTimezoneOffset()),
  });
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/days?${params}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Could not load days');
  return data;
}

// Sleep trend (multi-day)
export interface TrendPoint {
  date: string;
  score: number | null;
  total_sleep_minutes: number | null;
  wake_count?: number;
  self_settled_wakes?: number | null;
  parent_visit_wakes?: number | null;
  unknown_wakes?: number | null;
  longest_stretch_minutes?: number | null;
  bedtime?: string;
  wake_time?: string;
}

export async function getSleepTrend(
  babyUid: string,
  birthdate: string,
  days: number | 'all' = 7,
  bedtimeHour: number = 19,
  wakeHour: number = 8,
  prematureWeeks: number = 0,
): Promise<TrendPoint[]> {
  const params = new URLSearchParams({
    birthdate,
    days: String(days),
    bedtime_hour: String(bedtimeHour),
    wake_hour: String(wakeHour),
    premature_weeks: String(prematureWeeks),
    tz_offset: String(new Date().getTimezoneOffset()),
  });
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/trend?${params}`);
  const data = await res.json();
  return data.trend || [];
}

// All-time sleep highs
export interface SleepRecordMetric {
  value: number;
  date: string;
}

export interface AllTimeSleepRecords {
  highest_score: SleepRecordMetric | null;
  longest_stretch_minutes: SleepRecordMetric | null;
  most_sleep_minutes: SleepRecordMetric | null;
  nights_analyzed: number;
  earliest_date: string | null;
  latest_date: string | null;
  updated_at: number;
}

export async function getAllTimeSleepRecords(
  babyUid: string,
  birthdate: string,
  prematureWeeks: number = 0,
  bedtimeHour: number = 19,
  wakeHour: number = 8,
  force = false,
): Promise<AllTimeSleepRecords> {
  const params = new URLSearchParams({
    birthdate,
    premature_weeks: String(prematureWeeks),
    bedtime_hour: String(bedtimeHour),
    wake_hour: String(wakeHour),
    tz_offset: String(new Date().getTimezoneOffset()),
    ...(force ? { force: 'true' } : {}),
  });
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/records?${params}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Could not load all-time highs');
  return data.records;
}

// Night Comparison
export interface NightComparison {
  summary: string;
  score_difference: number;
  winner: 'a' | 'b' | 'tie';
  key_differences: Array<{ metric: string; night_a: string; night_b: string; impact: string }>;
  what_drove_difference: string;
  recommendation: string;
}

export async function compareNights(
  babyUid: string,
  dateA: string,
  dateB: string,
  birthdate: string,
  prematureWeeks: number,
  bedtimeHour: number,
  wakeHour: number,
): Promise<{ comparison: NightComparison; night_a: any; night_b: any; images_used: { a: number; b: number } }> {
  const params = new URLSearchParams({
    date_a: dateA,
    date_b: dateB,
    birthdate,
    premature_weeks: String(prematureWeeks),
    bedtime_hour: String(bedtimeHour),
    wake_hour: String(wakeHour),
    tz_offset: String(new Date().getTimezoneOffset()),
  });
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/compare?${params}`);
  return res.json();
}

// Regression Alerts
export interface RegressionAlert {
  id: string;
  severity: 'info' | 'warning' | 'concern';
  title: string;
  description: string;
  metric: 'score' | 'duration' | 'wakes' | 'stretch' | 'bedtime';
  trend: 'declining' | 'worsening' | 'inconsistent';
  affected_nights: number;
  recent_values: Array<{ date: string; value: number }>;
}

export async function getRegressionAlerts(
  babyUid: string,
  birthdate: string,
  prematureWeeks: number,
  bedtimeHour: number = 19,
  wakeHour: number = 8,
): Promise<{ alerts: RegressionAlert[]; nights_analyzed: number }> {
  const params = new URLSearchParams({
    birthdate,
    premature_weeks: String(prematureWeeks),
    days: '10',
    bedtime_hour: String(bedtimeHour),
    wake_hour: String(wakeHour),
    tz_offset: String(new Date().getTimezoneOffset()),
  });
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/alerts?${params}`);
  return res.json();
}

// Schedule Optimizer
export interface ScheduleRecommendation {
  recommended_bedtime: { start_hour: number; end_hour: number };
  recommended_wake: { start_hour: number; end_hour: number };
  confidence: 'low' | 'medium' | 'high';
  nights_analyzed: number;
  reasoning: string;
  observed_patterns: string[];
  expected_impact: string;
  cautions: string[];
  current_vs_recommended: string;
}

export async function getScheduleRecommendation(
  babyUid: string,
  birthdate: string,
  prematureWeeks: number,
  bedtimeHour: number,
  wakeHour: number,
  force = false,
): Promise<{ recommendation: ScheduleRecommendation; nights_analyzed: number; cached: boolean }> {
  const params = new URLSearchParams({
    birthdate,
    premature_weeks: String(prematureWeeks),
    days: '21',
    bedtime_hour: String(bedtimeHour),
    wake_hour: String(wakeHour),
    tz_offset: String(new Date().getTimezoneOffset()),
    ...(force ? { force: 'true' } : {}),
  });
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/schedule-optimizer?${params}`);
  return res.json();
}

// Audio Analysis — cry type classification
export interface AudioAnalysis {
  vocalization_detected: boolean;
  classification: 'none' | 'fussing' | 'crying' | 'screaming' | 'cooing' | 'babbling' | 'breathing' | 'other';
  intensity: 'none' | 'low' | 'moderate' | 'high';
  cry_type: 'hunger' | 'tired' | 'pain_discomfort' | 'gas' | 'overstimulated' | 'attention' | 'wake_up' | 'unknown' | null;
  confidence: number;
  duration_estimate_seconds: number;
  patterns: string[];
  description: string;
  recommendation: string;
  no_audio_track?: boolean;
}

export async function analyzeAudio(
  babyUid: string,
  clipUrl: string,
  eventType: string,
  birthdate: string,
  prematureWeeks: number,
): Promise<{ analysis: AudioAnalysis; cached: boolean }> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/video/analyze-audio`, {
    method: 'POST',
    headers: geminiHeaders(),
    body: JSON.stringify({
      clip_url: clipUrl,
      event_type: eventType,
      birthdate,
      premature_weeks: prematureWeeks,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new ApiRequestError(data.message || 'Audio analysis failed', data.error, res.status);
  return data;
}

// Milestones — celebration-worthy achievements
export interface Milestone {
  id: string;
  icon: string;
  title: string;
  description: string;
  date: string;
  kind: 'record' | 'streak' | 'first' | 'improvement';
}

export async function getMilestones(
  babyUid: string,
  birthdate: string,
  prematureWeeks: number,
  days: number = 14,
  bedtimeHour: number = 19,
  wakeHour: number = 8,
): Promise<{ milestones: Milestone[]; nights_analyzed: number }> {
  const params = new URLSearchParams({
    birthdate,
    premature_weeks: String(prematureWeeks),
    days: String(days),
    bedtime_hour: String(bedtimeHour),
    wake_hour: String(wakeHour),
    tz_offset: String(new Date().getTimezoneOffset()),
  });
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/milestones?${params}`);
  return res.json();
}

// AI Insights
export interface VideoAnalysis {
  stillness_score: number; // 1-5
  stillness_description: string;
  positions_observed: string[];
  dominant_position: string;
  position_changes: number;
  environment_observations: string[];
  safety_alerts: string[];
  observations: string[];
}

export interface NightInsights {
  summary: string;
  keyFactors: { positive: string[]; negative: string[] };
  comparison: string;
  patterns: string[];
  tip: string;
  video_analysis?: VideoAnalysis;
  video_observations?: string[]; // legacy field
}

export interface NightInsightsResult {
  insights: NightInsights | null;
  needsApiKey: boolean;
  usingUserKey: boolean;
  cached?: boolean;
  generatedAt?: number | null;
  stale?: boolean;
  staleReason?: string | null;
}

export async function getInsights(
  babyUid: string,
  start: number,
  end: number,
  birthdate: string,
  prematureWeeks: number = 0,
  bedtimeHour: number = 19,
  wakeHour: number = 8,
  force = false,
): Promise<NightInsightsResult> {
  const params = new URLSearchParams({
    start: String(start),
    end: String(end),
    birthdate,
    premature_weeks: String(prematureWeeks),
    bedtime_hour: String(bedtimeHour),
    wake_hour: String(wakeHour),
    tz_offset: String(new Date().getTimezoneOffset()),
    ...(force ? { force: 'true' } : {}),
  });
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/insights?${params}`, {
    headers: geminiHeaders(),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new ApiRequestError(data.message || 'Failed to generate insights', data.error, res.status);
  }
  if (data.needs_api_key) {
    return { insights: null, needsApiKey: true, usingUserKey: false };
  }
  let insights = data.insights ?? null;

  // Defensive: backend may return insights as a JSON string (e.g. from stale cache)
  if (typeof insights === 'string') {
    try { insights = JSON.parse(insights); } catch { /* leave as-is */ }
  }
  // Defensive: older cached insights sometimes had the full JSON blob in the summary field
  if (insights && typeof insights.summary === 'string' && insights.summary.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(insights.summary);
      if (parsed && typeof parsed.summary === 'string' && !parsed.summary.trim().startsWith('{')) {
        insights = parsed;
      }
    } catch { /* leave as-is */ }
  }

  return {
    insights,
    needsApiKey: false,
    usingUserKey: !!data.using_user_key,
    cached: !!data.cached,
    generatedAt: typeof data.generated_at === 'number' ? data.generated_at : null,
    stale: !!data.stale,
    staleReason: typeof data.stale_reason === 'string' ? data.stale_reason : null,
  };
}

export type GeminiChatModel = 'gemini-flash-latest' | 'gemini-pro-latest';

export interface InsightsChatMessage {
  role: 'user' | 'assistant';
  content: string;
  created_at?: number;
  model?: string;
}

export interface InsightsChatSummary {
  night_date: string;
  message_count: number;
  preview: string;
  updated_at: number;
}

export async function getInsightsChat(
  babyUid: string,
  nightDate?: string,
  nightStart?: number,
): Promise<{ night_date: string; messages: InsightsChatMessage[]; updated_at: number | null }> {
  const params = new URLSearchParams({
    tz_offset: String(new Date().getTimezoneOffset()),
    ...(nightDate ? { date: nightDate } : {}),
    ...(!nightDate && nightStart ? { start: String(nightStart) } : {}),
  });
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/insights/chat?${params}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Could not load chat history');
  return {
    night_date: data.night_date,
    messages: data.messages || [],
    updated_at: data.updated_at ?? null,
  };
}

export async function listInsightsChats(
  babyUid: string,
  limit = 30,
): Promise<InsightsChatSummary[]> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/insights/chats?limit=${limit}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Could not load saved chats');
  return data.chats || [];
}

export async function deleteInsightsChat(
  babyUid: string,
  nightDate?: string,
  nightStart?: number,
): Promise<void> {
  const params = new URLSearchParams({
    tz_offset: String(new Date().getTimezoneOffset()),
    ...(nightDate ? { date: nightDate } : {}),
    ...(!nightDate && nightStart ? { start: String(nightStart) } : {}),
  });
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/insights/chat?${params}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.message || 'Could not clear chat history');
  }
}

export async function chatNightInsights(
  babyUid: string,
  start: number,
  end: number,
  birthdate: string,
  prematureWeeks: number,
  bedtimeHour: number,
  wakeHour: number,
  messages: InsightsChatMessage[],
  currentInsights?: NightInsights | null,
  model?: GeminiChatModel,
  nightDate?: string,
): Promise<{
  reply: string | null;
  needsApiKey: boolean;
  model?: string;
  contextDays?: number;
  nightDate?: string;
  messages?: InsightsChatMessage[];
  updatedAt?: number;
}> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/sleep/insights/chat`, {
    method: 'POST',
    headers: geminiHeaders(),
    body: JSON.stringify({
      start,
      end,
      birthdate,
      premature_weeks: prematureWeeks,
      bedtime_hour: bedtimeHour,
      wake_hour: wakeHour,
      tz_offset: new Date().getTimezoneOffset(),
      messages,
      current_insights: currentInsights ?? null,
      ...(model ? { model } : {}),
      ...(nightDate ? { night_date: nightDate } : {}),
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new ApiRequestError(data.message || 'Chat request failed', data.error, res.status);
  }
  return {
    reply: data.reply ?? null,
    needsApiKey: !!data.needs_api_key,
    model: data.model,
    contextDays: data.context_days,
    nightDate: data.night_date,
    messages: data.messages,
    updatedAt: data.updated_at,
  };
}

// Events
export async function getEvents(babyUid: string, type?: string, limit = 100): Promise<NanitMessage[]> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (type) params.set('type', type);
  const res = await authFetch(`${BASE}/babies/${babyUid}/events?${params}`);
  const data = await res.json();
  return data.messages || [];
}

// Video events (with clip URLs) — cached briefly so SleepTimeline and VideoEventsCard share one fetch
const VIDEO_EVENTS_CACHE_TTL_MS = 2 * 60 * 1000;
const videoEventsCache = new Map<string, { at: number; promise: Promise<any> }>();

export function getVideoEvents(babyUid: string, limit = 20, force = false): Promise<any> {
  const key = `${babyUid}:${limit}`;
  const hit = !force ? videoEventsCache.get(key) : undefined;
  if (hit && Date.now() - hit.at < VIDEO_EVENTS_CACHE_TTL_MS) return hit.promise;

  const promise = authFetch(`${BASE}/babies/${babyUid}/video/events?limit=${limit}`)
    .then(async res => {
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || 'Could not load video events');
      return data;
    })
    .catch(err => {
      videoEventsCache.delete(key);
      throw err;
    });

  videoEventsCache.set(key, { at: Date.now(), promise });
  return promise;
}

export async function analyzeVideoClip(
  babyUid: string,
  clipUrl: string | null,
  thumbnailUrl: string | null,
  eventType: string,
  eventTitle: string,
  birthdate: string,
  prematureWeeks: number,
): Promise<any> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/video/analyze`, {
    method: 'POST',
    body: JSON.stringify({
      clip_url: clipUrl,
      thumbnail_url: thumbnailUrl,
      event_type: eventType,
      event_title: eventTitle,
      birthdate,
      premature_weeks: prematureWeeks,
    }),
  });
  return res.json();
}

export async function getVideoStatus(babyUid: string): Promise<{ ffmpeg_available: boolean; ai_available: boolean; audio_available: boolean }> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/video/status`, { headers: geminiHeaders() });
  return res.json();
}

// Long-term video patterns across multiple nights
export interface VideoPatterns {
  summary: string;
  patterns: Array<{ title: string; observation: string; evidence: string[] }>;
  correlations: Array<{ factor: string; impact: string; nights_affected: number }>;
  environmental_trends: string[];
  behavioral_trends: string[];
  recommendations: string[];
}

export async function getVideoPatterns(
  babyUid: string,
  birthdate: string,
  prematureWeeks: number,
  days: number = 5,
  bedtimeHour: number = 19,
  wakeHour: number = 8,
): Promise<{ patterns: VideoPatterns | null; nights_analyzed?: number; events_analyzed?: number; message?: string }> {
  const params = new URLSearchParams({
    birthdate,
    premature_weeks: String(prematureWeeks),
    days: String(days),
    bedtime_hour: String(bedtimeHour),
    wake_hour: String(wakeHour),
    tz_offset: String(new Date().getTimezoneOffset()),
  });
  const res = await authFetch(`${BASE}/babies/${babyUid}/video/patterns?${params}`);
  return res.json();
}

// Care
export async function getCareEvents(babyUid: string, start: number, end: number): Promise<{ events: CalendarEvent[]; all_types: string[] }> {
  const res = await authFetch(`${BASE}/babies/${babyUid}/care?start=${start}&end=${end}`);
  const data = await res.json();
  return { events: data.events || [], all_types: data.all_types || [] };
}

// Feedback (no auth so login problems can be reported)
export async function sendFeedback(input: { kind: 'bug' | 'feedback'; message: string; email?: string; page?: string; website?: string }): Promise<{ ok: boolean; emailed: boolean }> {
  const res = await fetch(`${BASE}/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'Could not send feedback');
  return data;
}
