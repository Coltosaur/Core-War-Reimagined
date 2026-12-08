/**
 * The player's Anthropic API key and model choice (#201).
 *
 * The key lives only in this browser: sessionStorage by default (gone when
 * the tab closes), localStorage only if the player ticks "remember on this
 * device". It is sent to api.anthropic.com and nowhere else; our backend
 * never sees it.
 */

const KEY = 'corewar.anthropicApiKey';
const MODEL = 'corewar.aiModel';

export const AI_MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
] as const;
export type AiModel = (typeof AI_MODELS)[number]['id'];
export const DEFAULT_MODEL: AiModel = 'claude-opus-5-5';

function store(kind: 'session' | 'local'): Storage | null {
  try {
    return kind === 'session' ? sessionStorage : localStorage;
  } catch {
    return null;
  }
}

export function getApiKey(): string | null {
  return store('session')?.getItem(KEY) ?? store('local')?.getItem(KEY) ?? null;
}

/** True when the key is kept across browser restarts. */
export function isKeyRemembered(): boolean {
  return store('local')?.getItem(KEY) != null;
}

export function setApiKey(key: string, remember: boolean): void {
  const trimmed = key.trim();
  forgetApiKey();
  if (trimmed) store(remember ? 'local' : 'session')?.setItem(KEY, trimmed);
}

export function forgetApiKey(): void {
  store('session')?.removeItem(KEY);
  store('local')?.removeItem(KEY);
}

export function getModel(): AiModel {
  const m = store('local')?.getItem(MODEL);
  return AI_MODELS.some((x) => x.id === m) ? (m as AiModel) : DEFAULT_MODEL;
}

export function setModel(model: AiModel): void {
  store('local')?.setItem(MODEL, model);
}

/** "sk-ant-…" with all but the last four characters hidden. */
export function maskKey(key: string): string {
  return key.length <= 8 ? '••••' : `${key.slice(0, 7)}…${key.slice(-4)}`;
}
