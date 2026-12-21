// app/points.tsx — "How points work": earn rate, bonuses and tiers from ESB Loop
// (GET /api/loyalty/program; the server falls back to the rules set in the Loop CMS).
import { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ScrollView, ActivityIndicator } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Colors, Font } from '@/constants/theme';
import { useLang } from '@/i18n';
import { useAuth } from '@/context/AuthContext';
import { useLoyalty } from '@/utils/useLoyalty';
import { getLoyaltyProgram, type LoyaltyProgram } from '@/services/api';

const rp = (n: number) => `Rp ${Math.round(n).toLocaleString('id-ID')}`;
const times = (n: number) => `×${String(n).replace('.', ',')}`;

export default function PointsScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { t } = useLang();
  const { user } = useAuth();
  const { profile } = useLoyalty();
  const [program, setProgram] = useState<LoyaltyProgram | null>(null);
  const [failed, setFailed] = useState(false);

  const load = () => {
    setFailed(false);
    getLoyaltyProgram().then(setProgram).catch(() => setFailed(true));
  };
  useEffect(load, []);

  const linked = !!user?.esbLinked;
  const currentTier = profile?.tier?.name?.toLowerCase() ?? null;

  return (
    <View style={[styles.container, { paddingTop: insets.top + 6 }]}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.backBtn} onPress={() => router.back()} accessibilityLabel={t('account.close')}>
          <Ionicons name="chevron-back" size={22} color={Colors.text} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>{t('points.title')}</Text>
        <View style={{ width: 40 }} />
      </View>

      {!program ? (
        <View style={styles.center}>
          {failed ? (
            <>
              <Text style={styles.muted}>{t('rewards.unavailable')}</Text>
              <TouchableOpacity style={styles.primaryBtn} onPress={load}>
                <Text style={styles.primaryText}>{t('common.retry')}</Text>
              </TouchableOpacity>
            </>
          ) : <ActivityIndicator color={Colors.green} />}
        </View>
      ) : (
        <ScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: insets.bottom + 32 }}>
          <View style={styles.earnCard}>
            <Text style={styles.eyebrow}>{t('points.earnEyebrow')}</Text>
            <Text style={styles.earnHeadline}>
              {t('points.earnRate', { points: program.earn.points, amount: rp(program.earn.spend) })}
            </Text>
            <Text style={styles.earnBody}>{t('points.earnWhere')}</Text>
          </View>

          <Text style={styles.section}>{t('points.bonuses')}</Text>
          {program.welcomeBonus > 0 && (
            <Row icon="gift-outline" title={t('points.welcome')} value={t('points.plus', { n: program.welcomeBonus })} />
          )}
          {program.completionBonus > 0 && (
            <Row icon="person-circle-outline" title={t('points.profile')} value={t('points.plus', { n: program.completionBonus })} />
          )}

          <Text style={styles.section}>{t('points.tiers')}</Text>
          <Text style={styles.hint}>{t('points.tiersHint')}</Text>
          {program.tiers.map(tier => {
            const isCurrent = currentTier === tier.name.toLowerCase();
            return (
              <View key={tier.name} style={[styles.tierRow, isCurrent && styles.tierRowOn]}>
                <View style={{ flex: 1 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <Text style={styles.tierName}>{tier.name}</Text>
                    {isCurrent && <View style={styles.youPill}><Text style={styles.youText}>{t('points.you')}</Text></View>}
                  </View>
                  <Text style={styles.tierMeta}>
                    {tier.qualification > 0 ? t('points.spendToReach', { amount: rp(tier.qualification) }) : t('points.startTier')}
                  </Text>
                </View>
                <Text style={styles.tierMult}>{t('points.multiplier', { x: times(tier.multiplier) })}</Text>
              </View>
            );
          })}

          {program.expiry === 'endOfYear' && <Text style={styles.fine}>{t('points.expiry')}</Text>}

          <TouchableOpacity
            style={[styles.primaryBtn, { alignSelf: 'stretch' }]}
            onPress={() => router.push((linked ? '/rewards' : user ? '/link-membership' : '/auth/welcome') as any)}
          >
            <Text style={styles.primaryText}>{linked ? t('points.seeRewards') : t('home.joinCta')}</Text>
          </TouchableOpacity>
        </ScrollView>
      )}
    </View>
  );
}

function Row({ icon, title, value }: { icon: keyof typeof Ionicons.glyphMap; title: string; value: string }) {
  return (
    <View style={styles.row}>
      <View style={styles.rowIcon}><Ionicons name={icon} size={20} color={Colors.green} /></View>
      <Text style={styles.rowTitle}>{title}</Text>
      <Text style={styles.rowValue}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.cream },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 8 },
  backBtn: { width: 40, height: 40, borderRadius: 20, backgroundColor: Colors.parchment, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { fontFamily: Font.display, fontSize: 20, color: Colors.text },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  muted: { fontFamily: Font.regular, fontSize: 14, color: Colors.textSoft, textAlign: 'center' },
  earnCard: { backgroundColor: Colors.greenDeep, borderRadius: 22, padding: 18, marginTop: 8 },
  eyebrow: { fontFamily: Font.semibold, fontSize: 11, letterSpacing: 1.2, textTransform: 'uppercase', color: Colors.goldLight },
  earnHeadline: { fontFamily: Font.display, fontSize: 24, lineHeight: 30, color: '#FFFFFF', marginTop: 6 },
  earnBody: { fontFamily: Font.regular, fontSize: 13, lineHeight: 19, color: '#CFE7E2', marginTop: 6 },
  section: { fontFamily: Font.display, fontSize: 18, color: Colors.text, marginTop: 24, marginBottom: 10 },
  hint: { fontFamily: Font.regular, fontSize: 13, lineHeight: 19, color: Colors.textSoft, marginTop: -4, marginBottom: 10 },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, marginBottom: 8,
    backgroundColor: '#FFFFFF', borderRadius: 16, borderWidth: 1, borderColor: Colors.border,
  },
  rowIcon: { width: 36, height: 36, borderRadius: 18, backgroundColor: Colors.parchment, alignItems: 'center', justifyContent: 'center' },
  rowTitle: { flex: 1, fontFamily: Font.medium, fontSize: 14, color: Colors.text },
  rowValue: { fontFamily: Font.bold, fontSize: 14, color: Colors.green },
  tierRow: {
    flexDirection: 'row', alignItems: 'center', padding: 14, marginBottom: 8,
    backgroundColor: '#FFFFFF', borderRadius: 16, borderWidth: 1, borderColor: Colors.border,
  },
  tierRowOn: { borderColor: Colors.green, borderWidth: 1.5 },
  tierName: { fontFamily: Font.semibold, fontSize: 15, color: Colors.text },
  tierMeta: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft, marginTop: 3 },
  tierMult: { fontFamily: Font.bold, fontSize: 13, color: Colors.green },
  youPill: { backgroundColor: Colors.green, borderRadius: 8, paddingHorizontal: 7, paddingVertical: 2 },
  youText: { fontFamily: Font.semibold, fontSize: 10, color: '#FFFFFF' },
  fine: { fontFamily: Font.regular, fontSize: 12, lineHeight: 18, color: Colors.textSoft, marginTop: 12 },
  primaryBtn: { height: 48, paddingHorizontal: 24, borderRadius: 14, backgroundColor: Colors.green, alignItems: 'center', justifyContent: 'center', marginTop: 20 },
  primaryText: { fontFamily: Font.semibold, fontSize: 15, color: '#FFFFFF' },
});
