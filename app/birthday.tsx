// app/birthday.tsx — optional birthday (day + month, no year).
// Shown once after Apple/Google sign-in (from Home), and from the account menu.
import { useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ScrollView } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Colors, Font } from '@/constants/theme';
import { useAuth } from '@/context/AuthContext';
import { useLang } from '@/i18n';

const MONTHS = {
  id: ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'],
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
};
const DAYS_IN = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export default function BirthdayScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { user, setBirthday } = useAuth();
  const { t, lang } = useLang();
  const [month, setMonth] = useState<number | null>(user?.birthday?.month ?? null);
  const [day, setDay] = useState<number | null>(user?.birthday?.day ?? null);
  const [saving, setSaving] = useState(false);

  const firstName = (user?.name || '').trim().split(/\s+/)[0];
  const maxDay = month ? DAYS_IN[month - 1] : 31;
  const canSave = !!month && !!day && day <= maxDay;

  const close = () => (router.canGoBack() ? router.back() : router.replace('/'));

  const skip = async () => {
    // Remember that we asked, so the prompt doesn't come back.
    if (user && user.birthday === undefined) await setBirthday(null);
    close();
  };

  const save = async () => {
    if (!canSave || saving) return;
    setSaving(true);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    await setBirthday({ day: day!, month: month! });
    setSaving(false);
    close();
  };

  const remove = async () => {
    await setBirthday(null);
    close();
  };

  const pick = (fn: () => void) => () => {
    Haptics.selectionAsync().catch(() => {});
    fn();
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top + 8 }]}>
      <View style={styles.topRow}>
        <TouchableOpacity onPress={skip} hitSlop={12} style={styles.skipBtn} accessibilityRole="button">
          <Text style={styles.skipText}>{t('birthday.skip')}</Text>
        </TouchableOpacity>
      </View>

      <ScrollView contentContainerStyle={styles.body} showsVerticalScrollIndicator={false}>
        <View style={styles.iconWrap}>
          <Ionicons name="gift-outline" size={32} color={Colors.greenDeep} />
        </View>
        <Text style={styles.title}>
          {firstName ? t('birthday.titleNamed', { name: firstName }) : t('birthday.title')}
        </Text>
        <Text style={styles.sub}>{t('birthday.body')}</Text>

        <Text style={styles.label}>{t('birthday.month')}</Text>
        <View style={styles.monthGrid}>
          {MONTHS[lang].map((m, i) => {
            const on = month === i + 1;
            return (
              <TouchableOpacity
                key={m}
                style={[styles.monthCell, on && styles.cellOn]}
                onPress={pick(() => { setMonth(i + 1); if (day && day > DAYS_IN[i]) setDay(null); })}
                accessibilityRole="radio"
                accessibilityState={{ checked: on }}
              >
                <Text style={[styles.cellText, on && styles.cellTextOn]}>{m}</Text>
              </TouchableOpacity>
            );
          })}
        </View>

        <Text style={styles.label}>{t('birthday.day')}</Text>
        <View style={styles.dayGrid}>
          {Array.from({ length: 31 }, (_, i) => i + 1).map(d => {
            const on = day === d;
            const disabled = d > maxDay;
            return (
              <TouchableOpacity
                key={d}
                style={[styles.dayCell, on && styles.cellOn, disabled && { opacity: 0.25 }]}
                onPress={pick(() => setDay(d))}
                disabled={disabled}
                accessibilityRole="radio"
                accessibilityState={{ checked: on, disabled }}
              >
                <Text style={[styles.cellText, on && styles.cellTextOn]}>{d}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
        <Text style={styles.hint}>{t('birthday.noYear')}</Text>
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: insets.bottom + 16 }]}>
        <TouchableOpacity
          style={[styles.saveBtn, !canSave && { opacity: 0.45 }]}
          onPress={save}
          disabled={!canSave || saving}
          accessibilityRole="button"
        >
          <Text style={styles.saveText}>{t('birthday.save')}</Text>
        </TouchableOpacity>
        {user?.birthday ? (
          <TouchableOpacity onPress={remove} style={styles.secondaryBtn}>
            <Text style={[styles.secondaryText, { color: Colors.hibiscus }]}>{t('birthday.remove')}</Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity onPress={skip} style={styles.secondaryBtn}>
            <Text style={styles.secondaryText}>{t('birthday.notNow')}</Text>
          </TouchableOpacity>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.cream },
  topRow: { flexDirection: 'row', justifyContent: 'flex-end', paddingHorizontal: 20 },
  skipBtn: { height: 44, justifyContent: 'center' },
  skipText: { fontFamily: Font.semibold, fontSize: 15, color: Colors.textSoft },
  body: { paddingHorizontal: 24, paddingBottom: 24 },
  iconWrap: {
    width: 64, height: 64, borderRadius: 20, backgroundColor: Colors.goldLight,
    alignItems: 'center', justifyContent: 'center', marginTop: 8,
  },
  title: { fontFamily: Font.display, fontSize: 30, lineHeight: 36, color: Colors.text, marginTop: 20 },
  sub: { fontFamily: Font.regular, fontSize: 15, lineHeight: 22, color: Colors.textSoft, marginTop: 10 },
  label: { fontFamily: Font.semibold, fontSize: 13, color: Colors.textSoft, marginTop: 26, marginBottom: 10 },
  monthGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  monthCell: {
    width: '23%', flexGrow: 1, height: 44, borderRadius: 12, backgroundColor: '#FFFFFF',
    borderWidth: 1, borderColor: Colors.border, alignItems: 'center', justifyContent: 'center',
  },
  dayGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  dayCell: {
    width: '12.6%', aspectRatio: 1, borderRadius: 10, backgroundColor: '#FFFFFF',
    borderWidth: 1, borderColor: Colors.border, alignItems: 'center', justifyContent: 'center',
  },
  cellOn: { backgroundColor: Colors.green, borderColor: Colors.green },
  cellText: { fontFamily: Font.medium, fontSize: 15, color: Colors.text },
  cellTextOn: { color: '#FFFFFF', fontFamily: Font.semibold },
  hint: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft, marginTop: 10 },
  footer: { paddingHorizontal: 24, paddingTop: 12, gap: 4, borderTopWidth: 1, borderTopColor: Colors.border, backgroundColor: Colors.cream },
  saveBtn: { height: 52, borderRadius: 14, backgroundColor: Colors.green, alignItems: 'center', justifyContent: 'center' },
  saveText: { fontFamily: Font.semibold, fontSize: 16, color: '#FFFFFF' },
  secondaryBtn: { height: 44, alignItems: 'center', justifyContent: 'center' },
  secondaryText: { fontFamily: Font.semibold, fontSize: 14, color: Colors.green },
});
