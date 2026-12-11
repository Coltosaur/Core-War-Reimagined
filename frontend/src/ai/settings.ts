/**
 * The player's Anthropic API key and model choice (#201).
 *
 * The key lives only in this browser: sessionStorage by default (gone when
 * the tab closes), localStorage only if the player ticks "remember on this
 * device". It is sent to api.anthropic.com and nowhere else; our backend
 * never sees it. It is tied to the account that saved it and removed on
 * logout, so the next person on a shared browser can't use or read it.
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

/** The stored key, with the account it belongs to. */
type StoredKey = { owner: string; key: string };

function read(kind: 'session' | 'local'): StoredKey | null {
  const raw = store(kind)?.getItem(KEY);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<StoredKey>;
    return typeof v.owner === 'string' && typeof v.key === 'string' && v.key
      ? { owner: v.owner, key: v.key }
      : null;
  } catch {
    return null;
  }
}

/**
 * The key for this account, if one is stored. A key saved by another
 * account in this browser is never returned (it is also wiped on logout).
 */
export function getApiKey(owner: string | null | undefined): string | null {
  if (!owner) return null;
  for (const kind of ['session', 'local'] as const) {
    const v = read(kind);
    if (v?.owner === owner) return v.key;
  }
  return null;
}

/** True when this account's key is kept across browser restarts. */
export function isKeyRemembered(owner: string | null | undefined): boolean {
  return !!owner && read('local')?.owner === owner;
}

export function setApiKey(key: string, remember: boolean, owner: string): void {
  const trimmed = key.trim();
  forgetApiKey();
  if (trimmed && owner) {
    store(remember ? 'local' : 'session')?.setItem(KEY, JSON.stringify({ owner, key: trimmed }));
  }
}

/** Removes any stored key, whoever it belongs to (called on logout). */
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
