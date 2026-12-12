// services/session.ts — our server's session token (from /auth/apple or /auth/google).
// Kept in memory for the API client and in SecureStore across launches.
import * as SecureStore from 'expo-secure-store';

const KEY = 'server_session';
let current: string | null = null;
let loaded: Promise<void> | null = null;

/** Read the stored session once at startup. Safe to call many times. */
export function loadSession(): Promise<void> {
  if (!loaded) {
    loaded = SecureStore.getItemAsync(KEY)
      .then(v => { current = v; })
      .catch(() => { current = null; });
  }
  return loaded;
}

export const getSession = () => current;

export async function setSession(token: string) {
  current = token;
  await SecureStore.setItemAsync(KEY, token).catch(() => {});
}

export async function clearSession() {
  current = null;
  await SecureStore.deleteItemAsync(KEY).catch(() => {});
}
