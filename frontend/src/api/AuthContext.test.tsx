import { useEffect } from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from './AuthContext';
import { useAuth } from './useAuth';
import * as authApi from './auth';
import { forceLogout } from './session';
import { getApiKey, setApiKey } from '../ai/settings';

vi.mock('./auth');

const seen: { current?: ReturnType<typeof useAuth> } = {};
function Probe() {
  const value = useAuth();
  useEffect(() => {
    seen.current = value;
  });
  return null;
}
const auth = () => seen.current!;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.mocked(authApi.getMe).mockResolvedValue({ user_id: 'u1', username: 'red' });
  vi.mocked(authApi.logout).mockResolvedValue(undefined);
});

describe('AuthProvider and the Anthropic key (#201)', () => {
  it('logout removes the stored key', async () => {
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => expect(auth().user?.user_id).toBe('u1'));
    setApiKey('sk-ant-k', true, 'u1');
    await act(() => auth().logout());
    expect(getApiKey('u1')).toBeNull();
    expect(localStorage.getItem('corewar.anthropicApiKey')).toBeNull();
  });

  it('a forced logout (expired session) removes it too', async () => {
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => expect(auth().user?.user_id).toBe('u1'));
    setApiKey('sk-ant-k', false, 'u1');
    act(() => forceLogout());
    expect(auth().user).toBeNull();
    expect(sessionStorage.getItem('corewar.anthropicApiKey')).toBeNull();
  });
});
