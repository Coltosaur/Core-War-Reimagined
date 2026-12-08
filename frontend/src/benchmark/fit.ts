import { parseWarrior } from 'core-war-engine';

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Why `source` can't be played under a ruleset with this `maxLength`, or
 * null if it can. Checked on the main thread so a bad warrior is reported
 * by name instead of failing a worker (#199, #200).
 */
export function problemWith(source: string, maxLength: number): string | null {
  try {
    const w = parseWarrior(source);
    const n = w.instructionCount();
    w.free();
    return n > maxLength ? `${n} instructions; this ruleset allows ${maxLength}` : null;
  } catch (e) {
    return `doesn't parse: ${messageOf(e)}`;
  }
}
