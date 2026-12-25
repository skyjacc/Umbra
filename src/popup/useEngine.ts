import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NUM_FILTERS, sanitizeFilter, type Band } from '@/lib/audio';
import { isPresetName, presetBandsEqual, presetNamed, type PresetBands } from '@/lib/presets';
import { matchRule, newRuleId, type Rule } from '@/lib/rules';
import { captureUIState, showsGraph, type CaptureSkipReason } from '@/lib/capture-state';
import { commitDecision, COMMIT_DEBOUNCE_MS } from '@/lib/commit-policy';
import { makeJournal, planReplay, ruleFingerprint, type EditJournal, type RuleFingerprint } from '@/lib/journal';
import { quantizeCurve, quantizeRules } from '@/lib/quantize';
import { provenanceOf } from '@/lib/provenance';
import {
  isBypassed,
  previewAfterDrag,
  previewAfterCommit,
  persistsNow,
  sendsBandsToActiveTab,
  mayMirrorBuffer,
  commitOnUnbypass
} from '@/lib/bypass';
import { planResetProfile, makeResetSnapshot, applyUndoReset } from '@/lib/reset';
import { NO_UNDO, armUndo, undoAfter, canUndo, type UndoEvent, type UndoSlot } from '@/lib/undo';
import { fingerprintWorld, planArm, planUndo, worldsEqual, type ResetUndoRecord } from '@/lib/undo-state';
import { canResetChanges, planResetChanges, applyRestore, type RestoreWriters } from '@/lib/reset-changes';
import { AUTO_GAIN_DEFAULT, outputGain } from '@/lib/auto-gain';
import { refreshFor } from '@/lib/storage-events';
import { mirrorHost } from '@/lib/mirror-target';
import { resolveSound } from '@/lib/sound-profile';
import { planSaveForSite, applySavePlan, setRuleIdFactory, type SaveWriters } from '@/lib/save-for-site';
import {
  NO_PREVIEW,
  NO_BASELINE,
  previewForBypass,
  captureBaseline as latchBaseline,
  type Preview,
  type Baseline
} from '@/lib/edit-state';
import { BUILTIN_PRESETS } from '@/lib/builtins';
import { t } from './i18n';
import * as io from '@/lib/engine-io';

type StoredSound = { bands: Band[]; gain: number; presetName?: string };
type Mirrors = { rules: Rule[]; global: StoredSound | null };

export interface TabInfo {
  id: number;
  title: string;
  favIconUrl: string;
  host: string;
}
export interface TabState extends TabInfo {
  bands: Band[];
  gain: number;
  activePreset: string;
}
// Rebuild a tab's bands from the engine's eqFilters (defensive sanitize).
const toBands = (eqFilters: any[]): Band[] =>
  Array.from({ length: NUM_FILTERS }, (_, i) => {
    const f = (eqFilters && eqFilters[i]) || {};
    return sanitizeFilter({ frequency: f.frequency, gain: f.gain, q: f.q }, i);
  });

// Value-equal (freq/gain/Q) — used to skip a state write when a resolved curve didn't change.
const bandsEqual = (a: Band[], b: Band[]): boolean =>
  a.length === b.length && a.every((x, i) => !!b[i] && x.frequency === b[i].frequency && x.gain === b[i].gain && x.q === b[i].q);

const importError = (error: io.ImportError): string => t('note.importFailed', { err: t('importError.' + error) });

// The planner mints rule ids through this so tests can pin them; the popup wants the real thing.
setRuleIdFactory(newRuleId);

// The popup's engine. The editable curve tracks the ACTIVE tab; each captured tab holds its own EQ
// (offscreen), and what it plays is resolved from its site's rule or the global profile.
export function useEngine() {
  const [tabs, setTabs] = useState<TabState[]>([]);
  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [activeHost, setActiveHost] = useState('');
  const [capturable, setCapturable] = useState(true);
  // Why there is no capture, when the background knows. Both are cleared the moment a capture
  // succeeds or the user asks for one, so a stale reason can't outlive the condition.
  const [skipReason, setSkipReason] = useState<CaptureSkipReason | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  // Mirrors autoTried so the render reads it; a ref alone would not re-render when it flips.
  const [autoAttempted, setAutoAttempted] = useState(false);
  // A capture was asked for and hasn't reported back. Capture startup is a popup -> background ->
  // offscreen -> getUserMedia round trip; without this the UI would say "not running" throughout it.
  const [inFlight, setInFlight] = useState(false);
  // What the last Reset profile overwrote, and whether it is still offerable. One slot for one
  // operation — see lib/undo.ts for why a boolean beside a ref was the wrong shape.
  const [undoSlot, setUndoSlot] = useState<UndoSlot<ResetUndoRecord>>(NO_UNDO);
  // Bypass is a listening mode, not an edit: the stored EQ is simply not applied for a while.
  const [bypassed, setBypassed] = useState(false);
  // Render mirror for the Reset control. The three things it depends on — the session baseline,
  // `dirty` and `committedSinceBaseline` — are all refs, and a ref changing does not re-render, so
  // the answer is pushed at the moments it can change rather than computed during render. The
  // answer itself comes from canResetChanges, so the tested predicate is the one that ships.
  const [resettable, setResettable] = useState(false);

  const [bands, setBands] = useState<Band[]>(io.flatBands);
  const [gain, setGain] = useState(1);
  const bandsPending = useRef<Band[] | null>(null);
  const bandsFrame = useRef(0);
  const gainPending = useRef<number | null>(null);
  const gainFrame = useRef(0);
  const [activePreset, setActivePreset] = useState('');
  const [sampleRate, setSampleRate] = useState(44100);
  const [presets, setPresets] = useState<Record<string, PresetBands>>({});
  const [rules, setRules] = useState<Rule[]>([]);
  const [hydrated, setHydrated] = useState(() => !io.hasChrome());
  const hydratedRef = useRef(!io.hasChrome());
  const [stateTransaction, setStateTransaction] = useState(false);
  const stateTransactionRef = useRef(false);
  const [stateReadError, setStateReadError] = useState<string | null>(null);
  const stateReadFailed = useRef(false);
  const pauseStateEditing = useCallback(() => {
    stateReadFailed.current = true;
    hydratedRef.current = false;
    setHydrated(false);
    setStateReadError(t('note.stateReadFailed'));
  }, []);
  // Status CODE (not a display string) so the UI can localize it — see i18n `engine.*` + the
  // header/banner in App. Values: starting | initializing | connected | stale | devPreview | error | notResponding.
  const [engineStatus, setEngineStatus] = useState('starting');
  const [notice, setNoticeState] = useState<{ text: string; undo: boolean }>({ text: '', undo: false });
  const [spectrum, setSpectrum] = useState<boolean>(() => {
    try {
      return localStorage.SHOW_VISUALIZER === '1';
    } catch {
      return false;
    }
  });
  // Band guide: overlay a per-dot zone icon so newcomers see what each point shapes. Off by
  // default (persisted like the spectrum toggle); purely visual, no engine involvement.
  const [showRoles, setShowRoles] = useState<boolean>(() => {
    try {
      return localStorage.SHOW_ROLES === '1';
    } catch {
      return false;
    }
  });
  // Level-match the tab against what it sounded like before the curve was shaped. Off by default,
  // and a RENDERING of the gain rather than a change to it — see lib/auto-gain.ts. Stored where the
  // worker can read it too, for keyboard-only capture; it is not part of any profile.
  const [autoGain, setAutoGain] = useState<boolean>(() => {
    try {
      return localStorage.AUTO_GAIN === '1';
    } catch {
      return AUTO_GAIN_DEFAULT;
    }
  });
  const autoGainRef = useRef(autoGain);
  autoGainRef.current = autoGain;
  /** What to SEND. The stored gain is always the user's own; this is only ever a message payload. */
  const sentGain = useCallback((userGain: number, bands: Band[]) => outputGain({ userGain, bands, on: autoGainRef.current }), []);

  // The "Full window" page runs as a GLOBAL-PROFILE editor: its own tab isn't capturable, so
  // instead of editing a real tab it edits the sound-everywhere profile (host '' → global).
  const [globalEditor, setGlobalEditor] = useState(false);

  // Refs mirror state so message-handler closures read fresh values.
  const activeIdRef = useRef(activeTabId);
  activeIdRef.current = activeTabId;
  const activeHostRef = useRef(activeHost);
  activeHostRef.current = activeHost;
  // Read by applyEverywhere, which runs from message-handler closures — the state alone would be
  // the value captured when that closure was created.
  const globalEditorRef = useRef(globalEditor);
  globalEditorRef.current = globalEditor;
  const bandsRef = useRef(bands);
  // Live values lead the RAF-coalesced render. An unrelated render must not replace the
  // latest drag with the previous frame before pagehide/commit can persist it.
  if (!bandsFrame.current) bandsRef.current = bands;
  const gainRef = useRef(gain);
  if (!gainFrame.current) gainRef.current = gain;
  const activeRef = useRef(activePreset);
  activeRef.current = activePreset;
  const presetsRef = useRef(presets);
  presetsRef.current = presets;
  const rulesRef = useRef(rules);
  rulesRef.current = rules;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  /**
   * The ONLY way to put a rules array into the mirror. Quantizes on the way in, so what the popup
   * holds is byte-for-byte what storage holds — see quantize.ts.
   *
   * Why it is a chokepoint and not a call at each site: the divergence it prevents is silent.
   * The crash-recovery journal identifies its target by comparing the whole curve, so a mirror
   * holding the exact curve while storage holds the rounded one makes the next boot conclude the
   * rule changed underneath it and DISCARD the recovered edit — in exactly the crash the journal
   * exists for. quantize.test.ts proves those two fingerprints really do differ.
   *
   * Returns the stored array so callers write the same one they mirrored.
   */
  const setRulesMirror = useCallback((next: Rule[]): Rule[] => {
    const stored = quantizeRules(next);
    rulesRef.current = stored;
    setRules(stored);
    return stored;
  }, []);
  const interacting = useRef(false); // true mid-drag — don't let a broadcast clobber the curve
  // "There is an edit storage does not have yet." NOT the same as "a debounce timer is armed":
  // the timer is only set when a gesture SETTLES, so mid-drag there is unsaved state and no timer.
  // Keying the flush off the timer meant a popup closed mid-drag flushed nothing, and that window
  // is the whole drag rather than the 200ms debounce.
  const dirty = useRef(false);
  // A completion may settle only the edit it started with, never a newer draft or reset.
  const editVersion = useRef(0);
  // Write-ahead copy of the edit in progress. The popup is destroyed on any focus loss and cannot
  // be relied on to finish a write on the way out, so the record has to already exist. Throttled in
  // memory — a storage write per pointermove would just move the cost, not remove it.
  const journalThrottle = useRef(io.makeThrottle(150)).current;
  // How the edited rule looked when THIS edit began. Re-taken per drag (unlike the once-per-session
  // baseline), because a second edit starts from what the first one saved.
  const journalTargetWas = useRef<RuleFingerprint | null>(null);
  const gotFirstStatus = useRef(false);
  const autoTried = useRef(false);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const send = useRef(io.makeThrottle(33)).current;
  const cancelDeferredEdits = useCallback(() => {
    send.cancel();
    journalThrottle.cancel();
    if (bandsFrame.current) cancelAnimationFrame(bandsFrame.current);
    if (gainFrame.current) cancelAnimationFrame(gainFrame.current);
    bandsFrame.current = gainFrame.current = 0;
    bandsPending.current = null;
    gainPending.current = null;
  }, [send, journalThrottle]);
  // The offscreen document has NO chrome.storage access, so the ENGINE can't resolve a tab's
  // sound. The POPUP is the source of truth: it holds the global profile, resolves each tab
  // (rule → global → flat), and pushes the bands to the engine (a dumb applier).
  const globalRef = useRef<StoredSound | null>(null);

  // The engine is playing something other than resolvedFor(activeHost) — a live drag today, a
  // bypass or an A/B slot later. Ephemeral by design: it is never written to storage, and it dies
  // with the popup. See src/lib/edit-state.ts for why it holds no copy of the curve.
  const previewRef = useRef<Preview>(NO_PREVIEW);
  /**
   * The ONLY way to change what the engine is previewing.
   *
   * `previewRef` and `bypassed` hold one fact, and every bypass defect found in review was the two
   * drifting apart: a commit that cleared the ref but not the flag left the badge insisting the
   * equalizer was off while the tab audibly played again. Setting them together makes that class
   * unrepresentable.
   */
  const setPreview = useCallback((next: Preview) => {
    previewRef.current = next;
    setBypassed(isBypassed(next));
  }, []);

  /**
   * Has anything this session shaped actually reached storage yet?
   *
   * The difference between "cancel the pending write" and "put back what was already written", and
   * the reason the Reset control can stay on screen after the 200ms debounce instead of blinking
   * out with `dirty`.
   */
  const committedSinceBaseline = useRef(false);

  const refreshResettable = useCallback(
    () =>
      setResettable(
        canResetChanges({
          baselineHas: baselineRef.current.has,
          dirty: dirty.current,
          committed: committedSinceBaseline.current
        })
      ),
    []
  );

  /** A write happened; the snapshot now describes a world the user has moved on from. */
  const noteUndoEvent = useCallback((ev: UndoEvent) => setUndoSlot((cur) => undoAfter(cur, ev)), []);

  // The stored profile as it stood before this popup session first changed it. Latched once so a
  // later "save this to the site instead" can put back what it displaced; later commits must not
  // replace it, or the restore would restore the damage.
  const baselineRef = useRef<Baseline>(NO_BASELINE);

  /**
   * The reset whose write has not resolved yet.
   *
   * Identity is the guard: a second reset replaces this, and the first reset's late callback finds
   * it is no longer the pending one and says nothing. That is the fix for a real hole — the two
   * writes go to DIFFERENT storage areas (a ruled site deletes a rule in `sync`, anywhere else
   * flattens the profile in `local`), so "the second one resolves first" is ordinary, not exotic,
   * and the first one's failure branch used to hand back a debt over a reset that had already
   * succeeded.
   */
  const pendingReset = useRef<ResetUndoRecord | null>(null);

  /** One restore at a time — see undoReset. */
  const undoInFlight = useRef(false);

  // Every edit calls this BEFORE its first mutation: a band drag, a volume drag, and applying a
  // preset. Missing one means a silent loss of the global profile, so keep this list and the call
  // sites in step. Naming the stored sound is not an edit, and Reset profile has its own undo.
  const captureBaseline = useCallback(() => {
    const mr = activeHostRef.current ? matchRule(activeHostRef.current, rulesRef.current) : null;
    baselineRef.current = latchBaseline(baselineRef.current, {
      target: mr ? { kind: 'rule', id: mr.id } : { kind: 'global' },
      global: globalRef.current,
      rule: mr
    });
  }, []);

  // Write the edit-in-progress ahead of the debounced canonical save. Cheap: storage.local has no
  // write-rate quota (unlike sync), and the throttle keeps it to a few writes per drag.
  const recordJournal = useCallback((immediate = false) => {
    const mr = activeHostRef.current ? matchRule(activeHostRef.current, rulesRef.current) : null;
    const j = makeJournal(
      mr ? { kind: 'rule', id: mr.id } : { kind: 'global' },
      io.bandsToPreset(bandsRef.current),
      gainRef.current,
      Date.now(),
      mr ? journalTargetWas.current : null
    );
    if (immediate) void io.writeJournal(j);
    else journalThrottle(() => void io.writeJournal(j));
  }, [journalThrottle]);

  /**
   * The recovery copy of an edit that storage refused after the tab had moved to another site.
   *
   * It cannot go back to being `dirty`: the buffer holds the new site's sound by then, and the next
   * flush would write that over the wrong target. So this popup returns to what is stored, and the
   * next one replays the journal, checking for itself that nothing newer was saved. There is one
   * journal slot: an edit in progress on the new site borrows it, and clearJournal gives it back.
   */
  const owed = useRef<EditJournal | null>(null);
  /** How many times the tab has moved, so a late completion can tell whose buffer it is looking at. */
  const visit = useRef(0);
  /**
   * The mirrors as they were before the last refused commit, and as that commit left them. While they
   * still hold the refused edit, `before` is what storage holds, so a retry must fall back to it.
   */
  const refused = useRef<{ before: Mirrors; installed: Mirrors } | null>(null);

  /** Drop the recovery copy of an edit that is stored now, but not one that is still owed. */
  const clearJournal = useCallback(async () => {
    await io.clearJournal();
    if (owed.current && !dirty.current) await io.writeJournal(owed.current);
  }, []);

  /** An edit begun while the last one is still unsaved keeps the base that is really stored. */
  const noteEditBase = useCallback(() => {
    if (dirty.current) return;
    const mr = activeHostRef.current ? matchRule(activeHostRef.current, rulesRef.current) : null;
    journalTargetWas.current = mr ? ruleFingerprint(mr) : null;
  }, []);

  // Where the curve on screen came from, as the header renders it. Derived every render from the
  // state that already exists — see lib/provenance.ts for why there is no second field.
  const provenance = useMemo(() => {
    const named = presetNamed(presets, activePreset) ?? presetNamed(BUILTIN_PRESETS, activePreset);
    return provenanceOf({ presetName: activePreset, current: io.bandsToPreset(bands), named });
  }, [activePreset, bands, presets]);

  const resolvedFor = useCallback((host: string) =>
    resolveSound(host, rulesRef.current, presetsRef.current, globalRef.current), []);

  /** Refs and state together: the refs are compared again before the next render refreshes them. */
  const showSound = useCallback((sound: { bands: Band[]; gain: number; presetName: string }) => {
    bandsRef.current = sound.bands;
    gainRef.current = sound.gain;
    activeRef.current = sound.presetName;
    setBands(sound.bands);
    setGain(sound.gain);
    setActivePreset(sound.presetName);
  }, []);

  // Push every captured tab's resolved sound to the engine, and mirror the active tab's in
  // the graph. Skips while the user is mid-drag (don't clobber a live edit).
  const applyEverywhere = useCallback(
    (tabsList: { id: number; host: string }[]) => {
      if (!hydratedRef.current) return;
      // The guard is per tab, not global. A preview or a live drag owns the ACTIVE tab only —
      // every other captured tab must still receive its resolved sound, so a rule or preset change
      // keeps propagating while the user is shaping this one.
      // AUDIO: a preview of any kind owns the active tab, so it is skipped. Unchanged.
      const held = () => interacting.current || previewRef.current.has;
      for (const t of tabsList) {
        if (t.id === activeIdRef.current && held()) continue;
        const r = resolvedFor(t.host);
        io.toOffscreen('applySettings', { tabId: t.id, eqFilters: r.bands, gain: sentGain(r.gain, r.bands), activePreset: r.presetName });
      }
      // BUFFER: a different question, and it used to share the flag above. A bypass has no claim
      // on the editing buffer — freezing it for a whole bypass session let the graph keep showing
      // a rule that had just been deleted, and the next commit wrote that curve somewhere else.
      if (!mayMirrorBuffer({ interacting: interacting.current, dirty: dirty.current, preview: previewRef.current })) return;
      // Whose buffer this is, asked by HOST rather than by tab identity — see lib/mirror-target.ts.
      // The full-window editor has no tab id at all, so the old `find(t => t.id === activeTabId)`
      // could never match there and its graph never refreshed from storage.
      const host = mirrorHost({ globalEditor: globalEditorRef.current, activeTabId: activeIdRef.current, tabs: tabsList });
      if (host !== null) {
        const r = resolvedFor(host);
        // Skip the state write when the resolved curve is value-identical: resolvedFor allocates
        // fresh arrays, so a no-change broadcast would otherwise bust EqGraph's memo every time.
        if (r.gain !== gainRef.current || r.presetName !== activeRef.current || !bandsEqual(r.bands, bandsRef.current)) {
          showSound(r);
        }
      }
    },
    [resolvedFor, sentGain, showSound]
  );

  // Mirror the resolved sound into the editor directly. applyEverywhere only mirrors a captured tab
  // or the global editor, so without this the graph would keep showing a discarded curve.
  const mirrorResolved = useCallback(() => {
    const r = resolvedFor(activeHostRef.current);
    showSound(r);
  }, [resolvedFor, showSound]);

  const capturing = activeTabId != null && tabs.some((t) => t.id === activeTabId);
  // Editing needs a live capture on the active tab. In the standalone dev preview
  // (no extension APIs) the graph stays interactive so it can be demoed/screenshotted.
  const canEdit = !stateTransaction && ((hydrated && (capturing || globalEditor)) || !io.hasChrome());
  // What the UI should say about capture — see src/lib/capture-state.ts for the priority order.
  // In the standalone dev preview there are no extension APIs, so present the working screen.
  const captureState = io.hasChrome()
    ? captureUIState({ globalEditor, capturing, capturable, skipReason, lastError, autoTried: autoAttempted, inFlight })
    : 'active';

  // Mark a capture request as outstanding, and stop waiting after a few seconds so a dropped
  // background message degrades to a real state instead of spinning on "pending" forever.
  const flightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const beginFlight = useCallback(() => {
    setInFlight(true);
    if (flightTimer.current) clearTimeout(flightTimer.current);
    flightTimer.current = setTimeout(() => {
      flightTimer.current = null;
      setInFlight(false);
    }, 4000);
  }, []);
  const endFlight = useCallback(() => {
    if (flightTimer.current) {
      clearTimeout(flightTimer.current);
      flightTimer.current = null;
    }
    setInFlight(false);
  }, []);
  useEffect(() => () => void (flightTimer.current && clearTimeout(flightTimer.current)), []);

  const showNotice = useCallback((t: string, undo = false) => {
    setNoticeState({ text: t, undo });
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNoticeState({ text: '', undo: false }), 5000);
  }, []);
  // Lets the commit path report a failed write without taking showNotice as a dependency, which
  // would re-create commitTarget and every callback built on it.
  const showNoticeRef = useRef(showNotice);
  showNoticeRef.current = showNotice;
  // Same trick for the pending save, which is defined further down.
  const flushRef = useRef(() => {});

  const maybeAutoCapture = useCallback((list: TabState[]) => {
    if (!hydratedRef.current) return;
    if (autoTried.current) return;
    if (activeIdRef.current == null || !gotFirstStatus.current) return;
    autoTried.current = true;
    setAutoAttempted(true);
    if (list.some((t) => t.id === activeIdRef.current)) return; // already captured
    beginFlight();
    io.toBackground('toggleCapture', { on: true, auto: true }); // Ears-style: open popup = EQ the tab (skips tabs the user Stopped)
  }, [beginFlight]);

  /**
   * The active tab is now on another site.
   *
   * activeHost used to be learned once, at boot. But a page can navigate by itself under an open
   * popup, and capturing it again then left the popup editing — and saving to — the rule of the
   * site it had just left. The session bookkeeping describes that old site, so it goes too.
   */
  const adoptHost = useCallback((host: string) => {
    // An edit made on the old site is saved there, not carried across. The bypass ends first, so a
    // draft counts as an edit: leaving bypass is what saves one.
    setPreview(NO_PREVIEW);
    flushRef.current();
    ++visit.current;
    cancelDeferredEdits();
    interacting.current = false;
    dirty.current = false;
    baselineRef.current = NO_BASELINE;
    committedSinceBaseline.current = false;
    // A Reset profile can still be undone from here, but not with what the old site owed.
    const debt = { baseline: NO_BASELINE, committed: false };
    if (pendingReset.current) pendingReset.current.debt = debt;
    setUndoSlot((cur) => (cur.armed ? armUndo({ ...cur.snapshot, debt }) : cur));
    refreshResettable();
    activeHostRef.current = host;
    setActiveHost(host);
    setCapturable(true);
  }, [cancelDeferredEdits, refreshResettable, setPreview]);

  const handleStatus = useCallback(
    (msg: any) => {
      if (msg.build && msg.build !== io.BUILD) {
        setEngineStatus('stale');
        return;
      }
      if (msg.failed) {
        gotFirstStatus.current = true;
        tabsRef.current = [];
        setTabs([]);
        setLastError(String(msg.error || t('engine.error')));
        endFlight();
        setEngineStatus('error');
        return;
      }
      if (msg.initializing) {
        setEngineStatus('initializing');
        return;
      }
      gotFirstStatus.current = true;
      const list: TabState[] = (msg.tabs || []).map((t: any) => ({
        id: t.id,
        title: t.title || '',
        favIconUrl: t.favIconUrl || '',
        host: t.host || '',
        bands: toBands(t.eqFilters),
        gain: typeof t.gain === 'number' ? t.gain : 1,
        activePreset: t.activePreset || ''
      }));
      tabsRef.current = list;
      setTabs(list);
      // A live capture on the active tab settles the question: drop any reason we were showing.
      const current = list.find((t) => t.id === activeIdRef.current);
      if (current) {
        if (current.host !== activeHostRef.current) adoptHost(current.host);
        setSkipReason(null);
        setLastError(null);
        endFlight();
      }
      if (msg.sampleRate) setSampleRate(msg.sampleRate);
      if (msg.presets && Object.keys(msg.presets).length) setPresets(msg.presets);
      setEngineStatus('connected');

      // The worker resolves startup. After hydration the popup owns ongoing edits and refreshes;
      // an early status must never replace the worker's sound with uninitialized flat mirrors.
      applyEverywhere(list);
      maybeAutoCapture(list);
    },
    [maybeAutoCapture, applyEverywhere, adoptHost, endFlight]
  );

  // Boot: paint presets + domain preview, learn the active tab, wake the engine.
  useEffect(() => {
    let mounted = true;
    let storageVersion = 0;

    // Load presets + rules together, then re-resolve. Both are read async; a preset-mode rule
    // resolves to null (→ flat) if applyEverywhere runs before its preset finished loading, so set
    // the refs directly (not only via the re-render) and push one fresh resolve once both are in.
    // Boot: load presets + rules, then replay any edit the previous popup didn't finish saving,
    // and only then resolve. The journal is read exactly once, here — it is a recovery record, not
    // a second source of truth, and nothing plays from it directly.
    // A storage event can complete its refresh before an older boot read returns. Retry the
    // snapshot in that case, before recovery makes a decision based on obsolete canonical data.
    const readBoot = async () => {
      while (mounted) {
        const version = storageVersion;
        const snapshot = await Promise.all([io.readInitialState(), io.readRules(), io.readDefaultEqResult(), io.readJournal(), io.readAutoGainPreference()]);
        if (version === storageVersion) return snapshot;
      }
      return null;
    };
    readBoot().then(
      async (snapshot) => {
        if (!mounted || !snapshot) return;
        const [init, rs, globalResult, journal, levelMatch] = snapshot;
        if (io.hasChrome() && (!init.readable || !globalResult.ok || rs === null)) {
          pauseStateEditing();
          return;
        }
        const g = globalResult.ok ? globalResult.value : null;
        autoGainRef.current = levelMatch;
        setAutoGain(levelMatch);
        presetsRef.current = init.presets;
        setPresets(init.presets);
        // Same distinction as the refresh below: `null` is "could not read", not "there are
        // none". Leaving the mirror untouched is only half of it — at boot there is nothing to
        // preserve, so the other half lives in engine-io, which refuses to write the rules array
        // until a read has succeeded. Without that, a failed boot read plus one new rule deletes
        // every rule the popup never saw.
        const rules0 = rs === null ? rulesRef.current : setRulesMirror(rs);
        // Not in the dev preview, where there is no chrome.storage to fail: readRules answers null
        // there too, and a data-integrity warning on every open would simply be untrue.
        if (rs === null && io.hasChrome()) showNoticeRef.current(t('note.rulesUnreadBoot'));
        globalRef.current = g;

        // The whole recovery decision lives in planReplay so it is testable; this is just the
        // executor. Note the order: write canonically FIRST, clear the journal only on success.
        // rs, not rules0: planReplay has to be able to tell "no rules" from "could not read", or a
        // rule-targeted journal is discarded on the very failure it exists to survive.
        const plan = planReplay({ journal, canonicalUpdatedAt: g?.updatedAt ?? null, rules: rs === null ? null : rules0 });
        if (plan.action === 'apply-global') {
          // Keep the provenance the stored profile already had: EditJournal records the curve,
          // not which preset it came from, so replaying an edit must not blank the name — a
          // recovered "Based on Vocal" would come back reading "None".
          globalRef.current = { bands: io.presetToBands(plan.bands), gain: plan.gain, presetName: g?.presetName ?? '' };
          const res = await io.writeDefaultEq(globalRef.current.bands, plan.gain, globalRef.current.presetName);
          if (res.ok) await io.clearJournal();
          else {
            globalRef.current = g; // storage does not have it, and the journal still does
            owed.current = journal as EditJournal;
            showNoticeRef.current(t('note.soundSaveFailed'));
          }
        } else if (plan.action === 'apply-rule') {
          const res = await io.writeRulesResult(setRulesMirror(plan.rules));
          if (res.ok) await io.clearJournal();
          else {
            setRulesMirror(rules0);
            owed.current = journal as EditJournal;
            showNoticeRef.current(t('note.rulesSaveFailed'));
          }
        } else if (plan.action === 'discard') {
          await io.clearJournal(); // superseded, unusable, or aimed at something that is gone
        }

        if (mounted && !stateReadFailed.current) {
          hydratedRef.current = true;
          setHydrated(true);
          if (!interacting.current) {
            const r = resolvedFor(activeHostRef.current);
            setBands(r.bands);
            setGain(r.gain);
            setActivePreset(r.presetName);
          }
          applyEverywhere(tabsRef.current);
          maybeAutoCapture(tabsRef.current);
        }
      }
    );
    if (io.hasChrome()) {
      io.isFullWindowTab().then((full) => {
        if (!mounted) return;
        if (full) {
          // Full window = global-profile editor (own tab isn't capturable → edit the sound
          // that plays everywhere instead). Host '' resolves to the global profile (no rule).
          setGlobalEditor(true);
          globalEditorRef.current = true;
          setActiveTabId(null);
          activeIdRef.current = null;
          setActiveHost('');
          activeHostRef.current = '';
          setCapturable(false);
          applyEverywhere(tabsRef.current);
          return;
        }
        io.getActiveTab().then((t) => {
          if (!mounted) return;
          setActiveTabId(t.id);
          activeIdRef.current = t.id;
          setActiveHost(t.host || '');
          activeHostRef.current = t.host || '';
          setCapturable(t.capturable !== false);
          // Show what this site will play (its rule / the global profile) before capture.
          if (hydratedRef.current && t.host && !interacting.current) {
            const r = resolvedFor(t.host);
            setBands(r.bands);
            setGain(r.gain);
            setActivePreset(r.presetName);
          }
          maybeAutoCapture(tabsRef.current);
        });
      });
    } else {
      setEngineStatus('devPreview');
    }

    const onMsg = (m: any) => {
      if (m.type === 'workspaceStatus') handleStatus(m);
      else if (m.type === 'engineError') setEngineStatus('error');
      else if (m.type === 'captureSkipped') {
        if (m.tabId != null && m.tabId !== activeIdRef.current) return;
        // Only reasons the state machine understands; an unknown one must not be relabelled into
        // a known-looking value.
        if (m.reason === 'stopped' || m.reason === 'uncapturable') setSkipReason(m.reason);
        endFlight();
      } else if (m.type === 'captureInterrupted' && m.tabId === activeIdRef.current) {
        setSkipReason('stopped');
        endFlight();
        showNotice(t('note.captureNavigation'));
      } else if (m.type === 'captureError') {
        const e = String(m.error || '');
        endFlight();
        if (/active stream|already|in use/i.test(e)) {
          io.toOffscreen('getStatus', {}, (resp: any) => resp && resp.type === 'workspaceStatus' && handleStatus(resp));
        } else {
          setLastError(e);
          showNotice(t('note.couldNotEq', { err: e }));
        }
      }
    };
    let syncRefreshVersion = 0;
    let globalRefreshVersion = 0;
    let autoGainRefreshVersion = 0;
    const onChanged = (changes: any, area: string) => {
      const want = refreshFor(area, Object.keys(changes || {}));
      if (want.autoGain || want.presets || want.rules || want.global) ++storageVersion;
      if (want.autoGain) {
        const version = ++autoGainRefreshVersion;
        io.readAutoGainPreference().then((on) => {
          if (!mounted || version !== autoGainRefreshVersion) return;
          autoGainRef.current = on;
          setAutoGain(on);
          applyEverywhere(tabsRef.current);
        });
      }
      if (want.presets || want.rules) {
        const version = ++syncRefreshVersion;
        // Resolve both halves together: imported rules may reference presets in the same update.
        Promise.all([io.refreshPresetsResult(), io.readRules()]).then(([p, rs]) => {
          if (!mounted || version !== syncRefreshVersion) return;
          if (!p.ok || rs === null) {
            pauseStateEditing();
            return;
          }
          presetsRef.current = p.presets;
          setPresets(p.presets);
          setRulesMirror(rs);
          // The per-tab preview guard preserves the active draft and still updates other tabs.
          applyEverywhere(tabsRef.current);
        });
      }
      if (want.global) {
        const version = ++globalRefreshVersion;
        // The everywhere-sound changed under us — most likely the other window of this extension.
        // Re-read rather than trust the incoming value: this also fires for our OWN writes, and a
        // read is the one answer that is right in both cases.
        io.readDefaultEqResult().then((g) => {
          if (!mounted || version !== globalRefreshVersion) return;
          if (!g.ok) {
            pauseStateEditing();
            return;
          }
          globalRef.current = g.value;
          // applyEverywhere will not touch the editing buffer while there is unsaved work — see
          // mayMirrorBuffer — so this cannot pull a curve out from under a live drag.
          applyEverywhere(tabsRef.current);
        });
      }
    };
    if (io.hasChrome()) {
      chrome.runtime.onMessage.addListener(onMsg);
      chrome.storage?.onChanged?.addListener(onChanged);
      io.toBackground('ensureOffscreen', {}, () => {
        let attempts = 0;
        const poll = () => {
          if (gotFirstStatus.current) return;
          if (attempts++ > 20) {
            setEngineStatus('notResponding');
            return;
          }
          io.toOffscreen('getStatus', {}, (resp: any) => {
            if (resp && resp.type === 'workspaceStatus') handleStatus(resp);
          });
          setTimeout(poll, 300);
        };
        poll();
      });
    }

    return () => {
      mounted = false;
      if (io.hasChrome()) {
        chrome.runtime.onMessage.removeListener(onMsg);
        chrome.storage?.onChanged?.removeListener(onChanged);
      }
    };
  }, [handleStatus, maybeAutoCapture, showNotice, resolvedFor]);

  // (The spectrum FFT poll lives in EqGraph now, so it re-renders only that component — not the
  // whole popup — while the visualizer is on.)

  const toggleSpectrum = useCallback(() => {
    setSpectrum((s) => {
      const n = !s;
      try {
        localStorage.SHOW_VISUALIZER = n ? '1' : '';
      } catch {
        /* ignore */
      }
      return n;
    });
  }, []);

  const toggleRoles = useCallback(() => {
    setShowRoles((s) => {
      const n = !s;
      try {
        localStorage.SHOW_ROLES = n ? '1' : '';
      } catch {
        /* ignore */
      }
      return n;
    });
  }, []);

  // ---- Editing ----
  // Commit the current sound to WHERE it belongs: a ruled site edits that rule's curve, an
  // unruled site edits the global profile. reapplyAll then propagates to every captured tab.
  const commitTarget = useCallback(
    (bands: Band[], gain: number, presetName: string) => {
      if (!hydratedRef.current || stateTransactionRef.current) return;
      const version = ++editVersion.current;
      send.cancel();
      journalThrottle.cancel();
      const host = activeHostRef.current;
      const startedAt = visit.current;
      const last = refused.current;
      const before =
        last && last.installed.rules === rulesRef.current && last.installed.global === globalRef.current
          ? last.before
          : { rules: rulesRef.current, global: globalRef.current };
      const mr = host ? matchRule(host, rulesRef.current) : null;
      // Closing the popup can flush before the trailing journal callback. Save the actual
      // commit payload now so a rejected canonical write still has the latest recovery copy.
      const journal = makeJournal(
        mr ? { kind: 'rule', id: mr.id } : { kind: 'global' },
        io.bandsToPreset(bands), gain, Date.now(),
        mr ? (dirty.current ? journalTargetWas.current : ruleFingerprint(mr)) : null
      );
      void io.writeJournal(journal);
      // The edit is about to reach storage; anything after this point is a fresh change.
      dirty.current = false;
      committedSinceBaseline.current = true;
      refreshResettable();
      noteUndoEvent('commit');
      let write: Promise<{ ok: boolean }>;
      if (mr) {
        // Write the applied preset's name (or '' for a hand-tweak) so a ruled site's label reflects
        // the curve that actually plays, instead of a stale earlier preset name.
        // The editing buffer is untouched — `bands` stays exact, so the next drag starts from the
        // curve the user shaped, not from a rounded copy of it.
        const next = setRulesMirror(
          rulesRef.current.map((r) =>
            r.id === mr.id ? { ...r, mode: 'curve' as const, curve: io.bandsToPreset(bands), gain, preset: presetName } : r
          )
        ); // mirrored before the write so applyEverywhere resolves with the new rule immediately
        // A ruled site writes to storage.sync, which caps writes per minute AND per hour. Dropping
        // this result made a refused write invisible: the UI kept showing the new sound as saved.
        write = io.writeRulesResult(next);
      } else {
        globalRef.current = { bands, gain, presetName };
        write = io.writeDefaultEq(bands, gain, presetName);
      }
      const installed = { rules: rulesRef.current, global: globalRef.current };
      // This edit replaces an older one that is still owed to the same target.
      if (owed.current && (mr ? owed.current.target.kind === 'rule' && owed.current.target.id === mr.id : owed.current.target.kind === 'global')) {
        owed.current = null;
      }
      void write.then(({ ok }) => {
        const superseded = version !== editVersion.current;
        if (ok) {
          if (!superseded) void clearJournal(); // ONLY on success — a failed write must keep the record
          return;
        }
        const notice = t(mr ? 'note.rulesSaveFailed' : 'note.soundSaveFailed');
        if (startedAt !== visit.current && (superseded || host !== activeHostRef.current)) {
          owed.current = journal;
          if (!dirty.current) void io.writeJournal(journal);
          // Only what this write installed is taken back: a refresh since then read the truth, and a
          // later write that was accepted carried this edit with it.
          if (rulesRef.current === installed.rules && globalRef.current === installed.global) {
            setRulesMirror(before.rules);
            globalRef.current = before.global;
            applyEverywhere(tabsRef.current);
          }
          showNoticeRef.current(notice);
          return;
        }
        refused.current = { before, installed };
        if (dirty.current) journalTargetWas.current = journal.targetWas; // an edit begun meanwhile
        if (superseded) return;
        dirty.current = true; // still unsaved — a later flush or commit can try again
        showNoticeRef.current(notice);
      });
      applyEverywhere(tabsRef.current);
    },
    [applyEverywhere, clearJournal, noteUndoEvent, refreshResettable, setRulesMirror]
  );

  // Coalesce the VISUAL band update to one per frame — setBands isn't throttled like the engine
  // message, and each setBands re-runs EqGraph's ~5.8k biquad-eval memo. bandsRef is updated
  // synchronously every move so a commit uses the latest curve regardless of the pending frame.
  const onBandsLive = useCallback(
    (nb: Band[]) => {
      if (!hydratedRef.current || stateTransactionRef.current) return;
      ++editVersion.current;
      if (!interacting.current) {
        captureBaseline(); // first movement of this drag
        noteEditBase();
      }
      interacting.current = true;
      dirty.current = true; // unsaved from the first move, not only once the gesture settles
      refreshResettable();
      setPreview(previewAfterDrag(previewRef.current)); // a bypass outranks the drag and survives it
      bandsRef.current = nb;
      // Draft mode writes nothing, the journal included: an entry written under bypass would be
      // replayed by the next popup as an edit the user never confirmed.
      if (persistsNow(previewRef.current)) recordJournal();
      bandsPending.current = nb;
      if (!bandsFrame.current) {
        bandsFrame.current = requestAnimationFrame(() => {
          bandsFrame.current = 0;
          if (bandsPending.current) setBands(bandsPending.current);
        });
      }
      const id = activeIdRef.current;
      if (id == null) return;
      // The eleven filters stop at the tab boundary while bypassed; the master volume below does
      // not, because bypass is about the equalizer and not the user's volume.
      if (!sendsBandsToActiveTab(previewRef.current)) return;
      send(() => io.toOffscreen('applySettings', { tabId: id, eqFilters: nb, gain: sentGain(gainRef.current, nb), activePreset: activeRef.current }));
    },
    [send, captureBaseline, recordJournal]
  );
  // Coalesce the volume drag to one setGain per frame (same rationale as onBandsLive); keep gainRef
  // synchronous so a commit uses the latest value regardless of the pending frame.
  const onGainLive = useCallback(
    (g: number) => {
      if (!hydratedRef.current || stateTransactionRef.current) return;
      ++editVersion.current;
      if (!interacting.current) {
        captureBaseline();
        noteEditBase();
      }
      interacting.current = true;
      dirty.current = true;
      refreshResettable();
      setPreview(previewAfterDrag(previewRef.current));
      gainRef.current = g;
      if (persistsNow(previewRef.current)) recordJournal();
      gainPending.current = g;
      if (!gainFrame.current) {
        gainFrame.current = requestAnimationFrame(() => {
          gainFrame.current = 0;
          if (gainPending.current != null) setGain(gainPending.current);
        });
      }
      const id = activeIdRef.current;
      if (id == null) return;
      send(() => io.toOffscreen('modifyGain', { tabId: id, gain: sentGain(g, isBypassed(previewRef.current) ? io.flatBands() : bandsRef.current), activePreset: activeRef.current }));
    },
    [send, captureBaseline, recordJournal]
  );
  // Persist once, trailing-debounced. Keyboard nudges auto-repeat (~30/s) and each commit can be a
  // storage.sync write on a ruled site (120/min quota) — committing per keydown silently drops the
  // final save past quota. Drag-end also routes here, so this collapses a burst into one write.
  const commitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commitWindowOpenedAt = useRef(0);
  const onCommit = useCallback(() => {
    // A click on a dot, a tab through a field: a gesture ended, but nothing was edited. Saving here
    // turned a rule that follows a preset into a frozen copy of it, and spent the Reset undo.
    if (!dirty.current) return;
    // Bypass is a draft: the edit stays in the buffer, `dirty` stays true, and leaveBypass writes
    // it once when the user comes back to hearing the result.
    if (!persistsNow(previewRef.current)) return;
    // A plain trailing debounce never fires while an arrow key is held: auto-repeat resets it every
    // ~33ms. The ceiling turns "delay the write" into "delay it, but not forever".
    const decision = commitDecision({
      armed: commitTimer.current != null,
      windowOpenedAt: commitWindowOpenedAt.current,
      now: performance.now()
    });
    if (decision === 'schedule') commitWindowOpenedAt.current = performance.now();
    if (commitTimer.current) clearTimeout(commitTimer.current);
    if (decision === 'commit-now') {
      commitTimer.current = null;
      interacting.current = false;
      setPreview(previewAfterCommit(previewRef.current));
      commitTarget(bandsRef.current, gainRef.current, activeRef.current);
      return;
    }
    commitTimer.current = setTimeout(() => {
      commitTimer.current = null;
      if (!persistsNow(previewRef.current)) return;
      // Clear the mid-edit guard only here — one statement before the authoritative write — not
      // synchronously at the top of onCommit. Otherwise a workspaceStatus broadcast arriving in the
      // 200ms debounce window would pass applyEverywhere's guard, resolve the still-stale pre-commit
      // curve, and both revert the on-screen edit and get persisted over it. commitTarget's own
      // applyEverywhere still runs because the flag is already false at this point.
      interacting.current = false;
      // The commit makes the stored profile equal what is playing, so the override is over.
      // Cleared BEFORE commitTarget, whose applyEverywhere would otherwise skip the active tab.
      setPreview(previewAfterCommit(previewRef.current));
      commitTarget(bandsRef.current, gainRef.current, activeRef.current);
    }, COMMIT_DEBOUNCE_MS);
  }, [commitTarget]);
  // Write a pending edit NOW instead of waiting out the debounce. Idempotent: it is a no-op when
  // nothing is scheduled, so the lifecycle listener and the unmount cleanup can both call it.
  //
  // It commits the state that has already ACCUMULATED (bandsRef/gainRef) rather than recomputing
  // anything — those refs are updated synchronously on every pointer move, so they are the pending
  // state. Keeping a second copy of the curve just to label it "pending" would give two holders of
  // the same data and a way for them to drift.
  const flushPendingCommit = useCallback(() => {
    if (!dirty.current) return; // idempotent, and true mid-drag when no timer is armed yet
    if (!persistsNow(previewRef.current)) return; // a draft dies with the popup, by contract
    if (commitTimer.current) {
      clearTimeout(commitTimer.current);
      commitTimer.current = null;
    }
    interacting.current = false;
    setPreview(previewAfterCommit(previewRef.current));
    commitTarget(bandsRef.current, gainRef.current, activeRef.current);
  }, [commitTarget, setPreview]);

  flushRef.current = flushPendingCommit;

  // Cancel any queued frame on unmount so no callback fires on a dead tree. The commit timer is
  // deliberately NOT cancelled here — see the lifecycle effect below.
  useEffect(
    () => () => {
      if (bandsFrame.current) cancelAnimationFrame(bandsFrame.current);
      if (gainFrame.current) cancelAnimationFrame(gainFrame.current);
    },
    []
  );

  // A popup dies on any focus loss — closing it, pressing Ctrl+R on the page, clicking away — and
  // it can die INSIDE the 200ms commit debounce. Cancelling the pending write there (what this
  // used to do) loses the edit while the engine keeps playing it: the tab still sounds edited, so
  // the user believes it was saved, and the next popup open resolves from storage and silently
  // reverts it. Live audio and persistence are two paths; this guarantees the second one always
  // has an exit.
  useEffect(() => {
    const onHide = () => flushPendingCommit();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushPendingCommit();
    };
    window.addEventListener('pagehide', onHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', onHide);
      document.removeEventListener('visibilitychange', onVisibility);
      flushPendingCommit(); // last resort if the page went away without either event
    };
  }, [flushPendingCommit]);

  // The graph is unmounted whenever capture goes away — which can happen MID-DRAG, because the
  // browser revokes the stream on navigation (offscreen: track.onended -> disconnectTab). React
  // then detaches the SVG that holds the pointer capture, so eqUp never runs, onCommit is never
  // scheduled, and `interacting` stays true: applyEverywhere would return early for the rest of
  // the popup session and no rule, preset or resolved curve would ever reach the engine again.
  // Also drops any preview: an override must not outlive the tab it was overriding. The active
  // tab cannot change during a popup session (setActiveTabId only runs at boot), but it can leave
  // the captured set — the user presses Stop, or the browser revokes the stream.
  useEffect(() => {
    if (showsGraph(captureState)) return;
    // The bypass ends first, so its draft is saved here like it is when the user switches bypass off.
    setPreview(NO_PREVIEW);
    // Flush rather than onCommit(): arming a fresh 200ms fuse is the wrong move when the thing
    // that just happened is the tab disappearing underneath the drag.
    flushPendingCommit();
    interacting.current = false;
  }, [captureState, flushPendingCommit, setPreview]);

  const toggleCapture = useCallback(() => {
    const on = !capturing;
    // Asking for a capture invalidates whatever reason we were showing; a fresh one arrives if it
    // fails again. On Stop the background reports 'stopped', so nothing to clear there.
    if (on) {
      setSkipReason(null);
      setLastError(null);
      beginFlight();
    }
    io.toBackground('toggleCapture', { on });
  }, [capturing, beginFlight]);
  // Remember Stop for every tab: another tab can become the popup's next auto-capture target.
  const stopTab = useCallback((id: number) => {
    io.toBackground('stopCapture', { tabId: id });
  }, []);

  // --- bypass:on:start ------------------------------------------------------------------------
  // Turning bypass ON writes NOTHING. Not commitTarget, not writeDefaultEq, not writeRules, not
  // the journal; it must not touch bandsRef/setBands, so the graph keeps showing the real curve;
  // and it must not touch the master volume, because "bypass the EQ" means the equalizer and not
  // the user's volume. invariants.test.ts asserts the no-writer part on the source, because a
  // behavioural test would happily pass with a stray save in here.
  //
  // Turning it OFF is a different thing and deliberately outside these markers: bypass is a draft
  // mode, so leaving it is where the draft becomes a save.
  const enterBypass = useCallback(() => {
    send.cancel();
    if (commitTimer.current) {
      clearTimeout(commitTimer.current);
      commitTimer.current = null;
    }

    setPreview(previewForBypass(io.flatBands()));
    const id = activeIdRef.current;
    // No activePreset in the payload: the engine only overwrites the label when it is defined, so
    // the tab keeps showing which preset it is on while muted-flat.
    if (id != null) io.toOffscreen('applySettings', { tabId: id, eqFilters: io.flatBands(), gain: sentGain(gainRef.current, io.flatBands()) });
  }, [setPreview]);
  // --- bypass:on:end --------------------------------------------------------------------------

  /**
   * Leave bypass, and settle up.
   *
   * Everything shaped while bypassed was a draft — no commit ran, no journal entry was written —
   * so this is the one moment it can be saved. The order matters: write first, then re-resolve.
   * applyEverywhere reads storage through resolvedFor, and commitTarget updates rulesRef/globalRef
   * synchronously before its async write, so committing first is what makes the tab play the curve
   * the user just built rather than the one it had before they started.
   */
  const leaveBypass = useCallback(() => {
    const owed = commitOnUnbypass({ dirty: dirty.current });
    if (commitTimer.current) {
      clearTimeout(commitTimer.current);
      commitTimer.current = null;
    }
    interacting.current = false;
    setPreview(NO_PREVIEW);
    if (owed) {
      // Write ahead FIRST, and synchronously. Everything shaped under bypass was deliberately kept
      // out of the journal, so this draft has no recovery copy anywhere — and commitTarget's own
      // storage write is asynchronous while the popup can be destroyed the instant the user clicks
      // away. Without this line, "bypass, shape it, switch bypass off, close" races that write and
      // loses the whole draft. commitTarget clears the journal itself once the write lands.
      recordJournal(true);
      commitTarget(bandsRef.current, gainRef.current, activeRef.current);
    } else applyEverywhere(tabsRef.current); // commitTarget does its own applyEverywhere
  }, [applyEverywhere, commitTarget, recordJournal, setPreview]);

  const toggleAutoGain = useCallback(() => {
    const previous = autoGainRef.current;
    const next = !previous;
    autoGainRef.current = next;
    setAutoGain(next);
    applyEverywhere(tabsRef.current);
    void io.writeAutoGainPreference(next).then((result) => {
      if (!result.ok) {
        autoGainRef.current = previous;
        setAutoGain(previous);
        applyEverywhere(tabsRef.current);
        showNoticeRef.current(t('note.settingSaveFailed'));
      }
    });
  }, [applyEverywhere]);

  const toggleBypass = useCallback(() => {
    if (!hydratedRef.current || stateTransactionRef.current) return;
    if (isBypassed(previewRef.current)) leaveBypass();
    else enterBypass();
  }, [enterBypass, leaveBypass]);

  /**
   * The writes every restore path shares. Kept in one place so the three of them cannot drift
   * apart again — before this, each rolled its own and all three discarded the result.
   */
  const restoreWriters = useRef<RestoreWriters>({
    writeGlobal: (bands, gain, presetName) => io.writeDefaultEq(bands, gain, presetName),
    clearGlobal: () => io.clearDefaultEq(),
    writeRules: async (rules) => io.writeRulesResult(rules)
  }).current;

  /**
   * Put the sound back the way it was when this popup opened.
   *
   * Restores, never deletes — it can only return the user to a state they were already in, which
   * is why it is allowed to sit in the main row next to Save while `Reset profile` stays in More.
   * The decision, including whether storage needs touching at all, is planResetChanges; this
   * executes it. Bypass survives on purpose: cancelling an edit is not a reason to stop
   * auditioning.
   */
  const resetChanges = useCallback(() => {
    if (!hydratedRef.current || stateTransactionRef.current) return;
    const plan = planResetChanges({
      baseline: baselineRef.current,
      rules: rulesRef.current,
      committed: committedSinceBaseline.current
    });
    if (plan.action !== 'restore') return;
    const version = ++editVersion.current;
    cancelDeferredEdits();
    const host = activeHostRef.current;
    const before = {
      rules: rulesRef.current,
      global: globalRef.current,
      bands: bandsRef.current,
      gain: gainRef.current,
      presetName: activeRef.current,
      dirty: dirty.current
    };

    if (commitTimer.current) {
      clearTimeout(commitTimer.current);
      commitTimer.current = null;
    }
    interacting.current = false;
    dirty.current = false; // or closing the popup now would save the restored sound as an edit
    setPreview(previewAfterCommit(previewRef.current)); // a drag preview ends; a bypass does not
    let installed = { rules: before.rules, global: before.global };

    // The sound goes back at once — that is what the user pressed the button for. What waits for
    // the WRITE is everything that claims something happened: the notice, the journal, and the
    // undo slot from an older Reset profile.
    void applyRestore(plan, restoreWriters).then((outcome) => {
      const superseded = version !== editVersion.current;
      if (outcome === 'write-failed') {
        // Storage still holds the edit, and nothing would ever write the baseline there. Leaving it
        // playing would be a sound the next open silently takes back, so the edit returns, with its
        // journal, its undo and the Reset button. Only what this reset installed is taken back.
        if (rulesRef.current === installed.rules) setRulesMirror(before.rules);
        if (globalRef.current === installed.global) globalRef.current = before.global;
        applyEverywhere(tabsRef.current);
        showNoticeRef.current(t('note.soundSaveFailed'));
        if (superseded || host !== activeHostRef.current) return; // the screen shows something newer
        dirty.current = before.dirty;
        showSound(before);
        const id = activeIdRef.current;
        if (id != null && sendsBandsToActiveTab(previewRef.current)) {
          io.toOffscreen('applySettings', { tabId: id, eqFilters: before.bands, gain: sentGain(before.gain, before.bands), activePreset: before.presetName });
        }
        return;
      }
      if (superseded) return;
      committedSinceBaseline.current = false;
      refreshResettable();
      void clearJournal(); // the recovery copy described an edit the user just took back
      showNoticeRef.current(t('note.changesReset'));
      // Only a write that actually happened may spend the undo. Pressing Reset when the baseline
      // rule has since been deleted writes NOTHING, and treating that as a write destroyed the
      // only copy of that rule with a click that changed nothing.
      if (outcome === 'restored') noteUndoEvent('commit');
    });

    if (plan.global) globalRef.current = plan.global.to;
    if (plan.rules) setRulesMirror(plan.rules);
    installed = { rules: rulesRef.current, global: globalRef.current };

    bandsRef.current = plan.bands;
    setBands(plan.bands);
    gainRef.current = plan.gain;
    setGain(plan.gain);
    applyEverywhere(tabsRef.current);
    mirrorResolved();
  }, [applyEverywhere, clearJournal, mirrorResolved, noteUndoEvent, sentGain, setPreview, setRulesMirror, showSound]);

  // The destructive one: on a ruled site it DELETES the rule, elsewhere it flattens the profile
  // every tab without a rule plays. Snapshot first so the notice can offer an undo.
  const resetProfile = useCallback(() => {
    if (!hydratedRef.current || stateTransactionRef.current) return;
    const version = ++editVersion.current;
    cancelDeferredEdits();
    // No captureBaseline() here. It used to latch one so the clear below had something to discard,
    // which made it a no-op after any real edit and, in a session that had edited nothing,
    // MANUFACTURED a debt describing a profile this session never displaced. A reset is not an
    // edit; it has its own undo and owes no rollback. See the clear below for what does happen.
    if (commitTimer.current) {
      clearTimeout(commitTimer.current);
      commitTimer.current = null;
    }
    interacting.current = false;
    dirty.current = false;
    setPreview(NO_PREVIEW);

    // Snapshot BEFORE the plan touches anything, and take the session bookkeeping with it.
    //
    // `committed` is READ here and stored, never reconstructed later from whether a baseline
    // exists. Every writer latches a baseline before writing, so committed implies has — but the
    // implication runs one way only, and both counter-examples are ordinary: a drag latches on its
    // first move and commits 200ms after the last one, and an edit made under bypass latches and
    // never commits at all, because bypass is a draft mode. Deriving it would restore `true` in
    // both cases and make planResetChanges spend a storage.sync write to store what is already
    // stored — the write its own comment calls out as the one not to make.
    const snapshot = makeResetSnapshot(rulesRef.current, globalRef.current);
    const debt = { baseline: baselineRef.current, committed: committedSinceBaseline.current };
    const plan = planResetProfile(activeHostRef.current, rulesRef.current);
    const write =
      plan.action === 'delete-rule'
        ? io.writeRulesResult(setRulesMirror(plan.rules))
        : (() => {
            const flat = io.flatBands();
            globalRef.current = { bands: flat, gain: 1, presetName: '' };
            return io.writeDefaultEq(flat, 1, '');
          })();

    // One record, armed as one thing. The snapshot used to live in React state (set when the write
    // resolved) and the debt in a ref (written synchronously), and two clocks for one operation is
    // how they came to disagree. `produces` is fingerprinted AFTER the plan has been applied to
    // the mirrors, so it describes the world this reset just created — the only world its undo is
    // allowed to undo. See lib/undo-state.ts.
    const record: ResetUndoRecord = { snapshot, debt, produces: fingerprintWorld(rulesRef.current, globalRef.current) };
    pendingReset.current = record;
    // Like every other operation that replaces the whole array: an edit or a new rule accepted now
    // would store the array without the rule, even if this delete is then refused.
    stateTransactionRef.current = true;
    setStateTransaction(true);
    const installed = { rules: rulesRef.current, global: globalRef.current };

    // This operation has its own undo, so the session baseline retires with it: a reset is not a
    // displacement and must not be rolled back by the next "Save for this site". Synchronously,
    // so an edit started while the write is still in flight latches against the profile the reset
    // actually produced rather than inheriting one that is about to be thrown away.
    baselineRef.current = NO_BASELINE;
    committedSinceBaseline.current = false;
    refreshResettable();

    void write.then((res) => {
      stateTransactionRef.current = false;
      setStateTransaction(false);
      const outcome = planArm({ ok: res.ok, isCurrent: pendingReset.current === record });
      if (outcome === 'superseded') return; // a newer reset owns the slot; this one is not on screen
      if (outcome === 'refused') {
        pendingReset.current = null;
        // Storage still holds the old sound, so the mirrors must too — otherwise the tab plays the
        // reset, and the next rule saved writes the array without the rule nobody managed to delete.
        // Only what this reset installed is taken back; a refresh since then read the truth itself.
        if (rulesRef.current === installed.rules) setRulesMirror(record.snapshot.rules);
        if (globalRef.current === installed.global) globalRef.current = record.snapshot.global;
        // The reset never happened, so the displacement it cancelled is still owed — put the whole
        // debt back, both halves. Unless a new edit has since latched its own baseline against the
        // (still unchanged) profile, in which case it owns the slot now.
        if (!baselineRef.current.has) {
          baselineRef.current = record.debt.baseline;
          committedSinceBaseline.current = record.debt.committed;
          refreshResettable();
        }
        applyEverywhere(tabsRef.current);
        mirrorResolved();
        showNoticeRef.current(t(plan.action === 'delete-rule' ? 'note.rulesSaveFailed' : 'note.soundSaveFailed'));
        return; // nothing to undo, and nothing to celebrate
      }
      if (version !== editVersion.current) return; // an edit since then left no reset to undo
      pendingReset.current = null;
      setUndoSlot(armUndo(record));
      void clearJournal();
      showNoticeRef.current(t('note.profileReset'), true);
    });
    applyEverywhere(tabsRef.current);
    mirrorResolved();
  }, [applyEverywhere, cancelDeferredEdits, clearJournal, mirrorResolved, refreshResettable, setPreview, setRulesMirror]);

  /**
   * The restore itself: exactly what resetProfile overwrote. The snapshot is deep, so it survived
   * the reset replacing those very arrays.
   *
   * Split from the click handler so the in-flight guard cannot be bypassed by
   * an early return inside the body, and so the guard's release is a `finally` around one call.
   */
  const runUndo = useCallback(
    async (record: ResetUndoRecord) => {
      if (!hydratedRef.current) return;
      // Is the world still the one that reset produced? This — not any flag of ours — is the
      // guarantee that an undo returns the user to the state immediately before the reset and
      // never to an older state at the cost of a newer one. A flag records that WE think the world
      // moved; a fingerprint records what the world actually is, so it is also right about writers
      // we never hear from: the Full-window editor, another machine's sync, a rules import.
      //
      // Asked of STORAGE, not of the mirrors. The mirrors are refreshed a render late — a storage
      // change arrives, `onChanged` starts an async read, and only the render after that reassigns
      // rulesRef — so a click landing inside that window would fingerprint the pre-change world,
      // match, and restore over the other window's write.
      //
      // And "I don't know" is not "the world is empty". A reset performed on an install with no
      // rules produces exactly the fingerprint of [], so a reader that swallowed its failure would
      // reproduce it, the comparison would say "unchanged", and the undo would write an empty
      // rules array over a rule that had arrived since. readWorld reports the failure instead, so
      // this refuses rather than guesses — it does not lean on readRules for the answer.
      const startedAt = visit.current;
      const world = await io.readWorld();
      if (!world) {
        showNoticeRef.current(t('note.undoUnavailable'));
        return;
      }
      // quantizeRules on the way in because `produces` was fingerprinted from the mirror, which
      // setRulesMirror keeps on the storage grid. Comparing a raw read against a rounded mirror
      // would report a difference that is only a representation, and refuse every undo on an
      // install still holding rules written before quantization existed.
      if (planUndo({ record, world: fingerprintWorld(quantizeRules(world.rules), world.global) }) !== 'restore') {
        // The slot is NOT spent here. Nothing was written, and this snapshot is the only copy of a
        // rule Reset profile deleted — the journal was cleared when the reset succeeded, so there
        // is no other record of it anywhere. Discarding it on a path that stores nothing destroys
        // the rule with a click labelled Undo. Held instead: the state is conditional, not
        // terminal — if the other window puts its own change back, this works again.
        showNoticeRef.current(t('note.undoSuperseded'));
        return;
      }
      ++editVersion.current;
      cancelDeferredEdits();

      // A commit armed before this click would land after the restore and overwrite it.
      // resetProfile already cancels its own; the undo has to cancel one too.
      if (commitTimer.current) {
        clearTimeout(commitTimer.current);
        commitTimer.current = null;
      }
      interacting.current = false;
      dirty.current = false;

      // Nothing below happens before the write lands. applyUndoReset writes rules first and
      // reports 'write-failed' if the global write then fails, and the version this replaces ran
      // its mirror update synchronously regardless — so a partial failure left the user looking at
      // and hearing a full restore that storage did not have.
      // Only the halves that actually differ get written. See applyUndoReset for why attempting
      // the rules write unconditionally was not free.
      const rulesHere = fingerprintWorld(quantizeRules(world.rules), null).rules;
      const rulesThen = fingerprintWorld(record.snapshot.rules, null).rules;
      const outcome = await applyUndoReset(record.snapshot, restoreWriters, rulesHere === rulesThen);
      if (outcome !== 'restored') {
        showNoticeRef.current(t('note.soundSaveFailed'));
        return; // slot stays armed: this snapshot is still the only copy
      }
      setRulesMirror(record.snapshot.rules);
      globalRef.current = record.snapshot.global;
      // The bookkeeping travels with the sound. Both halves, verbatim from the record: the
      // baseline so "Save for this site" still owes what the session displaced, and `committed` so
      // "Reset changes" agrees with it instead of reading a different world.
      if (startedAt === visit.current) {
        baselineRef.current = record.debt.baseline;
        committedSinceBaseline.current = record.debt.committed;
      }
      refreshResettable();
      setUndoSlot(undoAfter(undoSlot, 'undo'));
      applyEverywhere(tabsRef.current);
      mirrorResolved();
    },
    [applyEverywhere, mirrorResolved, setRulesMirror, undoSlot]
  );

  // Put back exactly what resetProfile overwrote, if the world has not moved since.
  const undoReset = useCallback(async () => {
    if (!undoSlot.armed || !hydratedRef.current || stateTransactionRef.current) return;
    // `armed` alone does not stop a second click: the slot is not spent until the restore lands,
    // several awaits away. Two buttons carry this action — the toast and the More view — and both
    // can be on screen at once, so two runs would issue two chrome.storage.sync writes for one
    // user action, against a quota this codebase guards everywhere else. The later interleaving is
    // worse than wasteful: the second run fingerprints the world the first one just restored,
    // finds it changed, and reports "superseded" immediately after a successful undo.
    if (undoInFlight.current) return;
    undoInFlight.current = true;
    stateTransactionRef.current = true;
    setStateTransaction(true);
    try {
      await runUndo(undoSlot.snapshot);
    } finally {
      undoInFlight.current = false;
      stateTransactionRef.current = false;
      setStateTransaction(false);
    }
  }, [runUndo, undoSlot]);

  // Turn the sound you are hearing into a rule for this site.
  //
  // On a site with no rule, editing has ALREADY written the global profile — that is the committed
  // behaviour — so this is "save here, and put back what that displaced". The plan and the write
  // ordering both live in lib/save-for-site.ts, where they are tested; this is the executor.
  const saveRuleFromCurrent = useCallback(
    async (scope: 'exact' | 'anyTld' | 'anySub', target: 'update-matching' | 'always-create') => {
      if (!hydratedRef.current || stateTransactionRef.current) return;
      const host = activeHostRef.current; // the tab may be somewhere else by the time this is stored

      // First, and before anything else: a queued commit must not land after the rule is written,
      // match it, and rewrite it with a stale curve.
      if (commitTimer.current) {
        clearTimeout(commitTimer.current);
        commitTimer.current = null;
      }
      interacting.current = false;

      const matched = target === 'update-matching' && host ? matchRule(host, rulesRef.current) : null;
      const plan = planSaveForSite({
        host,
        rules: rulesRef.current,
        // The two entry points differ HERE and only here. "Save for this site" replaces the rule
        // that is actually shaping the tab; the Rules chips have always appended a new rule for the
        // scope you picked, and 6.1 is about the write sequence, not about changing that.
        matchedRule:
          target === 'update-matching' && host ? matchRule(host, rulesRef.current) : null,
        bands: io.bandsToPreset(bandsRef.current), // the editing buffer — bypass never touches it
        gain: gainRef.current,
        presetName: activeRef.current || '',
        scope,
        baselineGlobal: baselineRef.current.global,
        owesGlobalRestore: baselineRef.current.has && baselineRef.current.target?.kind === 'global'
      });

      if (plan.action === 'none') {
        showNoticeRef.current(t('note.noSite'));
        return;
      }
      ++editVersion.current;
      cancelDeferredEdits();
      if (dirty.current && persistsNow(previewRef.current)) recordJournal(true);
      stateTransactionRef.current = true;
      setStateTransaction(true);
      try {
        const writers: SaveWriters = {
          writeRules: (next) => io.writeRulesResult(next),
          writeGlobal: (bands, gain, presetName) => io.writeDefaultEq(bands, gain, presetName),
          clearGlobal: () => io.clearDefaultEq(),
          clearJournal
        };
        const outcome = await applySavePlan(plan, writers);

        if (outcome === 'rule-write-failed') {
          // Nothing changed. The edit is still on the global profile and the journal still describes
          // it, which is exactly where the user was a moment ago — say so rather than fail silently.
          showNoticeRef.current(t('note.rulesSaveFailed'));
          return;
        }

        noteUndoEvent('save-for-site');
        if (matched && owed.current?.target.kind === 'rule' && owed.current.target.id === matched.id) {
          owed.current = null; // the user has just decided what this rule sounds like
          void io.clearJournal();
        }
        setRulesMirror(plan.rules); // applySavePlan already stored it; keep the mirror in step
        if (plan.globalRollback && outcome === 'saved') globalRef.current = plan.globalRollback.to;
        setPreview(NO_PREVIEW);
        dirty.current = false;
        if (outcome === 'saved') {
          baselineRef.current = NO_BASELINE;
          committedSinceBaseline.current = false;
        }
        // A failed global rollback still owes a restore, with its journal and Reset changes intact.
        refreshResettable();
        applyEverywhere(tabsRef.current);
        mirrorResolved();

        showNoticeRef.current(
          outcome === 'saved-global-not-restored'
            ? t('note.savedForSitePartial', { host })
            : t(plan.created ? 'note.savedForSite' : 'note.ruleUpdated', { host })
        );
      } finally {
        stateTransactionRef.current = false;
        setStateTransaction(false);
      }
    },
    [applyEverywhere, mirrorResolved, setRulesMirror, sentGain]
  );

  const saveForThisSite = useCallback(
    (scope: 'exact' | 'anyTld' | 'anySub' = 'exact') => saveRuleFromCurrent(scope, 'update-matching'),
    [saveRuleFromCurrent]
  );

  // ---- Domain rules (pattern -> preset/curve, first match wins) ----
  const persistRules = useCallback(
    async (incoming: Rule[]) => {
      if (!hydratedRef.current || stateTransactionRef.current) return false;
      noteUndoEvent('rules-write');
      const previous = rulesRef.current;
      const next = setRulesMirror(incoming);
      applyEverywhere(tabsRef.current); // a rule change takes effect live on all captured tabs
      const ok = await io.writeRules(next);
      if (!ok) {
        // A rejected optimistic write must not leave an unsaved rule playing. A newer action
        // owns its mirror, so only roll back the array this particular write installed.
        if (rulesRef.current === next) {
          setRulesMirror(previous);
          applyEverywhere(tabsRef.current);
        }
        showNotice(t('note.rulesSaveFailed'));
      }
      return ok;
    },
    [showNotice, applyEverywhere, setRulesMirror]
  );

  const addRule = useCallback((rule: Rule) => persistRules([...rulesRef.current, rule]), [persistRules]);
  const updateRule = useCallback(
    (id: string, patch: Partial<Rule>) => persistRules(rulesRef.current.map((r) => (r.id === id ? { ...r, ...patch } : r))),
    [persistRules]
  );
  const deleteRule = useCallback((id: string) => persistRules(rulesRef.current.filter((r) => r.id !== id)), [persistRules]);

  // Quick-add a rule from the active tab: snapshots the current curve and picks a
  // pattern scope off the hostname (exact / any-tld / any-subdomain).
  // The Rules chips. They keep their own scope choice and their own "always append" behaviour —
  // but they no longer have their own idea of what saving means. Before 6.1 this path left the
  // edit on the GLOBAL profile as well as putting it in the rule, so picking a chip quietly
  // changed the sound of every other site: the same gesture, two different consequences.
  const quickAddRule = useCallback(
    (scope: 'exact' | 'anyTld' | 'anySub') => void saveRuleFromCurrent(scope, 'always-create'),
    [saveRuleFromCurrent]
  );

  const matchedRule = useMemo(() => (activeHost ? matchRule(activeHost, rules) : null), [activeHost, rules]);

  /**
   * Re-read the presets after changing them. The ref moves with the state: a rule imported in the
   * same breath resolves against it before React renders. A failed read keeps the list we have.
   */
  const reloadPresets = useCallback(async () => {
    const result = await io.refreshPresetsResult();
    if (!result.ok) return;
    presetsRef.current = result.presets;
    setPresets(result.presets);
  }, []);

  // ---- Share by code (offline base64; presets and/or rules) ----
  const copyCode = useCallback(
    async (code: string) => {
      try {
        if (!navigator.clipboard) throw new Error('clipboard unavailable');
        await navigator.clipboard.writeText(code);
        showNotice(t('note.codeCopied'));
      } catch {
        showNotice(t('note.copyFailed'));
      }
    },
    [showNotice]
  );
  const copyPresetsCode = useCallback(() => copyCode(io.encodeShare({ presets: presetsRef.current })), [copyCode]);
  const copyRulesCode = useCallback(() => copyCode(io.encodeShare(io.rulesSharePayload(rulesRef.current, presetsRef.current))), [copyCode]);
  const importShareCode = useCallback(
    async (code: string) => {
      const data = io.decodeShare(code);
      if (!data) {
        showNotice(t('note.codeInvalid'));
        return;
      }
      let pCount = 0;
      let rCount = 0;
      if (data.presets && typeof data.presets === 'object') {
        const res = await io.importPresetsText(JSON.stringify(data.presets));
        if (res.error) {
          showNotice(importError(res.error));
          return; // rules in this payload may depend on the presets that were not stored
        }
        pCount = res.count;
        await reloadPresets();
      }
      const valid = io.sanitizeImportedRules(data.rules);
      if (valid.length) {
        const saved = await persistRules([...rulesRef.current, ...valid]);
        if (!saved) {
          showNotice(`${pCount ? t('note.codeImported', { p: pCount, r: 0 }) + ' ' : ''}${t('note.rulesSaveFailed')}`);
          return;
        }
        rCount = valid.length;
      }
      if (!pCount && !rCount) {
        showNotice(t('note.codeInvalid'));
        return;
      }
      showNotice(t('note.codeImported', { p: pCount, r: rCount }));
    },
    [persistRules, reloadPresets, showNotice]
  );

  const applyPreset = useCallback(
    async (name: string) => {
      if (stateTransactionRef.current) return;
      if (!hydratedRef.current) {
        showNotice(t('note.stateReadFailed'));
        return;
      }
      const version = ++editVersion.current;
      let p = presetNamed(presetsRef.current, name);
      if (!p) {
        await reloadPresets();
        if (version !== editVersion.current) return;
        p = presetNamed(presetsRef.current, name) ?? presetNamed(BUILTIN_PRESETS, name); // built-ins aren't in sync storage
      }
      if (!p) {
        showNotice(t('note.notFound', { name }));
        return;
      }
      cancelDeferredEdits();
      if (commitTimer.current) {
        clearTimeout(commitTimer.current);
        commitTimer.current = null;
      }
      interacting.current = false;
      setPreview(previewAfterCommit(previewRef.current));
      const nb = io.presetToBands(p);
      captureBaseline(); // commits immediately, with no debounce to hide behind
      noteEditBase();
      setBands(nb);
      bandsRef.current = nb; // keep the save buffer in step; commitTarget below uses nb directly
      setActivePreset(name);
      // Apply live to the active tab for instant feedback, then commit it to the global
      // profile (or the site's rule) so it becomes the sound everywhere / for that site.
      // Under bypass this is a draft like any other edit: the curve lands in the buffer and the
      // graph, the tab keeps playing unshaped, and leaveBypass writes it. Without the dirty flag
      // the draft would have nothing to tell leaveBypass it exists.
      if (!persistsNow(previewRef.current)) {
        dirty.current = true;
        refreshResettable();
        return;
      }
      const id = activeIdRef.current;
      if (id != null) io.toOffscreen('applySettings', { tabId: id, eqFilters: nb, gain: sentGain(gainRef.current, nb), activePreset: name });
      commitTarget(nb, gainRef.current, name);
    },
    [showNotice, commitTarget, captureBaseline, noteEditBase, reloadPresets, sentGain]
  );

  /**
   * The stored sound IS this preset now, so say so where the sound is stored.
   *
   * Setting the header alone did not last: the next resolve read the old label back from storage.
   * Only the label changes. A rule that follows a preset by name already says which one, and
   * renaming it would point the site at another sound.
   */
  const nameStoredSound = useCallback(
    (name: string, curve: PresetBands) => {
      if (stateTransactionRef.current) return;
      const isThis = (stored: PresetBands) => presetBandsEqual(quantizeCurve(stored), quantizeCurve(curve));
      const before = { rules: rulesRef.current, global: globalRef.current };
      const rule = activeHostRef.current ? matchRule(activeHostRef.current, before.rules) : null;
      let write: Promise<{ ok: boolean }>;
      if (rule) {
        if (rule.mode !== 'curve' || !rule.curve || !isThis(rule.curve)) return;
        write = io.writeRulesResult(setRulesMirror(before.rules.map((r) => (r.id === rule.id ? { ...r, preset: name } : r))));
      } else {
        const stored = before.global ?? { bands: io.flatBands(), gain: 1 };
        if (!isThis(io.bandsToPreset(stored.bands))) return;
        globalRef.current = { ...stored, presetName: name };
        write = io.writeDefaultEq(stored.bands, stored.gain, name);
      }
      const named = { rules: rulesRef.current, global: globalRef.current };
      // A name is not a new sound, so an armed Reset undo survives it: that snapshot can be the only
      // copy of a deleted rule. It only has to recognize the world with the new name in it.
      const carryUndo = (from: typeof before, to: typeof before) =>
        setUndoSlot((cur) =>
          cur.armed && worldsEqual(cur.snapshot.produces, fingerprintWorld(from.rules, from.global))
            ? armUndo({ ...cur.snapshot, produces: fingerprintWorld(to.rules, to.global) })
            : cur
        );
      carryUndo(before, named);
      applyEverywhere(tabsRef.current);
      void write.then((res) => {
        if (res.ok) return;
        if (rulesRef.current === named.rules && globalRef.current === named.global) {
          setRulesMirror(before.rules);
          globalRef.current = before.global;
          applyEverywhere(tabsRef.current);
        }
        carryUndo(named, before);
        showNoticeRef.current(t(rule ? 'note.rulesSaveFailed' : 'note.soundSaveFailed'));
      });
    },
    [applyEverywhere, setRulesMirror]
  );

  const savePreset = useCallback(
    async (name: string) => {
      if (!hydratedRef.current || stateTransactionRef.current) return;
      if (!isPresetName(name)) {
        showNotice(t('note.presetNameRefused', { name }));
        return;
      }
      const saved = bandsRef.current;
      const startedAt = visit.current;
      try {
        await io.savePreset(name, saved); // just names the current curve (sync storage)
      } catch {
        showNotice(t('note.saveFailed'));
        return;
      }
      await reloadPresets();
      if (startedAt !== visit.current) {
        // Another site by now, with its own sound: the preset is saved, and that is all.
      } else if (dirty.current) {
        // Not stored yet — a bypass draft, or the save debounce. The commit takes the name along.
        activeRef.current = name;
        setActivePreset(name);
      } else nameStoredSound(name, io.bandsToPreset(saved));
      showNotice(t('note.saved', { name }));
    },
    [nameStoredSound, reloadPresets, showNotice]
  );

  const deletePreset = useCallback(
    async (name: string) => {
      try {
        await io.deletePreset(name);
      } catch {
        showNotice(t('note.deleteFailed'));
        return;
      }
      await reloadPresets(); // the sound keeps saying it is based on it — see lib/provenance.ts
      showNotice(t('note.deleted', { name }));
    },
    [reloadPresets, showNotice]
  );

  const importPresets = useCallback(
    async (text: string) => {
      const res = await io.importPresetsText(text);
      if (res.error) {
        showNotice(importError(res.error));
        return;
      }
      await reloadPresets();
      showNotice(t('note.imported', { n: res.count }));
    },
    [reloadPresets, showNotice]
  );

  const exportPresets = useCallback(() => {
    const blob = new Blob([JSON.stringify(presetsRef.current, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'umbra-presets.json';
    a.click();
    URL.revokeObjectURL(a.href);
  }, []);

  return {
    // active-tab curve
    bands,
    gain,
    activePreset,
    provenance,
    autoGain,
    toggleAutoGain,
    sampleRate,
    // per-tab + domain state
    tabs,
    streams: tabs, // alias: the Tabs view renders the captured-tab list
    activeTabId,
    activeHost,
    capturable,
    globalEditor,
    rules,
    matchedRule,
    presets,
    engineStatus,
    notice,
    capturing,
    canEdit,
    captureState,
    lastError,
    stateReadError,
    spectrum,
    showRoles,
    // actions
    toggleSpectrum,
    toggleRoles,
    onBandsLive,
    onGainLive,
    onCommit,
    toggleCapture,
    stopTab,
    bypassed,
    toggleBypass,
    saveForThisSite,
    resetChanges,
    resetProfile,
    undoReset,
    canUndoReset: canUndo(undoSlot),
    canResetChanges: resettable,
    addRule,
    updateRule,
    deleteRule,
    quickAddRule,
    copyPresetsCode,
    copyRulesCode,
    importShareCode,
    applyPreset,
    savePreset,
    deletePreset,
    importPresets,
    exportPresets,
    showNotice
  };
}
