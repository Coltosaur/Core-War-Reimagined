import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MODEL,
  forgetApiKey,
  getApiKey,
  getModel,
  isKeyRemembered,
  maskKey,
  setApiKey,
  setModel,
} from './settings';

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

describe('AI settings', () => {
  it('keeps the key for this tab only, unless asked to remember it', () => {
    setApiKey('  sk-ant-session  ', false);
    expect(getApiKey()).toBe('sk-ant-session');
    expect(localStorage.length).toBe(0);
    expect(isKeyRemembered()).toBe(false);

    setApiKey('sk-ant-local', true);
    expect(getApiKey()).toBe('sk-ant-local');
    // Switching storage clears the other copy.
    expect(sessionStorage.length).toBe(0);
    expect(isKeyRemembered()).toBe(true);
  });

  it('forget removes the key everywhere', () => {
    setApiKey('sk-ant-a', true);
    forgetApiKey();
    expect(getApiKey()).toBeNull();
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });

  it('a blank key stores nothing', () => {
    setApiKey('   ', true);
    expect(getApiKey()).toBeNull();
  });

  it('model defaults to the latest Opus and ignores unknown values', () => {
    expect(getModel()).toBe(DEFAULT_MODEL);
    setModel('claude-haiku-5-5');
    expect(getModel()).toBe('claude-haiku-5-5');
    localStorage.setItem('corewar.aiModel', 'gpt-whatever');
    expect(getModel()).toBe(DEFAULT_MODEL);
  });

  it('masks all but the prefix and last four characters', () => {
    expect(maskKey('sk-ant-api03-abcdefghijklmnop')).toBe('sk-ant-…mnop');
    expect(maskKey('short')).toBe('••••');
  });
});
