// app/birthday.tsx — optional birthday (day + month, no year), picked on two wheels.
// Shown once after Apple/Google sign-in (from Home), and from the account menu.
import { useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Platform } from 'react-native';
import { useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Colors, Font } from '@/constants/theme';
import { useAuth } from '@/context/AuthContext';
import { useLang } from '@/i18n';
import { WheelPicker, WHEEL_ROW, WHEEL_HEIGHT } from '@/components/WheelPicker';

const MONTHS = {
  id: ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
};
const DAYS_IN = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export default function BirthdayScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { user, setBirthday } = useAuth();
  const { t, lang } = useLang();
  const [month, setMonth] = useState<number>(user?.birthday?.month ?? 1);
  const [day, setDay] = useState<number>(user?.birthday?.day ?? 1);
  const [saving, setSaving] = useState(false);

  const firstName = (user?.name && user.name !== user.phone ? user.name : '').trim().split(/\s+/)[0];
  const maxDay = DAYS_IN[month - 1];

  const close = () => (router.canGoBack() ? router.back() : router.replace('/'));

  const skip = async () => {
    // Remember that we asked, so the prompt doesn't come back.
    if (user && user.birthday === undefined) await setBirthday(null);
    close();
  };

  const save = async () => {
    if (saving) return;
    setSaving(true);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    await setBirthday({ day: Math.min(day, maxDay), month });
    setSaving(false);
    close();
  };

  const remove = async () => {
    await setBirthday(null);
    close();
  };

  // iOS shows this as a sheet below the status bar; Android shows it full screen.
  const top = Platform.OS === 'ios' ? 12 : insets.top + 8;

  return (
    <View style={[styles.container, { paddingTop: top, paddingBottom: insets.bottom + 16 }]}>
      <View style={styles.topRow}>
        <TouchableOpacity onPress={skip} hitSlop={12} style={styles.skipBtn} accessibilityRole="button">
          <Text style={styles.skipText}>{t('birthday.skip')}</Text>
        </TouchableOpacity>
      </View>

      <Text style={styles.title}>
        {firstName ? t('birthday.titleNamed', { name: firstName }) : t('birthday.title')}
      </Text>
      <Text style={styles.sub}>{t('birthday.body')}</Text>

      <View style={styles.wheels}>
        <View pointerEvents="none" style={styles.band} />
        <WheelPicker
          label={t('birthday.month')}
          showBand={false}
          items={MONTHS[lang].map((m, i) => ({ label: m, value: i + 1 }))}
          value={month}
          onChange={(m) => { setMonth(m); if (day > DAYS_IN[m - 1]) setDay(DAYS_IN[m - 1]); }}
        />
        <WheelPicker
          label={t('birthday.day')}
          showBand={false}
          width={96}
          items={Array.from({ length: maxDay }, (_, i) => ({ label: String(i + 1), value: i + 1 }))}
          value={Math.min(day, maxDay)}
          onChange={setDay}
        />
      </View>
      <Text style={styles.hint}>{t('birthday.noYear')}</Text>

      <View style={{ flex: 1 }} />

      <TouchableOpacity style={styles.saveBtn} onPress={save} disabled={saving} accessibilityRole="button">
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
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.cream, paddingHorizontal: 24 },
  topRow: { flexDirection: 'row', justifyContent: 'flex-end' },
  skipBtn: { height: 40, justifyContent: 'center' },
  skipText: { fontFamily: Font.semibold, fontSize: 15, color: Colors.textSoft },
  title: { fontFamily: Font.display, fontSize: 30, lineHeight: 36, color: Colors.text, marginTop: 8 },
  sub: { fontFamily: Font.regular, fontSize: 15, lineHeight: 22, color: Colors.textSoft, marginTop: 10 },
  wheels: {
    flexDirection: 'row', gap: 8, marginTop: 28, height: WHEEL_HEIGHT,
    backgroundColor: '#FFFFFF', borderRadius: 20, borderWidth: 1, borderColor: Colors.border,
    paddingHorizontal: 12, overflow: 'hidden',
  },
  band: {
    position: 'absolute', left: 8, right: 8, top: (WHEEL_HEIGHT - WHEEL_ROW) / 2, height: WHEEL_ROW,
    borderRadius: 12, backgroundColor: Colors.greenMint,
  },
  hint: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft, marginTop: 10, textAlign: 'center' },
  saveBtn: { height: 52, borderRadius: 14, backgroundColor: Colors.green, alignItems: 'center', justifyContent: 'center' },
  saveText: { fontFamily: Font.semibold, fontSize: 16, color: '#FFFFFF' },
  secondaryBtn: { height: 44, alignItems: 'center', justifyContent: 'center', marginTop: 4 },
  secondaryText: { fontFamily: Font.semibold, fontSize: 14, color: Colors.green },
});
