// app/auth/welcome.tsx — Welcome Screen
// Login paths: Sign in with Apple (iOS, primary — Apple Guideline 4.8),
// Sign in with Google (Android; iOS once configured), Guest.
import Constants from 'expo-constants';
import { useState, useEffect, useMemo } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, Dimensions, Image,
  ActivityIndicator, Alert, Platform, ScrollView,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as WebBrowser from 'expo-web-browser';
import { PRIVACY_POLICY_URL } from '@/constants/config';
import * as AppleAuthentication from 'expo-apple-authentication';
import * as Haptics from 'expo-haptics';
import { Colors, Font } from '@/constants/theme';
import { useAuth, googleSignInSupported } from '@/context/AuthContext';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLang } from '@/i18n';
import { GoogleSignInButton } from '@/components/GoogleSignInButton';
import { useBranch } from '@/context/BranchContext';
import { STORES } from '@/constants/stores';

const { width: SCREEN_WIDTH } = Dimensions.get('window');
const BTN_WIDTH = SCREEN_WIDTH - 48;

export default function WelcomeScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { setGuest, loginWithApple, loginWithGoogle, waitForServerLink } = useAuth();
  const { from } = useLocalSearchParams<{ from?: string }>();
  const fromCart = from === 'cart' && router.canGoBack();
  const done = async () => {
    if (!fromCart) { router.replace('/'); return; }
    // The order is saved to the account and may use its membership, so give the server a moment.
    await waitForServerLink(5000);
    router.back();
  };
  const { t, lang, setLang } = useLang();
  const [loadingApple, setLoadingApple] = useState(false);
  const [appleAvailable, setAppleAvailable] = useState(false);
  const [loadingGoogle, setLoadingGoogle] = useState(false);
  const googleAvailable = googleSignInSupported;

  useEffect(() => {
    if (Platform.OS === 'ios') {
      AppleAuthentication.isAvailableAsync().then(setAppleAvailable).catch(() => {});
    }
  }, []);

  const handleAppleSignIn = async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    setLoadingApple(true);
    try {
      await loginWithApple();
      await done();
    } catch (err: any) {
      if (err?.code === 'ERR_REQUEST_UNKNOWN') {
        // iOS couldn't start Sign in with Apple (usually no Apple ID / iCloud on the device).
        Alert.alert(t('welcome.signInFailed'), t('welcome.appleUnavailableBody'));
      } else if (err?.code !== 'ERR_REQUEST_CANCELED') {
        Alert.alert(t('welcome.signInFailed'), t('welcome.signInFailedBody'));
      }
    } finally {
      setLoadingApple(false);
    }
  };

  const handleGoogleSignIn = async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    setLoadingGoogle(true);
    try {
      await loginWithGoogle();
      await done();
    } catch (err: any) {
      if (err?.code !== 'ERR_REQUEST_CANCELED') {
        Alert.alert(t('welcome.signInFailed'), t('welcome.signInFailedBodyGoogle'));
      }
    } finally {
      setLoadingGoogle(false);
    }
  };

  const handleGuest = async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    if (fromCart) { router.back(); return; }
    await setGuest();
    router.replace('/');
  };

  // Real photos only: the outlet's own menu photos once loaded, storefronts until then.
  const { allItems } = useBranch();
  const foodPhotos = useMemo(() => {
    const withImg = allItems.filter(i => i.imageUrl);
    const picks = [...withImg.filter(i => i.rec), ...withImg.filter(i => !i.rec)].slice(0, 3);
    return picks.length === 3 ? picks.map(i => ({ uri: i.imageUrl })) : null;
  }, [allItems]);
  const tiles = foodPhotos ?? [STORES[0].photo, STORES[2].photo, STORES[4].photo];
  const busy = loadingApple || loadingGoogle;

  return (
    <View style={styles.container}>
      <StatusBar style="dark" />
      <ScrollView
        contentContainerStyle={[styles.scroll, { paddingTop: insets.top + 12, paddingBottom: insets.bottom + 20 }]}
        showsVerticalScrollIndicator={false}
        bounces={false}
      >
        {/* Brand + language */}
        <View style={styles.topRow}>
          <View style={styles.brand}>
            <Image source={require('../../assets/icon.png')} style={styles.appIcon} accessibilityLabel="" />
            <Text style={styles.brandName}>Mindiology</Text>
          </View>
          <View style={styles.langSwitch} accessibilityRole="radiogroup">
            {(['id', 'en'] as const).map(l => (
              <TouchableOpacity
                key={l}
                onPress={() => setLang(l)}
                style={[styles.langOption, lang === l && styles.langOptionActive]}
                accessibilityRole="radio"
                accessibilityState={{ checked: lang === l }}
                accessibilityLabel={l === 'id' ? 'Bahasa Indonesia' : 'English'}
              >
                <Text style={[styles.langText, lang === l && styles.langTextActive]}>{l === 'id' ? 'ID' : 'EN'}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        {/* Photo collage */}
        <View style={styles.collage}>
          {tiles.map((src, i) => (
            <View key={i} style={[styles.tile, i === 1 && styles.tileMid]}>
              {src ? <Image source={src as any} style={styles.tileImg} /> : null}
            </View>
          ))}
        </View>

        {/* Promise */}
        <Text style={styles.headline}>{t('welcome.headline')}</Text>
        <Text style={styles.tagline}>{t('welcome.tagline')}</Text>

        <View style={{ flex: 1, minHeight: 24 }} />

        {/* Account: Apple/Google sign-in creates the account on first use */}
        <Text style={styles.authTitle}>{t(fromCart ? 'welcome.signInToFinish' : 'welcome.createOrSignIn')}</Text>

        {/* Sign in with Apple — PRIMARY (Guideline 4.8) */}
        {appleAvailable && (
          <View style={styles.appleWrap}>
            {loadingApple ? (
              <View style={styles.appleLoading}>
                <ActivityIndicator color="#FFFFFF" size="small" />
                <Text style={styles.appleLoadingText}>{t('welcome.connecting')}</Text>
              </View>
            ) : (
              <AppleAuthentication.AppleAuthenticationButton
                buttonType={AppleAuthentication.AppleAuthenticationButtonType.CONTINUE}
                buttonStyle={AppleAuthentication.AppleAuthenticationButtonStyle.BLACK}
                cornerRadius={14}
                style={styles.appleBtn}
                onPress={handleAppleSignIn}
              />
            )}
          </View>
        )}

        {/* Sign in with Google: Android, and iOS once a Google iOS client ID is configured */}
        {googleAvailable && (
          <GoogleSignInButton
            label={t('welcome.google')}
            loadingLabel={t('welcome.connecting')}
            loading={loadingGoogle}
            onPress={handleGoogleSignIn}
            style={styles.googleBtn}
          />
        )}

        <Text style={styles.newHere}>{t('welcome.newHere')}</Text>

        <TouchableOpacity style={styles.guestBtn} onPress={handleGuest} activeOpacity={0.7} disabled={busy}>
          <Text style={styles.guestText}>{t(fromCart ? 'welcome.backToCart' : 'welcome.guest')}</Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => WebBrowser.openBrowserAsync(PRIVACY_POLICY_URL).catch(() => {})}
          hitSlop={10}
          accessibilityRole="link"
        >
          <Text style={styles.privacyLink}>
            {t('common.privacy')} · v{Constants.expoConfig?.version ?? '1.0.0'}
          </Text>
        </TouchableOpacity>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.cream },
  scroll: { flexGrow: 1, paddingHorizontal: 24 },

  topRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  appIcon: { width: 40, height: 40, borderRadius: 11 },
  brandName: { fontFamily: Font.display, fontSize: 22, color: Colors.greenDeep, letterSpacing: -0.3 },
  langSwitch: { flexDirection: 'row', backgroundColor: Colors.parchment, borderRadius: 999, padding: 3 },
  langOption: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999 },
  langOptionActive: { backgroundColor: '#FFFFFF' },
  langText: { fontFamily: Font.semibold, fontSize: 12, color: Colors.textSoft },
  langTextActive: { color: Colors.green },

  collage: { flexDirection: 'row', gap: 10, marginTop: 26 },
  tile: {
    flex: 1, aspectRatio: 0.8, borderRadius: 18, overflow: 'hidden', backgroundColor: Colors.parchment,
  },
  tileMid: { marginTop: 22, marginBottom: -22 },
  tileImg: { width: '100%', height: '100%', resizeMode: 'cover' },

  headline: {
    fontFamily: Font.display, fontSize: 36, lineHeight: 41, color: Colors.text,
    letterSpacing: -0.6, marginTop: 44,
  },
  tagline: { fontFamily: Font.regular, fontSize: 15, lineHeight: 22, color: Colors.textSoft, marginTop: 12 },

  authTitle: { fontFamily: Font.semibold, fontSize: 14, color: Colors.text, textAlign: 'center', marginBottom: 12 },
  appleWrap: { width: BTN_WIDTH, marginBottom: 10, alignSelf: 'center' },
  appleBtn: { width: BTN_WIDTH, height: 52 },
  appleLoading: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    width: BTN_WIDTH, height: 52, borderRadius: 14, backgroundColor: '#000000',
  },
  appleLoadingText: { fontFamily: Font.semibold, fontSize: 16, color: '#FFFFFF', marginLeft: 8 },
  googleBtn: { width: BTN_WIDTH, alignSelf: 'center', marginBottom: 10, borderWidth: 1, borderColor: Colors.border },
  newHere: {
    fontFamily: Font.regular, fontSize: 12, lineHeight: 18, color: Colors.textSoft,
    textAlign: 'center', marginTop: 2, paddingHorizontal: 12,
  },
  guestBtn: { height: 46, alignItems: 'center', justifyContent: 'center', marginTop: 6 },
  guestText: { fontFamily: Font.semibold, fontSize: 15, color: Colors.green },
  privacyLink: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft, textAlign: 'center', marginTop: 4 },
});
