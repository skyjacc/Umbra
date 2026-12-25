import type { Rule } from '@/lib/rules';
/** The site rule a scene has saved, if any. */
export const hostMatch = (s: { hasRule: boolean; host: string; preset: string }): Rule | null =>
  s.hasRule ? { id: 'r1', patterns: [s.host], mode: 'preset', preset: s.preset, enabled: true } : null;
