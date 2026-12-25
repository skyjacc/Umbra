// The two things "reset" can mean, kept apart because one is free and the other destroys work.
//
// Until now a single Reset button did the destructive one with no confirmation: on a ruled site it
// DELETED the rule, and on any other site it flattened the global profile — the sound for every tab
// that has no rule of its own. One click, no question asked.
//
// Splitting them:
//   Reset changes  — drop the un-committed edit and go back to what is stored. Touches no storage.
//   Reset profile  — the destructive one. Same behaviour as before, now behind a snapshot so it can
//                    be undone from a notice rather than guarded by a modal (the project has no
//                    modals, and adding the pattern for one action isn't worth it).

import type { Band } from './audio';
import { matchRule, type Rule } from './rules';
import type { RestoreWriters, RestoreOutcome } from './reset-changes';

export type ResetPlan =
  /** Ruled site: the rule goes away and the site falls back to the global profile. */
  | { action: 'delete-rule'; ruleId: string; rules: Rule[] }
  /** Anywhere else: the sound-everywhere profile becomes flat. */
  | { action: 'flatten-global' };

/**
 * What `Reset profile` would do here. Returns the full next rules array rather than an instruction,
 * so the caller cannot get the removal subtly wrong, and so a test can assert what survives.
 */
export function planResetProfile(activeHost: string, rules: Rule[]): ResetPlan {
  const mr = activeHost ? matchRule(activeHost, rules) : null;
  if (!mr) return { action: 'flatten-global' };
  return { action: 'delete-rule', ruleId: mr.id, rules: rules.filter((r) => r.id !== mr.id) };
}

export interface ResetSnapshot {
  rules: Rule[];
  /** null is a real value — it means no global profile was stored at all. */
  /** Complete, provenance included — a profile put back without the preset it came from reads
   *  "None" for a curve that is still, visibly, Vocal. */
  global: { bands: Band[]; gain: number; presetName: string } | null;
}

/**
 * Everything `Reset profile` is about to overwrite, deep-copied.
 *
 * A shallow copy would leave the snapshot sharing the very arrays the reset then replaces, so
 * "undo" would restore the flattened state over itself — the failure mode that makes an undo worse
 * than no undo, because the user trusts it.
 */
export function makeResetSnapshot(rules: Rule[], global: { bands: Band[]; gain: number; presetName?: string } | null): ResetSnapshot {
  return {
    rules: rules.map((r) => ({
      ...r,
      patterns: [...r.patterns],
      curve: r.curve ? { frequencies: [...r.curve.frequencies], gains: [...r.curve.gains], qs: [...r.curve.qs] } : undefined
    })),
    global: global ? { bands: global.bands.map((b) => ({ ...b })), gain: global.gain, presetName: global.presetName ?? '' } : null
  };
}

/**
 * Put back exactly what a Reset profile overwrote, and only then let the caller call it done.
 *
 * The order is rules first: the rule is the thing Reset profile DELETED, and the snapshot is the
 * only copy of it. Attempting the cheap-to-lose thing first means a refusal leaves the user where
 * they were, with the undo still armed and the snapshot still held, rather than half-restored.
 *
 * Sequenced through injected writers for the same reason applySavePlan is: the defect this
 * replaces was not in the arithmetic, it was in a caller that disarmed the slot at the top of the
 * function and then fired both writes with their results discarded.
 */
export async function applyUndoReset(
  snapshot: ResetSnapshot,
  w: RestoreWriters,
  /**
   * Does storage already hold the rules this snapshot would restore? The caller knows: it has just
   * fingerprinted the world to decide the undo was still valid at all.
   *
   * A Reset profile on a site with no rule flattens the global and never touches the rules, so
   * there is nothing to put back — and the write is not free to attempt. engine-io refuses to write
   * a rules array a document could not read, so on a popup whose rules read failed this turned an
   * undo that only ever needed the global into 'write-failed', reported as "Rules save failed (sync
   * storage full?)" — a quota that was not the problem, about rules it was not going to change.
   */
  rulesAlreadyMatch: boolean
): Promise<RestoreOutcome> {
  if (!rulesAlreadyMatch) {
    const rules = await w.writeRules(snapshot.rules);
    if (!rules.ok) return 'write-failed';
  }

  const g = snapshot.global;
  const global = g ? await w.writeGlobal(g.bands, g.gain, g.presetName) : await w.clearGlobal();
  if (!global.ok) return 'write-failed';

  return 'restored';
}
