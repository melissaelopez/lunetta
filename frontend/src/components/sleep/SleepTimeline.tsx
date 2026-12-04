import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Loader2, Play, Video } from 'lucide-react';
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
import type { Baby, ScoredNight, WakeDetail, WakeResponse } from '../../types';

function formatTime(unix: number): string {
  return new Date(unix * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

interface Props {
  sleepScore: ScoredNight | null;
  loading?: boolean;
  /** With these, tapping a wake lets the parent correct whether they went in. */
  baby?: Baby | null;
  onSaved?: () => void;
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

function formatShortDate(unix: number): string {
  return new Date(unix * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

const WAKE_STYLE: Record<WakeResponse, { bar: string; dot: string; label: string }> = {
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

export function SleepTimeline({ sleepScore, loading, baby, onSaved }: Props) {
  // Tap/click a bar to show its label, correction controls, and matching video clip(s)
  const [selected, setSelected] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [videoEvents, setVideoEvents] = useState<TimelineVideoEvent[]>([]);
  const [oldestClipTime, setOldestClipTime] = useState<number | null>(null);
  const [eventsLoaded, setEventsLoaded] = useState(false);
  const [activeClipUid, setActiveClipUid] = useState<string | null>(null);
  const [playingClipUid, setPlayingClipUid] = useState<string | null>(null);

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

  const { bars, hours, checkIns, longestStretch } = useMemo(() => {
    const empty = {
      bars: [] as Bar[],
      hours: [] as { label: string; left: number }[],
      checkIns: [] as { time: number; left: number; label: string }[],
      longestStretch: null as { start: number; end: number; left: number; width: number; center: number; durationLabel: string; detailLabel: string } | null,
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
      ...wakes.map(w => ({
        id: `w${w.start}`,
        kind: 'awake' as const,
        start: w.start,
        end: w.end,
        left: pos(w.start),
        width: ((w.end - w.start) / total) * 100,
        label: w.response === 'asleep'
          ? `Baby asleep (corrected) · ${formatDuration(w.duration_minutes)} · ${formatTime(w.start)}–${formatTime(w.end)}`
          : `Awake ${formatDuration(w.duration_minutes)} · ${formatTime(w.start)}–${formatTime(w.end)} · ${WAKE_STYLE[w.response].label}${w.source === 'parent' ? ' (you set this)' : ''}`,
        wake: w,
      })),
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

    return { bars, hours: markers, checkIns, longestStretch };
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
  const used = new Set(wakes.map(w => w.response));
  const canEdit = !!baby && !!onSaved && !!sleepScore.details.wakes;
  const mobileHourStep = hours.length > 10 ? 3 : 2;

  const selectItem = (id: string) => {
    setSelected(prev => (prev === id ? null : id));
    setActiveClipUid(null);
    setPlayingClipUid(null);
  };

  const stepBar = (delta: number) => {
    if (bars.length === 0) return;
    const nextIdx = selectedBarIndex < 0
      ? 0
      : (selectedBarIndex + delta + bars.length) % bars.length;
    setSelected(bars[nextIdx].id);
    setActiveClipUid(null);
    setPlayingClipUid(null);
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

  return (
    <Card title="Sleep Timeline" className="col-span-full">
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
        {(['self_settled', 'parent_visit', 'taken_out', 'asleep', 'unknown'] as const).filter(r => used.has(r)).map(r => (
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

      {/* Selected segment detail, wake correction, and video clip viewer */}
      <div className="mt-3 min-w-0 space-y-3 rounded-xl bg-slate-50 p-3 dark:bg-[#0e102b]/80">
        <div className="flex items-start justify-between gap-2">
          <p className="min-w-0 flex-1 break-words text-xs leading-relaxed text-slate-600 dark:text-slate-300">
            {selectedBar
              ? selectedBar.label
              : selectedCheckIn
                ? selectedCheckIn.label
                : selectedStretch
                  ? selectedStretch.detailLabel
                  : <span className="text-slate-400">Tap any bar or wake pill for times &amp; video clips{canEdit && wakes.length > 0 ? ', or to correct a wake' : ''}</span>}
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

        {canEdit && selectedBar?.wake && (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-indigo-200/65">
                Correct block
                {saving && <Loader2 size={12} className="animate-spin text-slate-400" />}
              </span>
              {selectedBar.wake.source === 'parent' && (
                <button
                  type="button"
                  disabled={saving}
                  className="text-[11px] text-indigo-600 hover:underline dark:text-indigo-400"
                  onClick={() => relabel(selectedBar.wake!, null)}
                >
                  Use camera&apos;s guess
                </button>
              )}
            </div>
            <div className="grid grid-cols-2 gap-1.5 sm:flex sm:flex-wrap sm:items-center">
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
