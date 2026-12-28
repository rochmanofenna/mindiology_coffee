// context/AuthContext.tsx — Authentication state manager
// Supports: Sign in with Apple (iOS), Sign in with Google (Android), Guest mode.
// Apple/Google users can browse without ESB link; phone linking happens at checkout.
// Both are device-only identities: there is no server-side account.
import React, { createContext, useContext, useState, useEffect, useCallback, type ReactNode, useRef } from 'react';
import * as SecureStore from 'expo-secure-store';
import * as AppleAuthentication from 'expo-apple-authentication';
import * as Sentry from '@sentry/react-native';
import { Platform } from 'react-native';
import { GOOGLE_IOS_CLIENT_ID, GOOGLE_WEB_CLIENT_ID } from '@/constants/config';
import { checkMembership, lookupMember, revokeAppleToken, authWithApple, authWithGoogle, deleteMe, getMe, putMyBirthday, type ServerAuthResponse } from '@/services/api';
import { loadSession, getSession, setSession, clearSession } from '@/services/session';
import {
  cacheGet,
  cacheSet,
  cacheClear,
  storageGet,
  storageSet,
  storageRemove,
  AUTH_USER_KEY,
  GUEST_KEY,
  CART_KEY,
} from '@/utils/cache';

// 'legacy' preserves compatibility with users cached under the prior auth scheme.
export type LoginMethod = 'legacy' | 'apple' | 'google' | 'guest';

/** Signed in with Apple or Google (no ESB login of their own; phone is collected at checkout). */
export const isSocialLogin = (u: Pick<User, 'loginMethod'> | null | undefined) =>
  u?.loginMethod === 'apple' || u?.loginMethod === 'google';

export interface User {
  phone: string;
  name: string;
  memberCode: string;
  points: number;
  tier: 'Perunggu' | 'Perak' | 'Emas';
  authkey: string;
  // Apple Sign In fields
  appleUserID?: string;
  appleEmail?: string;
  // Google Sign In fields (Android)
  googleUserID?: string;
  googleEmail?: string;
  loginMethod: LoginMethod;
  esbLinked: boolean;
  /**
   * Optional, day + month only. Saved on the device and on our server when signed in.
   * undefined = never asked; null = skipped or removed.
   */
  birthday?: { day: number; month: number } | null;
}

interface AuthState {
  user: User | null;
  isLoading: boolean;
  /** True when our server has an account session for this user (order history across devices). */
  serverLinked: boolean;
  isGuest: boolean;
  /** Resolves when the server account from the latest sign-in is ready, or after `ms`. */
  waitForServerLink: (ms: number) => Promise<void>;
  login: (phone: string, authkey: string, branch: string, verifiedName?: string) => Promise<void>;
  loginWithApple: () => Promise<void>;
  /** Android only. Rejects with code 'ERR_REQUEST_CANCELED' if the user backs out. */
  loginWithGoogle: () => Promise<void>;
  linkESBAccount: (phone: string, authkey: string, branch: string) => Promise<void>;
  /** Save a membership verified by our server (phone + ESB member code) on the signed-in user. */
  applyMembership: (m: { phone: string; memberCode: string | null; name?: string | null; authkey?: string; birthday?: { day: number; month: number } | null }) => Promise<void>;
  /**
   * Set a phone number on the current user locally, without contacting ESB.
   * Used for Apple Sign In users to provide a contact number at checkout.
   * Leaves esbLinked=false and authkey='' — the order endpoint only needs
   * ESB_STATIC_TOKEN (company auth), not a per-user authkey
   * (see server/index.ts:87 esb() helper).
   */
  setApplePhoneLocal: (phone: string) => Promise<void>;
  logout: () => Promise<void>;
  setGuest: () => Promise<void>;
  updateName: (name: string) => Promise<void>;
  /** Save (or clear with null) the optional birthday. Never throws. */
  setBirthday: (b: { day: number; month: number } | null) => Promise<void>;
  deleteAccount: () => Promise<void>;
}

const AuthContext = createContext<AuthState | undefined>(undefined);

function determineTier(points: number): 'Perunggu' | 'Perak' | 'Emas' {
  if (points >= 500) return 'Emas';
  if (points >= 200) return 'Perak';
  return 'Perunggu';
}

// SecureStore only permits [A-Za-z0-9._-] in keys. Colons were previously used
// here and triggered "Invalid key" errors on Apple Sign In flows (Sentry: REACT-NATIVE-1).
const appleIdentityKey = (userID: string) => `apple_identity_${userID}`;
const appleEsbLinkKey = (userID: string) => `apple_esb_link_${userID}`;
const googleEsbLinkKey = (userID: string) => `google_esb_link_${userID}`;

// Loaded lazily so the native module is only touched when Google sign-in is
// actually used (on iOS it's only shown once GOOGLE_IOS_CLIENT_ID is set).
export const googleSignInSupported =
  Platform.OS === 'android' || (Platform.OS === 'ios' && !!GOOGLE_IOS_CLIENT_ID);

function googleSignin() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require('@react-native-google-signin/google-signin') as typeof import('@react-native-google-signin/google-signin');
  // Identity stays on the device (same model as Sign in with Apple). The web
  // client ID is only needed once the server verifies Google tokens.
  mod.GoogleSignin.configure({
    ...(GOOGLE_IOS_CLIENT_ID ? { iosClientId: GOOGLE_IOS_CLIENT_ID } : {}),
    ...(GOOGLE_WEB_CLIENT_ID ? { webClientId: GOOGLE_WEB_CLIENT_ID } : {}),
  });
  return mod;
}

/**
 * Resolve a member's display name + memberID for a given phone.
 *
 * ESB's /qsv1/membership/check-member-status only returns {status: REGISTERED|NOT_REGISTERED}.
 * To get the actual fullName + memberID we have to call POST /qsv1/membership with
 * {key: phoneNumber}. Points/tier require validate-login (password) which we don't have,
 * so they stay at defaults.
 */
async function resolveMember(branch: string, phone: string): Promise<{ fullName?: string; memberCode?: string }> {
  try {
    const status = await checkMembership(branch, phone);
    if (status?.status !== 'REGISTERED') return {};
  } catch {
    // status check failed — try lookup anyway
  }
  try {
    const member = await lookupMember(branch, phone);
    return {
      fullName: member?.fullName || undefined,
      memberCode: member?.memberID || undefined,
    };
  } catch {
    return {};
  }
}

/** Persist user to AsyncStorage (authkey stripped for security). */
async function persistUser(user: User) {
  await cacheSet(AUTH_USER_KEY, { ...user, authkey: '' });
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [serverLinked, setServerLinked] = useState(false);

  /**
   * Exchange the Apple/Google identity token for our server's session. Never blocks
   * or fails sign-in: if the server is down or accounts aren't enabled yet, the user
   * stays signed in on the device and we try again at the next sign-in.
   */
  const [serverMembership, setServerMembership] = useState<{ phone: string; memberCode: string } | null>(null);
  const [serverBirthday, setServerBirthday] = useState<{ day: number; month: number } | null>(null);
  const linking = useRef<Promise<void>>(Promise.resolve());
  const waitForServerLink = useCallback((ms: number) =>
    Promise.race([linking.current, new Promise<void>(r => setTimeout(r, ms))]), []);
  const linkServerAccount = useCallback((exchange: () => Promise<ServerAuthResponse>) => {
    linking.current = exchangeSession(exchange);
    return linking.current;
  }, []);
  const exchangeSession = async (exchange: () => Promise<ServerAuthResponse>) => {
    try {
      const r = await exchange();
      if (r?.sessionToken) {
        await setSession(r.sessionToken);
        setServerLinked(true);
        if (r.user?.birthday) setServerBirthday(r.user.birthday);
        // Membership linked on another device: bring it to this one.
        if (r.user?.esbMemberCode) {
          setServerMembership({ phone: r.user.phone || '', memberCode: r.user.esbMemberCode });
        }
      }
    } catch (err: any) {
      if (err?.code !== 'ACCOUNTS_DISABLED') {
        Sentry.captureException(err, { tags: { context: 'server_auth' } });
      }
    }
  };
  const [isGuest, setIsGuest] = useState(false);

  // ─── Restore persisted auth state on mount ───
  useEffect(() => {
    (async () => {
      try {
        const [cachedUser, token, guestFlag] = await Promise.all([
          cacheGet<User>(AUTH_USER_KEY),
          SecureStore.getItemAsync('auth_token'),
          storageGet(GUEST_KEY),
          loadSession(),
        ]);
        setServerLinked(!!getSession());

        if (cachedUser) {
          // Backward compat: users cached before auth overhaul won't have these fields.
          // Also normalize any legacy string values (e.g. the retired 'whatsapp' literal)
          // into the current LoginMethod type so Sentry/analytics never ship a stale tag.
          const rawMethod = cachedUser.loginMethod as string | undefined;
          const loginMethod: LoginMethod =
            rawMethod === 'apple' ? 'apple'
            : rawMethod === 'google' ? 'google'
            : rawMethod === 'guest' ? 'guest'
            : cachedUser.appleUserID ? 'apple'
            : cachedUser.googleUserID ? 'google'
            : 'legacy';
          const esbLinked = cachedUser.esbLinked ?? (!!token && !!cachedUser.phone);

          if (loginMethod === 'apple' || loginMethod === 'google') {
            // Apple/Google user: always restore. The ESB token is only there if they
            // linked a membership through ESB's WhatsApp check on this device.
            setUser({ ...cachedUser, loginMethod, esbLinked, authkey: token || '' });
          } else if (token) {
            // Legacy phone-linked user or linked Apple user — restore with authkey
            setUser({ ...cachedUser, loginMethod, esbLinked: true, authkey: token });
          }
          // If no token and not an unlinked Apple user, fall through to guest/welcome
        }

        if (guestFlag === 'true' && !cachedUser) {
          setIsGuest(true);
        }

        // Signed in with Google before server accounts existed: get a fresh ID token
        // silently and create the server account in the background.
        if (cachedUser?.googleUserID && !getSession() && googleSignInSupported) {
          (async () => {
            try {
              const res = await googleSignin().GoogleSignin.signInSilently();
              const idToken = (res as any)?.data?.idToken;
              if (idToken) await linkServerAccount(() => authWithGoogle(idToken));
            } catch { /* not signed in to Google any more: wait for next sign-in */ }
          })();
        }
      } catch (err) {
        Sentry.captureException(err, { tags: { context: 'auth_restore' } });
      } finally {
        setIsLoading(false);
      }
    })();
  }, []);

  // Apply what the server knows (membership, birthday) in ONE update. As two effects they
  // both started from the same `user`, so the birthday write dropped the membership.
  useEffect(() => {
    if (!user || (!serverMembership && !serverBirthday)) return;
    const next: User = { ...user };
    if (serverMembership && !user.memberCode) {
      next.phone = serverMembership.phone || user.phone;
      next.memberCode = serverMembership.memberCode;
      next.esbLinked = true;
    }
    if (serverBirthday && !user.birthday) next.birthday = serverBirthday;
    setServerMembership(null);
    setServerBirthday(null);
    if (next.memberCode === user.memberCode && next.birthday === user.birthday) return;
    setUser(next);
    persistUser(next).catch(() => {});
  }, [serverMembership, serverBirthday, user]);

  // On launch, restore a membership the server has but this device lost.
  const checkedServer = useRef(false);
  useEffect(() => {
    if (isLoading || checkedServer.current || !user || !serverLinked) return;
    checkedServer.current = true;
    if (user.memberCode) return;
    getMe().then(r => {
      if (r.user?.esbMemberCode) setServerMembership({ phone: r.user.phone || '', memberCode: r.user.esbMemberCode });
    }).catch(() => {});
  }, [isLoading, user, serverLinked]);

  // ─── Phone-based login (legacy; kept for linkESBAccount() to reuse) ───
  const login = useCallback(async (phone: string, authkey: string, branch: string, verifiedName?: string) => {
    const member = await resolveMember(branch, phone);

    const newUser: User = {
      phone,
      authkey,
      name: member.fullName || verifiedName || phone,
      memberCode: member.memberCode || '',
      // Points/tier require ESB validate-login (password auth) which this flow
      // doesn't support. They'll stay at defaults until we add a richer member endpoint.
      points: 0,
      tier: 'Perunggu',
      loginMethod: 'legacy',
      esbLinked: true,
    };

    setUser(newUser);
    setIsGuest(false);
    await Promise.all([
      persistUser(newUser),
      SecureStore.setItemAsync('auth_token', authkey),
      storageRemove(GUEST_KEY),
    ]);
  }, []);

  // ─── Sign in with Apple ───
  const loginWithApple = useCallback(async () => {
    // Track which step we're on for Sentry diagnosis if anything throws.
    // Apple rejected iPad (iPadOS 26.4.1) Apr 14 2026 with a generic error — this
    // instrumentation makes the next failure pinpoint-able.
    let step: string = 'signInAsync';
    try {
      const credential = await AppleAuthentication.signInAsync({
        requestedScopes: [
          AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
          AppleAuthentication.AppleAuthenticationScope.EMAIL,
        ],
      });

      const appleUserID = credential.user;
      const email = credential.email ?? undefined;
      const fullName = credential.fullName;
      const displayName = fullName
        ? [fullName.givenName, fullName.familyName].filter(Boolean).join(' ') || undefined
        : undefined;

      // Persist Apple identity on first sign-in (name/email only returned once)
      if (displayName || email) {
        step = 'storeAppleIdentity';
        await SecureStore.setItemAsync(
          appleIdentityKey(appleUserID),
          JSON.stringify({ displayName, email }),
        );
      }

      // Retrieve stored display name if this isn't the first sign-in
      let storedName = displayName;
      let storedEmail = email;
      if (!storedName || !storedEmail) {
        try {
          step = 'readAppleIdentity';
          const stored = await SecureStore.getItemAsync(appleIdentityKey(appleUserID));
          if (stored) {
            const parsed = JSON.parse(stored);
            storedName = storedName || parsed.displayName;
            storedEmail = storedEmail || parsed.email;
          }
        } catch { /* ignore */ }
      }

      // Check for previously linked ESB account
      let linkedData: { phone: string; authkey: string; branch: string } | null = null;
      try {
        step = 'readEsbLink';
        const stored = await SecureStore.getItemAsync(appleEsbLinkKey(appleUserID));
        if (stored) linkedData = JSON.parse(stored);
      } catch { /* ignore */ }

      if (linkedData?.authkey) {
        // Restore linked ESB session
        step = 'resolveMember';
        const member = await resolveMember(linkedData.branch, linkedData.phone);

        const restoredUser: User = {
          phone: linkedData.phone,
          authkey: linkedData.authkey,
          name: member.fullName || storedName || storedEmail || 'Member',
          memberCode: member.memberCode || '',
          points: 0,
          tier: 'Perunggu',
          appleUserID,
          appleEmail: storedEmail,
          loginMethod: 'apple',
          esbLinked: true,
        };

        step = 'persistLinkedUser';
        setUser(restoredUser);
        setIsGuest(false);
        await Promise.all([
          persistUser(restoredUser),
          SecureStore.setItemAsync('auth_token', linkedData.authkey),
          storageRemove(GUEST_KEY),
        ]);
      } else {
        // Apple-only session — no ESB link yet
        const appleUser: User = {
          phone: '',
          authkey: '',
          name: storedName || storedEmail || 'Member',
          memberCode: '',
          points: 0,
          tier: 'Perunggu',
          appleUserID,
          appleEmail: storedEmail,
          loginMethod: 'apple',
          esbLinked: false,
        };

        step = 'persistAppleOnlyUser';
        setUser(appleUser);
        setIsGuest(false);
        await Promise.all([
          persistUser(appleUser),
          storageRemove(GUEST_KEY),
        ]);
      }

      // Server account (order history across devices). Background, never blocks sign-in.
      if (credential.identityToken) {
        void linkServerAccount(() => authWithApple(credential.identityToken!, storedName));
      }
    } catch (err: any) {
      // Don't report user cancellations — those are normal. ERR_REQUEST_UNKNOWN comes
      // from iOS itself (e.g. no Apple ID / iCloud on the device): note it, but not as a crash.
      if (err?.code === 'ERR_REQUEST_UNKNOWN') {
        Sentry.addBreadcrumb({ category: 'auth', level: 'warning', message: 'Sign in with Apple: ERR_REQUEST_UNKNOWN', data: { step } });
      } else if (err?.code !== 'ERR_REQUEST_CANCELED') {
        Sentry.captureException(err, {
          tags: {
            context: 'apple_sign_in',
            step,
            platform: Platform.OS,
            isPad: String((Platform as any).isPad ?? false),
          },
          extra: {
            errorCode: err?.code,
            errorDomain: err?.domain,
            errorMessage: err?.message,
            nativeStackIOS: err?.nativeStackIOS,
            osVersion: Platform.Version,
          },
        });
      }
      throw err;
    }
  }, []);

  // ─── Sign in with Google (Android, and iOS once configured) ───
  const loginWithGoogle = useCallback(async () => {
    if (!googleSignInSupported) throw new Error('Google Sign-In is not available on this device');
    const { GoogleSignin, isSuccessResponse, isErrorWithCode, statusCodes } = googleSignin();
    let step = 'hasPlayServices';
    try {
      if (Platform.OS === 'android') {
        await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
      }
      step = 'signIn';
      const res = await GoogleSignin.signIn();
      if (!isSuccessResponse(res)) {
        throw Object.assign(new Error('Google sign-in cancelled'), { code: 'ERR_REQUEST_CANCELED' });
      }
      const { id: googleUserID, name, email } = res.data.user;

      // Previously linked ESB member on this device?
      let linkedData: { phone: string; authkey: string; branch: string } | null = null;
      try {
        step = 'readEsbLink';
        const stored = await SecureStore.getItemAsync(googleEsbLinkKey(googleUserID));
        if (stored) linkedData = JSON.parse(stored);
      } catch { /* ignore */ }

      let next: User = {
        phone: '',
        authkey: '',
        name: name || email || 'Member',
        memberCode: '',
        points: 0,
        tier: 'Perunggu',
        googleUserID,
        googleEmail: email,
        loginMethod: 'google',
        esbLinked: false,
      };
      if (linkedData?.authkey) {
        step = 'resolveMember';
        const member = await resolveMember(linkedData.branch, linkedData.phone);
        next = {
          ...next,
          phone: linkedData.phone,
          authkey: linkedData.authkey,
          name: member.fullName || next.name,
          memberCode: member.memberCode || '',
          esbLinked: true,
        };
      }

      step = 'persistUser';
      setUser(next);
      setIsGuest(false);
      await Promise.all([
        persistUser(next),
        linkedData?.authkey ? SecureStore.setItemAsync('auth_token', linkedData.authkey) : Promise.resolve(),
        storageRemove(GUEST_KEY),
      ]);

      // Server account (order history across devices). Background, never blocks sign-in.
      const idToken = res.data.idToken;
      if (idToken) void linkServerAccount(() => authWithGoogle(idToken));
    } catch (err: any) {
      const cancelled = err?.code === 'ERR_REQUEST_CANCELED'
        || (isErrorWithCode(err) && (err.code === statusCodes.SIGN_IN_CANCELLED || err.code === statusCodes.IN_PROGRESS));
      if (cancelled) throw Object.assign(err instanceof Error ? err : new Error('cancelled'), { code: 'ERR_REQUEST_CANCELED' });
      Sentry.captureException(err, {
        tags: { context: 'google_sign_in', step, platform: Platform.OS },
        extra: { errorCode: err?.code, errorMessage: err?.message, osVersion: Platform.Version },
      });
      throw err;
    }
  }, []);

  // ─── Link ESB account to Apple user ───
  const linkESBAccount = useCallback(async (phone: string, authkey: string, branch: string) => {
    if (!user) return;

    const member = await resolveMember(branch, phone);

    const linkedUser: User = {
      ...user,
      phone,
      authkey,
      name: member.fullName || user.name,
      memberCode: member.memberCode || '',
      points: 0,
      tier: 'Perunggu',
      esbLinked: true,
    };

    setUser(linkedUser);
    await Promise.all([
      persistUser(linkedUser),
      SecureStore.setItemAsync('auth_token', authkey),
    ]);

    // Store the Apple ID ↔ ESB link for future session restores
    if (user.appleUserID) {
      await SecureStore.setItemAsync(
        appleEsbLinkKey(user.appleUserID),
        JSON.stringify({ phone, authkey, branch }),
      );
    }
    if (user.googleUserID) {
      await SecureStore.setItemAsync(
        googleEsbLinkKey(user.googleUserID),
        JSON.stringify({ phone, authkey, branch }),
      );
    }
  }, [user]);

  // ─── Membership verified by our server ───
  const applyMembership = useCallback(async (m: { phone: string; memberCode: string | null; name?: string | null; authkey?: string; birthday?: { day: number; month: number } | null }) => {
    if (!user) return;
    const next: User = {
      ...user,
      phone: m.phone,
      memberCode: m.memberCode || '',
      name: m.name || user.name,
      authkey: m.authkey || user.authkey,
      esbLinked: !!m.memberCode,
      // Loop already knew the birthday: keep it (ours wins if set)
      birthday: user.birthday || m.birthday || user.birthday,
    };
    setUser(next);
    await Promise.all([
      persistUser(next),
      m.authkey ? SecureStore.setItemAsync('auth_token', m.authkey) : Promise.resolve(),
    ]);
  }, [user]);

  // ─── Logout ───
  const logout = useCallback(async () => {
    if (user?.loginMethod === 'google' && googleSignInSupported) {
      // Forget the chosen Google account so the next sign-in shows the account picker.
      try { await googleSignin().GoogleSignin.signOut(); } catch { /* ignore */ }
    }
    await Promise.all([
      cacheClear(AUTH_USER_KEY),
      SecureStore.deleteItemAsync('auth_token'),
      storageRemove(GUEST_KEY),
      cacheClear(CART_KEY),
      clearSession(),
    ]);
    setServerLinked(false);
    setUser(null);
    setIsGuest(false);
  }, [user]);

  // ─── Delete account ───
  const deleteAccount = useCallback(async () => {
    const appleUserID = user?.appleUserID;

    // Sign in with Apple users: re-authenticate to get a fresh authorization
    // code, then have the server revoke the user's Apple tokens (TN3194).
    // Cancelling the Apple prompt cancels the deletion (rethrown as
    // ERR_REQUEST_CANCELED). A revoke failure is logged but never blocks the
    // deletion itself.
    if (appleUserID && Platform.OS === 'ios') {
      const credential = await AppleAuthentication.signInAsync({ requestedScopes: [] });
      if (credential.authorizationCode) {
        try {
          await revokeAppleToken(credential.authorizationCode);
        } catch (err) {
          Sentry.captureException(err, { tags: { context: 'apple_revoke' } });
        }
      }
    }

    // Server account: delete the user and their saved orders. If this fails, stop
    // here so the person can try again (the account must really be deleted).
    if (getSession()) {
      try {
        await deleteMe();
      } catch (err: any) {
        if (err?.status !== 401) throw err; // 401 = already gone
      }
    }

    // Google users: revoke the app's access to their Google account, then sign out.
    // Like the Apple revoke, a failure here never blocks the deletion.
    const googleUserID = user?.googleUserID;
    if (googleUserID && googleSignInSupported) {
      try {
        const { GoogleSignin } = googleSignin();
        await GoogleSignin.revokeAccess();
        await GoogleSignin.signOut();
      } catch (err) {
        Sentry.captureException(err, { tags: { context: 'google_revoke' } });
      }
    }

    await Promise.all([
      cacheClear(AUTH_USER_KEY),
      SecureStore.deleteItemAsync('auth_token'),
      storageRemove(GUEST_KEY),
      cacheClear(CART_KEY),
      googleUserID ? SecureStore.deleteItemAsync(googleEsbLinkKey(googleUserID)) : Promise.resolve(),
      cacheClear('cache:active_orders'),
      cacheClear('cache:order_history'),
      // Clear Apple-specific keys if applicable
      appleUserID ? SecureStore.deleteItemAsync(appleEsbLinkKey(appleUserID)) : Promise.resolve(),
      appleUserID ? SecureStore.deleteItemAsync(appleIdentityKey(appleUserID)) : Promise.resolve(),
      clearSession(),
    ]);
    setServerLinked(false);
    setUser(null);
    setIsGuest(false);
  }, [user]);

  // ─── Birthday (optional) ───
  const setBirthday = useCallback(async (b: { day: number; month: number } | null) => {
    if (!user) return;
    const hadOne = !!user.birthday;
    const updated = { ...user, birthday: b }; // null = asked and skipped (or removed)
    setUser(updated);
    await persistUser(updated).catch(() => {});
    if (getSession() && (b || hadOne)) {
      try { await putMyBirthday(b?.day ?? null, b?.month ?? null); }
      catch (err) { Sentry.captureException(err, { tags: { context: 'birthday_save' } }); }
    }
  }, [user]);

  // ─── Update display name ───
  const updateName = useCallback(async (name: string) => {
    if (!user) return;
    const updated = { ...user, name };
    setUser(updated);
    await persistUser(updated);
  }, [user]);

  // ─── Set phone number locally for Apple users (no external verification) ───
  const setApplePhoneLocal = useCallback(async (phone: string) => {
    if (!user) return;
    const updated = { ...user, phone };
    setUser(updated);
    await persistUser(updated);
  }, [user]);

  // ─── Guest mode ───
  const setGuestMode = useCallback(async () => {
    await storageSet(GUEST_KEY, 'true');
    setIsGuest(true);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user, isLoading, isGuest, serverLinked, waitForServerLink,
        login, loginWithApple, loginWithGoogle, linkESBAccount, applyMembership, setApplePhoneLocal,
        logout, setGuest: setGuestMode, updateName, setBirthday, deleteAccount,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
}
