// utils/appOpen.ts — report an app open once per day (Jakarta time) for the marketing numbers.
// Signed in, the server notes the account; signed out, it only adds one to the day's count.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { postAppOpen } from '@/services/api';

const KEY = 'app_open_sent';
let sending = false;

export async function reportAppOpen(signedIn: boolean) {
  if (__DEV__ || sending) return;
  sending = true;
  try {
    const day = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
    const sent = await AsyncStorage.getItem(KEY); // "2026-12-28:user" or "2026-12-28:guest"
    // An account open is the final word for the day; a guest open can still become one after sign-in.
    if (sent === `${day}:user` || (!signedIn && sent === `${day}:guest`)) return;
    await postAppOpen(Platform.OS);
    await AsyncStorage.setItem(KEY, `${day}:${signedIn ? 'user' : 'guest'}`);
  } catch { /* offline: tries again next time the app comes forward */ } finally {
    sending = false;
  }
}
