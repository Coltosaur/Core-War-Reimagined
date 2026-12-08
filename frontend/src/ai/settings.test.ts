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
    setApiKey('  sk-ant-session  ', false, 'u1');
    expect(getApiKey('u1')).toBe('sk-ant-session');
    expect(localStorage.length).toBe(0);
    expect(isKeyRemembered('u1')).toBe(false);

    setApiKey('sk-ant-local', true, 'u1');
    expect(getApiKey('u1')).toBe('sk-ant-local');
    // Switching storage clears the other copy.
    expect(sessionStorage.length).toBe(0);
    expect(isKeyRemembered('u1')).toBe(true);
  });

  it('forget removes the key everywhere', () => {
    setApiKey('sk-ant-a', true, 'u1');
    forgetApiKey();
    expect(getApiKey('u1')).toBeNull();
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });

  it('is only ever returned to the account that saved it', () => {
    setApiKey('sk-ant-mine', true, 'u1');
    expect(getApiKey('u2')).toBeNull();
    expect(getApiKey(null)).toBeNull();
    expect(isKeyRemembered('u2')).toBe(false);
    // A value in the pre-owner format (or garbage) is ignored.
    localStorage.setItem('corewar.anthropicApiKey', 'sk-ant-legacy');
    expect(getApiKey('u1')).toBeNull();
  });

  it('a blank key stores nothing', () => {
    setApiKey('   ', true, 'u1');
    expect(getApiKey('u1')).toBeNull();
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
