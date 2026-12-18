import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Loader2, Merge, PencilLine, Play, Scissors, Undo2, Video, X } from 'lucide-react';
import { Card } from '../common/Card';
import { formatDuration } from '../../utils/date';
import { errorMessage } from '../../utils/errors';
import {
  formatClipOffset,
  getClipThumb,
  getClipUrl,
  matchClipsForBar,
  matchClipsForCheckIn,
  matchClipsForStretch,
  type TimelineVideoEvent,
} from '../../utils/timelineClips';
import * as api from '../../services/api';
import type { Baby, ScoredNight, SleepOverrideInterval, WakeDetail, WakeResponse } from '../../types';

function formatTime(unix: number): string {
  return new Date(unix * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

interface Props {
  sleepScore: ScoredNight | null;
  loading?: boolean;
  /** With these, tapping a wake lets the parent correct whether they went in. */
  baby?: Baby | null;
  onSaved?: () => void;
  onAdjustNight?: () => void;
}

interface Bar {
  id: string;
  kind: 'sleep' | 'awake';
  start: number;
  end: number;
  left: number;
  width: number;
  label: string;
  wake?: WakeDetail;
  isFirstSleep?: boolean;
  hasFollowingWake?: boolean;
}

const VIDEO_FEED_LIMIT = 500;
const MIN_SPLIT_REMAINDER_SEC = 60;
const MANUAL_MERGE_MAX_BRIDGE_SEC = 60 * 60;

interface SplitTimeOption {
  value: number;
  label: string;
}

function buildSplitOptions(
  blockStart: number,
  blockEnd: number,
  clips: TimelineVideoEvent[],
): SplitTimeOption[] {
  const options: SplitTimeOption[] = [
    { value: blockStart, label: `${formatTime(blockStart)} (start)` },
  ];

  const clipLabelsByMinute = new Map<number, string[]>();
  for (const clip of clips) {
    if (clip.time < blockStart || clip.time > blockEnd) continue;
    const minKey = Math.floor(clip.time / 60);
    const shortKey = clip.key.replace(/_/g, ' ').toLowerCase();
    const list = clipLabelsByMinute.get(minKey) ?? [];
    if (!list.includes(shortKey)) list.push(shortKey);
    clipLabelsByMinute.set(minKey, list);
  }

  const firstInterior = Math.floor(blockStart / 60) * 60 + 60;
  let addedInterior = false;
  for (let t = firstInterior; t < blockEnd; t += 60) {
    if (t - blockStart < MIN_SPLIT_REMAINDER_SEC || blockEnd - t < MIN_SPLIT_REMAINDER_SEC) {
      continue;
    }
    const tags = clipLabelsByMinute.get(Math.floor(t / 60));
    options.push({
      value: t,
      label: tags?.length ? `${formatTime(t)} · ${tags.join(', ')}` : formatTime(t),
    });
    addedInterior = true;
  }

  if (!addedInterior && blockEnd - blockStart >= MIN_SPLIT_REMAINDER_SEC * 2) {
    const mid = Math.round((blockStart + blockEnd) / 2);
    options.push({ value: mid, label: formatTime(mid) });
  }

  options.push({ value: blockEnd, label: `${formatTime(blockEnd)} (end)` });
  return options;
}

function nearestOptionValue(
  options: SplitTimeOption[],
  target: number,
  minVal: number,
  maxVal: number,
): number {
  const candidates = options.filter(o => o.value >= minVal && o.value <= maxVal);
  if (candidates.length === 0) return minVal;
  return candidates.reduce((best, curr) =>
    Math.abs(curr.value - target) < Math.abs(best.value - target) ? curr : best,
  ).value;
}

/** Subtract a time range from a list of intervals so asleep & awake splits never conflict. */
function subtractRange(
  list: SleepOverrideInterval[],
  cut: SleepOverrideInterval,
): SleepOverrideInterval[] {
  const out: SleepOverrideInterval[] = [];
  for (const item of list) {
    if (cut.end <= item.start || cut.start >= item.end) {
      out.push(item);
      continue;
    }
    if (cut.start > item.start) out.push({ start: item.start, end: cut.start });
    if (cut.end < item.end) out.push({ start: cut.end, end: item.end });
  }
  return out;
}

type SplitWakeChoice = 'auto' | 'self_settled' | 'parent_visit' | 'taken_out' | 'false_start';

function formatShortDate(unix: number): string {
  return new Date(unix * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

const WAKE_STYLE: Record<WakeResponse, { bar: string; dot: string; label: string }> = {
  false_start: { bar: 'bg-violet-400/85 dark:bg-violet-400/65', dot: 'bg-violet-400/90 dark:bg-violet-400/75', label: 'False start' },
  self_settled: { bar: 'bg-teal-400/85 dark:bg-teal-400/65', dot: 'bg-teal-400/90 dark:bg-teal-400/75', label: 'Self-settled' },
  parent_visit: { bar: 'bg-amber-300/95 dark:bg-amber-400/70', dot: 'bg-amber-300 dark:bg-amber-400/80', label: 'Parent went in' },
  taken_out: { bar: 'bg-rose-400/90 dark:bg-rose-400/70', dot: 'bg-rose-400/90 dark:bg-rose-400/75', label: 'Taken out' },
  asleep: { bar: 'bg-indigo-300/90 dark:bg-indigo-300/55 ring-1 ring-inset ring-white/35', dot: 'bg-indigo-300 dark:bg-indigo-300/65', label: 'Baby asleep (corrected)' },
  unknown: { bar: 'bg-slate-300 dark:bg-slate-500/75', dot: 'bg-slate-300 dark:bg-slate-500/80', label: 'Awake (no visit data)' },
};

const EVENT_BADGE: Record<string, string> = {
  PUT_TO_SLEEP: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300',
  FELL_ASLEEP: 'bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300',
  WOKE_UP: 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300',
  VISIT: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300',
  REMOVED: 'bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300',
  MOTION: 'bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300',
  SOUND: 'bg-pink-100 text-pink-700 dark:bg-pink-500/20 dark:text-pink-300',
  CRYING: 'bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-300',
};

export function SleepTimeline({ sleepScore, loading, baby, onSaved, onAdjustNight }: Props) {
  // Tap/click a bar to show its label, correction controls, and matching video clip(s)
  const [selected, setSelected] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [videoEvents, setVideoEvents] = useState<TimelineVideoEvent[]>([]);
  const [oldestClipTime, setOldestClipTime] = useState<number | null>(null);
  const [eventsLoaded, setEventsLoaded] = useState(false);
  const [activeClipUid, setActiveClipUid] = useState<string | null>(null);
  const [playingClipUid, setPlayingClipUid] = useState<string | null>(null);
  const [splitDraft, setSplitDraft] = useState<{
    barId: string;
    target: 'asleep' | 'awake';
    start: number;
    end: number;
    wakeChoice: SplitWakeChoice;
  } | null>(null);

  // Clear stale selection when switching to a different night
  useEffect(() => {
    setSelected(null);
    setActiveClipUid(null);
    setPlayingClipUid(null);
  }, [sleepScore?.night_id]);

  useEffect(() => {
    if (!baby) return;
    let cancelled = false;
    api.getVideoEvents(baby.uid, VIDEO_FEED_LIMIT)
      .then(data => {
        if (cancelled) return;
        const raw = ((data?.events ?? []) as TimelineVideoEvent[]).filter(e => typeof e.time === 'number');
        const clips = raw
          .filter(e => e.clip || getClipUrl(e) || getClipThumb(e))
          .sort((a, b) => a.time - b.time);
        setVideoEvents(clips);
        setOldestClipTime(clips.length > 0 ? clips[0].time : null);
      })
      .catch(() => {
        if (!cancelled) {
          setVideoEvents([]);
          setOldestClipTime(null);
        }
      })
      .finally(() => {
        if (!cancelled) setEventsLoaded(true);
      });
    return () => { cancelled = true; };
  }, [baby, sleepScore?.night_end]);

  const { bars, hours, checkIns, longestStretch, manualAsleepBands } = useMemo(() => {
    const empty = {
      bars: [] as Bar[],
      hours: [] as { label: string; left: number }[],
      checkIns: [] as { time: number; left: number; label: string }[],
      longestStretch: null as { start: number; end: number; left: number; width: number; center: number; durationLabel: string; detailLabel: string } | null,
      manualAsleepBands: [] as { start: number; end: number; left: number; width: number }[],
    };
    if (!sleepScore || !sleepScore.segments?.length) return empty;

    const start = sleepScore.night_start;
    const end = sleepScore.night_end;
    const total = end - start;
    if (total <= 0) return empty;
    const pos = (t: number) => ((t - start) / total) * 100;

    // Older responses have gaps but no wake labels; fall back to unlabeled wakes
    const wakes: WakeDetail[] = sleepScore.details.wakes
      ?? (sleepScore.gaps || []).map(g => ({ ...g, response: 'unknown' as const, source: 'nanit' as const, visit_times: [] }));

    const realWakes = wakes.filter(w => w.response !== 'asleep');
    const sortedSegments = [...sleepScore.segments].sort((a, b) => a.begin_ts - b.begin_ts);
    const firstSleepStart = sortedSegments[0]?.begin_ts;

    const bars: Bar[] = [
      ...sortedSegments.map(seg => ({
        id: `s${seg.begin_ts}`,
        kind: 'sleep' as const,
        start: seg.begin_ts,
        end: seg.end_ts,
        left: pos(seg.begin_ts),
        width: ((seg.end_ts - seg.begin_ts) / total) * 100,
        label: `Asleep ${formatDuration((seg.end_ts - seg.begin_ts) / 60)} · ${formatTime(seg.begin_ts)}–${formatTime(seg.end_ts)}`,
        isFirstSleep: seg.begin_ts === firstSleepStart,
        hasFollowingWake: realWakes.some(w => Math.abs(w.start - seg.end_ts) <= 60),
      })),
      ...wakes.map(w => {
        const clusteredNote = w.clustered_count && w.clustered_count > 1 ? ` · ${w.clustered_count} grouped visits` : '';
        return {
          id: `w${w.start}`,
          kind: 'awake' as const,
          start: w.start,
          end: w.end,
          left: pos(w.start),
          width: ((w.end - w.start) / total) * 100,
          label: w.response === 'asleep'
            ? `Baby asleep (corrected) · ${formatDuration(w.duration_minutes)} · ${formatTime(w.start)}–${formatTime(w.end)}`
            : w.response === 'false_start'
              ? `False start ${formatDuration(w.duration_minutes)} · ${formatTime(w.start)}–${formatTime(w.end)}${clusteredNote}${w.source === 'parent' ? ' (you set this)' : ' (parent visit within 1st hr)'}`
              : `Awake ${formatDuration(w.duration_minutes)} · ${formatTime(w.start)}–${formatTime(w.end)} · ${WAKE_STYLE[w.response].label}${clusteredNote}${w.source === 'parent' ? ' (you set this)' : ''}`,
          wake: w,
        };
      }),
    ].sort((a, b) => a.start - b.start || (a.kind === 'sleep' ? -1 : 1));

    const checkIns = (sleepScore.details.check_ins ?? []).map(c => ({
      time: c.time,
      left: pos(c.time),
      label: `Parent check-in at ${formatTime(c.time)} while asleep${c.wake_within_minutes !== undefined ? ` · woke ${c.wake_within_minutes} min later` : ''}`,
    }));

    // Longest stretch bracket (directly driven by backend scoreNight calculation)
    let longestStretch: { start: number; end: number; left: number; width: number; center: number; durationLabel: string; detailLabel: string } | null = null;
    const span = sleepScore.details.longest_stretch;
    if (span && span.end > span.start && span.duration_minutes > 0) {
      const clampedStart = Math.max(start, Math.min(end, span.start));
      const clampedEnd = Math.max(clampedStart, Math.min(end, span.end));
      const left = pos(clampedStart);
      const width = ((clampedEnd - clampedStart) / total) * 100;
      if (width > 0) {
        const durationLabel = formatDuration(span.duration_minutes);
        longestStretch = {
          start: span.start,
          end: span.end,
          left,
          width,
          center: left + width / 2,
          durationLabel,
          detailLabel: `Longest stretch · ${durationLabel} (${formatTime(span.start)}–${formatTime(span.end)}, includes self-settled wakes)`,
        };
      }
    }

    // Hour markers; drop extreme-edge labels so they don't clip outside the card on mobile
    const markers: { label: string; left: number }[] = [];
    let t = Math.ceil(start / 3600) * 3600;
    while (t < end) {
      const pct = pos(t);
      if (pct >= 4 && pct <= 96) {
        const d = new Date(t * 1000);
        const h = d.getHours();
        const label = h === 0 ? '12a' : h < 12 ? `${h}a` : h === 12 ? '12p' : `${h - 12}p`;
        markers.push({ label, left: pct });
      }
      t += 3600;
    }

    const manualAsleepBands = (sleepScore.annotation?.sleep_overrides ?? [])
      .map(ov => {
        const clampedStart = Math.max(start, Math.min(end, ov.start));
        const clampedEnd = Math.max(clampedStart, Math.min(end, ov.end));
        return {
          start: ov.start,
          end: ov.end,
          left: pos(clampedStart),
          width: ((clampedEnd - clampedStart) / total) * 100,
        };
      })
      .filter(b => b.width > 0);

    return { bars, hours: markers, checkIns, longestStretch, manualAsleepBands };
  }, [sleepScore]);

  const selectedBarIndex = bars.findIndex(b => b.id === selected);
  const selectedBar = selectedBarIndex >= 0 ? bars[selectedBarIndex] : null;
  const selectedCheckIn = selected?.startsWith('c') ? checkIns[Number(selected.slice(1))] : null;
  const selectedStretch = selected === 'longest-stretch' ? longestStretch : null;

  const selectedRange = useMemo(() => {
    if (selectedBar) return { start: selectedBar.start, end: selectedBar.end };
    if (selectedCheckIn) return { start: selectedCheckIn.time, end: selectedCheckIn.time };
    if (selectedStretch) return { start: selectedStretch.start, end: selectedStretch.end };
    return null;
  }, [selectedBar, selectedCheckIn, selectedStretch]);

  const { matchingClips, isNearbyFallback } = useMemo(() => {
    if (!videoEvents.length) {
      return { matchingClips: [] as TimelineVideoEvent[], isNearbyFallback: false };
    }
    if (selectedBar) {
      const res = matchClipsForBar(videoEvents, selectedBar);
      return { matchingClips: res.clips, isNearbyFallback: res.isNearbyFallback };
    }
    if (selectedCheckIn) {
      const res = matchClipsForCheckIn(videoEvents, selectedCheckIn.time);
      return { matchingClips: res.clips, isNearbyFallback: res.isNearbyFallback };
    }
    if (selectedStretch && sleepScore) {
      const realWakes = (sleepScore.details.wakes ?? []).filter(w => w.response !== 'asleep');
      const isFirstSleep = Math.abs(selectedStretch.start - sleepScore.night_start) <= 60;
      const hasFollowingWake = realWakes.some(w => Math.abs(w.start - selectedStretch.end) <= 60);
      const res = matchClipsForStretch(videoEvents, selectedStretch.start, selectedStretch.end, isFirstSleep, hasFollowingWake);
      return { matchingClips: res.clips, isNearbyFallback: res.isNearbyFallback };
    }
    return { matchingClips: [] as TimelineVideoEvent[], isNearbyFallback: false };
  }, [videoEvents, selectedBar, selectedCheckIn, selectedStretch, sleepScore]);

  if (loading) {
    return (
      <Card title="Sleep Timeline" className="col-span-full">
        <div className="h-16 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-700" />
      </Card>
    );
  }

  if (!sleepScore || bars.length === 0) {
    return (
      <Card title="Sleep Timeline" className="col-span-full">
        <p className="py-6 text-center text-sm text-slate-400">No sleep data</p>
      </Card>
    );
  }

  const wakes = sleepScore.details.wakes ?? [];
  const wakeBars = bars.filter(b => b.kind === 'awake' && b.wake);
  const sleepBarCount = bars.filter(b => b.kind === 'sleep').length;
  const sleepOverrides = sleepScore.annotation?.sleep_overrides ?? [];
  const awakeOverrides = sleepScore.annotation?.awake_overrides ?? [];
  const totalSplitCount = sleepOverrides.length + awakeOverrides.length;
  const used = new Set(wakes.map(w => w.response));
  const canEdit = !!baby && !!onSaved && !!sleepScore.details.wakes;
  const mobileHourStep = hours.length > 10 ? 3 : 2;

  const selectItem = (id: string) => {
    setSelected(prev => (prev === id ? null : id));
    setActiveClipUid(null);
    setPlayingClipUid(null);
    setSplitDraft(null);
  };

  const stepBar = (delta: number) => {
    if (bars.length === 0) return;
    const nextIdx = selectedBarIndex < 0
      ? 0
      : (selectedBarIndex + delta + bars.length) % bars.length;
    setSelected(bars[nextIdx].id);
    setActiveClipUid(null);
    setPlayingClipUid(null);
    setSplitDraft(null);
  };

  const relabel = async (wake: WakeDetail, response: Exclude<WakeResponse, 'unknown'> | null) => {
    if (!baby || !onSaved) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api.setWakeOverride(baby.uid, sleepScore.night_id, wake.start, response);
      onSaved();
    } catch (err) {
      setSaveError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const saveSplits = async (
    payload: {
      sleep_overrides?: SleepOverrideInterval[] | null;
      awake_overrides?: SleepOverrideInterval[] | null;
      wake_override?: { start: number; response: Exclude<WakeResponse, 'unknown'> | null };
    },
    nextSelected?: string | null,
  ) => {
    if (!baby || !onSaved) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api.setTimelineSplits(baby.uid, sleepScore.night_id, {
        ...(payload.sleep_overrides !== undefined && {
          sleep_overrides: payload.sleep_overrides && payload.sleep_overrides.length > 0 ? payload.sleep_overrides : null,
        }),
        ...(payload.awake_overrides !== undefined && {
          awake_overrides: payload.awake_overrides && payload.awake_overrides.length > 0 ? payload.awake_overrides : null,
        }),
        ...(payload.wake_override !== undefined && { wake_override: payload.wake_override }),
      });
      setSplitDraft(null);
      if (nextSelected !== undefined) {
        setSelected(nextSelected);
        setActiveClipUid(null);
        setPlayingClipUid(null);
      }
      onSaved();
    } catch (err) {
      setSaveError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const removeSleepOverride = (target: SleepOverrideInterval) => {
    const remaining = sleepOverrides.filter(ov => !(ov.start === target.start && ov.end === target.end));
    void saveSplits({ sleep_overrides: remaining });
  };

  const removeAwakeOverride = (target: SleepOverrideInterval) => {
    const remaining = awakeOverrides.filter(ov => !(ov.start === target.start && ov.end === target.end));
    void saveSplits({
      awake_overrides: remaining,
      wake_override: { start: target.start, response: null },
    });
  };

  const chip = (active: boolean) =>
    `min-h-[36px] rounded-lg px-2.5 py-2 text-center text-xs font-medium transition disabled:opacity-40 sm:min-h-0 sm:rounded-md sm:px-2 sm:py-1 sm:text-[11px] ${
      active
        ? 'bg-indigo-600 text-white shadow-sm'
        : 'bg-white text-slate-700 ring-1 ring-inset ring-slate-200 hover:bg-slate-100 dark:bg-[#181c42] dark:text-slate-200 dark:ring-indigo-900/60 dark:hover:bg-[#22285a]'
    }`;

  const activeClip = matchingClips.find(c => c.uid === activeClipUid) ?? matchingClips[0] ?? null;
  const activeClipUrl = activeClip ? getClipUrl(activeClip) : null;
  const activeClipThumb = activeClip ? getClipThumb(activeClip) : null;
  const activeClipOffset = activeClip && isNearbyFallback && selectedRange
    ? formatClipOffset(activeClip, selectedRange.start, selectedRange.end)
    : null;
  const isOlderThanClips = !!(selectedRange && oldestClipTime !== null && selectedRange.end < oldestClipTime);
  const hasSelection = !!(selectedBar || selectedCheckIn || selectedStretch);

  // Split editor state — works symmetrically for awake blocks (-> mark part asleep) and asleep blocks (-> mark part awake)
  const canSplitAwakeToAsleep = !!(
    canEdit &&
    selectedBar?.kind === 'awake' &&
    selectedBar.wake &&
    selectedBar.wake.response !== 'asleep' &&
    selectedBar.end - selectedBar.start >= MIN_SPLIT_REMAINDER_SEC * 2
  );
  const canSplitAsleepToAwake = !!(
    canEdit &&
    selectedBar?.kind === 'sleep' &&
    selectedBar.end - selectedBar.start >= MIN_SPLIT_REMAINDER_SEC * 2
  );
  const canSplitSelected = canSplitAwakeToAsleep || canSplitAsleepToAwake;
  const splitTargetKind: 'asleep' | 'awake' = canSplitAwakeToAsleep ? 'asleep' : 'awake';
  const isSplitOpen = !!(canSplitSelected && splitDraft && selectedBar && splitDraft.barId === selectedBar.id);
  const splitOptions = canSplitSelected && selectedBar
    ? buildSplitOptions(selectedBar.start, selectedBar.end, isNearbyFallback ? [] : matchingClips)
    : [];
  const activeClipSplitTime =
    canSplitSelected &&
    selectedBar &&
    activeClip &&
    !isNearbyFallback &&
    activeClip.time >= selectedBar.start + MIN_SPLIT_REMAINDER_SEC &&
    activeClip.time <= selectedBar.end - MIN_SPLIT_REMAINDER_SEC
      ? nearestOptionValue(
          splitOptions,
          activeClip.time,
          selectedBar.start + MIN_SPLIT_REMAINDER_SEC,
          selectedBar.end - MIN_SPLIT_REMAINDER_SEC,
        )
      : null;

  const toggleSplitEditor = () => {
    if (!selectedBar || !canSplitSelected) return;
    if (isSplitOpen) {
      setSplitDraft(null);
      return;
    }
    const defaultEnd = activeClipSplitTime ?? nearestOptionValue(
      splitOptions,
      Math.round((selectedBar.start + selectedBar.end) / 2),
      selectedBar.start + MIN_SPLIT_REMAINDER_SEC,
      selectedBar.end,
    );
    setSplitDraft({
      barId: selectedBar.id,
      target: splitTargetKind,
      start: selectedBar.start,
      end: Math.max(defaultEnd, splitOptions[1]?.value ?? selectedBar.end),
      wakeChoice: 'auto',
    });
  };

  const selectedBarManualSleepOverrides = selectedBar?.kind === 'sleep'
    ? sleepOverrides.filter(ov => ov.end > selectedBar.start && ov.start < selectedBar.end)
    : [];
  const selectedBarManualAwakeOverrides = selectedBar?.kind === 'awake'
    ? awakeOverrides.filter(ov => ov.end > selectedBar.start && ov.start < selectedBar.end)
    : [];

  // Nearby adjacent wakes (separated by <= 60m sleep bridge) for 1-tap manual reclustering
  const prevBridgeBar = selectedBarIndex >= 2 ? bars[selectedBarIndex - 1] : null;
  const prevWakeCandidate = selectedBarIndex >= 2 ? bars[selectedBarIndex - 2] : null;
  const mergePrevWake =
    canEdit &&
    selectedBar?.kind === 'awake' &&
    selectedBar.wake?.response !== 'asleep' &&
    prevBridgeBar?.kind === 'sleep' &&
    prevWakeCandidate?.kind === 'awake' &&
    prevWakeCandidate.wake?.response !== 'asleep' &&
    selectedBar.start - prevWakeCandidate.end <= MANUAL_MERGE_MAX_BRIDGE_SEC
      ? prevWakeCandidate
      : null;

  const nextBridgeBar = selectedBarIndex >= 0 && selectedBarIndex + 2 < bars.length ? bars[selectedBarIndex + 1] : null;
  const nextWakeCandidate = selectedBarIndex >= 0 && selectedBarIndex + 2 < bars.length ? bars[selectedBarIndex + 2] : null;
  const mergeNextWake =
    canEdit &&
    selectedBar?.kind === 'awake' &&
    selectedBar.wake?.response !== 'asleep' &&
    nextBridgeBar?.kind === 'sleep' &&
    nextWakeCandidate?.kind === 'awake' &&
    nextWakeCandidate.wake?.response !== 'asleep' &&
    nextWakeCandidate.start - selectedBar.end <= MANUAL_MERGE_MAX_BRIDGE_SEC
      ? nextWakeCandidate
      : null;

  const mergeAdjacentWake = (bridgeStart: number, bridgeEnd: number, keepSelectedId: string) => {
    const bridge = { start: bridgeStart, end: bridgeEnd };
    const nextAwake = [...awakeOverrides, bridge];
    const nextSleep = subtractRange(sleepOverrides, bridge);
    void saveSplits(
      {
        awake_overrides: nextAwake,
        ...(sleepOverrides.length > 0 && { sleep_overrides: nextSleep }),
      },
      keepSelectedId,
    );
  };

  return (
    <Card
      title="Sleep Timeline"
      className="col-span-full"
      action={
        onAdjustNight ? (
          <button
            type="button"
            onClick={onAdjustNight}
            title="Adjust bedtime or wake time"
            className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
              sleepScore.details.adjusted
                ? 'bg-indigo-100 text-indigo-700 hover:bg-indigo-200/80 dark:bg-indigo-500/20 dark:text-indigo-200 dark:hover:bg-indigo-500/30'
                : 'border border-slate-200 bg-slate-50 text-slate-600 hover:border-indigo-300 hover:bg-indigo-50/70 hover:text-indigo-700 dark:border-indigo-900/60 dark:bg-[#181c42] dark:text-indigo-200/85 dark:hover:border-indigo-500/60 dark:hover:text-white'
            }`}
          >
            <PencilLine size={11} />
            {sleepScore.details.adjusted ? 'Adjusted' : 'Adjust times'}
          </button>
        ) : undefined
      }
    >
      {/* Check-in markers sit above the bar */}
      <div className="relative h-3.5">
        {checkIns.map((c, i) => (
          <button
            key={i}
            type="button"
            aria-label={c.label}
            title={c.label}
            onClick={() => selectItem(`c${i}`)}
            className="absolute top-0 flex h-3.5 w-5 -translate-x-1/2 touch-manipulation items-end justify-center"
            style={{ left: `${c.left}%` }}
          >
            <span className="block h-0 w-0 border-x-[5px] border-t-[7px] border-x-transparent border-t-amber-400/90 dark:border-t-amber-300/80" />
          </button>
        ))}
      </div>
      <div className="relative h-12 overflow-hidden rounded-lg bg-slate-100 dark:bg-[#0e102b] sm:h-10">
        {bars.map(bar => (
          <button
            key={bar.id}
            type="button"
            aria-label={bar.label}
            title={bar.label}
            onClick={() => selectItem(bar.id)}
            className={`absolute top-0 h-full touch-manipulation ${
              bar.kind === 'sleep' ? 'bg-indigo-400/90 dark:bg-indigo-400/75' : WAKE_STYLE[bar.wake!.response].bar
            } ${selected === bar.id ? 'z-10 ring-2 ring-inset ring-white/85' : ''}`}
            style={{ left: `${bar.left}%`, width: `${Math.max(bar.width, bar.kind === 'awake' ? 1.4 : 0.8)}%` }}
          />
        ))}
        {/* Subtle top accent marking parent-split asleep sections */}
        {manualAsleepBands.map((band, i) => (
          <span
            key={i}
            aria-hidden="true"
            className="pointer-events-none absolute top-0 z-10 h-1 bg-indigo-100/95 dark:bg-indigo-200/85"
            style={{ left: `${band.left}%`, width: `${Math.max(band.width, 0.8)}%` }}
          />
        ))}
      </div>
      {/* Longest stretch bracket directly beneath the timeline bar */}
      {longestStretch && (
        <div className="relative mt-1 h-8">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 h-2 rounded-b border-x-2 border-b-2 border-teal-400/75 transition-all duration-300 dark:border-teal-300/60"
            style={{ left: `${longestStretch.left}%`, width: `${Math.max(longestStretch.width, 1)}%` }}
          />
          <button
            type="button"
            aria-label={longestStretch.detailLabel}
            title={longestStretch.detailLabel}
            onClick={() => selectItem('longest-stretch')}
            className={`absolute top-2.5 max-w-full touch-manipulation truncate whitespace-nowrap rounded-full px-2.5 py-0.5 text-[10px] font-medium transition-all duration-300 ${
              selected === 'longest-stretch'
                ? 'bg-teal-500 text-white dark:bg-teal-400 dark:text-slate-950'
                : 'bg-teal-50/90 text-teal-700 hover:bg-teal-100 dark:bg-teal-400/15 dark:text-teal-200 dark:hover:bg-teal-400/25'
            } ${longestStretch.center < 28 ? '' : longestStretch.center > 72 ? '' : '-translate-x-1/2'}`}
            style={
              longestStretch.center < 28
                ? { left: '0%' }
                : longestStretch.center > 72
                  ? { right: '0%' }
                  : { left: `${longestStretch.center}%` }
            }
          >
            Longest · {longestStretch.durationLabel}
          </button>
        </div>
      )}
      <div className="relative mt-1 h-4">
        {hours.map((m, i) => (
          <span
            key={i}
            className={`absolute -translate-x-1/2 whitespace-nowrap text-[10px] text-slate-400 ${i % mobileHourStep !== 0 ? 'hidden sm:inline' : ''}`}
            style={{ left: `${m.left}%` }}
          >
            {m.label}
          </span>
        ))}
      </div>

      {/* Legend — whole phrases wrap cleanly on narrow phones */}
      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="flex items-center gap-1.5 whitespace-nowrap">
          <span className="inline-block h-2.5 w-2.5 shrink-0 rounded-full bg-indigo-400/90 dark:bg-indigo-400/75" />
          <span className="text-xs text-slate-500 dark:text-slate-400">Asleep</span>
        </div>
        {(['false_start', 'self_settled', 'parent_visit', 'taken_out', 'asleep', 'unknown'] as const).filter(r => used.has(r)).map(r => (
          <div key={r} className="flex items-center gap-1.5 whitespace-nowrap">
            <span className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${WAKE_STYLE[r].dot}`} />
            <span className="text-xs text-slate-500 dark:text-slate-400">{WAKE_STYLE[r].label}</span>
          </div>
        ))}
        {checkIns.length > 0 && (
          <div className="flex items-center gap-1.5 whitespace-nowrap">
            <span className="block h-0 w-0 shrink-0 border-x-[5px] border-t-[7px] border-x-transparent border-t-amber-400/90 dark:border-t-amber-300/80" />
            <span className="text-xs text-slate-500 dark:text-slate-400">Check-in while asleep</span>
          </div>
        )}
      </div>

      {/* Quick-tap wake pills so narrow wake bars are effortless to select on mobile */}
      {wakeBars.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="mr-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-indigo-200/50">
            Wakes:
          </span>
          {wakeBars.map(bar => {
            const active = selected === bar.id;
            return (
              <button
                key={bar.id}
                type="button"
                onClick={() => selectItem(bar.id)}
                className={`inline-flex touch-manipulation items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                  active
                    ? 'border-indigo-500 bg-indigo-600 text-white dark:border-indigo-400 dark:bg-indigo-500'
                    : 'border-slate-200 bg-slate-50 text-slate-600 hover:border-indigo-300 hover:bg-indigo-50/60 dark:border-indigo-900/60 dark:bg-[#0e102b]/80 dark:text-indigo-100/85 dark:hover:border-indigo-500/60'
                }`}
              >
                <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${active ? 'bg-white' : WAKE_STYLE[bar.wake!.response].dot}`} />
                <span>{formatTime(bar.start)}</span>
                <span className={active ? 'text-indigo-100' : 'text-slate-400 dark:text-indigo-300/60'}>
                  {formatDuration(bar.wake!.duration_minutes)}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Manual splits strip — visible whenever any block was split/trimmed, with one-tap undo */}
      {totalSplitCount > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="mr-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-indigo-200/50">
            Splits:
          </span>
          {sleepOverrides.map(ov => {
            const containingBar = bars.find(b => b.kind === 'sleep' && ov.end > b.start && ov.start < b.end);
            return (
              <span
                key={`sleep-${ov.start}-${ov.end}`}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-indigo-200 bg-indigo-50/80 py-0.5 pl-2.5 pr-1 text-[11px] font-medium text-indigo-700 dark:border-indigo-700/60 dark:bg-indigo-950/50 dark:text-indigo-200"
              >
                <button
                  type="button"
                  onClick={() => containingBar && selectItem(containingBar.id)}
                  className="inline-flex items-center gap-1 hover:underline"
                  title="Jump to this sleep block"
                >
                  <Scissors size={10} className="shrink-0 opacity-75" />
                  <span>Asleep {formatTime(ov.start)}–{formatTime(ov.end)}</span>
                  <span className="text-indigo-500/80 dark:text-indigo-300/70">
                    {formatDuration((ov.end - ov.start) / 60)}
                  </span>
                </button>
                {canEdit && (
                  <button
                    type="button"
                    disabled={saving}
                    aria-label={`Undo asleep split ${formatTime(ov.start)} to ${formatTime(ov.end)}`}
                    title="Undo this split"
                    onClick={() => removeSleepOverride(ov)}
                    className="rounded-full p-1 text-indigo-500 transition hover:bg-indigo-200/70 hover:text-indigo-800 disabled:opacity-40 dark:text-indigo-300 dark:hover:bg-indigo-800/60 dark:hover:text-white"
                  >
                    <X size={11} />
                  </button>
                )}
              </span>
            );
          })}
          {awakeOverrides.map(ov => {
            const containingBar = bars.find(b => b.kind === 'awake' && ov.end > b.start && ov.start < b.end);
            return (
              <span
                key={`awake-${ov.start}-${ov.end}`}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-amber-200 bg-amber-50/90 py-0.5 pl-2.5 pr-1 text-[11px] font-medium text-amber-800 dark:border-amber-700/50 dark:bg-amber-950/40 dark:text-amber-200"
              >
                <button
                  type="button"
                  onClick={() => containingBar && selectItem(containingBar.id)}
                  className="inline-flex items-center gap-1 hover:underline"
                  title="Jump to this awake block"
                >
                  <Scissors size={10} className="shrink-0 opacity-75" />
                  <span>Awake {formatTime(ov.start)}–{formatTime(ov.end)}</span>
                  <span className="text-amber-600/80 dark:text-amber-300/70">
                    {formatDuration((ov.end - ov.start) / 60)}
                  </span>
                </button>
                {canEdit && (
                  <button
                    type="button"
                    disabled={saving}
                    aria-label={`Undo awake split ${formatTime(ov.start)} to ${formatTime(ov.end)}`}
                    title="Undo this split"
                    onClick={() => removeAwakeOverride(ov)}
                    className="rounded-full p-1 text-amber-600 transition hover:bg-amber-200/70 hover:text-amber-900 disabled:opacity-40 dark:text-amber-300 dark:hover:bg-amber-800/50 dark:hover:text-white"
                  >
                    <X size={11} />
                  </button>
                )}
              </span>
            );
          })}
          {canEdit && totalSplitCount > 1 && (
            <button
              type="button"
              disabled={saving}
              onClick={() => void saveSplits({ sleep_overrides: null, awake_overrides: null })}
              className="ml-0.5 text-[11px] text-indigo-600 hover:underline disabled:opacity-40 dark:text-indigo-400"
            >
              Reset all
            </button>
          )}
        </div>
      )}

      {/* Selected segment detail, wake correction, split tool, and video clip viewer */}
      <div className="mt-3 min-w-0 space-y-3 rounded-xl bg-slate-50 p-3 dark:bg-[#0e102b]/80">
        <div className="flex items-start justify-between gap-2">
          <p className="min-w-0 flex-1 break-words text-xs leading-relaxed text-slate-600 dark:text-slate-300">
            {selectedBar
              ? selectedBar.label
              : selectedCheckIn
                ? selectedCheckIn.label
                : selectedStretch
                  ? selectedStretch.detailLabel
                  : <span className="text-slate-400">Tap any bar or wake pill for times &amp; video clips{canEdit ? ', or to correct or split a block' : ''}</span>}
          </p>
          {bars.length > 1 && (
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => stepBar(-1)}
                aria-label="Previous timeline block"
                title="Previous block"
                className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 dark:border-indigo-900/60 dark:bg-[#181c42] dark:text-indigo-200/75 dark:hover:bg-[#22285a]"
              >
                <ChevronLeft size={13} />
              </button>
              <button
                type="button"
                onClick={() => stepBar(1)}
                aria-label="Next timeline block"
                title="Next block"
                className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 dark:border-indigo-900/60 dark:bg-[#181c42] dark:text-indigo-200/75 dark:hover:bg-[#22285a]"
              >
                <ChevronRight size={13} />
              </button>
            </div>
          )}
        </div>

        {/* Inline undo banner when viewing an asleep bar containing manual asleep splits */}
        {selectedBarManualSleepOverrides.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200/80 bg-indigo-50/70 px-2.5 py-2 text-[11px] text-indigo-700 dark:border-indigo-800/60 dark:bg-indigo-950/40 dark:text-indigo-200">
            <span className="min-w-0">
              Includes manual asleep {selectedBarManualSleepOverrides.length === 1 ? 'edit' : 'edits'}:{' '}
              {selectedBarManualSleepOverrides.map(ov => `${formatTime(ov.start)}–${formatTime(ov.end)}`).join(', ')}
            </span>
            {canEdit && (
              <div className="flex flex-wrap items-center gap-2">
                {selectedBarManualSleepOverrides.map(ov => (
                  <button
                    key={`${ov.start}-${ov.end}`}
                    type="button"
                    disabled={saving}
                    onClick={() => removeSleepOverride(ov)}
                    className="inline-flex items-center gap-1 font-medium text-indigo-600 hover:underline disabled:opacity-40 dark:text-indigo-300"
                  >
                    <Undo2 size={11} />
                    Undo{selectedBarManualSleepOverrides.length > 1 ? ` ${formatTime(ov.start)}` : ''}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Inline undo banner when viewing an awake bar containing manual awake splits */}
        {selectedBarManualAwakeOverrides.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200/80 bg-amber-50/80 px-2.5 py-2 text-[11px] text-amber-800 dark:border-amber-800/50 dark:bg-amber-950/35 dark:text-amber-200">
            <span className="min-w-0">
              Includes manual awake {selectedBarManualAwakeOverrides.length === 1 ? 'edit' : 'edits'}:{' '}
              {selectedBarManualAwakeOverrides.map(ov => `${formatTime(ov.start)}–${formatTime(ov.end)}`).join(', ')}
            </span>
            {canEdit && (
              <div className="flex flex-wrap items-center gap-2">
                {selectedBarManualAwakeOverrides.map(ov => (
                  <button
                    key={`${ov.start}-${ov.end}`}
                    type="button"
                    disabled={saving}
                    onClick={() => removeAwakeOverride(ov)}
                    className="inline-flex items-center gap-1 font-medium text-amber-700 hover:underline disabled:opacity-40 dark:text-amber-300"
                  >
                    <Undo2 size={11} />
                    Undo{selectedBarManualAwakeOverrides.length > 1 ? ` ${formatTime(ov.start)}` : ''}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {canEdit && selectedBar && (selectedBar.wake || canSplitAsleepToAwake) && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-indigo-200/65">
                Correct block
                {saving && <Loader2 size={12} className="animate-spin text-slate-400" />}
              </span>
              <div className="flex flex-wrap items-center gap-2.5">
                {selectedBar.wake?.source === 'parent' && (
                  <button
                    type="button"
                    disabled={saving}
                    className="text-[11px] text-indigo-600 hover:underline dark:text-indigo-400"
                    onClick={() => relabel(selectedBar.wake!, null)}
                  >
                    Use camera&apos;s guess
                  </button>
                )}
                {canSplitSelected && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={toggleSplitEditor}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                      isSplitOpen
                        ? 'bg-indigo-600 text-white shadow-sm'
                        : 'bg-indigo-50 text-indigo-700 ring-1 ring-inset ring-indigo-200 hover:bg-indigo-100 dark:bg-indigo-950/60 dark:text-indigo-300 dark:ring-indigo-800/70 dark:hover:bg-indigo-900/60'
                    }`}
                  >
                    <Scissors size={11} />
                    {isSplitOpen
                      ? 'Hide split'
                      : splitTargetKind === 'asleep'
                        ? 'Split / mark part asleep'
                        : 'Split / mark part awake'}
                  </button>
                )}
              </div>
            </div>

            {selectedBar.wake && (
              <div className="grid grid-cols-2 gap-1.5 sm:flex sm:flex-wrap sm:items-center">
                <button type="button" disabled={saving} className={chip(selectedBar.wake.response === 'false_start')} onClick={() => relabel(selectedBar.wake!, 'false_start')}>
                  False start
                </button>
                <button type="button" disabled={saving} className={chip(selectedBar.wake.response === 'asleep')} onClick={() => relabel(selectedBar.wake!, 'asleep')}>
                  Baby asleep
                </button>
                <button type="button" disabled={saving} className={chip(selectedBar.wake.response === 'self_settled')} onClick={() => relabel(selectedBar.wake!, 'self_settled')}>
                  Self-settled
                </button>
                <button type="button" disabled={saving} className={chip(selectedBar.wake.response === 'parent_visit')} onClick={() => relabel(selectedBar.wake!, 'parent_visit')}>
                  Parent went in
                </button>
                <button type="button" disabled={saving} className={chip(selectedBar.wake.response === 'taken_out')} onClick={() => relabel(selectedBar.wake!, 'taken_out')}>
                  Took baby out
                </button>
              </div>
            )}

            {(mergePrevWake || mergeNextWake) && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <span className="text-[10px] font-medium text-slate-400 dark:text-indigo-300/60">
                  Combine nearby wake:
                </span>
                {mergePrevWake && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => mergeAdjacentWake(mergePrevWake.end, selectedBar.start, mergePrevWake.id)}
                    className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50/80 px-2 py-1 text-[11px] font-medium text-amber-800 transition hover:bg-amber-100 disabled:opacity-40 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200 dark:hover:bg-amber-900/50"
                    title={`Merge with ${formatTime(mergePrevWake.start)} wake (${formatDuration((selectedBar.start - mergePrevWake.end) / 60)} apart)`}
                  >
                    <Merge size={11} />
                    Merge with {formatTime(mergePrevWake.start)} ({formatDuration((selectedBar.start - mergePrevWake.end) / 60)} gap)
                  </button>
                )}
                {mergeNextWake && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => mergeAdjacentWake(selectedBar.end, mergeNextWake.start, selectedBar.id)}
                    className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50/80 px-2 py-1 text-[11px] font-medium text-amber-800 transition hover:bg-amber-100 disabled:opacity-40 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200 dark:hover:bg-amber-900/50"
                    title={`Merge with ${formatTime(mergeNextWake.start)} wake (${formatDuration((mergeNextWake.start - selectedBar.end) / 60)} apart)`}
                  >
                    <Merge size={11} />
                    Merge with {formatTime(mergeNextWake.start)} ({formatDuration((mergeNextWake.start - selectedBar.end) / 60)} gap)
                  </button>
                )}
              </div>
            )}

            {/* Unified Split panel: mark part asleep (on awake block) OR mark part awake (on asleep block) */}
            {isSplitOpen && splitDraft && (() => {
              const markingAsleep = splitDraft.target === 'asleep';
              const targetWord = markingAsleep ? 'Asleep' : 'Awake';
              const coversWholeBlock = splitDraft.start === selectedBar.start && splitDraft.end === selectedBar.end;
              const wouldEmptyNight = !markingAsleep && coversWholeBlock && sleepBarCount <= 1;
              const awakePreviewBarClass = markingAsleep
                ? WAKE_STYLE[selectedBar.wake!.response].bar
                : splitDraft.wakeChoice === 'false_start'
                  ? WAKE_STYLE.false_start.bar
                  : splitDraft.wakeChoice === 'self_settled'
                    ? WAKE_STYLE.self_settled.bar
                    : splitDraft.wakeChoice === 'taken_out'
                      ? WAKE_STYLE.taken_out.bar
                      : WAKE_STYLE.parent_visit.bar;
              const asleepPreviewBarClass = 'bg-indigo-400/90 dark:bg-indigo-400/80';
              const outerKind: 'awake' | 'asleep' = markingAsleep ? 'awake' : 'asleep';
              const innerKind: 'awake' | 'asleep' = markingAsleep ? 'asleep' : 'awake';
              const outerBarClass = outerKind === 'asleep' ? asleepPreviewBarClass : awakePreviewBarClass;
              const innerBarClass = innerKind === 'asleep' ? asleepPreviewBarClass : awakePreviewBarClass;

              const span = Math.max(1, selectedBar.end - selectedBar.start);
              const leftPct = ((splitDraft.start - selectedBar.start) / span) * 100;
              const midPct = ((splitDraft.end - splitDraft.start) / span) * 100;
              const rightPct = ((selectedBar.end - splitDraft.end) / span) * 100;
              const previewParts: Array<{ kind: 'awake' | 'asleep'; start: number; end: number }> = [];
              if (splitDraft.start > selectedBar.start) {
                previewParts.push({ kind: outerKind, start: selectedBar.start, end: splitDraft.start });
              }
              if (splitDraft.end > splitDraft.start) {
                previewParts.push({ kind: innerKind, start: splitDraft.start, end: splitDraft.end });
              }
              if (splitDraft.end < selectedBar.end) {
                previewParts.push({ kind: outerKind, start: splitDraft.end, end: selectedBar.end });
              }

              return (
                <div className="space-y-2.5 rounded-lg border border-indigo-200/80 bg-white/90 p-3 dark:border-indigo-800/60 dark:bg-[#141738]/90">
                  <p className="text-[11px] leading-relaxed text-slate-600 dark:text-indigo-200/80">
                    {markingAsleep ? (
                      <>Mark a time range inside this awake block as <strong>asleep</strong> to trim the edges or split bundled events into separate wakes.</>
                    ) : (
                      <>Mark a time range inside this asleep block as <strong>awake</strong> to carve out a missed wake or trim its edges.</>
                    )}
                  </p>

                  {/* Clip-anchored 1-tap shortcuts when viewing an in-block clip */}
                  {activeClip && activeClipSplitTime !== null && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[10px] font-medium text-slate-400 dark:text-indigo-300/60">
                        At {formatTime(activeClip.time)} ({activeClip.key.replace(/_/g, ' ').toLowerCase()}):
                      </span>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => setSplitDraft(d => d ? { ...d, start: selectedBar.start, end: activeClipSplitTime } : null)}
                        className="rounded-md border border-indigo-200 bg-indigo-50/80 px-2 py-1 text-[11px] font-medium text-indigo-700 transition hover:bg-indigo-100 dark:border-indigo-800/70 dark:bg-indigo-950/60 dark:text-indigo-200 dark:hover:bg-indigo-900/70"
                      >
                        {targetWord} until {formatTime(activeClipSplitTime)}
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => setSplitDraft(d => d ? { ...d, start: activeClipSplitTime, end: selectedBar.end } : null)}
                        className="rounded-md border border-indigo-200 bg-indigo-50/80 px-2 py-1 text-[11px] font-medium text-indigo-700 transition hover:bg-indigo-100 dark:border-indigo-800/70 dark:bg-indigo-950/60 dark:text-indigo-200 dark:hover:bg-indigo-900/70"
                      >
                        {targetWord} from {formatTime(activeClipSplitTime)}
                      </button>
                    </div>
                  )}

                  {/* Visual mini-bar preview of the resulting blocks */}
                  <div className="space-y-1.5">
                    <div className="flex h-4 w-full overflow-hidden rounded-md bg-slate-100 dark:bg-[#0e102b]">
                      {leftPct > 0 && <div className={outerBarClass} style={{ width: `${leftPct}%` }} />}
                      {midPct > 0 && <div className={innerBarClass} style={{ width: `${midPct}%` }} />}
                      {rightPct > 0 && <div className={outerBarClass} style={{ width: `${rightPct}%` }} />}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                      {previewParts.map((part, idx) => (
                        <span
                          key={idx}
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ${
                            part.kind === 'asleep'
                              ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-500/25 dark:text-indigo-200'
                              : 'bg-amber-100/80 text-amber-800 dark:bg-amber-500/20 dark:text-amber-200'
                          }`}
                        >
                          <span>{part.kind === 'asleep' ? 'Asleep' : 'Awake'}</span>
                          <span>{formatTime(part.start)}–{formatTime(part.end)}</span>
                          <span className="opacity-75">({formatDuration((part.end - part.start) / 60)})</span>
                        </span>
                      ))}
                    </div>
                  </div>

                  {/* From / Until minute selectors */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <label className="flex min-w-0 flex-col gap-1">
                      <span className="text-[10px] font-medium uppercase tracking-wide text-slate-400 dark:text-indigo-200/60">
                        {targetWord} from
                      </span>
                      <select
                        value={splitDraft.start}
                        disabled={saving}
                        onChange={e => {
                          const nextStart = Number(e.target.value);
                          const validEnd = splitDraft.end > nextStart
                            ? splitDraft.end
                            : (splitOptions.find(o => o.value > nextStart)?.value ?? selectedBar.end);
                          setSplitDraft(d => d ? { ...d, start: nextStart, end: validEnd } : null);
                        }}
                        className="min-h-[36px] w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 focus:border-indigo-400 focus:outline-none dark:border-indigo-900/70 dark:bg-[#0e102b] dark:text-slate-100"
                      >
                        {splitOptions.slice(0, -1).map(opt => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                    </label>

                    <label className="flex min-w-0 flex-col gap-1">
                      <span className="text-[10px] font-medium uppercase tracking-wide text-slate-400 dark:text-indigo-200/60">
                        {targetWord} until
                      </span>
                      <select
                        value={splitDraft.end}
                        disabled={saving}
                        onChange={e => setSplitDraft(d => d ? { ...d, end: Number(e.target.value) } : null)}
                        className="min-h-[36px] w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 focus:border-indigo-400 focus:outline-none dark:border-indigo-900/70 dark:bg-[#0e102b] dark:text-slate-100"
                      >
                        {splitOptions.filter(o => o.value > splitDraft.start).map(opt => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {/* Optional wake type selector when carving out an awake period */}
                  {!markingAsleep && (
                    <div className="space-y-1">
                      <span className="block text-[10px] font-medium uppercase tracking-wide text-slate-400 dark:text-indigo-200/60">
                        Wake type
                      </span>
                      <div className="grid grid-cols-2 gap-1.5 sm:flex sm:flex-wrap">
                        {(
                          [
                            ['auto', 'Auto (camera)'],
                            ['false_start', 'False start'],
                            ['self_settled', 'Self-settled'],
                            ['parent_visit', 'Parent went in'],
                            ['taken_out', 'Took baby out'],
                          ] as const
                        ).map(([choice, label]) => (
                          <button
                            key={choice}
                            type="button"
                            disabled={saving}
                            onClick={() => setSplitDraft(d => d ? { ...d, wakeChoice: choice } : null)}
                            className={chip(splitDraft.wakeChoice === choice)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {wouldEmptyNight && (
                    <p className="text-[11px] text-amber-600 dark:text-amber-300">
                      Pick a sub-range so at least part of the night stays asleep (or use Adjust times to trim bedtime/wake time).
                    </p>
                  )}

                  {/* Save / Cancel actions */}
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      disabled={saving || splitDraft.end <= splitDraft.start || wouldEmptyNight}
                      onClick={() => {
                        const range = { start: splitDraft.start, end: splitDraft.end };
                        if (markingAsleep) {
                          const nextSleep = [...sleepOverrides, range];
                          const nextAwake = subtractRange(awakeOverrides, range);
                          const nextSel = coversWholeBlock
                            ? null
                            : splitDraft.start === selectedBar.start
                              ? `w${splitDraft.end}`
                              : selectedBar.id;
                          void saveSplits(
                            {
                              sleep_overrides: nextSleep,
                              ...(awakeOverrides.length > 0 && { awake_overrides: nextAwake }),
                            },
                            nextSel,
                          );
                        } else {
                          const nextAwake = [...awakeOverrides, range];
                          const nextSleep = subtractRange(sleepOverrides, range);
                          // Only attach wake_override when the carved range creates a gap starting at range.start
                          // (not when trimming the very start of the first sleep segment or end of the last)
                          const isInteriorOrExtendsPrev = splitDraft.start > sleepScore.night_start && splitDraft.end < sleepScore.night_end;
                          const nextSel = isInteriorOrExtendsPrev ? `w${splitDraft.start}` : null;
                          void saveSplits(
                            {
                              awake_overrides: nextAwake,
                              ...(sleepOverrides.length > 0 && { sleep_overrides: nextSleep }),
                              ...(isInteriorOrExtendsPrev && splitDraft.wakeChoice !== 'auto' && {
                                wake_override: { start: splitDraft.start, response: splitDraft.wakeChoice },
                              }),
                            },
                            nextSel,
                          );
                        }
                      }}
                      className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-700 disabled:opacity-40 sm:min-h-0"
                    >
                      {saving && <Loader2 size={12} className="animate-spin" />}
                      {markingAsleep
                        ? (coversWholeBlock ? 'Mark whole block asleep' : 'Save asleep split')
                        : (coversWholeBlock ? 'Mark whole block awake' : 'Save awake split')}
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => setSplitDraft(null)}
                      className="min-h-[36px] rounded-lg px-3 py-1.5 text-xs font-medium text-slate-500 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-indigo-950/60 sm:min-h-0"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              );
            })()}
          </div>
        )}
        {saveError && <p className="text-[11px] text-rose-600">{saveError}</p>}

        {/* Matching video clip viewer for the tapped timeline section */}
        {hasSelection && baby && (
          <div className="min-w-0 border-t border-slate-200/80 pt-2.5 dark:border-indigo-900/50">
            {!eventsLoaded ? (
              <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                <Loader2 size={12} className="animate-spin" />
                Loading clips…
              </div>
            ) : activeClip ? (
              <div className="min-w-0 space-y-2.5">
                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Video size={12} className="shrink-0 text-slate-400" />
                    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${EVENT_BADGE[activeClip.key] || 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-300'}`}>
                      {activeClip.key.replace(/_/g, ' ')}
                    </span>
                    <span className="shrink-0 text-[11px] text-slate-500 dark:text-slate-400">{formatTime(activeClip.time)}</span>
                    {activeClipOffset && (
                      <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-500/20 dark:text-amber-300">
                        Nearby · {activeClipOffset}
                      </span>
                    )}
                    {activeClip.title && (
                      <span className="min-w-0 break-words text-[11px] text-slate-600 dark:text-slate-300">{activeClip.title}</span>
                    )}
                  </div>
                  {matchingClips.length > 1 && (
                    <span className="shrink-0 text-[10px] text-slate-400">
                      {matchingClips.length} {isNearbyFallback ? 'nearby clips' : 'clips in this section'}
                    </span>
                  )}
                </div>

                {activeClipUrl && playingClipUid === activeClip.uid ? (
                  <video
                    key={activeClip.uid}
                    src={activeClipUrl}
                    controls
                    autoPlay
                    playsInline
                    className="max-h-64 w-full rounded-lg bg-black"
                    onError={() => setPlayingClipUid(null)}
                  />
                ) : (
                  <button
                    type="button"
                    disabled={!activeClipUrl}
                    onClick={() => activeClipUrl && setPlayingClipUid(activeClip.uid)}
                    className="group relative block w-full overflow-hidden rounded-lg bg-black/90 text-left disabled:cursor-default"
                  >
                    {activeClipThumb ? (
                      <img
                        src={activeClipThumb}
                        alt={activeClip.title || activeClip.key}
                        className="max-h-48 w-full object-contain opacity-90 transition group-hover:opacity-100"
                      />
                    ) : (
                      <div className="flex h-32 items-center justify-center">
                        <Video size={24} className="text-slate-500" />
                      </div>
                    )}
                    {activeClipUrl && (
                      <span className="absolute inset-0 flex items-center justify-center bg-black/25 transition group-hover:bg-black/35">
                        <span className="flex items-center gap-1.5 rounded-full bg-white/90 px-3 py-1.5 text-xs font-medium text-slate-900 shadow-sm">
                          <Play size={12} className="fill-current" />
                          Play clip
                        </span>
                      </span>
                    )}
                  </button>
                )}

                {matchingClips.length > 1 && (
                  <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto pt-0.5">
                    {matchingClips.map(clip => {
                      const isCurrent = clip.uid === activeClip.uid;
                      const thumb = getClipThumb(clip);
                      return (
                        <button
                          key={clip.uid}
                          type="button"
                          onClick={() => {
                            setActiveClipUid(clip.uid);
                            setPlayingClipUid(null);
                          }}
                          className={`inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2 py-1.5 text-[11px] transition sm:rounded-md sm:py-1 sm:text-[10px] ${
                            isCurrent
                              ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:border-indigo-400 dark:bg-indigo-950/50 dark:text-indigo-300'
                              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100 dark:border-indigo-900/60 dark:bg-[#181c42] dark:text-slate-300 dark:hover:bg-[#22285a]'
                          }`}
                        >
                          {thumb && (
                            <img src={thumb} alt="" className="h-5 w-7 shrink-0 rounded object-cover" />
                          )}
                          <span className="truncate font-medium">{clip.key.replace(/_/g, ' ')}</span>
                          <span className="shrink-0 text-slate-400">{formatTime(clip.time)}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-slate-400">
                <Video size={12} className="mt-0.5 shrink-0" />
                <span>
                  {isOlderThanClips && oldestClipTime !== null
                    ? `Older than Nanit's available clip history (oldest clip available: ${formatShortDate(oldestClipTime)})`
                    : 'No Nanit clip recorded near this section (clips only save on motion, sound, or visits)'}
                </span>
              </p>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
