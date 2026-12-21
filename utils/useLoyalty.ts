// utils/useLoyalty.ts — the signed-in member's ESB Loop profile (points, tier), refreshed
// whenever the screen comes into focus. Null while loading or for guests/non-members.
import { useCallback, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { useAuth } from '@/context/AuthContext';
import { getLoyalty, type LoyaltyProfile } from '@/services/api';

let lastProfile: LoyaltyProfile | null = null; // shared across screens, so Home and Rewards agree

export function useLoyalty() {
  const { user, serverLinked } = useAuth();
  const [profile, setProfile] = useState<LoyaltyProfile | null>(lastProfile);
  const [loading, setLoading] = useState(false);
  const enabled = !!user && serverLinked && !!user.esbLinked;

  const refresh = useCallback(async (fresh = false) => {
    if (!enabled) { lastProfile = null; setProfile(null); return; }
    setLoading(true);
    try {
      const p = await getLoyalty(fresh);
      lastProfile = p;
      setProfile(p);
    } catch {
      // keep what we had; the card falls back to the member code
    } finally {
      setLoading(false);
    }
  }, [enabled]);

  useFocusEffect(useCallback(() => { refresh(); }, [refresh]));

  return { profile: enabled ? profile : null, loading, refresh, enabled };
}
