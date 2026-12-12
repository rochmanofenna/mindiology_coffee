// app/(tabs)/profile.tsx — Profile Screen
import { useEffect } from 'react';
import { View, Text, ScrollView, TouchableOpacity, StyleSheet, Linking, Alert } from 'react-native';
import { useRouter } from 'expo-router';
import Constants from 'expo-constants';
import * as WebBrowser from 'expo-web-browser';
import { PRIVACY_POLICY_URL, SUPPORT_URL, CONFIG } from '@/constants/config';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { Colors, Font, Spacing } from '@/constants/theme';
import * as Sentry from '@sentry/react-native';
import { useAuth } from '@/context/AuthContext';
import { useOrder } from '@/context/OrderContext';
import { STORES } from '@/constants/stores';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLang, type StringKey } from '@/i18n';

type SettingItem = { label: StringKey; icon: keyof typeof Ionicons.glyphMap; route?: string; action?: 'support' | 'privacy'; key?: string };

const SETTINGS: SettingItem[] = [
  { label: 'profile.memberBarcode', icon: 'barcode-outline', route: '/barcode', key: 'barcode' },
  { label: 'profile.linkMembership', icon: 'card-outline', route: '/link-membership', key: 'link' },
  { label: 'common.orderHistory', icon: 'receipt-outline', route: '/(tabs)/order' },
  { label: 'home.reservation', icon: 'calendar-outline', route: '/reservation', key: 'reservation' },
  { label: 'common.paymentMethods', icon: 'card-outline', route: '/payment-methods' },
  { label: 'profile.savedLocations', icon: 'location-outline', route: '/saved-locations', key: 'locations' },
  { label: 'common.help', icon: 'help-circle-outline', action: 'support' },
  { label: 'common.privacy', icon: 'shield-checkmark-outline', action: 'privacy' },
];

type TierKey = 'Perunggu' | 'Perak' | 'Emas';
const TIER_LABEL: Record<TierKey, StringKey> = { Perunggu: 'tier.bronze', Perak: 'tier.silver', Emas: 'tier.gold' };

const TIER_GRADIENTS: Record<TierKey, [string, string]> = {
  Perunggu: ['#CD7F32', '#E8B878'],
  Perak: ['#C0C0C0', '#E8E8E8'],
  Emas: ['#E0A23A', '#F5E6B8'],
};

const TIER_TEXT_COLORS: Record<TierKey, string> = {
  Perunggu: '#CD7F32',
  Perak: '#A0A0A0',
  Emas: '#E0A23A',
};

export default function ProfileScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { user, logout, deleteAccount, serverLinked } = useAuth();
  const { t, lang, setLang } = useLang();
  const { orderHistory, fetchHistory, activeOrders } = useOrder();
  const points = user?.points || 0;
  const tier: TierKey = user?.tier || 'Perunggu';
  const orderCount = activeOrders.length + orderHistory.length;

  // Fetch order history on mount if user is logged in
  useEffect(() => {
    if (user && (serverLinked || user.authkey)) fetchHistory(user.authkey);
  }, [user?.authkey, serverLinked]);

  const openMaps = (lat: number, lng: number, name: string) => {
    Linking.openURL(`https://maps.google.com/?q=${lat},${lng}`);
  };

  const handleSettingPress = (item: SettingItem) => {
    if (item.key === 'barcode' && !user) {
      Alert.alert(t('profile.signInRequired'), t('profile.signInForBarcode'), [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('common.signIn'), onPress: () => router.replace('/auth/welcome' as any) },
      ]);
      return;
    }
    if (item.action === 'privacy') {
      // Guideline 5.1.1(i): privacy policy reachable inside the app (in-app browser)
      WebBrowser.openBrowserAsync(PRIVACY_POLICY_URL).catch(() => Linking.openURL(PRIVACY_POLICY_URL).catch(() => {}));
      return;
    }
    if (item.action === 'support') {
      // In-app support page (works without a configured Mail account)
      WebBrowser.openBrowserAsync(SUPPORT_URL).catch(() => Linking.openURL(SUPPORT_URL).catch(() => {
        Alert.alert(t('common.help'), t('profile.contactUs'));
      }));
      return;
    }
    if (item.route) {
      router.push(item.route as any);
    }
  };

  const handleLogout = async () => {
    await logout();
    router.replace('/auth/welcome' as any);
  };

  const handleDeleteAccount = () => {
    Alert.alert(
      t('profile.deleteAccount'),
      t('profile.deleteConfirm'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('profile.deleteAccount'),
          style: 'destructive',
          onPress: async () => {
            try {
              await deleteAccount();
              router.replace('/auth/welcome' as any);
            } catch (err: any) {
              if (err?.code === 'ERR_REQUEST_CANCELED') return; // user backed out of the Apple prompt
              Sentry.captureException(err, { tags: { context: 'delete_account' } });
              Alert.alert(t('common.failed'), t('profile.deleteFailed'));
            }
          },
        },
      ]
    );
  };

  return (
    <ScrollView style={styles.container} showsVerticalScrollIndicator={false}>
      <View style={[styles.header, { paddingTop: insets.top + 8 }]}>
        <Text style={styles.title}>{t('tab.profile')}</Text>
      </View>

      {/* Avatar */}
      <View style={styles.avatarSection}>
        <View style={styles.avatarShadow}>
          <LinearGradient colors={TIER_GRADIENTS[tier]} style={styles.avatarRing}>
            <View style={styles.avatarInnerRing}>
              <LinearGradient colors={[Colors.green, Colors.greenLight]} style={styles.avatar}>
                <Text style={styles.avatarLetter}>{(user?.name?.[0] || 'T').toUpperCase()}</Text>
              </LinearGradient>
            </View>
          </LinearGradient>
        </View>
        <Text style={styles.name}>{user?.name || t('profile.guest')}</Text>
        <Text style={styles.memberSince}>{user?.memberCode ? t('profile.memberCode', { code: user.memberCode }) : user?.phone ? `+${user.phone}` : user ? t(user.loginMethod === 'google' ? 'profile.signedInGoogle' : 'profile.signedInApple') : t('profile.notSignedIn')}</Text>

        {/* Points/tier only when ESB actually gave us a balance (needs ESB Loop access). */}
        {user?.esbLinked && points > 0 ? (
        <View style={styles.statRow}>
          <View style={styles.stat}>
            <Text style={styles.statNum}>{points}</Text>
            <Text style={styles.statLabel}>{t('profile.points')}</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.stat}>
            <Text style={[styles.statNum, { color: TIER_TEXT_COLORS[tier], fontSize: tier.length > 5 ? 18 : 28 }]} numberOfLines={1} adjustsFontSizeToFit>{t(TIER_LABEL[tier] ?? 'tier.bronze')}</Text>
            <Text style={styles.statLabel}>{t('profile.tier')}</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.stat}>
            <Text style={styles.statNum}>{user ? String(orderCount) : '0'}</Text>
            <Text style={styles.statLabel}>{t('profile.orders')}</Text>
          </View>
        </View>
        ) : null}
      </View>

      {/* Settings */}
      <View style={styles.settingsList}>
        {/* Language switch — applies everywhere immediately and is remembered */}
        <View style={styles.settingRow}>
          <View style={styles.settingIconWrap}>
            <Ionicons name="language-outline" size={20} color={Colors.green} />
          </View>
          <Text style={styles.settingLabel}>{t('profile.language')}</Text>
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
                <Text style={[styles.langOptionText, lang === l && styles.langOptionTextActive]}>{l === 'id' ? 'ID' : 'EN'}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
        {SETTINGS.filter(item =>
          (item.key !== 'barcode' || !!user?.esbLinked) &&            // membership needs an ESB-linked account
          (item.key !== 'link' || (!!user && serverLinked && !user.esbLinked)) && // optional membership linking
          (item.key !== 'locations' || !!CONFIG.GOOGLE_PLACES_API_KEY) && // saved addresses only matter for delivery
          (item.key !== 'reservation' || CONFIG.RESERVATIONS_ENABLED),
        ).map((item, i) => (
          <TouchableOpacity key={i} style={styles.settingRow} activeOpacity={0.6} onPress={() => handleSettingPress(item)}>
            <View style={styles.settingIconWrap}>
              <Ionicons name={item.icon as any} size={20} color={Colors.green} />
            </View>
            <Text style={styles.settingLabel}>{t(item.label)}</Text>
            <Ionicons name="chevron-forward" size={16} color={Colors.brownLight + '88'} />
          </TouchableOpacity>
        ))}
      </View>

      {/* Store Locations */}
      <View style={styles.storesSection}>
        <Text style={styles.storesTitle}>{t('common.ourLocations')}</Text>
        {STORES.map((store, i) => (
          <View key={i} style={styles.storeCard}>
            <View style={styles.storeTop}>
              <View style={styles.storePin}>
                <Ionicons name="location" size={18} color={Colors.green} />
              </View>
              <View style={styles.storeInfo}>
                <Text style={styles.storeName}>{store.name}</Text>
                <Text style={styles.storeAddr}>{store.addr}</Text>
                <Text style={styles.storeHours}>{store.hours} WIB</Text>
              </View>
            </View>
            <TouchableOpacity
              style={styles.naviBtn}
              activeOpacity={0.7}
              onPress={() => openMaps(store.lat, store.lng, store.name)}
            >
              <View style={styles.naviBtnCircle}>
                <Ionicons name="navigate" size={14} color={Colors.green} />
              </View>
              <Text style={styles.naviBtnText}>{t('common.navigate')}</Text>
            </TouchableOpacity>
          </View>
        ))}
      </View>

      {/* Delete Account — Apple requires this per Guideline 4 */}
      {user && (
        <TouchableOpacity style={styles.deleteBtn} activeOpacity={0.7} onPress={handleDeleteAccount}>
          <Ionicons name="trash-outline" size={18} color={Colors.hibiscus} />
          <Text style={styles.deleteText}>{t('profile.deleteAccount')}</Text>
        </TouchableOpacity>
      )}

      {/* Logout — guests see "Masuk" instead (same handler: clears guest mode, returns to welcome) */}
      <TouchableOpacity style={styles.logoutBtn} activeOpacity={0.7} onPress={handleLogout}>
        <Ionicons name={user ? 'log-out-outline' : 'log-in-outline'} size={18} color={user ? Colors.hibiscus : Colors.green} />
        <Text style={[styles.logoutText, !user && { color: Colors.green }]}>{user ? t('profile.signOut') : t('common.signIn')}</Text>
      </TouchableOpacity>

      <Text style={styles.version}>Mindiology v{Constants.expoConfig?.version ?? '1.0.0'}</Text>
      <View style={{ height: 100 }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.cream },
  header: { paddingHorizontal: Spacing.xxl },
  title: { fontFamily: Font.displayBold, fontSize: 28, color: Colors.text, marginBottom: 18 },

  // Avatar
  avatarSection: { alignItems: 'center', paddingBottom: 20 },
  avatarShadow: { borderRadius: 38, shadowColor: '#000', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.12, shadowRadius: 12, elevation: 4, marginBottom: 12 },
  avatarRing: { width: 76, height: 76, borderRadius: 38, alignItems: 'center', justifyContent: 'center' },
  avatarInnerRing: { width: 68, height: 68, borderRadius: 34, backgroundColor: Colors.white, alignItems: 'center', justifyContent: 'center' },
  avatar: { width: 60, height: 60, borderRadius: 30, alignItems: 'center', justifyContent: 'center' },
  avatarLetter: { fontFamily: Font.extrabold, fontSize: 24, color: '#fff' },
  name: { fontFamily: Font.bold, fontSize: 20, color: Colors.text, marginBottom: 4 },
  memberSince: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft, marginBottom: 16 },

  // Stats
  statRow: { alignSelf: 'stretch', flexDirection: 'row', alignItems: 'center', backgroundColor: Colors.white, borderRadius: 16, padding: 18, marginHorizontal: Spacing.xxl, shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.06, shadowRadius: 8, elevation: 2 },
  stat: { flex: 1, alignItems: 'center' },
  statNum: { fontFamily: Font.extrabold, fontSize: 28, color: Colors.green },
  statLabel: { fontFamily: Font.semibold, fontSize: 9, color: Colors.textSoft, marginTop: 4, letterSpacing: 1 },
  statDivider: { width: 1, height: 36, backgroundColor: '#ECE7DC' },

  // Settings
  settingsList: { paddingHorizontal: Spacing.xxl, marginTop: 24 },
  settingRow: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: '#ECE7DC' },
  settingIconWrap: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.greenMint },
  settingLabel: { fontFamily: Font.medium, flex: 1, fontSize: 14, color: Colors.text },
  langSwitch: { flexDirection: 'row', backgroundColor: '#ECE7DC', borderRadius: 10, padding: 3 },
  langOption: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: 8 },
  langOptionActive: { backgroundColor: Colors.white, shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.08, shadowRadius: 3, elevation: 1 },
  langOptionText: { fontFamily: Font.semibold, fontSize: 13, color: Colors.textSoft },
  langOptionTextActive: { color: Colors.green },

  // Stores
  storesSection: { paddingHorizontal: Spacing.xxl, marginTop: 28 },
  storesTitle: { fontFamily: Font.displayBold, fontSize: 22, color: Colors.text, marginBottom: 14 },
  storeCard: { backgroundColor: Colors.white, borderRadius: 14, padding: 16, marginBottom: 10, borderLeftWidth: 3, borderLeftColor: '#E0A23A', shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.08, shadowRadius: 12, elevation: 3 },
  storeTop: { flexDirection: 'row', gap: 12, marginBottom: 12 },
  storePin: { width: 36, height: 36, borderRadius: 10, backgroundColor: Colors.greenMint, alignItems: 'center', justifyContent: 'center' },
  storeInfo: { flex: 1 },
  storeName: { fontFamily: Font.bold, fontSize: 14, color: Colors.text, marginBottom: 3 },
  storeAddr: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft, lineHeight: 17, marginBottom: 4 },
  storeHours: { fontFamily: Font.semibold, fontSize: 12, color: Colors.green },
  naviBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 10, borderTopWidth: 1, borderTopColor: '#ECE7DC' },
  naviBtnCircle: { width: 28, height: 28, borderRadius: 14, backgroundColor: Colors.greenMint, alignItems: 'center', justifyContent: 'center' },
  naviBtnText: { fontFamily: Font.semibold, fontSize: 13, color: Colors.green },

  // Logout
  deleteBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, marginHorizontal: Spacing.xxl, marginTop: 28, padding: 14, borderRadius: 14, backgroundColor: Colors.hibiscusLight },
  deleteText: { color: Colors.hibiscus, fontSize: 14, fontFamily: Font.semibold },
  logoutBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, marginHorizontal: Spacing.xxl, marginTop: 12, padding: 14, borderRadius: 14, borderWidth: 1.5, borderColor: Colors.hibiscus + '33' },
  logoutText: { color: Colors.hibiscus, fontSize: 14, fontWeight: '600' },
  version: { textAlign: 'center', fontSize: 11, color: Colors.textSoft + '88', marginTop: 16 },
});
