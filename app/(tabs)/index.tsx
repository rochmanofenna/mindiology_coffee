// app/(tabs)/index.tsx — Home Screen ("Lotus" design: teal from the app icon, warm paper, one saffron accent)
// Order of importance, top to bottom: where you're ordering from → your live order → what to order.
import { useRef, useEffect, useState, useCallback, useMemo } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, StyleSheet, Image,
  Animated, RefreshControl, Modal, TextInput, Alert, Platform,
} from 'react-native';
import { useRouter } from 'expo-router';
import { CONFIG } from '@/constants/config';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Colors, Font, fmtPrice } from '@/constants/theme';
import { useCart } from '@/context/CartContext';
import { useAuth } from '@/context/AuthContext';
import { useBranch } from '@/context/BranchContext';
import { isCashierOrder, useOrder, OrderStatus } from '@/context/OrderContext';
import { STORES } from '@/constants/stores';
import { PressableCard } from '@/components/PressableCard';
import { BranchBottomSheet } from '@/components/BranchBottomSheet';
import { SkeletonLoader } from '@/components/SkeletonLoader';
import { titleCase } from '@/utils/formatting';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLang, type StringKey } from '@/i18n';

const LIVE_STATUS: Partial<Record<OrderStatus, { label: StringKey; step: number }>> = {
  waiting_payment: { label: 'live.waitingPayment', step: 0 },
  received: { label: 'live.received', step: 1 },
  processing: { label: 'live.received', step: 1 }, // no "preparing" step any more (orderTiming.ts)
  ready: { label: 'live.ready', step: 3 },
};

function RecCard({ item, onTap, onAdd }: { item: any; onTap: () => void; onAdd: () => void }) {
  const addScale = useRef(new Animated.Value(1)).current;

  const handleAdd = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    Animated.sequence([
      Animated.spring(addScale, { toValue: 0.88, useNativeDriver: true, speed: 60, bounciness: 0 }),
      Animated.spring(addScale, { toValue: 1, useNativeDriver: true, speed: 30, bounciness: 10 }),
    ]).start();
    onAdd();
  };

  return (
    <PressableCard style={styles.recCard} onPress={onTap} haptic>
      <View style={styles.recImageWrap}>
        {item.imageUrl ? (
          <Image source={{ uri: item.imageUrl }} style={styles.recImage} />
        ) : (
          <View style={styles.recPlaceholder}>
            <Ionicons name="cafe-outline" size={30} color={Colors.textSoft} />
          </View>
        )}
      </View>
      <View style={styles.recInfo}>
        <Text style={styles.recName} numberOfLines={2}>{titleCase(item.name)}</Text>
        <View style={styles.recBottom}>
          <Text style={styles.recPrice}>{fmtPrice(item.price)}</Text>
          <Animated.View style={{ transform: [{ scale: addScale }] }}>
            <TouchableOpacity
              style={styles.recAddBtn}
              onPress={handleAdd}
              activeOpacity={0.85}
              accessibilityLabel={`Tambah ${titleCase(item.name)}`}
            >
              <Ionicons name="add" size={18} color="#fff" />
            </TouchableOpacity>
          </Animated.View>
        </View>
      </View>
    </PressableCard>
  );
}

export default function HomeScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { user, updateName } = useAuth();
  const { t } = useLang();
  const { activeOrders } = useOrder();
  const { quickAdd, cartCount } = useCart();
  const { loading, error, allItems, branch, menu, tabGroups, reload, setBranchCode, currentBranchCode, isOpen, todayHours, opensLabel } = useBranch();

  // Chef picks, falling back to items that have photos
  const available = allItems.filter(i => !i.soldOut);
  const rawRecs = available.filter(i => i.rec);
  const recs = rawRecs.length > 0 ? rawRecs.slice(0, 8) : available.filter(i => i.imageUrl).slice(0, 8);

  // Category chips: the branch's real ESB categories, in menu order
  const categories = useMemo(() => {
    const keys = tabGroups.flatMap(g => g.categories);
    return keys
      .map(k => ({ key: k, label: menu[k]?.label, count: menu[k]?.items?.length ?? 0 }))
      .filter(c => c.label && c.count > 0)
      .slice(0, 10);
  }, [tabGroups, menu]);

  // Most recent order that is still in progress
  const liveOrder = activeOrders.find(o => LIVE_STATUS[o.status]);
  const live = !liveOrder ? undefined
    : isCashierOrder(liveOrder) && liveOrder.status === 'received'
      ? { label: 'live.showQr' as StringKey, step: 0 } // not on the POS until the cashier scans it
      : LIVE_STATUS[liveOrder.status];

  const store = STORES.find(s => s.branchCode === currentBranchCode);
  const branchDisplayName = store?.shortName || branch?.branchName || 'Mindiology';

  // Branch bottom sheet
  const [showBranchSheet, setShowBranchSheet] = useState(false);

  // Name prompt — show once when name equals phone (ESB OTP doesn't return name)
  const needsName = !!user && user.name === user.phone;
  const [showNamePrompt, setShowNamePrompt] = useState(false);
  const [nameInput, setNameInput] = useState('');
  useEffect(() => {
    if (needsName) setShowNamePrompt(true);
  }, [needsName]);

  const handleNameSubmit = async () => {
    const trimmed = nameInput.trim();
    if (!trimmed) return;
    await updateName(trimmed);
    setShowNamePrompt(false);
  };

  // Pull-to-refresh
  const [refreshing, setRefreshing] = useState(false);
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    await reload();
    setRefreshing(false);
  }, [reload]);

  // Gentle fade-in once data is ready
  const fade = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!loading) Animated.timing(fade, { toValue: 1, duration: 350, useNativeDriver: true }).start();
  }, [loading]);

  const tap = (fn: () => void) => () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    fn();
  };

  // ---------- Error state ----------
  if (error && allItems.length === 0) {
    return (
      <ScrollView
        style={styles.container}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.errorContainer}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor={Colors.green} colors={[Colors.green]} />
        }
      >
        <View style={styles.errorCard}>
          <Ionicons name="cloud-offline-outline" size={48} color={Colors.textSoft} />
          <Text style={styles.errorTitle}>{t('home.errorTitle')}</Text>
          <Text style={styles.errorDesc}>{error}</Text>
          <TouchableOpacity style={styles.errorRetryBtn} onPress={handleRefresh}>
            <Ionicons name="refresh" size={18} color="#fff" />
            <Text style={styles.errorRetryText}>{t('common.retry')}</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    );
  }

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={{ paddingTop: insets.top + 12, paddingBottom: 120 }}
      showsVerticalScrollIndicator={false}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor={Colors.green} colors={[Colors.green]} />
      }
    >
      {/* ── Header ── */}
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <Image source={require('../../assets/icon.png')} style={styles.headerIcon} />
          <Text style={styles.brandTitle}>Mindiology</Text>
        </View>
        {/* Member barcode only for accounts actually linked to ESB membership */}
        {user?.esbLinked ? (
          <TouchableOpacity
            style={styles.roundBtn}
            onPress={tap(() => router.push('/barcode' as any))}
            accessibilityLabel={t('home.memberBarcode')}
          >
            <Ionicons name="barcode-outline" size={20} color={Colors.green} />
          </TouchableOpacity>
        ) : null}
      </View>

      {/* ── Where you're ordering from ── */}
      <View style={styles.branchCard}>
        <TouchableOpacity style={styles.branchRow} onPress={tap(() => setShowBranchSheet(true))} activeOpacity={0.7}>
          <View style={styles.branchPin}>
            <Ionicons name="location-outline" size={18} color={Colors.green} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.branchLabel}>{t('home.pickupAt')}</Text>
            <Text style={styles.branchName}>{branchDisplayName}</Text>
            {!isOpen ? (
              <Text style={[styles.branchHours, { color: Colors.hibiscus }]}>{t('home.closed')}{opensLabel ? ` · ${opensLabel}` : ''}</Text>
            ) : (todayHours || store?.hours) ? (
              <Text style={styles.branchHours}>{t('home.openHours', { hours: todayHours || store?.hours || '' })}</Text>
            ) : null}
          </View>
          <Ionicons name="chevron-forward" size={18} color={Colors.textSoft} />
        </TouchableOpacity>
        <TouchableOpacity style={styles.orderBtn} onPress={tap(() => router.push('/menu' as any))} activeOpacity={0.85}>
          <Text style={styles.orderBtnText}>{isOpen ? t('common.orderNow') : t('common.seeMenu')}</Text>
          <Ionicons name="arrow-forward" size={18} color="#fff" />
        </TouchableOpacity>
      </View>

      {/* ── Live order (only when there is one) ── */}
      {liveOrder && live && (
        <TouchableOpacity
          style={styles.liveCard}
          activeOpacity={0.9}
          onPress={tap(() => router.push('/(tabs)/order' as any))}
        >
          <View style={styles.liveTop}>
            <View style={{ flex: 1 }}>
              <Text style={styles.liveEyebrow}>
                {t('home.activeOrder')}{liveOrder.queueNum ? ` · ${liveOrder.queueNum}` : ''}
              </Text>
              <Text style={styles.liveTitle}>{t(live.label)}</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color="#9CCFC6" />
          </View>
          <View style={styles.liveBar}>
            {[1, 2, 3].map(n => (
              <View key={n} style={[styles.liveSeg, n <= live.step && styles.liveSegOn]} />
            ))}
          </View>
        </TouchableOpacity>
      )}

      <Animated.View style={{ opacity: fade }}>
        {/* ── Categories ── */}
        {categories.length > 0 && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipsRow}>
            {categories.map(c => (
              <TouchableOpacity
                key={c.key}
                style={styles.chip}
                activeOpacity={0.8}
                onPress={tap(() => router.push({ pathname: '/menu', params: { cat: c.key } } as any))}
              >
                <Text style={styles.chipLabel}>{titleCase(c.label)}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
        )}

        {/* ── Chef picks ── */}
        <View style={styles.section}>
          <View style={styles.sectionHead}>
            <Text style={styles.sectionTitle}>{t('home.chefPicks')}</Text>
            <TouchableOpacity onPress={tap(() => router.push('/menu' as any))} hitSlop={10}>
              <Text style={styles.sectionLink}>{t('home.seeMenuLink')}</Text>
            </TouchableOpacity>
          </View>
          {loading ? (
            <SkeletonLoader variant="card" count={3} gap={12} style={{ paddingLeft: 20 }} />
          ) : (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.recScroll}>
              {recs.map(item => (
                <RecCard
                  key={item.id}
                  item={item}
                  onTap={() => router.push(`/item/${item.id}`)}
                  onAdd={() => quickAdd(item)}
                />
              ))}
            </ScrollView>
          )}
        </View>

        {/* ── More ── */}
        {(CONFIG.RESERVATIONS_ENABLED || user?.esbLinked) && (
        <View style={styles.moreRow}>
          {CONFIG.RESERVATIONS_ENABLED && (<View style={{ flex: 1 }}>
            <PressableCard style={styles.moreCard} onPress={() => router.push('/reservation' as any)} haptic>
            <Ionicons name="calendar-outline" size={22} color={Colors.green} />
            <Text style={styles.moreTitle}>{t('home.reservation')}</Text>
            <Text style={styles.moreSub}>{t('home.bookTable')}</Text>
            </PressableCard>
          </View>)}
          {user?.esbLinked ? (
            <View style={{ flex: 1 }}>
              <PressableCard style={styles.moreCard} onPress={() => router.push('/barcode' as any)} haptic>
              <Ionicons name="star-outline" size={22} color={Colors.green} />
              <Text style={styles.moreTitle}>{t('home.member')}</Text>
              <Text style={styles.moreSub}>{t('home.pointsBarcode')}</Text>
              </PressableCard>
            </View>
          ) : null}
        </View>
        )}
      </Animated.View>

      {/* Branch bottom sheet */}
      <BranchBottomSheet
        visible={showBranchSheet}
        onClose={() => setShowBranchSheet(false)}
        onSelect={(s) => {
          const go = () => { setBranchCode(s.branchCode); setShowBranchSheet(false); };
          // Menus differ per outlet, so switching empties the cart. Ask first.
          if (!cartCount || s.branchCode === currentBranchCode) return go();
          if (Platform.OS === 'web') {
            if (window.confirm(`${t('home.switchOutletTitle')}\n\n${t('home.switchOutletBody')}`)) go();
            return;
          }
          Alert.alert(t('home.switchOutletTitle'), t('home.switchOutletBody'), [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('home.switchOutletConfirm'), style: 'destructive', onPress: go },
          ]);
        }}
        selectedBranchCode={currentBranchCode}
      />

      {/* Name prompt modal — shown once when ESB OTP didn't return a name */}
      <Modal visible={showNamePrompt} transparent animationType="fade">
        <View style={styles.nameOverlay}>
          <View style={styles.nameCard}>
            <Text style={styles.nameTitle}>{t('home.welcome')}</Text>
            <Text style={styles.nameSubtitle}>{t('home.whatName')}</Text>
            <TextInput
              style={styles.nameInput}
              value={nameInput}
              onChangeText={setNameInput}
              placeholder={t('home.enterName')}
              placeholderTextColor={Colors.textSoft + '88'}
              autoFocus
              returnKeyType="done"
              onSubmitEditing={handleNameSubmit}
            />
            <TouchableOpacity
              style={[styles.nameBtn, !nameInput.trim() && { opacity: 0.5 }]}
              onPress={handleNameSubmit}
              disabled={!nameInput.trim()}
            >
              <Text style={styles.nameBtnText}>{t('common.continue')}</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => setShowNamePrompt(false)} style={{ marginTop: 12 }}>
              <Text style={styles.nameSkip}>{t('home.later')}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.cream },

  // Header
  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 20, marginBottom: 18,
  },
  headerLeft: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  headerIcon: { width: 34, height: 34, borderRadius: 9 },
  brandTitle: { fontFamily: Font.display, fontSize: 22, color: Colors.greenDeep, letterSpacing: -0.3 },
  roundBtn: {
    width: 44, height: 44, borderRadius: 22, backgroundColor: '#FFFFFF',
    borderWidth: 1, borderColor: Colors.border, alignItems: 'center', justifyContent: 'center',
  },

  // Branch card
  branchCard: {
    marginHorizontal: 20, padding: 14, borderRadius: 18, backgroundColor: '#FFFFFF',
    borderWidth: 1, borderColor: Colors.border, gap: 14,
  },
  branchRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  branchPin: {
    width: 40, height: 40, borderRadius: 12, backgroundColor: Colors.greenMint,
    alignItems: 'center', justifyContent: 'center',
  },
  branchLabel: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft },
  branchName: { fontFamily: Font.semibold, fontSize: 16, color: Colors.text, marginTop: 1 },
  branchHours: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft, marginTop: 1 },
  orderBtn: {
    height: 50, borderRadius: 14, backgroundColor: Colors.green,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
  },
  orderBtnText: { fontFamily: Font.semibold, fontSize: 16, color: '#FFFFFF' },

  // Live order
  liveCard: {
    marginHorizontal: 20, marginTop: 14, padding: 18, borderRadius: 20,
    backgroundColor: Colors.greenDeep, gap: 14,
  },
  liveTop: { flexDirection: 'row', alignItems: 'center' },
  liveEyebrow: {
    fontFamily: Font.medium, fontSize: 12, letterSpacing: 1, textTransform: 'uppercase', color: '#9CCFC6',
  },
  liveTitle: { fontFamily: Font.displayMedium, fontSize: 22, color: '#FFFFFF', marginTop: 4 },
  liveBar: { flexDirection: 'row', gap: 6 },
  liveSeg: { flex: 1, height: 4, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.2)' },
  liveSegOn: { backgroundColor: Colors.gold },

  // Category chips
  chipsRow: { paddingHorizontal: 20, gap: 8, paddingTop: 20 },
  chip: {
    height: 38, paddingHorizontal: 16, borderRadius: 999, justifyContent: 'center',
    backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: Colors.border,
  },
  chipLabel: { fontFamily: Font.medium, fontSize: 14, color: Colors.text },

  // Sections
  section: { marginTop: 24 },
  sectionHead: {
    flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between',
    paddingHorizontal: 20, marginBottom: 12,
  },
  sectionTitle: { fontFamily: Font.display, fontSize: 20, color: Colors.greenDeep },
  sectionLink: { fontFamily: Font.semibold, fontSize: 14, color: Colors.green },

  // Rec cards
  recScroll: { paddingHorizontal: 20, gap: 12 },
  recCard: {
    width: 160, borderRadius: 16, backgroundColor: '#FFFFFF', overflow: 'hidden',
    borderWidth: 1, borderColor: Colors.border,
  },
  recImageWrap: { height: 120, backgroundColor: Colors.parchment },
  recImage: { width: '100%', height: '100%', resizeMode: 'cover' },
  recPlaceholder: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  recInfo: { paddingHorizontal: 12, paddingTop: 10, paddingBottom: 12, gap: 8 },
  recName: { fontFamily: Font.semibold, fontSize: 14, lineHeight: 18, color: Colors.text, minHeight: 36 },
  recBottom: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  recPrice: { fontFamily: Font.bold, fontSize: 14, color: Colors.green },
  recAddBtn: {
    width: 32, height: 32, borderRadius: 16, backgroundColor: Colors.green,
    alignItems: 'center', justifyContent: 'center',
  },

  // More row
  moreRow: { flexDirection: 'row', gap: 12, paddingHorizontal: 20, marginTop: 24 },
  moreCard: {
    padding: 16, borderRadius: 16, backgroundColor: '#FFFFFF',
    borderWidth: 1, borderColor: Colors.border, gap: 4,
  },
  moreTitle: { fontFamily: Font.semibold, fontSize: 15, color: Colors.text, marginTop: 8 },
  moreSub: { fontFamily: Font.regular, fontSize: 13, color: Colors.textSoft },

  // Error state
  errorContainer: { flexGrow: 1, justifyContent: 'center', padding: 20 },
  errorCard: {
    backgroundColor: '#FFFFFF', borderRadius: 18, padding: 28, alignItems: 'center',
    borderWidth: 1, borderColor: Colors.border,
  },
  errorTitle: { fontFamily: Font.display, fontSize: 18, color: Colors.text, marginTop: 12 },
  errorDesc: { fontFamily: Font.regular, fontSize: 13, color: Colors.textSoft, marginTop: 6, textAlign: 'center' },
  errorRetryBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 16,
    backgroundColor: Colors.green, paddingHorizontal: 18, height: 44, borderRadius: 12,
  },
  errorRetryText: { fontFamily: Font.semibold, fontSize: 14, color: '#FFFFFF' },

  // Name prompt
  nameOverlay: { flex: 1, backgroundColor: 'rgba(6,46,42,0.5)', justifyContent: 'center', padding: 24 },
  nameCard: { backgroundColor: '#FFFFFF', borderRadius: 20, padding: 24, alignItems: 'center' },
  nameTitle: { fontFamily: Font.display, fontSize: 22, color: Colors.greenDeep },
  nameSubtitle: { fontFamily: Font.regular, fontSize: 14, color: Colors.textSoft, marginTop: 6 },
  nameInput: {
    alignSelf: 'stretch', height: 48, borderRadius: 12, borderWidth: 1, borderColor: Colors.border,
    paddingHorizontal: 14, marginTop: 18, fontFamily: Font.regular, fontSize: 16, color: Colors.text,
  },
  nameBtn: {
    alignSelf: 'stretch', height: 48, borderRadius: 12, backgroundColor: Colors.green,
    alignItems: 'center', justifyContent: 'center', marginTop: 14,
  },
  nameBtnText: { fontFamily: Font.semibold, fontSize: 16, color: '#FFFFFF' },
  nameSkip: { fontFamily: Font.medium, fontSize: 14, color: Colors.textSoft },
});
