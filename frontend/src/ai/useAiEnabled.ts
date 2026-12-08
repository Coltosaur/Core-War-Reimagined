import { useEffect, useState } from 'react';
import { getAccount } from '../api/account';
import { useAuth } from '../api/useAuth';

/**
 * Whether this account has the AI tools (#201): `undefined` while loading,
 * false when logged out or not enabled.
 */
export function useAiEnabled(): boolean | undefined {
  const { user, loading } = useAuth();
  const userId = user?.user_id ?? null;
  const [enabled, setEnabled] = useState<{ userId: string; value: boolean } | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    getAccount()
      .then((a) => !cancelled && setEnabled({ userId, value: a.ai_enabled === true }))
      .catch(() => !cancelled && setEnabled({ userId, value: false }));
    return () => {
      cancelled = true;
    };
  }, [userId]);

  if (loading) return undefined;
  if (!userId) return false;
  return enabled?.userId === userId ? enabled.value : undefined;
}
