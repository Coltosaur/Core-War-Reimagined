import { MatchConfig, MatchState } from 'core-war-engine';
import type { MatchStartPayload } from './matchPayloads';

/**
 * An empty engine match with exactly the rules the server played under.
 *
 * With a ruleset, it's built from the engine preset so the process cap and
 * length limit match the server (a nano match caps processes at 80; the
 * plain constructor would allow 8000 and replay a different battle). The
 * payload's core size and step limit must agree with the preset, or the
 * replay can't be trusted and this throws.
 */
export function replayMatchState(
  payload: Pick<MatchStartPayload, 'ruleset' | 'core_size' | 'max_steps'>,
): MatchState {
  if (!payload.ruleset) {
    // Pre-#198 payloads: always standard '94, which these defaults match.
    return new MatchState(payload.core_size, payload.max_steps);
  }
  const config = MatchConfig.preset(payload.ruleset);
  try {
    if (config.coreSize !== payload.core_size || config.maxSteps !== payload.max_steps) {
      throw new Error(
        `ruleset ${payload.ruleset} is ${config.coreSize}/${config.maxSteps}, ` +
          `but the match says ${payload.core_size}/${payload.max_steps}`,
      );
    }
    return MatchState.withConfig(config);
  } finally {
    // withConfig copies what it needs; the wasm-side config isn't owned by JS GC.
    config.free();
  }
}
