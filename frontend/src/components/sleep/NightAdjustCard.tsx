import { useEffect, useState } from 'react';
import { DateTime } from 'luxon';
import { Loader2, PencilLine, RotateCcw, Save, X } from 'lucide-react';
import { ErrorState } from '../common/ErrorState';
import { errorMessage } from '../../utils/errors';
import * as api from '../../services/api';
import type { Baby, ScoredNight } from '../../types';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  baby: Baby | null;
  night: ScoredNight | null;
  /** Called after a save or reset so the parent can refetch the score. */
  onSaved: () => void;
}

const INPUT_FMT = "yyyy-MM-dd'T'HH:mm";

function toInput(unix: number): string {
  return DateTime.fromSeconds(unix).toFormat(INPUT_FMT);
}

function fromInput(value: string): number | null {
  const dt = DateTime.fromFormat(value, INPUT_FMT);
  return dt.isValid ? Math.floor(dt.toSeconds()) : null;
}

function NightAdjustForm({
  baby,
  night,
  onSaved,
  onClose,
}: {
  baby: Baby | null;
  night: ScoredNight;
  onSaved: () => void;
  onClose: () => void;
}) {
  const [start, setStart] = useState(() => toInput(night.night_start));
  const [end, setEnd] = useState(() => toInput(night.night_end));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const detectedStart = toInput(night.raw_night_start);
  const detectedEnd = toInput(night.raw_night_end);
  const isAdjusted = night.details.adjusted;
  const dirty = start !== toInput(night.night_start) || end !== toInput(night.night_end);

  const save = async () => {
    if (!baby) return;
    const s = fromInput(start);
    const e = fromInput(end);
    if (s === null || e === null) { setError('Enter a valid start and end time.'); return; }
    if (e <= s) { setError('Wake time must be after bedtime.'); return; }
    setSaving(true);
    setError(null);
    try {
      // Only store a boundary if it differs from what Nanit detected
      await api.updateSleepAnnotation(
        baby.uid,
        night.night_id,
        s !== night.raw_night_start ? s : null,
        e !== night.raw_night_end ? e : null,
      );
      onSaved();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    if (!baby) return;
    setSaving(true);
    setError(null);
    try {
      await api.updateSleepAnnotation(baby.uid, night.night_id, null, null);
      onSaved();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const inputClass = 'w-full min-w-0 max-w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-indigo-900/70 dark:bg-[#0e102b] dark:text-slate-100 sm:text-xs';

  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed text-slate-600 dark:text-indigo-200/75">
        Nanit missed when the night started or ended? Set the real times and the score, timeline, trend, and insights will update.
      </p>

      <div className="space-y-3">
        <div className="min-w-0">
          <label className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-indigo-200/65">
            Fell asleep
          </label>
          <input type="datetime-local" value={start} onChange={e => setStart(e.target.value)} className={inputClass} />
          <p className="mt-1 text-[11px] text-slate-400 dark:text-indigo-300/55">
            Nanit detected {DateTime.fromFormat(detectedStart, INPUT_FMT).toFormat('h:mm a')}
          </p>
        </div>

        <div className="min-w-0">
          <label className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-indigo-200/65">
            Woke for the day
          </label>
          <input type="datetime-local" value={end} onChange={e => setEnd(e.target.value)} className={inputClass} />
          <p className="mt-1 text-[11px] text-slate-400 dark:text-indigo-300/55">
            Nanit detected {DateTime.fromFormat(detectedEnd, INPUT_FMT).toFormat('h:mm a')}
          </p>
        </div>
      </div>

      {error && <ErrorState title="Couldn't save" message={error} compact />}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {isAdjusted && (
          <button
            type="button"
            onClick={reset}
            disabled={saving}
            className="mr-auto inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-lg bg-slate-100 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-200 disabled:opacity-40 dark:bg-indigo-950/70 dark:text-indigo-200 dark:hover:bg-indigo-900/70"
            title="Go back to what Nanit detected"
          >
            <RotateCcw size={13} /> Reset to Nanit
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          disabled={saving}
          className="min-h-[38px] rounded-lg px-3 py-2 text-xs font-medium text-slate-500 transition hover:bg-slate-100 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-indigo-950/60"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={save}
          disabled={saving || !dirty}
          className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-500 disabled:opacity-40"
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />} Save times
        </button>
      </div>
    </div>
  );
}

/**
 * Modal dialog that lets the parent correct when the night actually started and
 * ended when Nanit got it wrong. Triggered directly from the Sleep Score card,
 * Bedtime/Wake tiles, Tonight LIVE card, and Sleep Timeline header.
 */
export function NightAdjustModal({ open, onClose, baby, night, onSaved }: ModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open || !night) return null;

  const isAdjusted = night.details.adjusted;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/60 p-4 backdrop-blur-[1px] sm:items-start sm:pt-20"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="adjust-night-title"
    >
      <div
        className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl dark:border-indigo-900/70 dark:bg-[#131636]"
        onClick={e => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <PencilLine size={16} className="text-indigo-500 dark:text-indigo-400" />
            <h2 id="adjust-night-title" className="text-base font-semibold text-slate-900 dark:text-white">
              Adjust Night
            </h2>
            {isAdjusted && (
              <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-medium text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300">
                Adjusted
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close adjust night dialog"
            className="rounded-lg p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-indigo-950/70 dark:hover:text-indigo-200"
          >
            <X size={18} />
          </button>
        </div>

        <NightAdjustForm
          key={`${night.night_id}:${night.night_start}:${night.night_end}`}
          baby={baby}
          night={night}
          onSaved={onSaved}
          onClose={onClose}
        />
      </div>
    </div>
  );
}
