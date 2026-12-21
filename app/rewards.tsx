// app/rewards.tsx — ESB Loop rewards: redeem points for vouchers, and see My vouchers.
import { useCallback, useEffect, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, Image, ActivityIndicator, Alert, Modal, RefreshControl,
} from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Colors, Font } from '@/constants/theme';
import { useLang, type StringKey } from '@/i18n';
import { useLoyalty } from '@/utils/useLoyalty';
import {
  getRewards, redeemReward, getMyVouchers, activateVoucher, type Reward, type MemberVoucher,
} from '@/services/api';

type Tab = 'rewards' | 'vouchers';

export default function RewardsScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { t } = useLang();
  const { profile, refresh } = useLoyalty();
  const [tab, setTab] = useState<Tab>('rewards');
  const [rewards, setRewards] = useState<Reward[] | null>(null);
  const [vouchers, setVouchers] = useState<MemberVoucher[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [showCode, setShowCode] = useState<MemberVoucher | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const needsRelink = profile && !profile.available && profile.reason === 'relink';
  const points = profile?.points ?? 0;

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const [r, v] = await Promise.all([getRewards(), getMyVouchers()]);
      setRewards(r.data || []);
      setVouchers(v.data || []);
    } catch (err: any) {
      if (err?.code === 'RELINK') { refresh(true); return; }
      setFailed(true);
    }
  }, [refresh]);

  useEffect(() => { if (profile?.available) load(); }, [profile?.available]);

  const onRefresh = async () => {
    setRefreshing(true);
    await Promise.all([refresh(true), load()]);
    setRefreshing(false);
  };

  const redeem = (r: Reward) => {
    Alert.alert(
      t('rewards.confirmTitle', { name: r.name }),
      t('rewards.confirmBody', { n: r.pointCost.toLocaleString('id-ID') }),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('rewards.redeem'),
          onPress: async () => {
            setBusy(r.code);
            try {
              await redeemReward(r.code);
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
              await Promise.all([refresh(true), load()]);
              Alert.alert(t('rewards.redeemed'), t('rewards.redeemedBody'));
              setTab('vouchers');
            } catch (err: any) {
              Alert.alert(t('common.failed'), err?.message || t('rewards.unavailable'));
            } finally {
              setBusy(null);
            }
          },
        },
      ],
    );
  };

  const openAtCashier = (v: MemberVoucher) => {
    if (v.status === 'active') { setShowCode(v); return; }
    Alert.alert(t('rewards.activateTitle'), t('rewards.activateBody'), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('rewards.activate'),
        onPress: async () => {
          setBusy(v.code);
          try {
            await activateVoucher(v.code);
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
            setShowCode({ ...v, status: 'active' });
            load();
          } catch (err: any) {
            Alert.alert(t('common.failed'), err?.message || t('rewards.unavailable'));
          } finally {
            setBusy(null);
          }
        },
      },
    ]);
  };

  const statusKey = (s: string): StringKey =>
    (['available', 'active', 'claimed', 'expired'].includes(s) ? `rewards.status.${s}` : 'rewards.status.available') as StringKey;

  return (
    <View style={[styles.container, { paddingTop: insets.top + 6 }]}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.backBtn} onPress={() => router.back()} accessibilityLabel={t('account.close')}>
          <Ionicons name="chevron-back" size={22} color={Colors.text} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>{t('rewards.title')}</Text>
        <TouchableOpacity style={styles.backBtn} onPress={() => router.push('/points' as any)} accessibilityLabel={t('points.title')}>
          <Ionicons name="information-circle-outline" size={22} color={Colors.text} />
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: insets.bottom + 32 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={Colors.green} />}
      >
        {/* Points */}
        <View style={styles.pointsCard}>
          <Text style={styles.pointsEyebrow}>{profile?.tier?.name || t('rewards.yourPoints')}</Text>
          <Text style={styles.pointsValue}>
            {profile?.available ? points.toLocaleString('id-ID') : '–'} <Text style={styles.pointsUnit}>{t('home.points')}</Text>
          </Text>
        </View>

        {needsRelink ? (
          <View style={styles.notice}>
            <Text style={styles.noticeTitle}>{t('rewards.relinkTitle')}</Text>
            <Text style={styles.noticeBody}>{t('rewards.relinkBody')}</Text>
            <TouchableOpacity style={styles.primaryBtn} onPress={() => router.replace('/link-membership' as any)}>
              <Text style={styles.primaryText}>{t('rewards.verify')}</Text>
            </TouchableOpacity>
          </View>
        ) : failed || (profile && !profile.available) ? (
          <View style={styles.notice}>
            <Text style={styles.noticeBody}>{t('rewards.unavailable')}</Text>
          </View>
        ) : (
          <>
            <View style={styles.tabs} accessibilityRole="tablist">
              {(['rewards', 'vouchers'] as Tab[]).map(k => (
                <TouchableOpacity
                  key={k}
                  style={[styles.tab, tab === k && styles.tabOn]}
                  onPress={() => setTab(k)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: tab === k }}
                >
                  <Text style={[styles.tabText, tab === k && styles.tabTextOn]}>
                    {t(k === 'rewards' ? 'rewards.tabRewards' : 'rewards.tabVouchers')}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            {(tab === 'rewards' ? rewards : vouchers) === null ? (
              <ActivityIndicator style={{ marginTop: 40 }} color={Colors.green} />
            ) : tab === 'rewards' ? (
              rewards!.length === 0 ? (
                <Text style={styles.empty}>{t('rewards.empty')}</Text>
              ) : rewards!.map(r => {
                const short = Math.max(0, r.pointCost - points);
                return (
                  <View key={r.code} style={styles.card}>
                    {r.imageUrl ? <Image source={{ uri: r.imageUrl }} style={styles.cardImg} /> : (
                      <View style={[styles.cardImg, styles.cardImgEmpty]}><Ionicons name="gift-outline" size={24} color={Colors.textSoft} /></View>
                    )}
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.cardTitle} numberOfLines={2}>{r.name}</Text>
                      <Text style={styles.cardCost}>{t('rewards.points', { n: r.pointCost.toLocaleString('id-ID') })}</Text>
                      {r.endDate ? <Text style={styles.cardMeta}>{t('rewards.validUntil', { date: r.endDate })}</Text> : null}
                    </View>
                    <TouchableOpacity
                      style={[styles.cardBtn, short > 0 && styles.cardBtnOff]}
                      disabled={short > 0 || busy === r.code}
                      onPress={() => redeem(r)}
                    >
                      {busy === r.code ? <ActivityIndicator color="#fff" size="small" /> : (
                        <Text style={[styles.cardBtnText, short > 0 && { color: Colors.textSoft }]} numberOfLines={1}>
                          {short > 0 ? t('rewards.needMore', { n: short.toLocaleString('id-ID') }) : t('rewards.redeem')}
                        </Text>
                      )}
                    </TouchableOpacity>
                  </View>
                );
              })
            ) : vouchers!.length === 0 ? (
              <Text style={styles.empty}>{t('rewards.vouchersEmpty')}</Text>
            ) : (
              <>
                <Text style={styles.hint}>{t('rewards.inAppHint')}</Text>
                {vouchers!.map(v => {
                  const usable = v.status === 'available' || v.status === 'active';
                  return (
                    <View key={v.code} style={[styles.card, !usable && { opacity: 0.55 }]}>
                      {v.imageUrl ? <Image source={{ uri: v.imageUrl }} style={styles.cardImg} /> : (
                        <View style={[styles.cardImg, styles.cardImgEmpty]}><Ionicons name="ticket-outline" size={24} color={Colors.textSoft} /></View>
                      )}
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={styles.cardTitle} numberOfLines={2}>{v.name}</Text>
                        <Text style={styles.cardMeta}>
                          {t(statusKey(v.status))}{v.expiredDate ? ` · ${t('rewards.validUntil', { date: v.expiredDate })}` : ''}
                        </Text>
                      </View>
                      {usable && (
                        <TouchableOpacity style={styles.cardBtn} disabled={busy === v.code} onPress={() => openAtCashier(v)}>
                          {busy === v.code ? <ActivityIndicator color="#fff" size="small" /> : (
                            <Text style={styles.cardBtnText}>{t('rewards.useAtCashier')}</Text>
                          )}
                        </TouchableOpacity>
                      )}
                    </View>
                  );
                })}
              </>
            )}
          </>
        )}
      </ScrollView>

      {/* Code to show at the cashier */}
      <Modal visible={!!showCode} transparent animationType="fade" onRequestClose={() => setShowCode(null)}>
        <TouchableOpacity style={styles.codeOverlay} activeOpacity={1} onPress={() => setShowCode(null)}>
          <View style={styles.codeCard}>
            <Text style={styles.codeLabel}>{t('rewards.showCode')}</Text>
            <Text style={styles.codeValue} selectable>{showCode?.code}</Text>
            <Text style={styles.codeName}>{showCode?.name}</Text>
            <TouchableOpacity style={[styles.primaryBtn, { alignSelf: 'stretch' }]} onPress={() => setShowCode(null)}>
              <Text style={styles.primaryText}>{t('common.ok')}</Text>
            </TouchableOpacity>
          </View>
        </TouchableOpacity>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.cream },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 8 },
  backBtn: { width: 40, height: 40, borderRadius: 20, backgroundColor: Colors.parchment, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { fontFamily: Font.display, fontSize: 20, color: Colors.text },
  pointsCard: { backgroundColor: Colors.greenDeep, borderRadius: 22, padding: 18, marginTop: 8 },
  pointsEyebrow: { fontFamily: Font.semibold, fontSize: 11, letterSpacing: 1.2, textTransform: 'uppercase', color: Colors.goldLight },
  pointsValue: { fontFamily: Font.display, fontSize: 32, color: '#FFFFFF', marginTop: 4 },
  pointsUnit: { fontFamily: Font.medium, fontSize: 15, color: '#CFE7E2' },
  tabs: { flexDirection: 'row', backgroundColor: Colors.parchment, borderRadius: 14, padding: 4, marginTop: 16, marginBottom: 12 },
  tab: { flex: 1, height: 38, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  tabOn: { backgroundColor: '#FFFFFF' },
  tabText: { fontFamily: Font.semibold, fontSize: 14, color: Colors.textSoft },
  tabTextOn: { color: Colors.green },
  card: {
    flexDirection: 'row', alignItems: 'center', gap: 12, padding: 10, marginBottom: 10,
    backgroundColor: '#FFFFFF', borderRadius: 18, borderWidth: 1, borderColor: Colors.border,
  },
  cardImg: { width: 64, height: 64, borderRadius: 12, backgroundColor: Colors.parchment },
  cardImgEmpty: { alignItems: 'center', justifyContent: 'center' },
  cardTitle: { fontFamily: Font.semibold, fontSize: 15, color: Colors.text },
  cardCost: { fontFamily: Font.bold, fontSize: 13, color: Colors.green, marginTop: 3 },
  cardMeta: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft, marginTop: 3 },
  cardBtn: { minWidth: 84, maxWidth: 120, height: 38, paddingHorizontal: 12, borderRadius: 11, backgroundColor: Colors.green, alignItems: 'center', justifyContent: 'center' },
  cardBtnOff: { backgroundColor: Colors.parchment },
  cardBtnText: { fontFamily: Font.semibold, fontSize: 13, color: '#FFFFFF' },
  hint: { fontFamily: Font.regular, fontSize: 12, lineHeight: 18, color: Colors.textSoft, marginBottom: 10 },
  empty: { fontFamily: Font.regular, fontSize: 14, color: Colors.textSoft, textAlign: 'center', marginTop: 40 },
  notice: { backgroundColor: '#FFFFFF', borderRadius: 18, borderWidth: 1, borderColor: Colors.border, padding: 18, marginTop: 16, alignItems: 'center' },
  noticeTitle: { fontFamily: Font.display, fontSize: 19, color: Colors.text, textAlign: 'center' },
  noticeBody: { fontFamily: Font.regular, fontSize: 14, lineHeight: 20, color: Colors.textSoft, textAlign: 'center', marginTop: 6 },
  primaryBtn: { height: 48, paddingHorizontal: 24, borderRadius: 14, backgroundColor: Colors.green, alignItems: 'center', justifyContent: 'center', marginTop: 14 },
  primaryText: { fontFamily: Font.semibold, fontSize: 15, color: '#FFFFFF' },
  codeOverlay: { flex: 1, backgroundColor: 'rgba(6,46,42,0.55)', alignItems: 'center', justifyContent: 'center', padding: 28 },
  codeCard: { width: '100%', backgroundColor: Colors.cream, borderRadius: 24, padding: 24, alignItems: 'center' },
  codeLabel: { fontFamily: Font.medium, fontSize: 14, color: Colors.textSoft },
  codeValue: { fontFamily: Font.bold, fontSize: 34, letterSpacing: 3, color: Colors.greenDeep, marginTop: 10 },
  codeName: { fontFamily: Font.regular, fontSize: 14, color: Colors.text, marginTop: 6, textAlign: 'center' },
});
