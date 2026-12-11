import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import * as authApi from './auth';
import { AuthContext } from './authContextValue';
import { registerSessionHandlers } from './session';
import { forgetApiKey } from '../ai/settings';

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<authApi.AuthUser | null>(null);
  const [loading, setLoading] = useState(true);

  // Wire session.ts's forceLogout() to setUser(null) so the REST interceptor
  // (client.ts) and any socket-auth recovery flow (socketAuth.ts) can reset
  // the UI without needing to route through a component ref or a global
  // event bus. Registered inside a useEffect so the setUser closure is
  // recreated after every remount instead of pinning a stale one.
  useEffect(() => {
    return registerSessionHandlers({
      onForceLogout: () => {
        // The player's Anthropic key (#201) never outlives their session.
        forgetApiKey();
        setUser(null);
      },
    });
  }, []);

  useEffect(() => {
    authApi
      .getMe()
      .then(setUser)
      .catch(() => setUser(null))
      .finally(() => setLoading(false));
  }, []);

  const login = useCallback(async (input: authApi.LoginInput) => {
    const u = await authApi.login(input);
    setUser(u);
  }, []);

  const register = useCallback(async (input: authApi.RegisterInput) => {
    const u = await authApi.register(input);
    setUser(u);
  }, []);

  const logout = useCallback(async () => {
    await authApi.logout();
    forgetApiKey();
    setUser(null);
  }, []);

  // Memoized so consumers re-render when auth state changes, not on every
  // AuthProvider render.
  const value = useMemo(
    () => ({ user, loading, login, register, logout }),
    [user, loading, login, register, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
