import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEngine } from './useEngine';
import * as io from '@/lib/engine-io';
import { makeJournal } from '@/lib/journal';

const clone = <T,>(v: T): T => structuredClone(v);
const preset = (gain: number) => io.bandsToPreset(io.flatBands().map((b, i) => ({ ...b, gain: i === 2 ? gain : 0 })));
let local: Record<string, any>, sync: Record<string, any>, live: any[], full: boolean;
let messages: any[], copied: string, rejectRules: boolean, rejectClearGlobal: boolean;
let runtimeListeners: Set<(m: any) => void>, storageListeners: Set<(changes: any, area: string) => void>;
let storage: any;

const broadcast = () => runtimeListeners.forEach(fn => fn({ type: 'workspaceStatus', build: io.BUILD, tabs: clone(live), sampleRate: 44100 }));
const settle = async (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const setup = async () => {
  const hook = renderHook(() => useEngine());
  await settle();
  act(broadcast);
  await settle();
  return hook;
};

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  full = false; copied = ''; rejectRules = false; rejectClearGlobal = false; messages = [];
  local = { DEFAULT_EQ: { filters: io.flatBands().map(b => ({ f: b.frequency, g: b.gain, q: b.q })), gain: 1 } };
  sync = { RULES: [] };
  live = [{ id: 1, host: 'example.com', url: 'https://example.com/', title: 'Example', gain: 1, eqFilters: io.flatBands(), activePreset: '' }];
  runtimeListeners = new Set(); storageListeners = new Set();
  const area = (name: 'sync' | 'local') => ({
    get: async (key: string | null) => { const data = name === 'sync' ? sync : local; return clone(key == null ? data : { [key]: data[key] }); },
    set: async (patch: any) => {
      if (name === 'sync' && rejectRules && 'RULES' in patch) throw new Error('quota exceeded');
      const data = name === 'sync' ? sync : local;
      const changes: any = {};
      for (const [key, value] of Object.entries(patch)) {
        if (JSON.stringify(value) === JSON.stringify(data[key])) continue;
        changes[key] = { oldValue: data[key], newValue: value }; data[key] = clone(value);
      }
      if (Object.keys(changes).length) storageListeners.forEach(fn => fn(changes, name));
    },
    remove: async (key: string) => {
      if (name === 'local' && key === 'DEFAULT_EQ' && rejectClearGlobal) throw new Error('storage unavailable');
      const data = name === 'sync' ? sync : local;
      const oldValue = data[key]; delete data[key];
      if (oldValue !== undefined) storageListeners.forEach(fn => fn({ [key]: { oldValue } }, name));
    }
  });
  storage = { local: area('local'), sync: area('sync'), onChanged: { addListener: (f: any) => storageListeners.add(f), removeListener: (f: any) => storageListeners.delete(f) } };
  vi.stubGlobal('chrome', {
    storage,
    tabs: { getCurrent: (cb: any) => cb(full ? { id: 90 } : undefined) },
    runtime: {
      onMessage: { addListener: (f: any) => runtimeListeners.add(f), removeListener: (f: any) => runtimeListeners.delete(f) },
      sendMessage: (m: any, cb?: any) => {
        messages.push(clone(m));
        const tab = live.find(t => t.id === m.tabId);
        if (m.type === 'applySettings' && tab) Object.assign(tab, { eqFilters: clone(m.eqFilters), gain: m.gain, activePreset: m.activePreset ?? tab.activePreset });
        if (m.type === 'modifyGain' && tab) tab.gain = m.gain;
        const answer = m.type === 'getActiveTab' ? { id: 1, host: 'example.com', title: 'Example', capturable: true }
          : m.type === 'getStatus' ? { type: 'workspaceStatus', build: io.BUILD, tabs: clone(live), sampleRate: 44100 } : undefined;
        if (cb) cb(answer);
        return Promise.resolve(answer);
      }
    }
  });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied = value; } } });
});
afterEach(() => { cleanup(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('useEngine storage and lifecycle integration', () => {
  it('cancels queued live audio when entering bypass', async () => {
    const hook = await setup();
    act(() => hook.result.current.onBandsLive(io.presetToBands(preset(9))));
    act(() => hook.result.current.toggleBypass());
    await settle(50);
    expect(hook.result.current.bypassed).toBe(true);
    expect(live[0].eqFilters[2].gain).toBe(0);
  });

  it('keeps master gain uncompensated while the equalizer is bypassed', async () => {
    local.AUTO_GAIN = true;
    local.DEFAULT_EQ.filters[2].g = 6;
    const hook = await setup();
    act(() => hook.result.current.toggleBypass());
    act(() => hook.result.current.onGainLive(1.1)); await settle(50);
    expect(live[0].eqFilters[2].gain).toBe(0);
    expect(live[0].gain).toBeCloseTo(1.1);
  });

  it('pauses new edits while saving the current sound for a site', async () => {
    const hook = await setup();
    act(() => hook.result.current.onBandsLive(io.presetToBands(preset(6)))); await settle(160);
    const originalSet = storage.sync.set;
    let release!: () => void;
    vi.spyOn(storage.sync, 'set').mockImplementation((patch: any) => 'RULES' in patch
      ? new Promise<void>(resolve => { release = () => { void originalSet(patch).then(resolve); }; })
      : originalSet(patch));
    let saving!: Promise<void>;
    act(() => { saving = hook.result.current.saveForThisSite(); }); await settle();
    expect(hook.result.current.canEdit).toBe(false);
    act(() => hook.result.current.onBandsLive(io.presetToBands(preset(9))));
    await act(async () => { release(); await saving; }); await settle();
    expect(hook.result.current.bands[2].gain).toBe(6);
    expect(hook.result.current.canEdit).toBe(true);
  });

  it('does not recreate a canceled rule edit from a trailing journal write after Reset changes', async () => {
    sync.RULES = [{ id: 'r1', patterns: ['example.com'], mode: 'curve', curve: preset(6), gain: 1, enabled: true }];
    const hook = await setup();
    act(() => hook.result.current.onBandsLive(io.presetToBands(preset(9))));
    await settle(20);
    act(() => hook.result.current.resetChanges());
    await settle(200);
    expect(local.EDIT_JOURNAL).toBeUndefined();
    expect(live[0].eqFilters[2].gain).toBe(6);
    hook.unmount();
    const next = await setup();
    expect(next.result.current.bands[2].gain).toBe(6);
  });

  it('does not clear a newer recovery journal when an older commit finishes', async () => {
    const hook = await setup();
    const originalSet = storage.local.set;
    let release!: () => void;
    vi.spyOn(storage.local, 'set').mockImplementation(async (patch: any) => {
      await originalSet(patch);
      if ('DEFAULT_EQ' in patch) await new Promise<void>(resolve => { release = resolve; });
    });
    act(() => hook.result.current.onBandsLive(io.presetToBands(preset(6)))); await settle(160);
    act(() => hook.result.current.onCommit()); await settle(210);
    act(() => hook.result.current.onBandsLive(io.presetToBands(preset(9)))); await settle(160);
    expect(local.EDIT_JOURNAL.bands.gains[2]).toBe(9);
    await act(async () => release()); await settle();
    expect(local.EDIT_JOURNAL?.bands.gains[2]).toBe(9);
    // Finish the newer edit normally so teardown has no deliberately stalled write.
    vi.restoreAllMocks();
  });

  it('does not replay an older global journal when the canonical profile read fails', async () => {
    local.DEFAULT_EQ.filters[2].g = 12;
    local.DEFAULT_EQ.updatedAt = 2000;
    local.EDIT_JOURNAL = makeJournal({ kind: 'global' }, preset(3), 1, 1000, null);
    live[0].eqFilters = io.presetToBands(preset(12));
    const originalGet = storage.local.get;
    vi.spyOn(storage.local, 'get').mockImplementation(async key => {
      if (key === 'DEFAULT_EQ') throw new Error('storage unavailable');
      return originalGet(key);
    });
    const hook = await setup();
    expect(local.DEFAULT_EQ.filters[2].g).toBe(12);
    expect(local.EDIT_JOURNAL).toBeDefined();
    expect(live[0].eqFilters[2].gain).toBe(12);
    expect(hook.result.current.canEdit).toBe(false);
  });

  it('keeps existing rules intact when another boot dependency is unreadable', async () => {
    const originalRules = [{ id: 'saved', patterns: ['other.com'], mode: 'curve', curve: preset(6), enabled: true }];
    sync.RULES = clone(originalRules);
    const originalGet = storage.local.get;
    vi.spyOn(storage.local, 'get').mockImplementation(async key => {
      if (key === 'DEFAULT_EQ') throw new Error('read unavailable');
      return originalGet(key);
    });
    const hook = await setup();
    const added = { id: 'new', patterns: ['example.com'], mode: 'curve' as const, curve: preset(9), enabled: true };
    await act(async () => hook.result.current.addRule(added));
    await act(async () => hook.result.current.importShareCode(io.encodeShare({ rules: [added] })));
    expect(sync.RULES).toEqual(originalRules);
    expect(hook.result.current.notice.text).not.toContain('Imported');
  });

  it('keeps the latest drag in recovery when pagehide flush fails before the journal throttle fires', async () => {
    const hook = await setup();
    act(() => hook.result.current.onBandsLive(io.presetToBands(preset(6)))); await settle(160);
    act(() => hook.result.current.onBandsLive(io.presetToBands(preset(9))));
    const originalSet = storage.local.set;
    vi.spyOn(storage.local, 'set').mockImplementation(async (patch: any) => {
      if ('DEFAULT_EQ' in patch) throw new Error('write unavailable');
      return originalSet(patch);
    });
    act(() => window.dispatchEvent(new Event('pagehide'))); await settle();
    expect(local.EDIT_JOURNAL.bands.gains[2]).toBe(9);
  });

  it('preserves live audio and pauses editing when a preset dependency cannot be read at boot', async () => {
    sync.RULES = [{ id: 'r1', patterns: ['example.com'], mode: 'preset', preset: 'Mine', enabled: true }];
    sync['PRESETS.Mine'] = preset(6);
    live[0].eqFilters = io.presetToBands(preset(6));
    const originalGet = storage.sync.get;
    vi.spyOn(storage.sync, 'get').mockImplementation(async key => {
      if (key === null) throw new Error('read unavailable');
      return originalGet(key);
    });
    const hook = await setup();
    expect(live[0].eqFilters[2].gain).toBe(6);
    expect(hook.result.current.canEdit).toBe(false);
    expect(hook.result.current.stateReadError).toContain('Editing is paused');
  });

  it('does not let a slow boot snapshot overwrite a newer storage change', async () => {
    const originalGet = storage.local.get;
    let release!: () => void;
    let deferred = false;
    vi.spyOn(storage.local, 'get').mockImplementation(key => {
      if (key !== 'DEFAULT_EQ' || deferred) return originalGet(key);
      deferred = true;
      const snapshot = clone({ DEFAULT_EQ: local.DEFAULT_EQ });
      return new Promise(resolve => { release = () => resolve(snapshot); });
    });
    const hook = await setup();
    await act(async () => storage.local.set({ DEFAULT_EQ: { ...local.DEFAULT_EQ, gain: 2 } })); await settle();
    await act(async () => release()); await settle();
    expect(hook.result.current.gain).toBe(2);
    expect(live[0].gain).toBe(2);
  });

  it('preserves the previous sound when a global refresh fails', async () => {
    local.DEFAULT_EQ.filters[2].g = 6;
    const hook = await setup();
    const originalGet = storage.local.get;
    vi.spyOn(storage.local, 'get').mockImplementation(async key => {
      if (key === 'DEFAULT_EQ') throw new Error('read unavailable');
      return originalGet(key);
    });
    await act(async () => storage.local.set({ DEFAULT_EQ: { ...local.DEFAULT_EQ, gain: 2 } })); await settle(6000);
    expect(live[0].eqFilters[2].gain).toBe(6);
    expect(hook.result.current.canEdit).toBe(false);
    expect(hook.result.current.stateReadError).toContain('Editing is paused');
  });

  it('does not claim a preset was deleted when storage rejects the deletion', async () => {
    sync['PRESETS.Mine'] = preset(6);
    local.DEFAULT_EQ.preset = 'Mine';
    const hook = await setup();
    vi.spyOn(storage.sync, 'remove').mockRejectedValue(new Error('storage unavailable'));
    await act(async () => hook.result.current.deletePreset('Mine')); await settle();
    expect(hook.result.current.activePreset).toBe('Mine');
    expect(hook.result.current.notice.text).not.toContain('Deleted');
    expect(sync['PRESETS.Mine']).toBeDefined();
  });

  it('does not import preset-dependent rules after their preset write fails', async () => {
    const hook = await setup();
    const originalSet = storage.sync.set;
    vi.spyOn(storage.sync, 'set').mockImplementation(async (patch: any) => {
      if ('PRESETS.Imported' in patch) throw new Error('quota exceeded');
      return originalSet(patch);
    });
    const code = io.encodeShare({ presets: { Imported: preset(6) }, rules: [{ id: 'r', patterns: ['example.com'], mode: 'preset', preset: 'Imported', enabled: true }] });
    await act(async () => hook.result.current.importShareCode(code)); await settle();
    expect(sync.RULES).toEqual([]);
    expect(hook.result.current.notice.text).toContain('Import failed');
  });

  it('does not report or play imported rules when storage rejects their write', async () => {
    const hook = await setup();
    rejectRules = true;
    const code = io.encodeShare({ rules: [{ id: 'r', patterns: ['example.com'], mode: 'curve', curve: preset(6), enabled: true }] });
    await act(async () => hook.result.current.importShareCode(code)); await settle();
    expect(hook.result.current.rules).toEqual([]);
    expect(live[0].eqFilters[2].gain).toBe(0);
    expect(hook.result.current.notice.text).not.toContain('Imported');
    expect(sync.RULES).toEqual([]);
  });

  it('clears active captures and editing after a fatal engine failure', async () => {
    const hook = await setup();
    expect(hook.result.current.capturing).toBe(true);
    expect(hook.result.current.canEdit).toBe(true);
    act(() => runtimeListeners.forEach(fn => fn({ type: 'workspaceStatus', build: io.BUILD, failed: true, error: 'Worklet failed' })));
    await settle(7000);
    expect(hook.result.current.engineStatus).toBe('error');
    expect(hook.result.current.tabs).toEqual([]);
    expect(hook.result.current.capturing).toBe(false);
    expect(hook.result.current.canEdit).toBe(false);
    expect(hook.result.current.captureState).toBe('error');
    expect(hook.result.current.lastError).toBe('Worklet failed');
  });

  it('does not overwrite worker audio until storage hydration and journal replay both finish', async () => {
    live[0].eqFilters = io.presetToBands(preset(6));
    local.EDIT_JOURNAL = makeJournal({ kind: 'global' }, preset(9), 1, Date.now(), null);
    let releaseRead!: () => void, releaseWrite!: () => void;
    const originalGet = storage.local.get;
    const originalSet = storage.local.set;
    let heldRead = false;
    vi.spyOn(storage.local, 'get').mockImplementation((key) => {
      if (key !== 'DEFAULT_EQ' || heldRead) return originalGet(key);
      heldRead = true;
      return new Promise(resolve => { releaseRead = () => resolve(clone({ DEFAULT_EQ: local.DEFAULT_EQ })); });
    });
    vi.spyOn(storage.local, 'set').mockImplementation((patch: any) => 'DEFAULT_EQ' in patch
      ? new Promise(resolve => { releaseWrite = () => { void originalSet(patch).then(resolve); }; })
      : originalSet(patch));
    const hook = await setup();
    expect(hook.result.current.canEdit).toBe(false);
    expect(messages.some(m => m.type === 'applySettings')).toBe(false);
    expect(live[0].eqFilters[2].gain).toBe(6);
    await act(async () => releaseRead()); await settle();
    expect(releaseWrite).toBeTypeOf('function');
    act(broadcast); await settle();
    expect(messages.some(m => m.type === 'applySettings')).toBe(false);
    await act(async () => releaseWrite()); await settle();
    expect(hook.result.current.canEdit).toBe(true);
    expect(live[0].eqFilters[2].gain).toBe(9);
    expect(local.EDIT_JOURNAL).toBeUndefined();
  });

  it('migrates Auto Gain to worker-readable storage and follows updates from another window', async () => {
    localStorage.AUTO_GAIN = '1';
    local.DEFAULT_EQ.filters[2].g = 6;
    const hook = await setup();
    expect(local.AUTO_GAIN).toBe(true);
    expect(hook.result.current.autoGain).toBe(true);
    expect(live[0].gain).toBeCloseTo(10 ** (-6 / 11 / 20));
    act(() => hook.result.current.toggleAutoGain()); await settle();
    expect(local.AUTO_GAIN).toBe(false);
    expect(live[0].gain).toBe(1);
    await act(async () => storage.local.set({ AUTO_GAIN: true })); await settle();
    expect(hook.result.current.autoGain).toBe(true);
    expect(live[0].gain).toBeCloseTo(10 ** (-6 / 11 / 20));
    expect(local.DEFAULT_EQ.gain).toBe(1);
  });

  it('applies changed preset dependencies to the playing tab without a status broadcast', async () => {
    sync = { RULES: [{ id: 'r1', patterns: ['example.com'], mode: 'preset', preset: 'Mine', enabled: true }], 'PRESETS.Mine': preset(6) };
    const hook = await setup();
    expect(live[0].eqFilters[2].gain).toBe(6);
    await act(async () => storage.sync.set({ 'PRESETS.Mine': preset(12) }));
    await settle();
    expect(hook.result.current.presets.Mine.gains[2]).toBe(12);
    expect(live[0].eqFilters[2].gain).toBe(12);
  });

  it('ignores an older global refresh that resolves after a newer update', async () => {
    const hook = await setup();
    const originalGet = storage.local.get;
    let release!: () => void;
    let deferred = false;
    vi.spyOn(storage.local, 'get').mockImplementation((key) => {
      if (key !== 'DEFAULT_EQ' || deferred) return originalGet(key);
      deferred = true;
      const oldSnapshot = clone({ DEFAULT_EQ: local.DEFAULT_EQ });
      return new Promise(resolve => { release = () => resolve(oldSnapshot); });
    });
    await act(async () => storage.local.set({ DEFAULT_EQ: { ...local.DEFAULT_EQ, gain: 1.4 } }));
    await act(async () => storage.local.set({ DEFAULT_EQ: { ...local.DEFAULT_EQ, gain: 2.2 } })); await settle();
    expect(hook.result.current.gain).toBe(2.2);
    await act(async () => release()); await settle();
    expect(hook.result.current.gain).toBe(2.2);
    expect(live[0].gain).toBe(2.2);
  });

  it('sync refresh preserves a bypass draft while updating other captured tabs', async () => {
    sync = { RULES: [{ id: 'r1', patterns: ['example.com', 'other.com'], mode: 'preset', preset: 'Mine', enabled: true }], 'PRESETS.Mine': preset(6) };
    live.push({ ...clone(live[0]), id: 2, host: 'other.com' });
    const hook = await setup();
    act(() => hook.result.current.toggleBypass());
    act(() => { hook.result.current.onBandsLive(io.presetToBands(preset(9))); hook.result.current.onCommit(); });
    await settle(20);
    await act(async () => storage.sync.set({ 'PRESETS.Mine': preset(12) }));
    await settle();
    expect(hook.result.current.bypassed).toBe(true);
    expect(hook.result.current.bands[2].gain).toBe(9);
    expect(live[0].eqFilters[2].gain).toBe(0);
    expect(live[1].eqFilters[2].gain).toBe(12);
  });

  it('does not let a pre-bypass debounce save the later bypass draft', async () => {
    const hook = await setup();
    act(() => hook.result.current.onGainLive(1.4)); await settle(25);
    act(() => hook.result.current.onCommit()); await settle(30);
    act(() => hook.result.current.toggleBypass()); await settle(25);
    act(() => { hook.result.current.onBandsLive(io.presetToBands(preset(9))); hook.result.current.onCommit(); });
    await settle(230);
    expect(hook.result.current.bypassed).toBe(true);
    expect(local.DEFAULT_EQ.filters[2].g).toBe(0);
    expect(live[0].eqFilters[2].gain).toBe(0);
    act(() => hook.result.current.toggleBypass()); await settle();
    expect(local.DEFAULT_EQ.filters[2].g).toBe(9);
    expect(live[0].eqFilters[2].gain).toBe(9);
  });

  it('exports and imports rules with their referenced user presets', async () => {
    sync = { RULES: [{ id: 'r1', patterns: ['example.com'], mode: 'preset', preset: 'Mine', enabled: true }], 'PRESETS.Mine': preset(6), 'PRESETS.Unused': preset(4) };
    const first = await setup();
    await act(async () => first.result.current.copyRulesCode());
    const payload = io.decodeShare(copied)!;
    expect(Object.keys(payload.presets!)).toEqual(['Mine']);
    first.unmount(); sync = { RULES: [] };
    const second = await setup();
    await act(async () => second.result.current.importShareCode(copied)); await settle();
    expect(second.result.current.rules).toHaveLength(1);
    expect(live[0].eqFilters[2].gain).toBe(6);
  });

  it('flushes a pending edit on unmount instead of canceling the save', async () => {
    const hook = await setup();
    act(() => hook.result.current.onGainLive(1.8)); await settle(20);
    act(() => hook.result.current.onCommit());
    hook.unmount(); await settle();
    expect(local.DEFAULT_EQ.gain).toBeCloseTo(1.8);
    const next = await setup();
    expect(next.result.current.gain).toBeCloseTo(1.8);
  });

  it('routes stop of another tab through the worker with its explicit id', async () => {
    const hook = await setup();
    act(() => hook.result.current.stopTab(2));
    expect(messages).toContainEqual({ target: 'bg', type: 'stopCapture', tabId: 2 });
    act(() => runtimeListeners.forEach(fn => fn({ type: 'captureSkipped', reason: 'stopped', tabId: 2 })));
    expect(hook.result.current.captureState).toBe('active');
  });

  it('keeps dirty recovery data and reports a rejected rule commit', async () => {
    sync = { RULES: [{ id: 'r1', patterns: ['example.com'], mode: 'curve', curve: preset(6), gain: 1, enabled: true }] };
    const hook = await setup(); rejectRules = true;
    act(() => hook.result.current.onGainLive(2)); await settle(25);
    act(() => hook.result.current.onCommit()); await settle(250);
    expect(sync.RULES[0].gain).toBe(1);
    expect(hook.result.current.notice.text).toContain('save failed');
    expect(local.EDIT_JOURNAL).toBeDefined();
  });

  it('keeps the real global sound and recovery data when save-for-site cannot clear it', async () => {
    local = {};
    live.push({ ...clone(live[0]), id: 2, host: 'other.com' });
    const hook = await setup();
    act(() => hook.result.current.onGainLive(2)); await settle(25);
    act(() => hook.result.current.onCommit()); await settle(250);
    act(() => hook.result.current.onGainLive(2.2)); await settle(25);
    rejectClearGlobal = true;
    await act(async () => hook.result.current.saveForThisSite()); await settle();
    expect(sync.RULES).toHaveLength(1);
    expect(sync.RULES[0].gain).toBe(2.2);
    expect(local.DEFAULT_EQ.gain).toBe(2);
    expect(live[1].gain).toBe(2);
    expect(hook.result.current.notice.text).toContain('could not be put back');
    expect(local.EDIT_JOURNAL).toBeDefined();
    rejectClearGlobal = false;
    act(() => hook.result.current.resetChanges()); await settle();
    expect(local.DEFAULT_EQ).toBeUndefined();
    expect(live[1].gain).toBe(1);
    expect(sync.RULES).toHaveLength(1);
  });
});

describe('useEngine regressions found in the 2.5.1 review', () => {
  const bands = (gain: number) => io.presetToBands(preset(gain));
  const curveRule = (id: string, pattern: string) => ({ id, patterns: [pattern], mode: 'curve', curve: preset(6), gain: 1, enabled: true });
  /** Holds the next write to this area, and returns the function that refuses it. */
  const refuseLater = (area: any) => {
    let refuse!: () => void;
    vi.spyOn(area, 'set').mockImplementationOnce(() => new Promise<void>((_, reject) => { refuse = () => reject(new Error('quota exceeded')); }));
    return () => refuse();
  };
  const navigate = async (host: string) => {
    live = [{ ...live[0], host, url: `https://${host}/`, eqFilters: io.flatBands() }];
    act(broadcast); await settle();
  };
  const edit = async (hook: Awaited<ReturnType<typeof setup>>, gain: number) => {
    act(() => { hook.result.current.onBandsLive(bands(gain)); hook.result.current.onCommit(); }); await settle(700);
  };
  /** Closes the popup, lets storage accept writes again, and opens a new popup. */
  const reopen = async (hook: Awaited<ReturnType<typeof setup>>, tab = live[0]) => {
    hook.unmount(); await settle(50);
    rejectRules = false; live = [{ ...tab, eqFilters: io.flatBands() }];
    const next = await setup(); await settle(50);
    return next;
  };
  const presetRule = { id: 'r1', patterns: ['example.com'], mode: 'preset', preset: 'Mine', enabled: true };

  it('does not turn a preset rule into a frozen curve when a dot is only clicked', async () => {
    sync = { RULES: [presetRule], 'PRESETS.Mine': preset(6) };
    const hook = await setup();
    act(() => hook.result.current.onCommit()); await settle(700);
    expect(sync.RULES).toEqual([presetRule]);
    expect(local.EDIT_JOURNAL).toBeUndefined();
  });

  it('does not spend the Reset profile undo on a click that changes nothing', async () => {
    local.DEFAULT_EQ.filters[2].g = 6;
    const hook = await setup();
    act(() => hook.result.current.resetProfile()); await settle();
    expect(hook.result.current.canUndoReset).toBe(true);
    act(() => hook.result.current.onCommit()); await settle(700);
    expect(hook.result.current.canUndoReset).toBe(true);
    await act(async () => hook.result.current.undoReset()); await settle();
    expect(local.DEFAULT_EQ.filters[2].g).toBe(6);
  });

  it('keeps the name of a preset just saved from the current sound', async () => {
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(io.presetToBands(preset(6))); hook.result.current.onCommit(); }); await settle(700);
    await act(async () => hook.result.current.savePreset('Mine')); await settle();
    expect(hook.result.current.activePreset).toBe('Mine');
    expect(hook.result.current.provenance).toEqual({ kind: 'exact', name: 'Mine' });
    hook.unmount();
    const next = await setup();
    expect(next.result.current.activePreset).toBe('Mine');
  });

  it('keeps the name of a preset saved on a site with its own rule', async () => {
    sync = { RULES: [{ id: 'r1', patterns: ['example.com'], mode: 'curve', curve: preset(6), gain: 1.5, preset: '', enabled: true }] };
    const hook = await setup();
    await act(async () => hook.result.current.savePreset('Mine')); await settle();
    expect(hook.result.current.activePreset).toBe('Mine');
    expect(sync.RULES[0]).toMatchObject({ mode: 'curve', preset: 'Mine', gain: 1.5 });
  });

  it('leaves a preset rule following its own preset when the sound is saved under another name', async () => {
    sync = { RULES: [presetRule], 'PRESETS.Mine': preset(6) };
    const hook = await setup();
    await act(async () => hook.result.current.savePreset('Copy')); await settle();
    expect(sync.RULES).toEqual([presetRule]);
    expect(hook.result.current.activePreset).toBe('Mine');
  });

  it('keeps presets and their rules when the read after a save fails', async () => {
    sync = { RULES: [presetRule], 'PRESETS.Mine': preset(6) };
    const hook = await setup();
    const originalGet = storage.sync.get;
    vi.spyOn(storage.sync, 'get').mockImplementation(async key => {
      if (key === null) throw new Error('read unavailable');
      return originalGet(key);
    });
    await act(async () => hook.result.current.savePreset('Copy')); await settle();
    expect(Object.keys(hook.result.current.presets)).toContain('Mine');
    expect(live[0].eqFilters[2].gain).toBe(6);
  });

  it('puts the rule back when Reset profile is refused by storage', async () => {
    const rule = { id: 'r1', patterns: ['example.com'], mode: 'curve', curve: preset(6), gain: 1, enabled: true };
    sync = { RULES: [rule] };
    const hook = await setup(); rejectRules = true;
    act(() => hook.result.current.resetProfile()); await settle();
    expect(hook.result.current.notice.text).toContain('save failed');
    expect(hook.result.current.rules.map(r => r.id)).toEqual(['r1']);
    expect(hook.result.current.bands[2].gain).toBe(6);
    expect(live[0].eqFilters[2].gain).toBe(6);
  });

  it('puts the everywhere-sound back when Reset profile is refused by storage', async () => {
    local.DEFAULT_EQ.filters[2].g = 6;
    const hook = await setup();
    vi.spyOn(storage.local, 'set').mockRejectedValue(new Error('storage unavailable'));
    act(() => hook.result.current.resetProfile()); await settle();
    expect(hook.result.current.bands[2].gain).toBe(6);
    expect(live[0].eqFilters[2].gain).toBe(6);
  });

  it('follows the active tab to a new site when it is captured again', async () => {
    sync = { RULES: [{ id: 'r1', patterns: ['example.com'], mode: 'curve', curve: preset(6), gain: 1, enabled: true }] };
    const hook = await setup();
    expect(hook.result.current.bands[2].gain).toBe(6);
    const [tab] = live;
    live = []; act(broadcast); await settle();
    live = [{ ...tab, host: 'other.org', url: 'https://other.org/', eqFilters: io.flatBands() }];
    act(broadcast); await settle();
    expect(hook.result.current.activeHost).toBe('other.org');
    expect(hook.result.current.bands[2].gain).toBe(0);
    act(() => { hook.result.current.onBandsLive(io.presetToBands(preset(9))); hook.result.current.onCommit(); }); await settle(700);
    expect(sync.RULES[0].curve.gains[2]).toBe(6);
    expect(local.DEFAULT_EQ.filters[2].g).toBe(9);
  });

  it('saves an edit still waiting for its debounce to the site it was made on', async () => {
    sync = { RULES: [{ id: 'r1', patterns: ['example.com'], mode: 'curve', curve: preset(6), gain: 1, enabled: true }] };
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(io.presetToBands(preset(9))); hook.result.current.onCommit(); }); await settle(50);
    live = [{ ...live[0], host: 'other.org', url: 'https://other.org/', eqFilters: io.flatBands() }];
    act(broadcast); await settle(700);
    expect(hook.result.current.activeHost).toBe('other.org');
    expect(sync.RULES[0].curve.gains[2]).toBe(9);
    expect(local.DEFAULT_EQ.filters[2].g).toBe(0);
    expect(hook.result.current.bands[2].gain).toBe(0);
  });

  it('keeps rules another window saved while a refused reset was in flight', async () => {
    const rule = { id: 'r1', patterns: ['example.com'], mode: 'curve', curve: preset(6), gain: 1, enabled: true };
    const other = { ...rule, id: 'r2', patterns: ['other.org'] };
    sync = { RULES: [rule] };
    const hook = await setup();
    const originalSet = storage.sync.set;
    let refuse!: () => void;
    const spy = vi.spyOn(storage.sync, 'set').mockImplementation(() => new Promise<void>((_, reject) => { refuse = () => reject(new Error('quota exceeded')); }));
    act(() => hook.result.current.resetProfile()); await settle();
    spy.mockRestore();
    await act(async () => originalSet({ RULES: [rule, other] })); await settle();
    await act(async () => refuse()); await settle();
    expect(hook.result.current.rules.map(r => r.id)).toEqual(['r1', 'r2']);
  });

  it('does not put a preset name on a different sound stored while the preset was saving', async () => {
    const hook = await setup();
    const originalSet = storage.sync.set;
    let release!: () => void;
    vi.spyOn(storage.sync, 'set').mockImplementation((patch: any) => new Promise<void>(resolve => { release = () => { void originalSet(patch).then(resolve); }; }));
    let saving!: Promise<void>;
    act(() => { saving = hook.result.current.savePreset('Mine'); }); await settle();
    const louder = clone(local.DEFAULT_EQ); louder.filters[2].g = 9;
    await act(async () => storage.local.set({ DEFAULT_EQ: louder })); await settle();
    await act(async () => { release(); await saving; }); await settle();
    expect(local.DEFAULT_EQ.filters[2].g).toBe(9);
    expect(local.DEFAULT_EQ.preset ?? '').toBe('');
  });

  it('saves a bypass draft when Stop ends the bypass, volume included', async () => {
    // The volume is audible under bypass, so dropping the draft would take back a sound the user heard.
    const hook = await setup();
    act(() => hook.result.current.toggleBypass());
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(50);
    act(() => { hook.result.current.onGainLive(2); hook.result.current.onCommit(); }); await settle(50);
    expect(local.DEFAULT_EQ.gain).toBe(1);
    live = []; act(broadcast); await settle(50);
    expect(hook.result.current.bypassed).toBe(false);
    expect(local.DEFAULT_EQ.filters[2].g).toBe(9);
    expect(local.DEFAULT_EQ.gain).toBe(2);
  });

  it('saves a bypass draft to the site it was shaped on when the tab moves', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    act(() => hook.result.current.toggleBypass());
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(50);
    await navigate('other.org');
    expect(hook.result.current.bypassed).toBe(false);
    expect(sync.RULES[0].curve.gains[2]).toBe(9);
    expect(local.DEFAULT_EQ.filters[2].g).toBe(0);
  });

  it('starts a fresh Reset baseline on the new site', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    expect(hook.result.current.canResetChanges).toBe(true);
    await navigate('other.org');
    expect(hook.result.current.canResetChanges).toBe(false);
  });

  it('does not write an unsaved sound of the old site over the rule of the new one', async () => {
    const followsPreset = { id: 'b', patterns: ['other.org'], mode: 'preset', preset: 'Mine', enabled: true };
    sync = { RULES: [curveRule('a', 'example.com'), followsPreset], 'PRESETS.Mine': preset(3) };
    const hook = await setup(); rejectRules = true;
    act(() => hook.result.current.onBandsLive(bands(9)));
    await navigate('other.org'); await settle(50);
    expect(hook.result.current.notice.text).toContain('save failed');
    rejectRules = false;
    hook.unmount(); await settle(50);
    expect(sync.RULES[1]).toEqual(followsPreset);
    expect(local.EDIT_JOURNAL).toMatchObject({ target: { kind: 'rule', id: 'a' }, bands: { gains: expect.arrayContaining([9]) } });
  });

  it.each([false, true])('recovers a refused edit of the old site at the next open (new site edited: %s)', async (edited) => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup(); rejectRules = true;
    const [home] = live;
    act(() => hook.result.current.onBandsLive(bands(9)));
    await navigate('other.org'); await settle(50);
    if (edited) { act(() => { hook.result.current.onBandsLive(bands(-4)); hook.result.current.onCommit(); }); await settle(700); }
    hook.unmount(); await settle(50);
    expect(sync.RULES[0].curve.gains[2]).toBe(6);
    expect(local.DEFAULT_EQ.filters[2].g).toBe(edited ? -4 : 0);
    rejectRules = false; live = [{ ...home, eqFilters: io.flatBands() }];
    const next = await setup(); await settle(50);
    expect(next.result.current.bands[2].gain).toBe(9);
    expect(sync.RULES[0].curve.gains[2]).toBe(9);
  });

  it('recovers an edit of the old site that is refused only after the new site was saved', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    const [home] = live;
    let refuse!: () => void;
    vi.spyOn(storage.sync, 'set').mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(new Error('quota exceeded')); }));
    act(() => hook.result.current.onBandsLive(bands(9)));
    await navigate('other.org');
    act(() => { hook.result.current.onBandsLive(bands(-4)); hook.result.current.onCommit(); }); await settle(700);
    expect(local.EDIT_JOURNAL).toBeUndefined();
    rejectRules = true;
    await act(async () => refuse()); await settle(50);
    expect(local.EDIT_JOURNAL.target).toEqual({ kind: 'rule', id: 'a' });
    hook.unmount(); await settle(50);
    rejectRules = false; live = [{ ...home, eqFilters: io.flatBands() }];
    await setup(); await settle(50);
    expect(sync.RULES[0].curve.gains[2]).toBe(9);
  });

  it('keeps a rule added in another window when a refused edit of the old site is recovered', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup(); rejectRules = true;
    const [home] = live;
    act(() => hook.result.current.onBandsLive(bands(9)));
    await navigate('other.org'); await settle(50);
    rejectRules = false;
    await act(async () => storage.sync.set({ RULES: [...sync.RULES, curveRule('x', 'third.net')] })); await settle(100);
    act(() => { hook.result.current.onBandsLive(bands(-4)); hook.result.current.onCommit(); }); await settle(700);
    expect(sync.RULES.map((r: any) => r.id)).toEqual(['a', 'x']);
    hook.unmount(); await settle(50);
    live = [{ ...home, eqFilters: io.flatBands() }];
    await setup(); await settle(50);
    expect(sync.RULES.map((r: any) => [r.id, r.curve.gains[2]])).toEqual([['a', 9], ['x', 6]]);
  });

  it('leaves the new site alone when Reset changes of the old one is refused late', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    let refuse!: () => void;
    vi.spyOn(storage.sync, 'set').mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(new Error('quota exceeded')); }));
    act(() => hook.result.current.resetChanges()); await settle();
    await navigate('other.org');
    await act(async () => refuse()); await settle(50);
    expect(hook.result.current.bands[2].gain).toBe(0);
    expect(live[0].eqFilters[2].gain).toBe(0);
    expect(hook.result.current.rules[0].curve!.gains[2]).toBe(9);
    expect(hook.result.current.notice.text).toContain('save failed');
  });

  it('does not offer Reset changes for the old site after undoing its Reset profile on a new one', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    act(() => hook.result.current.resetProfile()); await settle();
    await navigate('other.org');
    await act(async () => hook.result.current.undoReset()); await settle();
    expect(sync.RULES[0].curve.gains[2]).toBe(9);
    expect(hook.result.current.canResetChanges).toBe(false);
  });

  it('does not offer Reset changes for the old site when its Reset profile is refused late', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    let refuse!: () => void;
    vi.spyOn(storage.sync, 'set').mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(new Error('quota exceeded')); }));
    act(() => hook.result.current.resetProfile()); await settle();
    await navigate('other.org');
    await act(async () => refuse()); await settle();
    expect(hook.result.current.rules.map(r => r.id)).toEqual(['a']);
    expect(hook.result.current.canResetChanges).toBe(false);
  });

  it('recovers a drag that was still going when its first save was refused', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    const originalSet = storage.sync.set;
    rejectRules = true;
    vi.spyOn(storage.sync, 'set').mockImplementation((patch: any) => 'RULES' in patch && rejectRules
      ? new Promise<void>((_, reject) => { setTimeout(() => reject(new Error('quota exceeded')), 20); })
      : originalSet(patch));
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); });
    for (let i = 0; i < 30; i++) { act(() => hook.result.current.onBandsLive(bands(9 + i / 10))); await settle(10); }
    act(() => hook.result.current.onCommit()); await settle(700);
    const next = await reopen(hook);
    expect(next.result.current.bands[2].gain).toBeCloseTo(11.9);
  });

  it('undoes a Reset profile on the new site after an edit of the old one was refused twice', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    local.DEFAULT_EQ.filters[2].g = 2;
    const hook = await setup(); rejectRules = true;
    await edit(hook, 9); // refused here, and again when the tab leaves
    await navigate('other.org'); await settle(50);
    expect(hook.result.current.rules[0].curve!.gains[2]).toBe(6);
    act(() => hook.result.current.resetProfile()); await settle();
    await act(async () => hook.result.current.undoReset()); await settle();
    expect(local.DEFAULT_EQ.filters[2].g).toBe(2);
  });

  it('keeps a rule from another window that arrived between two refusals', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup(); rejectRules = true;
    await edit(hook, 9);
    rejectRules = false;
    await act(async () => storage.sync.set({ RULES: [...sync.RULES, curveRule('x', 'third.net')] })); await settle(50);
    rejectRules = true;
    await navigate('other.org'); await settle(50);
    rejectRules = false;
    await act(async () => hook.result.current.addRule(curveRule('y', 'y.net') as any)); await settle(50);
    expect(sync.RULES.map((r: any) => r.id)).toEqual(['a', 'x', 'y']);
  });

  it('recovers the latest edit when the tab left and came back between two refused ones', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup(); rejectRules = true;
    await edit(hook, 9);
    await navigate('other.org'); await settle(50);
    await navigate('example.com'); await settle(50);
    await edit(hook, 12);
    const next = await reopen(hook);
    expect(next.result.current.bands[2].gain).toBe(12);
  });

  it('does not bring a refused edit back over a later Save for this site', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup(); rejectRules = true;
    act(() => hook.result.current.onBandsLive(bands(9)));
    await navigate('other.org'); await settle(50);
    await navigate('example.com'); await settle(50);
    rejectRules = false;
    expect(hook.result.current.bands[2].gain).toBe(6);
    await act(async () => { await hook.result.current.saveForThisSite(); }); await settle(50);
    const next = await reopen(hook);
    expect(next.result.current.bands[2].gain).toBe(6);
  });

  it.each([true, false])('recovers a preset applied under bypass when its save is refused (then dragged: %s)', async (dragged) => {
    sync = { RULES: [curveRule('a', 'example.com')], 'PRESETS.Mine': preset(4) };
    const hook = await setup();
    act(() => hook.result.current.toggleBypass());
    await act(async () => hook.result.current.applyPreset('Mine')); await settle();
    if (dragged) await edit(hook, 9);
    rejectRules = true;
    act(() => hook.result.current.toggleBypass()); await settle(50);
    const next = await reopen(hook);
    expect(next.result.current.bands[2].gain).toBe(dragged ? 9 : 4);
  });

  it('keeps recovering when the recovery itself is refused and the sound is edited again', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const first = await setup(); rejectRules = true;
    await edit(first, 9);
    first.unmount(); await settle(50);
    live = [{ ...live[0], eqFilters: io.flatBands() }];
    const second = await setup(); await settle(50); // storage still refuses
    await edit(second, 12);
    const third = await reopen(second);
    expect(third.result.current.bands[2].gain).toBe(12);
  });

  it('keeps a refused recovery while another site is edited', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const [home] = live;
    const first = await setup(); rejectRules = true;
    act(() => first.result.current.onBandsLive(bands(9)));
    await navigate('other.org'); await settle(50);
    first.unmount(); await settle(50);
    const second = await setup(); await settle(50); act(broadcast); await settle(50);
    await edit(second, 3);
    const third = await reopen(second, home);
    expect(third.result.current.bands[2].gain).toBe(9);
    expect(local.DEFAULT_EQ.filters[2].g).toBe(3);
  });

  it('keeps a refused recovery of the everywhere sound while a site with a rule is edited', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    live[0].host = 'other.org';
    const [home] = live;
    const first = await setup();
    const refuseGlobal = () => vi.spyOn(storage.local, 'set').mockImplementation(async (patch: any) => {
      if ('DEFAULT_EQ' in patch) throw new Error('quota exceeded');
      Object.assign(local, clone(patch));
    });
    const spy = refuseGlobal();
    await edit(first, 9);
    first.unmount(); await settle(50);
    live = [{ ...home, eqFilters: io.flatBands() }];
    const second = await setup(); await settle(50);
    expect(second.result.current.bands[2].gain).toBe(0); // what is stored, not what was refused
    await navigate('example.com'); await settle(50);
    await edit(second, 3);
    second.unmount(); await settle(50);
    spy.mockRestore();
    const third = await reopen(second, home);
    expect(sync.RULES[0].curve.gains[2]).toBe(3);
    expect(third.result.current.bands[2].gain).toBe(9);
  });

  it.each([true, false])('accepts edits again after the tab moved during a Reset profile (refused: %s)', async (refused) => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    const originalSet = storage.sync.set; let finish!: () => void;
    vi.spyOn(storage.sync, 'set').mockImplementationOnce((patch: any) => new Promise<void>((resolve, reject) => {
      finish = () => { if (refused) reject(new Error('quota exceeded')); else void originalSet(patch).then(resolve); };
    }));
    act(() => hook.result.current.resetProfile()); await settle();
    await navigate('other.org');
    expect(hook.result.current.canEdit).toBe(false);
    await act(async () => finish()); await settle();
    expect(hook.result.current.canEdit).toBe(true);
    await edit(hook, 5);
    expect(local.DEFAULT_EQ.filters[2].g).toBe(5);
  });

  it('does not take back a rule from another window when an edit of the old site is refused late', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    const refuse = refuseLater(storage.sync);
    act(() => hook.result.current.onBandsLive(bands(9)));
    await navigate('other.org');
    await act(async () => storage.sync.set({ RULES: [...sync.RULES, curveRule('x', 'third.net')] })); await settle();
    await act(async () => refuse()); await settle();
    await act(async () => hook.result.current.addRule(curveRule('y', 'y.net') as any)); await settle();
    expect(sync.RULES.map((r: any) => r.id)).toEqual(['a', 'x', 'y']);
  });

  it('recovers the latest edit when saves are refused again and again', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup(); rejectRules = true;
    for (const gain of [9, 12]) { act(() => { hook.result.current.onBandsLive(bands(gain)); hook.result.current.onCommit(); }); await settle(700); }
    hook.unmount(); await settle(50);
    rejectRules = false;
    const next = await setup(); await settle(50);
    expect(next.result.current.bands[2].gain).toBe(12);
  });

  it('recovers an edit made after coming back to a site whose last edit was refused', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup(); rejectRules = true;
    act(() => hook.result.current.onBandsLive(bands(9)));
    await navigate('other.org'); await settle(50);
    await navigate('example.com'); await settle(50);
    act(() => { hook.result.current.onBandsLive(bands(12)); hook.result.current.onCommit(); }); await settle(700);
    hook.unmount(); await settle(50);
    rejectRules = false; live = [{ ...live[0], eqFilters: io.flatBands() }];
    const next = await setup(); await settle(50);
    expect(next.result.current.bands[2].gain).toBe(12);
  });

  it('does not bring back a refused edit once that rule was edited and reset', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup(); rejectRules = true;
    act(() => hook.result.current.onBandsLive(bands(9)));
    await navigate('other.org'); await settle(50);
    await navigate('example.com'); await settle(50);
    rejectRules = false;
    act(() => { hook.result.current.onBandsLive(bands(12)); hook.result.current.onCommit(); }); await settle(700);
    act(() => hook.result.current.resetChanges()); await settle(50);
    expect(sync.RULES[0].curve.gains[2]).toBe(6);
    expect(local.EDIT_JOURNAL).toBeUndefined();
  });

  it('keeps an edit refused only after the tab went to another site, was edited there, and came back', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    const refuse = refuseLater(storage.sync);
    act(() => hook.result.current.onBandsLive(bands(9)));
    await navigate('other.org');
    act(() => { hook.result.current.onBandsLive(bands(-4)); hook.result.current.onCommit(); }); await settle(700);
    await navigate('example.com');
    await act(async () => refuse()); await settle(50);
    expect(hook.result.current.notice.text).toContain('save failed');
    expect(local.EDIT_JOURNAL).toMatchObject({ target: { kind: 'rule', id: 'a' } });
  });

  it('stores nothing on close while editing is paused after a failed read', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup(); rejectRules = true;
    act(() => hook.result.current.onBandsLive(bands(9)));
    await navigate('other.org'); await settle(50);
    rejectRules = false;
    const originalGet = storage.sync.get;
    const spy = vi.spyOn(storage.sync, 'get').mockImplementation(async (key: any) => { if (key === null) throw new Error('read unavailable'); return originalGet(key); });
    await act(async () => storage.sync.set({ RULES: [...sync.RULES, curveRule('x', 'third.net')] })); await settle(50);
    hook.unmount(); await settle(50);
    spy.mockRestore();
    expect(sync.RULES.map((r: any) => r.id)).toEqual(['a', 'x']);
  });

  it('stores the rule of the new site when the popup closes during the save, with an older edit refused', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup(); rejectRules = true;
    act(() => hook.result.current.onBandsLive(bands(9)));
    await navigate('other.org'); await settle(50);
    rejectRules = false;
    let saving!: Promise<void>;
    act(() => { saving = hook.result.current.saveForThisSite(); });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await act(async () => { await saving; }); await settle(50);
    expect(sync.RULES).toHaveLength(2);
  });

  it('undoes a Reset profile on the new site while an edit of the old one is still unsaved', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    local.DEFAULT_EQ.filters[2].g = 2;
    const hook = await setup(); rejectRules = true;
    act(() => hook.result.current.onBandsLive(bands(9)));
    await navigate('other.org'); await settle(50);
    act(() => hook.result.current.resetProfile()); await settle();
    rejectRules = false;
    await act(async () => hook.result.current.undoReset()); await settle();
    expect(local.DEFAULT_EQ.filters[2].g).toBe(2);
  });

  it.each(['example.com', 'unruled.net'])('keeps a rule from another window when Reset changes is refused (%s)', async (host) => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    local.DEFAULT_EQ.filters[2].g = 3;
    const hook = await setup();
    await navigate(host);
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    const refuse = refuseLater(host === 'example.com' ? storage.sync : storage.local);
    act(() => hook.result.current.resetChanges()); await settle();
    await act(async () => storage.sync.set({ RULES: [...sync.RULES, curveRule('x', 'third.net')] })); await settle();
    await act(async () => refuse()); await settle();
    await act(async () => hook.result.current.addRule(curveRule('y', 'y.net') as any)); await settle();
    expect(sync.RULES.map((r: any) => r.id)).toEqual(['a', 'x', 'y']);
  });

  it('reports a refused Reset changes even when the tab moved and a new edit began', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    const refuse = refuseLater(storage.sync);
    act(() => hook.result.current.resetChanges()); await settle();
    await navigate('other.org');
    act(() => hook.result.current.onBandsLive(bands(3)));
    await act(async () => refuse()); await settle(50);
    expect(hook.result.current.notice.text).toContain('save failed');
    expect(hook.result.current.rules[0].curve!.gains[2]).toBe(9);
    expect(hook.result.current.bands[2].gain).toBe(3);
  });

  it('leaves the rule following its preset when the popup closes during Reset changes', async () => {
    sync = { RULES: [{ id: 'a', patterns: ['example.com'], mode: 'preset', preset: 'Mine', enabled: true }], 'PRESETS.Mine': preset(6) };
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    act(() => hook.result.current.onBandsLive(bands(12))); await settle(20);
    act(() => { hook.result.current.resetChanges(); window.dispatchEvent(new Event('pagehide')); }); await settle(50);
    expect(sync.RULES[0]).toMatchObject({ mode: 'preset', preset: 'Mine' });
  });

  it('never loses a rule when Reset profile is refused while another rule is being added', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    const refuse = refuseLater(storage.sync);
    act(() => hook.result.current.resetProfile()); await settle();
    await act(async () => hook.result.current.addRule(curveRule('y', 'y.net') as any)); await settle();
    await act(async () => refuse()); await settle();
    expect(sync.RULES.map((r: any) => r.id)).toContain('a');
  });

  it('does not put an edit into the everywhere sound because Reset profile was refused', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    const refuse = refuseLater(storage.sync);
    act(() => hook.result.current.resetProfile()); await settle();
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    await act(async () => refuse()); await settle();
    expect(local.DEFAULT_EQ.filters[2].g).toBe(0);
  });

  it('does not offer the old site\'s Reset changes when its Undo finishes on a new site', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    act(() => hook.result.current.resetProfile()); await settle();
    const originalSet = storage.sync.set; let release!: () => void;
    vi.spyOn(storage.sync, 'set').mockImplementationOnce((patch: any) => new Promise<void>(resolve => { release = () => { void originalSet(patch).then(resolve); }; }));
    let undoing!: Promise<void>;
    act(() => { undoing = hook.result.current.undoReset(); }); await settle();
    await navigate('other.org');
    await act(async () => { release(); await undoing; }); await settle();
    expect(hook.result.current.canResetChanges).toBe(false);
  });

  it('does not put a preset name on the sound of a site the tab moved to while it was saved', async () => {
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    const originalSet = storage.sync.set; let release!: () => void;
    vi.spyOn(storage.sync, 'set').mockImplementationOnce((patch: any) => new Promise<void>(resolve => { release = () => { void originalSet(patch).then(resolve); }; }));
    let saving!: Promise<void>;
    act(() => { saving = hook.result.current.savePreset('Mine'); }); await settle();
    await navigate('other.org');
    act(() => hook.result.current.onBandsLive(bands(-7)));
    await act(async () => { release(); await saving; }); await settle();
    expect(hook.result.current.activePreset).toBe('');
  });

  it('can still undo a Reset profile when a preset name is refused after an unrelated refresh', async () => {
    sync = { RULES: [curveRule('a', 'example.com'), curveRule('b', 'other.org')] };
    const hook = await setup();
    act(() => hook.result.current.resetProfile()); await settle();
    await navigate('other.org');
    let refuse!: () => void; const originalSet = storage.sync.set;
    const spy = vi.spyOn(storage.sync, 'set').mockImplementation((patch: any) => 'RULES' in patch ? new Promise<void>((_, reject) => { refuse = () => reject(new Error('quota exceeded')); }) : originalSet(patch));
    await act(async () => hook.result.current.savePreset('Mine')); await settle();
    spy.mockRestore();
    await act(async () => storage.sync.set({ 'PRESETS.Else': preset(1) })); await settle();
    await act(async () => refuse()); await settle();
    await act(async () => hook.result.current.undoReset()); await settle();
    expect(sync.RULES.map((r: any) => r.id)).toEqual(['a', 'b']);
  });

  it('names the site the rule was saved for, not the one the tab moved to meanwhile', async () => {
    const hook = await setup();
    act(() => hook.result.current.onBandsLive(bands(9)));
    const originalSet = storage.sync.set;
    let release!: () => void;
    vi.spyOn(storage.sync, 'set').mockImplementation((patch: any) => new Promise<void>(resolve => { release = () => { void originalSet(patch).then(resolve); }; }));
    let saving!: Promise<void>;
    act(() => { saving = hook.result.current.saveForThisSite(); }); await settle();
    await navigate('other.org');
    await act(async () => { release(); await saving; }); await settle();
    expect(sync.RULES[0].patterns).toEqual(['example.com']);
    expect(hook.result.current.notice.text).toContain('example.com');
  });

  it('goes back to the stored edit when Reset changes is refused by storage', async () => {
    local.DEFAULT_EQ.filters[2].g = 3;
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    const spy = vi.spyOn(storage.local, 'set').mockRejectedValue(new Error('storage unavailable'));
    act(() => hook.result.current.resetChanges()); await settle(50);
    expect(local.DEFAULT_EQ.filters[2].g).toBe(9);
    expect(hook.result.current.bands[2].gain).toBe(9);
    expect(live[0].eqFilters[2].gain).toBe(9);
    expect(hook.result.current.canResetChanges).toBe(true);
    spy.mockRestore();
    act(() => hook.result.current.resetChanges()); await settle(50);
    expect(local.DEFAULT_EQ.filters[2].g).toBe(3);
    expect(hook.result.current.bands[2].gain).toBe(3);
  });

  it('still saves an edit that was in progress when Reset changes was refused', async () => {
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    act(() => hook.result.current.onBandsLive(bands(12)));
    const spy = vi.spyOn(storage.local, 'set').mockRejectedValue(new Error('storage unavailable'));
    act(() => hook.result.current.resetChanges()); await settle(50);
    expect(hook.result.current.bands[2].gain).toBe(12);
    expect(live[0].eqFilters[2].gain).toBe(12);
    spy.mockRestore();
    hook.unmount(); await settle(50);
    expect(local.DEFAULT_EQ.filters[2].g).toBe(12);
  });

  it('takes no edit while Reset profile is being stored, and puts the rule back when it is refused', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    const refuse = refuseLater(storage.sync);
    act(() => hook.result.current.resetProfile()); await settle();
    expect(hook.result.current.canEdit).toBe(false);
    act(() => hook.result.current.onBandsLive(bands(9)));
    await act(async () => refuse()); await settle(50);
    expect(hook.result.current.notice.text).toContain('save failed');
    expect(hook.result.current.canEdit).toBe(true);
    expect(hook.result.current.bands[2].gain).toBe(6);
    expect(live[0].eqFilters[2].gain).toBe(6);
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    expect(sync.RULES[0].curve.gains[2]).toBe(9);
    expect(local.DEFAULT_EQ.filters[2].g).toBe(0);
    act(() => hook.result.current.resetChanges()); await settle(50);
    expect(sync.RULES[0].curve.gains[2]).toBe(6);
  });

  it('keeps the Reset profile undo when the sound is only saved as a preset', async () => {
    // That undo holds the only copy of the deleted rule, and a preset name changes no sound.
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    act(() => hook.result.current.resetProfile()); await settle();
    await act(async () => hook.result.current.savePreset('Everywhere')); await settle();
    expect(hook.result.current.canUndoReset).toBe(true);
    await act(async () => hook.result.current.undoReset()); await settle();
    expect(sync.RULES.map((r: any) => r.id)).toEqual(['a']);
  });

  it.each([false, true])('keeps that undo when the preset name goes to a rule (storage refuses it: %s)', async (refused) => {
    sync = { RULES: [curveRule('a', 'example.com'), curveRule('b', 'other.org')] };
    const hook = await setup();
    act(() => hook.result.current.resetProfile()); await settle();
    await navigate('other.org');
    rejectRules = refused;
    await act(async () => hook.result.current.savePreset('Mine')); await settle();
    rejectRules = false;
    expect(sync.RULES.map((r: any) => r.preset ?? '')).toEqual([refused ? '' : 'Mine']);
    expect(hook.result.current.activePreset).toBe(refused ? '' : 'Mine');
    await act(async () => hook.result.current.undoReset()); await settle();
    expect(sync.RULES.map((r: any) => r.id)).toEqual(['a', 'b']);
  });

  it('takes the preset name back when it could not be stored with the sound', async () => {
    const hook = await setup();
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(700);
    vi.spyOn(storage.local, 'set').mockRejectedValue(new Error('storage unavailable'));
    await act(async () => hook.result.current.savePreset('Mine')); await settle(50);
    expect(hook.result.current.activePreset).toBe('');
    expect(hook.result.current.notice.text).toContain('save failed');
  });

  it('gives a bypass draft the name it was saved under once the bypass ends', async () => {
    const hook = await setup();
    act(() => hook.result.current.toggleBypass());
    act(() => { hook.result.current.onBandsLive(bands(9)); hook.result.current.onCommit(); }); await settle(50);
    await act(async () => hook.result.current.savePreset('Mine')); await settle();
    expect(local.DEFAULT_EQ.preset ?? '').toBe('');
    act(() => hook.result.current.toggleBypass()); await settle(50);
    expect(local.DEFAULT_EQ).toMatchObject({ preset: 'Mine' });
    expect(hook.result.current.activePreset).toBe('Mine');
  });

  it('keeps saying which preset the sound is based on after that preset is deleted', async () => {
    local.DEFAULT_EQ = { ...local.DEFAULT_EQ, filters: bands(6).map(b => ({ f: b.frequency, g: b.gain, q: b.q })), preset: 'Mine' };
    sync['PRESETS.Mine'] = preset(6);
    const hook = await setup();
    await act(async () => hook.result.current.deletePreset('Mine')); await settle();
    expect(hook.result.current.activePreset).toBe('Mine');
    expect(local.DEFAULT_EQ.preset).toBe('Mine');
  });

  it('switches Auto Gain back when the setting is refused by storage', async () => {
    local.DEFAULT_EQ.filters[2].g = 6;
    const hook = await setup();
    vi.spyOn(storage.local, 'set').mockRejectedValue(new Error('storage unavailable'));
    act(() => hook.result.current.toggleAutoGain()); await settle();
    expect(hook.result.current.autoGain).toBe(false);
    expect(live[0].gain).toBe(1);
  });

  it('keeps the Reset profile undo when saving for the site is refused', async () => {
    sync = { RULES: [curveRule('a', 'example.com')] };
    const hook = await setup();
    act(() => hook.result.current.resetProfile()); await settle();
    rejectRules = true;
    await act(async () => hook.result.current.saveForThisSite()); await settle();
    expect(hook.result.current.canUndoReset).toBe(true);
  });

  it('refuses a preset name that could never be read back', async () => {
    const hook = await setup();
    await act(async () => hook.result.current.savePreset('constructor')); await settle();
    expect(sync['PRESETS.constructor']).toBeUndefined();
    expect(hook.result.current.notice.text).not.toContain('Saved');
  });

  it('does not mistake an object method for a saved preset', async () => {
    const hook = await setup();
    await act(async () => hook.result.current.applyPreset('toString')); await settle(700);
    expect(hook.result.current.activePreset).toBe('');
    expect(hook.result.current.notice.text).toContain('toString');
    expect(local.DEFAULT_EQ.preset ?? '').toBe('');
  });
});
