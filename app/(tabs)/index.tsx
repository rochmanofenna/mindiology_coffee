// app/(tabs)/index.tsx — Home Screen ("Lotus" design: teal from the app icon, warm paper, one saffron accent)
// Order of importance, top to bottom: where you're ordering from → your live order → what to order.
import { useRef, useEffect, useState, useCallback, useMemo } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, StyleSheet, Image,
  Animated, RefreshControl, Modal, TextInput, Alert, Dimensions,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { CONFIG } from '@/constants/config';
import * as WebBrowser from 'expo-web-browser';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Colors, Font, fmtPrice } from '@/constants/theme';
import { useCart } from '@/context/CartContext';
import { useAuth, isSocialLogin } from '@/context/AuthContext';
import { StatusBarStrip } from '@/components/StatusBarStrip';
import { pickFeatured } from '@/utils/featured';
import { useBranch } from '@/context/BranchContext';
import { isCashierOrder, useOrder, OrderStatus } from '@/context/OrderContext';
import { STORES } from '@/constants/stores';
import { PressableCard } from '@/components/PressableCard';
import { BranchBottomSheet } from '@/components/BranchBottomSheet';
import { SkeletonLoader } from '@/components/SkeletonLoader';
import { titleCase } from '@/utils/formatting';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLang, type StringKey } from '@/i18n';
import { AccountSheet } from '@/components/AccountSheet';
import { OutletCard } from '@/components/OutletCard';
import { useSwitchOutlet } from '@/utils/useSwitchOutlet';
import { useLoyalty } from '@/utils/useLoyalty';
import { getArticles, getPromos, type Article, type Promo } from '@/services/api';

const SHORT_MONTHS = {
  id: ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'],
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
};

const MONTHS = {
  id: ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'],
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
};
const articleDate = (iso: string, lang: 'id' | 'en') => {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '' : `${d.getDate()} ${MONTHS[lang][d.getMonth()]} ${d.getFullYear()}`;
};
const PROMO_W = Math.min(320, Dimensions.get('window').width - 56);

function greetingKey(h: number): StringKey {
  if (h < 11) return 'home.greet.morning';
  if (h < 15) return 'home.greet.midday';
  if (h < 18) return 'home.greet.afternoon';
  return 'home.greet.evening';
}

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
  const { user, updateName, serverLinked } = useAuth();
  const { t, lang } = useLang();
  const { activeOrders, orderHistory, fetchHistory } = useOrder();
  const { quickAdd } = useCart();
  const { loading, error, allItems, menu, branch, reload, currentBranchCode, isOpen, todayHours, opensLabel, orderMode, setOrderMode, supportedModes } = useBranch();
  const switchOutlet = useSwitchOutlet();
  const { profile: loyalty } = useLoyalty();

  // Progress to the next tier. Loop's own site words it "Spend Rp2.000.000 to reach Silver":
  // the target is nextQualification; "remaining" can come back 0, so derive it when needed.
  const fin = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : null);
  const rawTier = loyalty?.tier;
  const tier = rawTier && {
    ...rawTier,
    spent: fin(rawTier.spent), remainingSpend: fin(rawTier.remainingSpend), nextQualification: fin(rawTier.nextQualification),
    visits: fin(rawTier.visits), remainingVisits: fin(rawTier.remainingVisits),
  };
  const spendTarget = tier?.nextQualification && tier.nextQualification > 0
    ? tier.nextQualification
    : tier?.spent != null && tier?.remainingSpend != null && tier.spent + tier.remainingSpend > 0 ? tier.spent + tier.remainingSpend : null;
  const spentSoFar = tier?.spent ?? 0;
  const spendLeft = spendTarget != null
    ? (tier?.remainingSpend && tier.remainingSpend > 0 ? tier.remainingSpend : Math.max(0, spendTarget - spentSoFar))
    : null;
  const tierProgress = (() => {
    if (!tier?.nextName) return tier?.name ? 1 : null;
    if (spendTarget) return Math.min(1, Math.max(0.03, spentSoFar / spendTarget));
    if (tier.remainingVisits != null && tier.visits != null && tier.visits + tier.remainingVisits > 0) {
      return Math.min(1, Math.max(0.03, tier.visits / (tier.visits + tier.remainingVisits)));
    }
    return null;
  })();
  const tierLine = !tier?.nextName
    ? (tier?.name ? t('home.tierTop') : '')
    : spendLeft != null && spendLeft > 0
      ? t('home.tierProgress', { amount: Math.round(spendLeft).toLocaleString('id-ID'), tier: tier.nextName })
      : tier.remainingVisits != null && tier.remainingVisits > 0
        ? t('home.tierVisits', { n: tier.remainingVisits, tier: tier.nextName })
        : '';

  // Promotions from ESB Loop (Loop CMS → Content & Promotions → Banners)
  const [promos, setPromos] = useState<Promo[]>([]);
  useEffect(() => {
    getPromos().then(r => setPromos(r.data || [])).catch(() => {});
  }, []);
  const [articles, setArticles] = useState<Article[]>([]);
  useEffect(() => {
    getArticles().then(r => setArticles(r.data || [])).catch(() => {});
  }, []);

  const recs = useMemo(() => pickFeatured(menu), [menu]);

  // Most recent order that is still in progress
  const liveOrder = activeOrders.find(o => LIVE_STATUS[o.status]);
  const live = !liveOrder ? undefined
    : isCashierOrder(liveOrder) && liveOrder.status === 'received'
      ? { label: 'live.showQr' as StringKey, step: 0 } // not on the POS until the cashier scans it
      : LIVE_STATUS[liveOrder.status];

  const store = STORES.find(s => s.branchCode === currentBranchCode);
  const branchDisplayName = store?.shortName || branch?.branchName || 'Mindiology';

  // Order history for "Order again" (the server keeps it for signed-in accounts)
  useEffect(() => {
    if (user && (serverLinked || user.authkey)) fetchHistory(user.authkey);
  }, [user?.authkey, serverLinked]);
  const pastOrders = useMemo(
    () => orderHistory.filter(o => o.status !== 'cancelled' && o.items?.length > 0).slice(0, 3),
    [orderHistory],
  );
  const reorder = (name: string) => {
    const key = name.trim().toLowerCase();
    const match = allItems.find(i => i.name.trim().toLowerCase() === key && !i.soldOut);
    router.push((match ? `/item/${match.id}` : '/menu') as any);
  };
  const shortDate = (iso: string) => {
    const d = new Date(iso);
    return isNaN(d.getTime()) ? '' : `${d.getDate()} ${SHORT_MONTHS[lang][d.getMonth()]}`;
  };

  // Account sheet (replaces the Profile tab) and branch sheet
  const [showAccount, setShowAccount] = useState(false);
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

  // Optional birthday: ask once, back on Home after a first order has gone through (skipping
  // stores null). Only while Home is showing, so it never covers the payment screen.
  const hasOrdered = [...activeOrders, ...orderHistory].some(o =>
    o.status !== 'waiting_payment' && o.status !== 'cancelled'
    && !(isCashierOrder(o) && o.status === 'received')); // cashier QR not scanned yet
  const askedBirthday = useRef(false);
  useFocusEffect(useCallback(() => {
    if (askedBirthday.current || !hasOrdered || !user || !isSocialLogin(user) || user.birthday !== undefined || needsName) return;
    const id = setTimeout(() => {
      askedBirthday.current = true;
      router.push('/birthday' as any);
    }, 700);
    return () => clearTimeout(id);
  }, [user, needsName, hasOrdered]));

  // Pull-to-refresh
  const [refreshing, setRefreshing] = useState(false);
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    await reload();
    if (user && (serverLinked || user.authkey)) fetchHistory(user.authkey).catch(() => {});
    setRefreshing(false);
  }, [reload, user, serverLinked]);

  // Gentle fade-in once data is ready
  const fade = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!loading) Animated.timing(fade, { toValue: 1, duration: 350, useNativeDriver: true }).start();
  }, [loading]);

  const tap = (fn: () => void) => () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    fn();
  };

  const firstName = (user?.name && user.name !== user.phone ? user.name : '').trim().split(/\s+/)[0];
  const initial = (firstName?.[0] || '').toUpperCase();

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

  // ---------- Member card: what it shows depends on how far the account goes ----------
  const memberCard = user?.esbLinked ? (
    <View style={styles.memberCard}>
      <View style={styles.memberTop}>
        <View style={{ flex: 1 }}>
          <Text style={styles.memberEyebrow}>
            {loyalty?.available && loyalty.tier?.name ? loyalty.tier.name : t('home.memberTitle')}
          </Text>
          {loyalty?.available ? (
            <Text style={styles.memberPoints}>
              {(loyalty.points ?? 0).toLocaleString('id-ID')} <Text style={styles.memberPointsUnit}>{t('home.points')}</Text>
            </Text>
          ) : (
            <Text style={styles.memberHeadline}>{t('home.memberLinked')}</Text>
          )}
        </View>
        <TouchableOpacity style={styles.memberIcon} onPress={tap(() => router.push('/barcode' as any))} accessibilityLabel={t('home.memberCard')}>
          <Ionicons name="barcode-outline" size={22} color={Colors.greenDeep} />
        </TouchableOpacity>
      </View>
      {loyalty?.available && tierProgress != null && (
        <View style={styles.memberBar}>
          <View style={[styles.memberBarFill, { width: `${Math.round(tierProgress * 100)}%` }]} />
        </View>
      )}
      <View style={styles.memberBottom}>
        <Text style={styles.memberSub} numberOfLines={1}>
          {loyalty?.available
            ? tierLine
            : loyalty?.reason === 'relink'
              ? t('home.refreshMember')
              : user.memberCode ? t('profile.memberCode', { code: user.memberCode }) : ''}
        </Text>
        <TouchableOpacity
          onPress={tap(() => router.push((loyalty && !loyalty.available && loyalty.reason === 'relink' ? '/link-membership' : '/rewards') as any))}
          hitSlop={10}
        >
          <Text style={styles.memberLink}>
            {loyalty && !loyalty.available && loyalty.reason === 'relink' ? t('rewards.verify') : t('home.rewards')} ›
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  ) : user && serverLinked ? (
    <TouchableOpacity style={styles.memberCard} activeOpacity={0.9} onPress={tap(() => router.push('/link-membership' as any))}>
      <Text style={styles.memberEyebrow}>{t('home.memberTitle')}</Text>
      <Text style={styles.memberHeadline}>{t('home.joinTitle')}</Text>
      <Text style={styles.memberBody}>{t('home.joinBody')}</Text>
      <View style={styles.memberCta}><Text style={styles.memberCtaText}>{t('home.joinCta')}</Text></View>
    </TouchableOpacity>
  ) : !user ? (
    <TouchableOpacity style={styles.memberCard} activeOpacity={0.9} onPress={tap(() => router.replace('/auth/welcome' as any))}>
      <Text style={styles.memberEyebrow}>{t('home.memberTitle')}</Text>
      <Text style={styles.memberHeadline}>{t('home.signInTitle')}</Text>
      <Text style={styles.memberBody}>{t('home.signInBody')}</Text>
      <View style={styles.memberCta}><Text style={styles.memberCtaText}>{t('common.signIn')}</Text></View>
    </TouchableOpacity>
  ) : null;

  return (
    <View style={styles.container}>
    <ScrollView
      style={styles.container}
      contentContainerStyle={{ paddingTop: insets.top + 10, paddingBottom: 120 }}
      showsVerticalScrollIndicator={false}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor={Colors.green} colors={[Colors.green]} />
      }
    >
      {/* ── Header: avatar opens the account menu ── */}
      <View style={styles.header}>
        <TouchableOpacity
          style={styles.avatar}
          onPress={tap(() => setShowAccount(true))}
          accessibilityRole="button"
          accessibilityLabel={t('home.openAccount')}
          hitSlop={6}
        >
          {initial ? (
            <Text style={styles.avatarLetter}>{initial}</Text>
          ) : (
            <Ionicons name="person" size={20} color="#FFFFFF" />
          )}
        </TouchableOpacity>
        <Image source={require('../../assets/icon.png')} style={styles.headerIcon} accessibilityLabel="Mindiology" />
      </View>

      {/* ── Greeting ── */}
      <View style={styles.greeting}>
        <Text style={styles.greetSmall}>{t(greetingKey(new Date().getHours()))}</Text>
        <Text style={styles.greetBig} numberOfLines={1}>
          {firstName ? t('home.hi', { name: firstName }) : t('home.hiGuest')}
        </Text>
      </View>

      {user ? memberCard : null}

      {/* ── Order ahead: where you're ordering from ── */}
      <View style={styles.branchCard}>
        {supportedModes.length > 1 && (
          <View style={styles.modeRow} accessibilityRole="radiogroup">
            {supportedModes.map(m => {
              const on = m.key === orderMode;
              return (
                <TouchableOpacity
                  key={m.key}
                  style={[styles.modeBtn, on && styles.modeBtnOn]}
                  onPress={tap(() => setOrderMode(m.key))}
                  activeOpacity={0.8}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on }}
                >
                  <Ionicons name={m.icon as any} size={16} color={on ? Colors.greenDeep : Colors.textSoft} />
                  <Text style={[styles.modeText, on && styles.modeTextOn]}>{m.label}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        )}
        <TouchableOpacity style={styles.branchRow} onPress={tap(() => setShowBranchSheet(true))} activeOpacity={0.7}>
          <View style={styles.branchPin}>
            <Ionicons name="location-outline" size={18} color={Colors.green} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.branchLabel}>{t(orderMode === 'dineIn' ? 'home.dineInAt' : orderMode === 'delivery' ? 'home.deliverFrom' : 'home.pickupAt')}</Text>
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

      {/* Not signed in: ordering comes first, the sign-in card after it */}
      {!user && <View style={{ marginTop: 14 }}>{memberCard}</View>}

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
        {/* ── Promotions (only when Loop has active banners) ── */}
        {promos.length > 0 && (
          <View style={styles.section}>
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>{t('home.promos')}</Text>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.recScroll}
              snapToInterval={PROMO_W + 12} decelerationRate="fast">
              {promos.map(p => (
                <TouchableOpacity
                  key={p.id}
                  style={styles.promoCard}
                  activeOpacity={0.9}
                  onPress={tap(() => Alert.alert(p.title, p.body || undefined))}
                  accessibilityLabel={p.title}
                >
                  <Image source={{ uri: p.imageUrl }} style={styles.promoImg} />
                  {!!p.title && (
                    <View style={styles.promoCaption}>
                      <Text style={styles.promoTitle} numberOfLines={1}>{p.title}</Text>
                    </View>
                  )}
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        )}

        {/* ── Order again ── */}
        {pastOrders.length > 0 && (
          <View style={styles.section}>
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>{t('home.orderAgain')}</Text>
              <TouchableOpacity onPress={tap(() => router.push('/(tabs)/order' as any))} hitSlop={10}>
                <Text style={styles.sectionLink}>{t('home.allOrders')}</Text>
              </TouchableOpacity>
            </View>
            <View style={styles.againList}>
              {pastOrders.map(o => {
                const first = o.items[0];
                const thumb = allItems.find(i => i.name.trim().toLowerCase() === first.name.trim().toLowerCase())?.imageUrl;
                const outlet = STORES.find(s => s.branchCode === o.branchCode)?.shortName || o.branchCode;
                const extra = o.items.length - 1;
                return (
                  <TouchableOpacity key={o.orderId} style={styles.againRow} activeOpacity={0.8} onPress={tap(() => reorder(first.name))}>
                    {thumb ? (
                      <Image source={{ uri: thumb }} style={styles.againThumb} />
                    ) : (
                      <View style={[styles.againThumb, styles.againThumbEmpty]}>
                        <Ionicons name="cafe-outline" size={20} color={Colors.textSoft} />
                      </View>
                    )}
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.againName} numberOfLines={1}>
                        {titleCase(first.name)}{extra > 0 ? `  ${t('home.moreItems', { n: extra })}` : ''}
                      </Text>
                      <Text style={styles.againMeta} numberOfLines={1}>
                        {[shortDate(o.createdAt), outlet, fmtPrice(o.total)].filter(Boolean).join(' · ')}
                      </Text>
                    </View>
                    <View style={styles.againBtn}>
                      <Text style={styles.againBtnText}>{t('home.orderAgain')}</Text>
                    </View>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        )}

        {/* ── Picked for you ── */}
        {(loading || recs.length > 0) && (
        <View style={styles.section}>
          <View style={styles.sectionHead}>
            <View>
              <Text style={styles.sectionTitle}>{t('home.pickedForYou')}</Text>
              <Text style={styles.sectionSub}>{t('home.pickedSub', { outlet: branchDisplayName })}</Text>
            </View>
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
        )}

        {/* ── Reservations (when enabled) ── */}
        {CONFIG.RESERVATIONS_ENABLED && (
          <View style={styles.moreRow}>
            <View style={{ flex: 1 }}>
              <PressableCard style={styles.moreCard} onPress={() => router.push('/reservation' as any)} haptic>
                <Ionicons name="calendar-outline" size={22} color={Colors.green} />
                <Text style={styles.moreTitle}>{t('home.reservation')}</Text>
                <Text style={styles.moreSub}>{t('home.bookTable')}</Text>
              </PressableCard>
            </View>
          </View>
        )}

        {/* ── Articles from mindiology.com ── */}
        {articles.length > 0 && (
          <View style={styles.section}>
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>{t('home.articles')}</Text>
              <TouchableOpacity onPress={tap(() => WebBrowser.openBrowserAsync('https://mindiology.com/articles').catch(() => {}))} hitSlop={10}>
                <Text style={styles.sectionLink}>{t('home.seeAll')}</Text>
              </TouchableOpacity>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.recScroll}>
              {articles.map(a => (
                <TouchableOpacity
                  key={a.id}
                  style={styles.articleCard}
                  activeOpacity={0.9}
                  onPress={tap(() => WebBrowser.openBrowserAsync(a.url).catch(() => {}))}
                  accessibilityRole="link"
                  accessibilityLabel={a.title}
                >
                  <Image source={a.imageUrl ? { uri: a.imageUrl } : undefined} style={styles.articleImg} />
                  <View style={styles.articleInfo}>
                    <Text style={styles.articleMeta} numberOfLines={1}>
                      {[a.category, a.date && articleDate(a.date, lang)].filter(Boolean).join(' · ')}
                    </Text>
                    <Text style={styles.articleTitle} numberOfLines={2}>{a.title}</Text>
                  </View>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        )}

        {/* ── Our locations ── */}
        <View style={styles.section}>
          <View style={styles.sectionHead}>
            <Text style={styles.sectionTitle}>{t('common.ourLocations')}</Text>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.recScroll}>
            {STORES.map(s => (
              <OutletCard
                key={s.id}
                store={s}
                width={280}
                photoHeight={140}
                onOrder={() => switchOutlet(s.branchCode, () => router.push('/menu' as any))}
              />
            ))}
          </ScrollView>
        </View>
      </Animated.View>

      <AccountSheet visible={showAccount} onClose={() => setShowAccount(false)} />

      {/* Branch bottom sheet */}
      <BranchBottomSheet
        visible={showBranchSheet}
        onClose={() => setShowBranchSheet(false)}
        onSelect={(s) => switchOutlet(s.branchCode, () => setShowBranchSheet(false))}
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
    <StatusBarStrip />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.cream },

  // Header
  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 20, marginBottom: 14,
  },
  avatar: {
    width: 44, height: 44, borderRadius: 22, backgroundColor: Colors.green,
    alignItems: 'center', justifyContent: 'center', borderWidth: 2, borderColor: Colors.gold,
  },
  avatarLetter: { fontFamily: Font.bold, fontSize: 18, color: '#FFFFFF' },
  headerIcon: { width: 34, height: 34, borderRadius: 9 },

  // Greeting
  greeting: { paddingHorizontal: 20, marginBottom: 16 },
  greetSmall: { fontFamily: Font.regular, fontSize: 14, color: Colors.textSoft },
  greetBig: { fontFamily: Font.display, fontSize: 32, lineHeight: 38, color: Colors.text, marginTop: 2 },

  // Member card
  memberCard: {
    marginHorizontal: 20, marginBottom: 14, padding: 18, borderRadius: 22,
    backgroundColor: Colors.greenDeep, gap: 6,
  },
  memberTop: { flexDirection: 'row', alignItems: 'flex-start' },
  memberEyebrow: {
    fontFamily: Font.semibold, fontSize: 11, letterSpacing: 1.2, textTransform: 'uppercase', color: Colors.goldLight,
  },
  memberPoints: { fontFamily: Font.display, fontSize: 30, color: '#FFFFFF', marginTop: 4 },
  memberPointsUnit: { fontFamily: Font.medium, fontSize: 15, color: '#CFE7E2' },
  memberHeadline: { fontFamily: Font.display, fontSize: 21, lineHeight: 27, color: '#FFFFFF', marginTop: 4 },
  memberBody: { fontFamily: Font.regular, fontSize: 13, lineHeight: 19, color: '#CFE7E2' },
  memberIcon: {
    width: 40, height: 40, borderRadius: 12, backgroundColor: Colors.gold,
    alignItems: 'center', justifyContent: 'center',
  },
  memberBottom: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 },
  memberSub: { fontFamily: Font.regular, fontSize: 12, color: '#CFE7E2' },
  memberLink: { fontFamily: Font.semibold, fontSize: 13, color: '#FFFFFF' },
  memberCta: {
    alignSelf: 'flex-start', marginTop: 8, height: 38, paddingHorizontal: 16, borderRadius: 12,
    backgroundColor: Colors.gold, justifyContent: 'center',
  },
  memberCtaText: { fontFamily: Font.semibold, fontSize: 14, color: Colors.greenDeep },
  memberBar: { height: 6, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.15)', overflow: 'hidden', marginTop: 10 },
  memberBarFill: { height: '100%', borderRadius: 3, backgroundColor: Colors.gold },

  // Promotions
  articleCard: {
    width: 240, borderRadius: 18, overflow: 'hidden', backgroundColor: '#FFFFFF',
    borderWidth: 1, borderColor: Colors.border,
  },
  articleImg: { width: '100%', height: 130, resizeMode: 'cover', backgroundColor: Colors.parchment },
  articleInfo: { padding: 12, gap: 4 },
  articleMeta: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft },
  articleTitle: { fontFamily: Font.semibold, fontSize: 15, lineHeight: 20, color: Colors.text },
  promoCard: { width: PROMO_W, height: PROMO_W * 0.5, borderRadius: 20, overflow: 'hidden', backgroundColor: Colors.parchment },
  promoImg: { width: '100%', height: '100%', resizeMode: 'cover' },
  promoCaption: {
    position: 'absolute', left: 0, right: 0, bottom: 0, paddingHorizontal: 14, paddingVertical: 10,
    backgroundColor: 'rgba(6,46,42,0.62)',
  },
  promoTitle: { fontFamily: Font.semibold, fontSize: 14, color: '#FFFFFF' },

  // Order again
  againList: { paddingHorizontal: 20, gap: 10 },
  againRow: {
    flexDirection: 'row', alignItems: 'center', gap: 12, padding: 10, borderRadius: 18,
    backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: Colors.border,
  },
  againThumb: { width: 52, height: 52, borderRadius: 12, backgroundColor: Colors.parchment },
  againThumbEmpty: { alignItems: 'center', justifyContent: 'center' },
  againName: { fontFamily: Font.semibold, fontSize: 15, color: Colors.text },
  againMeta: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft, marginTop: 3 },
  againBtn: {
    height: 36, paddingHorizontal: 12, borderRadius: 11, borderWidth: 1, borderColor: Colors.green,
    justifyContent: 'center',
  },
  againBtnText: { fontFamily: Font.semibold, fontSize: 13, color: Colors.green },

  // Branch card
  branchCard: {
    marginHorizontal: 20, padding: 14, borderRadius: 18, backgroundColor: '#FFFFFF',
    borderWidth: 1, borderColor: Colors.border, gap: 14,
  },
  modeRow: { flexDirection: 'row', gap: 4, padding: 4, borderRadius: 12, backgroundColor: Colors.greenMint },
  modeBtn: {
    flex: 1, height: 40, borderRadius: 9,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
  },
  modeBtnOn: { backgroundColor: '#FFFFFF' },
  modeText: { fontFamily: Font.medium, fontSize: 14, color: Colors.textSoft },
  modeTextOn: { fontFamily: Font.semibold, color: Colors.greenDeep },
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
    flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between',
    paddingHorizontal: 20, marginBottom: 12,
  },
  sectionTitle: { fontFamily: Font.display, fontSize: 20, color: Colors.greenDeep },
  sectionLink: { fontFamily: Font.semibold, fontSize: 14, color: Colors.green },
  sectionSub: { fontFamily: Font.regular, fontSize: 13, color: Colors.textSoft, marginTop: 2 },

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
