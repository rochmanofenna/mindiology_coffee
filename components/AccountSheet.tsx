// components/AccountSheet.tsx — account menu opened from the avatar on Home.
// Replaces the old Profile tab (1.0.2).
import { useEffect, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, Modal, Pressable, ScrollView,
  Animated, Alert, Linking, Dimensions, Switch,
} from 'react-native';
import { useRouter } from 'expo-router';
import Constants from 'expo-constants';
import * as WebBrowser from 'expo-web-browser';
import * as Sentry from '@sentry/react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PRIVACY_POLICY_URL, SUPPORT_URL, CONFIG } from '@/constants/config';
import { Colors, Font } from '@/constants/theme';
import { useAuth } from '@/context/AuthContext';
import { useLang, type StringKey } from '@/i18n';
import { getPromoOptIn, setPromoOptIn } from '@/services/api';
import { registerForPushNotifications } from '@/utils/notifications';

const MONTHS = {
  id: ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
};

type Row = {
  label: StringKey; icon: keyof typeof Ionicons.glyphMap;
  route?: string; action?: 'support' | 'privacy'; value?: string; show?: boolean;
};

export function AccountSheet({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { user, logout, deleteAccount, serverLinked } = useAuth();
  const { t, lang, setLang } = useLang();

  // Slide up over a fading backdrop
  const slide = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (visible) {
      slide.setValue(0);
      Animated.spring(slide, { toValue: 1, useNativeDriver: true, tension: 70, friction: 12 }).start();
    }
  }, [visible]);
  const height = Dimensions.get('window').height;
  const translateY = slide.interpolate({ inputRange: [0, 1], outputRange: [height, 0] });

  const go = (fn: () => void) => { onClose(); setTimeout(fn, 220); };

  // Promotions & offers: opt-in only (App Store guideline 4.5.4). Order updates are separate.
  const [promoOn, setPromoOn] = useState<boolean | null>(null);
  useEffect(() => {
    if (!visible || !user || !serverLinked) return;
    getPromoOptIn().then(r => setPromoOn(r.optIn)).catch(() => {});
  }, [visible, user, serverLinked]);
  const togglePromos = async (on: boolean) => {
    setPromoOn(on);
    try {
      await setPromoOptIn(on);
      if (on) registerForPushNotifications().catch(() => {});
    } catch {
      setPromoOn(!on);
      Alert.alert(t('common.failed'), t('common.retry'));
    }
  };

  const birthday = user?.birthday ? `${user.birthday.day} ${MONTHS[lang][user.birthday.month - 1]}` : t('account.add');

  const memberRows: Row[] = [
    { label: 'account.rewards', icon: 'gift-outline', route: '/rewards', show: !!user?.esbLinked && serverLinked },
    { label: 'points.title', icon: 'sparkles-outline', route: '/points', show: true },
    { label: 'profile.memberBarcode', icon: 'barcode-outline', route: '/barcode', show: !!user?.esbLinked },
    { label: 'profile.linkMembership', icon: 'card-outline', route: '/link-membership', show: !!user && serverLinked && !user.esbLinked },
    { label: 'common.orderHistory', icon: 'receipt-outline', route: '/(tabs)/order', show: true },
    { label: 'account.birthday', icon: 'calendar-number-outline', route: '/birthday', value: birthday, show: !!user },
  ];
  const appRows: Row[] = [
    { label: 'home.reservation', icon: 'calendar-outline', route: '/reservation', show: CONFIG.RESERVATIONS_ENABLED },
    { label: 'common.paymentMethods', icon: 'wallet-outline', route: '/payment-methods', show: true },
    { label: 'profile.savedLocations', icon: 'location-outline', route: '/saved-locations', show: !!CONFIG.GOOGLE_PLACES_API_KEY },
    { label: 'common.help', icon: 'help-circle-outline', action: 'support', show: true },
    { label: 'common.privacy', icon: 'shield-checkmark-outline', action: 'privacy', show: true },
  ];

  const press = (r: Row) => {
    if (r.action === 'privacy') {
      // Guideline 5.1.1(i): privacy policy reachable inside the app
      WebBrowser.openBrowserAsync(PRIVACY_POLICY_URL).catch(() => Linking.openURL(PRIVACY_POLICY_URL).catch(() => {}));
      return;
    }
    if (r.action === 'support') {
      WebBrowser.openBrowserAsync(SUPPORT_URL).catch(() => Linking.openURL(SUPPORT_URL).catch(() => {
        Alert.alert(t('common.help'), t('profile.contactUs'));
      }));
      return;
    }
    if (r.route) go(() => router.push(r.route as any));
  };

  const handleLogout = () => go(async () => {
    await logout();
    router.replace('/auth/welcome' as any);
  });

  const handleDelete = () => {
    Alert.alert(t('profile.deleteAccount'), t('profile.deleteConfirm'), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('profile.deleteAccount'),
        style: 'destructive',
        onPress: async () => {
          try {
            await deleteAccount();
            onClose();
            router.replace('/auth/welcome' as any);
          } catch (err: any) {
            if (err?.code === 'ERR_REQUEST_CANCELED') return; // backed out of the Apple prompt
            Sentry.captureException(err, { tags: { context: 'delete_account' } });
            Alert.alert(t('common.failed'), t('profile.deleteFailed'));
          }
        },
      },
    ]);
  };

  const subtitle = user?.memberCode
    ? t('profile.memberCode', { code: user.memberCode })
    : user?.phone
      ? `+${user.phone}`
      : user
        ? t(user.loginMethod === 'google' ? 'profile.signedInGoogle' : 'profile.signedInApple')
        : t('profile.notSignedIn');

  const renderRows = (rows: Row[]) => (
    <View style={styles.group}>
      {rows.filter(r => r.show).map((r, i, arr) => (
        <TouchableOpacity
          key={r.label}
          style={[styles.row, i < arr.length - 1 && styles.rowDivider]}
          onPress={() => press(r)}
          activeOpacity={0.6}
        >
          <Ionicons name={r.icon} size={21} color={Colors.green} />
          <Text style={styles.rowLabel}>{t(r.label)}</Text>
          {r.value ? <Text style={styles.rowValue}>{r.value}</Text> : null}
          <Ionicons name="chevron-forward" size={16} color={Colors.textSoft} />
        </TouchableOpacity>
      ))}
    </View>
  );

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel={t('account.close')} />
      <Animated.View style={[styles.sheet, { paddingBottom: insets.bottom + 12, maxHeight: height - insets.top - 24, transform: [{ translateY }] }]}>
        <View style={styles.handle} />
        <ScrollView showsVerticalScrollIndicator={false} bounces={false}>
          {/* Header */}
          <View style={styles.header}>
            <View style={styles.avatar}>
              {user ? (
                <Text style={styles.avatarLetter}>{(user.name?.trim()?.[0] || '?').toUpperCase()}</Text>
              ) : (
                <Ionicons name="person" size={24} color="#FFFFFF" />
              )}
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.name} numberOfLines={1}>{user?.name || t('profile.guest')}</Text>
              <Text style={styles.sub} numberOfLines={1}>{subtitle}</Text>
            </View>
            <TouchableOpacity style={styles.closeBtn} onPress={onClose} accessibilityLabel={t('account.close')}>
              <Ionicons name="close" size={20} color={Colors.text} />
            </TouchableOpacity>
          </View>

          {renderRows(memberRows)}

          {user && serverLinked && (
            <View style={[styles.group, { marginTop: 12 }]}>
              <View style={[styles.row, { paddingVertical: 12 }]}>
                <Ionicons name="megaphone-outline" size={21} color={Colors.green} />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.rowLabel, { flex: 0 }]}>{t('account.promos')}</Text>
                  <Text style={styles.rowValue}>{t('account.promosHint')}</Text>
                </View>
                <Switch
                  value={!!promoOn}
                  disabled={promoOn === null}
                  onValueChange={togglePromos}
                  trackColor={{ true: Colors.green, false: Colors.border }}
                  accessibilityLabel={t('account.promos')}
                />
              </View>
            </View>
          )}

          {/* Language */}
          <View style={[styles.group, { marginTop: 12 }]}>
            <View style={[styles.row, styles.rowDivider, { paddingVertical: 10 }]}>
              <Ionicons name="language-outline" size={21} color={Colors.green} />
              <Text style={styles.rowLabel}>{t('profile.language')}</Text>
              <View style={styles.langSwitch} accessibilityRole="radiogroup">
                {(['id', 'en'] as const).map(l => (
                  <TouchableOpacity
                    key={l}
                    style={[styles.langOption, lang === l && styles.langOptionActive]}
                    onPress={() => setLang(l)}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: lang === l }}
                    accessibilityLabel={l === 'id' ? 'Bahasa Indonesia' : 'English'}
                  >
                    <Text style={[styles.langText, lang === l && styles.langTextActive]}>{l === 'id' ? 'ID' : 'EN'}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
            {appRows.filter(r => r.show).map((r, i, arr) => (
              <TouchableOpacity
                key={r.label}
                style={[styles.row, i < arr.length - 1 && styles.rowDivider]}
                onPress={() => press(r)}
                activeOpacity={0.6}
              >
                <Ionicons name={r.icon} size={21} color={Colors.green} />
                <Text style={styles.rowLabel}>{t(r.label)}</Text>
                <Ionicons name="chevron-forward" size={16} color={Colors.textSoft} />
              </TouchableOpacity>
            ))}
          </View>

          {/* Sign out / sign in (guests) */}
          <TouchableOpacity style={styles.signOutBtn} onPress={handleLogout} activeOpacity={0.7}>
            <Text style={[styles.signOutText, !user && { color: Colors.green }]}>
              {user ? t('profile.signOut') : t('common.signIn')}
            </Text>
          </TouchableOpacity>
          {/* Guideline 5.1.1(v): account deletion inside the app */}
          {user && (
            <TouchableOpacity style={styles.deleteBtn} onPress={handleDelete} activeOpacity={0.7}>
              <Text style={styles.deleteText}>{t('profile.deleteAccount')}</Text>
            </TouchableOpacity>
          )}
          <Text style={styles.version}>Mindiology v{Constants.expoConfig?.version ?? '1.0.0'}</Text>
        </ScrollView>
      </Animated.View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(6,46,42,0.45)' },
  sheet: {
    position: 'absolute', left: 0, right: 0, bottom: 0,
    backgroundColor: Colors.cream, borderTopLeftRadius: 26, borderTopRightRadius: 26,
    paddingHorizontal: 20, paddingTop: 10,
  },
  handle: { alignSelf: 'center', width: 40, height: 5, borderRadius: 3, backgroundColor: '#D6D0C3', marginBottom: 8 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14 },
  avatar: {
    width: 54, height: 54, borderRadius: 27, backgroundColor: Colors.green,
    alignItems: 'center', justifyContent: 'center', borderWidth: 2, borderColor: Colors.gold,
  },
  avatarLetter: { fontFamily: Font.bold, fontSize: 22, color: '#FFFFFF' },
  name: { fontFamily: Font.display, fontSize: 21, color: Colors.text },
  sub: { fontFamily: Font.regular, fontSize: 13, color: Colors.textSoft, marginTop: 2 },
  closeBtn: {
    width: 40, height: 40, borderRadius: 20, backgroundColor: Colors.parchment,
    alignItems: 'center', justifyContent: 'center',
  },
  group: { backgroundColor: '#FFFFFF', borderRadius: 18, borderWidth: 1, borderColor: Colors.border, paddingHorizontal: 14 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14 },
  rowDivider: { borderBottomWidth: 1, borderBottomColor: '#EFEAE0' },
  rowLabel: { flex: 1, fontFamily: Font.medium, fontSize: 15, color: Colors.text },
  rowValue: { fontFamily: Font.regular, fontSize: 13, color: Colors.textSoft },
  langSwitch: { flexDirection: 'row', backgroundColor: Colors.parchment, borderRadius: 999, padding: 3 },
  langOption: { paddingHorizontal: 13, paddingVertical: 6, borderRadius: 999 },
  langOptionActive: { backgroundColor: '#FFFFFF' },
  langText: { fontFamily: Font.semibold, fontSize: 12, color: Colors.textSoft },
  langTextActive: { color: Colors.green },
  signOutBtn: {
    marginTop: 16, height: 50, borderRadius: 14, borderWidth: 1, borderColor: Colors.border,
    backgroundColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center',
  },
  signOutText: { fontFamily: Font.semibold, fontSize: 15, color: Colors.text },
  deleteBtn: { height: 44, alignItems: 'center', justifyContent: 'center', marginTop: 4 },
  deleteText: { fontFamily: Font.semibold, fontSize: 13, color: Colors.hibiscus },
  version: { textAlign: 'center', fontFamily: Font.regular, fontSize: 11, color: Colors.textSoft, marginTop: 4, marginBottom: 4 },
});
