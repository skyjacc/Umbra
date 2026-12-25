// Stands in for src/popup/useEngine.ts while the film is rendered. Everything the popup draws is
// still the popup's own code; only the state comes from the script instead of a captured tab.
import { useSyncExternalStore } from 'react';
import { flatBands } from '@/lib/sound-profile';
import { hostMatch } from './host';
import { t } from '../../src/popup/i18n';
import type { Band } from '@/lib/audio';
import type { PresetBands } from '@/lib/presets';
import type { Rule } from '@/lib/rules';

export interface Shot {
  bands: Band[];
  bypassed: boolean;
  preset: string;
  host: string;
  hasRule: boolean;
  notice: string;
  edited: boolean;
  rules?: Rule[]; // the whole list, when a scene shows more than the matching one
  presets?: Record<string, PresetBands>;
}

const no = () => {};
let shot: Shot = { bands: flatBands(), bypassed: false, preset: '', host: 'mix.example', hasRule: false, notice: '', edited: false };
let snap = build();
const subs = new Set<() => void>();
export function setShot(next: Shot) {
  shot = next;
  snap = build();
  subs.forEach((f) => f());
}

function build() {
  const rule = hostMatch(shot);
  return {
    bands: shot.bands,
    gain: 1,
    activePreset: shot.preset,
    provenance: shot.preset ? { kind: 'exact' as const, name: shot.preset } : { kind: 'none' as const },
    autoGain: false,
    toggleAutoGain: no,
    sampleRate: 48000,
    tabs: [] as any[],
    streams: [] as any[],
    activeTabId: 1,
    activeHost: shot.host,
    capturable: true,
    globalEditor: false,
    rules: shot.rules ?? (rule ? [rule] : []),
    matchedRule: rule,
    presets: shot.presets ?? {},
    engineStatus: 'ready',
    notice: { text: shot.notice ? t(shot.notice, { host: shot.host }) : '', undo: false },
    capturing: true,
    canEdit: true,
    captureState: 'active' as const,
    lastError: null,
    stateReadError: '',
    spectrum: true,
    showRoles: false,
    toggleSpectrum: no,
    toggleRoles: no,
    onBandsLive: no,
    onGainLive: no,
    onCommit: no,
    toggleCapture: no,
    stopTab: no,
    bypassed: shot.bypassed,
    toggleBypass: no,
    saveForThisSite: async () => {},
    resetChanges: no,
    resetProfile: no,
    undoReset: no,
    canUndoReset: false,
    canResetChanges: shot.edited,
    addRule: no,
    updateRule: no,
    deleteRule: no,
    quickAddRule: no,
    copyPresetsCode: no,
    copyRulesCode: no,
    importShareCode: no,
    applyPreset: no,
    savePreset: no,
    deletePreset: no,
    importPresets: no,
    exportPresets: no,
    showNotice: no
  };
}

export const useEngine = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => snap);
