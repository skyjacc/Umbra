import { memo, useRef } from 'react';
import { MASTER_DB_MAX, MASTER_DB_MIN, masterGainToDb, dbToMasterGain, clampMasterGain, gainDbText } from '@/lib/audio';
import { useT } from '../i18n';

const RANGE = MASTER_DB_MAX - MASTER_DB_MIN;
const FRAC0 = (0 - MASTER_DB_MIN) / RANGE; // fraction (from bottom) of the 0 dB line

// Thin vertical master-volume fader (Ears-style): fixed width (no reflow jitter),
// a visible 0 dB tick, and a detent that snaps to exactly 0. Value in dB.
function VerticalVolumeImpl({
  gain,
  onGain,
  onCommit,
  editable = true
}: {
  gain: number;
  onGain: (g: number) => void;
  onCommit: () => void;
  editable?: boolean;
}) {
  const tr = useT();
  const colRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const db = masterGainToDb(clampMasterGain(gain));
  const frac = Math.max(0, Math.min(1, (db - MASTER_DB_MIN) / RANGE));
  const topPct = ((1 - frac) * 100).toFixed(2) + '%';
  const fillPct = (frac * 100).toFixed(2) + '%';
  const zeroTop = ((1 - FRAC0) * 100).toFixed(2) + '%';

  const setFromY = (clientY: number) => {
    const r = colRef.current!.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, 1 - (clientY - r.top) / r.height));
    let d = MASTER_DB_MIN + f * RANGE;
    if (Math.abs(d) < 0.9) d = 0; // detent — easy to land on unity
    onGain(dbToMasterGain(d));
  };
  const down = (e: React.PointerEvent) => {
    if (!editable || e.button !== 0 || e.ctrlKey) return;
    dragging.current = true;
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      /* best-effort */
    }
    setFromY(e.clientY);
  };
  const move = (e: React.PointerEvent) => {
    if (dragging.current) setFromY(e.clientY);
  };
  const up = () => {
    if (dragging.current) {
      dragging.current = false;
      onCommit();
    }
  };
  // Keyboard control (a11y): arrows step 1 dB, Page 5 dB, Home/End to the rails; commit each press.
  const nudge = (deltaDb: number) => {
    let d = Math.max(MASTER_DB_MIN, Math.min(MASTER_DB_MAX, db + deltaDb));
    if (Math.abs(d) < 0.9) d = 0; // same unity detent as the drag path
    onGain(dbToMasterGain(d));
    onCommit();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (!editable) return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') nudge(1);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') nudge(-1);
    else if (e.key === 'PageUp') nudge(5);
    else if (e.key === 'PageDown') nudge(-5);
    else if (e.key === 'Home') { onGain(dbToMasterGain(MASTER_DB_MIN)); onCommit(); } // WAI-ARIA: Home = minimum
    else if (e.key === 'End') { onGain(dbToMasterGain(MASTER_DB_MAX)); onCommit(); } // End = maximum
    else return;
    e.preventDefault();
  };

  return (
    <div className="flex w-10 shrink-0 select-none flex-col items-center gap-1 self-stretch">
      <span className="w-full text-center font-mono text-[11px] font-semibold tabular-nums text-muted-foreground">
        {gainDbText(gain)}
      </span>
      <div
        ref={colRef}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onKeyDown={onKey}
        tabIndex={editable ? 0 : -1}
        className={'relative flex w-full flex-1 touch-none justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ' + (editable ? 'cursor-ns-resize' : 'cursor-default')}
        role="slider"
        aria-label={tr('vol.master')}
        aria-orientation="vertical"
        aria-disabled={!editable}
        aria-valuemin={MASTER_DB_MIN}
        aria-valuemax={MASTER_DB_MAX}
        aria-valuenow={Math.round(db)}
        aria-valuetext={gainDbText(gain) + ' dB'}
      >
        {/* 0 dB marker */}
        <div className="pointer-events-none absolute left-0.5 h-px w-3 bg-white/25" style={{ top: zeroTop }} />
        <span className="pointer-events-none absolute right-0.5 -translate-y-1/2 text-[10px] leading-none text-muted-foreground" style={{ top: zeroTop }}>
          0
        </span>
        {/* track */}
        <div className="relative h-full w-1.5 rounded-full bg-black/35 shadow-[inset_0_0_0_1px_rgba(255,255,255,.06)]">
          <div className="absolute inset-x-0 bottom-0 rounded-full bg-gradient-to-t from-primary/40 to-accent" style={{ height: fillPct }} />
          <div
            className="absolute left-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow ring-2 ring-white/25"
            style={{ top: topPct, opacity: editable ? 1 : 0.5 }}
          />
        </div>
      </div>
      <span className="text-[10px] tracking-[0.18em] text-muted-foreground">{tr('vol.vol')}</span>
    </div>
  );
}

// Memoized: during a band drag the parent re-renders ~once/frame but this fader's props are
// unchanged, so the shallow-prop comparison skips the re-render. Props come from stable
// useCallback/useMemo in useEngine; gain still changes (re-rendering correctly) during a volume drag.
export const VerticalVolume = memo(VerticalVolumeImpl);
