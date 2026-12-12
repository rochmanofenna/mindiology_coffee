// app/auth/welcome.tsx — Welcome Screen
// Login paths: Sign in with Apple (iOS, primary — Apple Guideline 4.8),
// Sign in with Google (Android; iOS once configured), Guest.
import Constants from 'expo-constants';
import { useState, useEffect } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, Dimensions, Image,
  ActivityIndicator, Alert, Platform,
} from 'react-native';
import { useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as WebBrowser from 'expo-web-browser';
import { PRIVACY_POLICY_URL } from '@/constants/config';
import { Ionicons } from '@expo/vector-icons';
import * as AppleAuthentication from 'expo-apple-authentication';
import * as Haptics from 'expo-haptics';
import { Colors, Font, Spacing } from '@/constants/theme';
import { useAuth, googleSignInSupported } from '@/context/AuthContext';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLang } from '@/i18n';
import { GoogleSignInButton } from '@/components/GoogleSignInButton';

const { width: SCREEN_WIDTH } = Dimensions.get('window');
const BTN_WIDTH = SCREEN_WIDTH - 56;

export default function WelcomeScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { setGuest, loginWithApple, loginWithGoogle } = useAuth();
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
      router.replace('/');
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
      router.replace('/');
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
    await setGuest();
    router.replace('/');
  };

  return (
    <View style={styles.container}>
      <StatusBar style="light" />
      {/* Decorative concentric rings, echoing the lotus icon */}
      <View pointerEvents="none" style={styles.rings}>
        {[0, 1, 2, 3].map((i) => (
          <View key={i} style={[styles.ring, { width: 520 - i * 104, height: 520 - i * 104, borderRadius: (520 - i * 104) / 2 }]} />
        ))}
      </View>

      {/* Language switch — choose before signing in; remembered and applied everywhere */}
      <View style={[styles.langSwitch, { top: insets.top + 14 }]} accessibilityRole="radiogroup">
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

      {/* ─── Top: brand + promise ─── */}
      <View style={[styles.brandSection, { paddingTop: insets.top + 64 }]}>
        <Image source={require('../../assets/icon.png')} style={styles.appIcon} accessibilityLabel="Mindiology" />
        <Text style={styles.headline}>{t('welcome.headline')}</Text>
        <Text style={styles.tagline}>
          {t('welcome.tagline')}
        </Text>
      </View>

      {/* ─── Bottom: auth actions ─── */}
      <View style={[styles.bottomSection, { paddingBottom: insets.bottom + 24 }]}>
        {/* Sign in with Apple — PRIMARY (Apple Guideline 4.8). White style on the dark canvas. */}
        {appleAvailable && (
          <View style={styles.appleWrap}>
            {loadingApple ? (
              <View style={styles.appleLoading}>
                <ActivityIndicator color="#000" size="small" />
                <Text style={styles.appleLoadingText}>{t('welcome.connecting')}</Text>
              </View>
            ) : (
              <AppleAuthentication.AppleAuthenticationButton
                buttonType={AppleAuthentication.AppleAuthenticationButtonType.SIGN_IN}
                buttonStyle={AppleAuthentication.AppleAuthenticationButtonStyle.WHITE}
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

        <TouchableOpacity style={styles.guestBtn} onPress={handleGuest} activeOpacity={0.7} disabled={loadingApple || loadingGoogle}>
          <Text style={styles.guestText}>{t('welcome.guest')}</Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => WebBrowser.openBrowserAsync(PRIVACY_POLICY_URL).catch(() => {})}
          hitSlop={10}
          accessibilityRole="link"
        >
          <Text style={styles.privacyLink}>{t('common.privacy')}</Text>
        </TouchableOpacity>
        <Text style={styles.versionText}>Mindiology v{Constants.expoConfig?.version ?? '1.0.0'}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.greenDeep,
    justifyContent: 'space-between',
    overflow: 'hidden',
  },
  rings: {
    position: 'absolute',
    right: -230,
    top: 170,
    width: 520,
    height: 520,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ring: {
    position: 'absolute',
    borderWidth: 1,
    borderColor: 'rgba(12,107,97,0.75)',
  },

  langSwitch: {
    position: 'absolute',
    right: 20,
    zIndex: 2,
    flexDirection: 'row',
    backgroundColor: 'rgba(255,255,255,0.10)',
    borderRadius: 10,
    padding: 3,
  },
  langOption: { paddingHorizontal: 12, paddingVertical: 5, borderRadius: 8 },
  langOptionActive: { backgroundColor: 'rgba(255,255,255,0.92)' },
  langText: { fontFamily: Font.semibold, fontSize: 12, color: 'rgba(255,255,255,0.75)' },
  langTextActive: { color: Colors.greenDeep },

  // ─── Brand ───
  brandSection: {
    paddingHorizontal: 28,
  },
  appIcon: {
    width: 72,
    height: 72,
    borderRadius: 18,
    marginBottom: 24,
  },
  headline: {
    fontFamily: Font.displayMedium,
    fontSize: 42,
    lineHeight: 46,
    color: '#FFFFFF',
    letterSpacing: -0.8,
  },
  tagline: {
    fontFamily: Font.regular,
    fontSize: 16,
    lineHeight: 24,
    color: '#B9D9D3',
    marginTop: 16,
    maxWidth: 300,
  },

  // ─── Bottom actions ───
  bottomSection: {
    paddingHorizontal: 28,
  },
  appleWrap: {
    width: BTN_WIDTH,
    marginBottom: 12,
  },
  appleBtn: {
    width: BTN_WIDTH,
    height: 54,
  },
  appleLoading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    width: BTN_WIDTH,
    height: 54,
    borderRadius: 14,
    backgroundColor: '#FFFFFF',
  },
  appleLoadingText: {
    fontFamily: Font.semibold,
    fontSize: 16,
    color: '#000',
    marginLeft: 8,
  },
  googleBtn: {
    width: BTN_WIDTH,
    marginBottom: 12,
  },
  guestBtn: {
    width: BTN_WIDTH,
    height: 50,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.28)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  guestText: {
    fontFamily: Font.medium,
    fontSize: 16,
    color: '#FFFFFF',
  },
  privacyLink: {
    fontFamily: Font.medium,
    fontSize: 13,
    color: '#B9D9D3',
    textDecorationLine: 'underline',
    textAlign: 'center',
    marginTop: 18,
  },
  versionText: {
    fontFamily: Font.regular,
    fontSize: 12,
    color: '#7FA9A2',
    marginTop: 8,
    textAlign: 'center',
  },
});
