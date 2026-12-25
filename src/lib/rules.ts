// Domain rules — pattern-based EQ assignment. A rule maps one or more hostname
// patterns to a target (a named preset OR an inline curve). At capture time the
// engine finds the first matching enabled rule for a tab's hostname.
//
// Pattern language (dots are markers):
//   music.youtube.com   exact host
//   youtube.            registrable name + ANY tld, no subdomains   (youtube.com, youtube.gg)
//   .youtube.           name anywhere: subdomains + any tld         (music.youtube.com, youtube.gg)
//   .youtube.com        any subdomain, fixed tld                    (music.youtube.com, youtube.com)
//   soundcloud          bare word == "soundcloud." (name + any tld), or a host that is just that
//                       word: localhost, a NAS, a router
// A rule may hold several patterns (OR); the first rule whose ANY pattern matches wins.
//
// Caveat: matching is label-based with no Public Suffix List. Common two-part country endings
// (.co.uk, .com.br) count as one tld, see SECOND_LEVEL; rarer ones do not.
import type { PresetBands } from './presets';

export interface Rule {
  id: string;
  patterns: string[];
  mode: 'preset' | 'curve';
  preset?: string; // when mode === 'preset'
  curve?: PresetBands; // when mode === 'curve'
  gain?: number; // optional master gain for curve mode
  enabled: boolean;
}

// Leading `www.` is stripped so www.youtube.com and youtube.com are one site for
// matching — otherwise an "exact address" / "any ending" rule made on a www. tab
// would never fire on that very tab (its host carries the www.).
export const normHost = (host: string): string =>
  (host || '')
    .toLowerCase()
    .replace(/\.+$/, '')
    .replace(/^www\./, '');

// Split a raw textarea/string of patterns into individual patterns.
export const parsePatterns = (raw: string): string[] =>
  (raw || '')
    .split(/[\s,/\n]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

// Known second-level labels sitting under a 2-letter ccTLD. Without this, bbc.co.uk would yield
// "co", and ".co." would then match amazon.co.jp and half the web.
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'ac', 'gov', 'edu', 'or', 'ne', 'go']);

/** How many labels the ending of a host takes: 2 for bbc.co.uk, 1 otherwise. */
const endingLength = (labels: string[]): number => {
  const n = labels.length;
  return n >= 3 && labels[n - 1].length === 2 && SECOND_LEVEL.has(labels[n - 2]) ? 2 : 1;
};

export function hostMatchesPattern(host: string, pattern: string): boolean {
  const h = normHost(host);
  if (!h) return false;
  // The host arrives without `www.` or a port, so a pattern typed with them has to lose them too.
  const p = (pattern || '').trim().toLowerCase().replace(/:\d+$/, '').replace(/^www\.(?=.)/, '');
  if (!p) return false;

  const lead = p.startsWith('.');
  let trail = p.endsWith('.');
  const core = p.replace(/^\.+/, '').replace(/\.+$/, '');
  if (!core) return false;
  // A bare word ("soundcloud") is shorthand for "soundcloud." — name + any tld. It is also the exact
  // address of a host with no tld at all (localhost, nas), which "name + one more label" never is.
  if (!lead && !trail && !core.includes('.')) {
    if (h === core) return true;
    trail = true;
  }

  const hl = h.split('.');
  const cl = core.split('.');

  if (!lead && !trail) return h === core; // exact host (has dots, no markers)

  if (trail && !lead) {
    // registrable name + exactly one ending, no subdomains. "co.uk" is one ending, and so is the
    // "uk" that is left when the pattern spells out "bbc.co.".
    const ending = hl.length - cl.length;
    return (ending === 1 || ending === endingLength(hl)) && hl.slice(0, cl.length).join('.') === core;
  }
  if (lead && !trail) {
    // any subdomain, fixed suffix (core already includes the tld)
    return h === core || h.endsWith('.' + core);
  }
  // lead && trail: the core label-run appears anywhere, any tld
  for (let i = 0; i + cl.length <= hl.length; i++) {
    if (hl.slice(i, i + cl.length).join('.') === core) return true;
  }
  return false;
}

export function ruleMatchesHost(rule: Rule, host: string): boolean {
  if (!rule || rule.enabled === false) return false;
  return (rule.patterns || []).some((p) => hostMatchesPattern(host, p));
}

// First enabled rule whose any pattern matches the host, or null.
export function matchRule(host: string, rules: Rule[]): Rule | null {
  for (const r of rules || []) if (ruleMatchesHost(r, host)) return r;
  return null;
}

// Collision-free rule id (crypto.randomUUID is available in the popup's secure context).
export const newRuleId = (): string => 'r_' + crypto.randomUUID();

export type PatternScope = 'exact' | 'anyTld' | 'anySub';

/**
 * Build the pattern a one-click "rule for this site" should use.
 *
 * Lives here rather than in the popup because it is pattern-language logic that must agree with
 * hostMatchesPattern, and because it is the only part of that flow a unit test can reach — the
 * hook around it needs a chrome runtime.
 *
 * Heuristic, not a Public Suffix List: multi-part TLDs are approximated, same caveat as matching.
 */
export function patternForHost(host: string, scope: PatternScope): string {
  const h = normHost(host);
  if (!h) return '';
  // An IP address or a one-word host has no name/ending to generalize: "192.168.1.5" would become
  // "1.", and "nas" would become "nas.", which does not match "nas".
  if (scope === 'exact' || !h.includes('.') || /^\d+(\.\d+){3}$/.test(h)) return h;

  const labels = h.split('.');
  const base = labels[labels.length - endingLength(labels) - 1]; // registrable name label

  return scope === 'anyTld' ? base + '.' : '.' + base + '.';
}
