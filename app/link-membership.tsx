// app/link-membership.tsx — Optional: link an ESB Loop membership to the account.
// The customer proves their phone number by sending ESB's pre-filled WhatsApp
// message; our server checks the code with ESB and saves the membership.
// Never required for ordering (Apple 4.2.3(i)), and hidden when WhatsApp isn't installed.
import { useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator, Linking } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import * as Sentry from '@sentry/react-native';
import { Colors, Font } from '@/constants/theme';
import { useLang } from '@/i18n';
import { useAuth } from '@/context/AuthContext';
import { useBranch } from '@/context/BranchContext';
import { startMembershipLink, verifyMembershipLink, joinMembership } from '@/services/api';

type Step = 'intro' | 'waiting' | 'done' | 'notMember' | 'canJoin' | 'joined' | 'verifyAgain' | 'expired' | 'error' | 'noWhatsApp';
const POLL_MS = 3000;
const TIMEOUT_MS = 5 * 60 * 1000;

export default function LinkMembershipScreen() {
  const router = useRouter();
  const { t, lang } = useLang();
  const { user, serverLinked, applyMembership } = useAuth();
  const { currentBranchCode } = useBranch();
  const [step, setStep] = useState<Step>('intro');
  const [busy, setBusy] = useState(false);
  const [hasWhatsApp, setHasWhatsApp] = useState<boolean | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAt = useRef(0);

  useEffect(() => {
    Linking.canOpenURL('whatsapp://send').then(setHasWhatsApp).catch(() => setHasWhatsApp(false));
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, []);

  const stopPolling = () => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = null;
  };

  const poll = async () => {
    if (Date.now() - startedAt.current > TIMEOUT_MS) { stopPolling(); setStep('expired'); return; }
    try {
      const r = await verifyMembershipLink(currentBranchCode);
      if (r.status === 'EXPIRED') { stopPolling(); setStep('expired'); return; }
      if (r.status !== 'VERIFIED') return;
      stopPolling();
      await applyMembership({ phone: r.phone || '', memberCode: r.memberCode ?? null, name: r.name, authkey: r.authkey, birthday: r.birthday });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      setStep(r.memberCode ? 'done' : r.canJoin ? 'canJoin' : 'notMember');
    } catch {
      // network hiccup: keep polling until the timeout
    }
  };

  const start = async () => {
    if (!hasWhatsApp) { setStep('noWhatsApp'); return; }
    setBusy(true);
    try {
      const { url } = await startMembershipLink(currentBranchCode, lang);
      startedAt.current = Date.now();
      setStep('waiting');
      stopPolling();
      pollRef.current = setInterval(poll, POLL_MS);
      await Linking.openURL(url);
    } catch (err) {
      Sentry.captureException(err, { tags: { context: 'membership_link' } });
      setStep('error');
    } finally {
      setBusy(false);
    }
  };

  const join = async () => {
    setBusy(true);
    try {
      const r = await joinMembership();
      if (r.memberCode) {
        await applyMembership({ phone: user?.phone || '', memberCode: r.memberCode, name: user?.name });
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
        setStep('joined');
      } else {
        setStep('verifyAgain');
      }
    } catch (err) {
      Sentry.captureException(err, { tags: { context: 'membership_join' } });
      setStep('error');
    } finally {
      setBusy(false);
    }
  };

  const body = (() => {
    if (!user || !serverLinked) {
      return { icon: 'person-circle-outline' as const, title: t('link.signInTitle'), text: t('link.signInBody') };
    }
    switch (step) {
      case 'waiting': return { icon: 'logo-whatsapp' as const, title: t('link.waitingTitle'), text: t('link.waitingBody') };
      case 'done': return { icon: 'checkmark-circle' as const, title: t('link.doneTitle'), text: t('link.doneBody') };
      case 'notMember': return { icon: 'information-circle-outline' as const, title: t('link.notMemberTitle'), text: t('link.notMemberBody') };
      case 'canJoin': return { icon: 'sparkles-outline' as const, title: t('link.notMemberTitle'), text: t('link.joinBody') };
      case 'joined': return { icon: 'checkmark-circle' as const, title: t('link.joinedTitle'), text: t('link.joinedBody') };
      case 'verifyAgain': return { icon: 'refresh-circle-outline' as const, title: t('link.joinedTitle'), text: t('link.verifyAgainBody') };
      case 'expired': return { icon: 'time-outline' as const, title: t('link.expiredTitle'), text: t('link.expiredBody') };
      case 'error': return { icon: 'alert-circle-outline' as const, title: t('link.errorTitle'), text: t('link.errorBody') };
      case 'noWhatsApp': return { icon: 'logo-whatsapp' as const, title: t('link.noWhatsAppTitle'), text: t('link.noWhatsAppBody') };
      default: return { icon: 'card-outline' as const, title: t('link.introTitle'), text: t('link.introBody') };
    }
  })();

  const canStart = !!user && serverLinked && ['intro', 'expired', 'error', 'verifyAgain'].includes(step) && hasWhatsApp !== false;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.closeBtn} onPress={() => router.back()} accessibilityLabel={t('link.notNow')}>
          <Ionicons name="chevron-down" size={24} color={Colors.text} />
        </TouchableOpacity>
        <View style={styles.dragHandle} />
      </View>

      <View style={styles.content}>
        <Ionicons name={body.icon} size={56} color={Colors.green} />
        <Text style={styles.title}>{body.title}</Text>
        <Text style={styles.text}>{body.text}</Text>

        {step === 'waiting' && <ActivityIndicator style={{ marginTop: 24 }} color={Colors.green} />}

        {canStart && (
          <TouchableOpacity style={styles.primaryBtn} onPress={start} disabled={busy} activeOpacity={0.85}>
            {busy ? <ActivityIndicator color="#fff" /> : (
              <>
                <Ionicons name="logo-whatsapp" size={18} color="#fff" />
                <Text style={styles.primaryText}>{t(step === 'intro' ? 'link.verifyWhatsApp' : 'link.tryAgain')}</Text>
              </>
            )}
          </TouchableOpacity>
        )}

        {step === 'canJoin' && (
          <TouchableOpacity style={styles.primaryBtn} onPress={join} disabled={busy} activeOpacity={0.85}>
            {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>{t('link.join')}</Text>}
          </TouchableOpacity>
        )}

        {(step === 'done' || step === 'joined') && (
          <TouchableOpacity style={styles.primaryBtn} onPress={() => router.replace('/rewards' as any)} activeOpacity={0.85}>
            <Text style={styles.primaryText}>{t('home.rewards')}</Text>
          </TouchableOpacity>
        )}
        {(step === 'done' || step === 'joined') && (
          <TouchableOpacity style={styles.secondaryBtn} onPress={() => router.replace('/barcode' as any)}>
            <Text style={styles.secondaryText}>{t('link.showCard')}</Text>
          </TouchableOpacity>
        )}

        {step !== 'done' && step !== 'joined' && (
          <TouchableOpacity style={styles.secondaryBtn} onPress={() => router.back()}>
            <Text style={styles.secondaryText}>{t(step === 'notMember' ? 'common.ok' : 'link.notNow')}</Text>
          </TouchableOpacity>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#FFFFFF', alignItems: 'center' },
  header: { alignItems: 'center', paddingTop: 12, paddingBottom: 6, width: '100%' },
  dragHandle: { width: 36, height: 4, borderRadius: 2, backgroundColor: '#E0E0E0', marginBottom: 8 },
  closeBtn: { position: 'absolute', left: 16, top: 12, width: 36, height: 36, borderRadius: 18, backgroundColor: '#F5F5F5', alignItems: 'center', justifyContent: 'center', zIndex: 10 },
  content: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 32, marginTop: -40 },
  title: { fontFamily: Font.displayBold, fontSize: 22, color: Colors.text, textAlign: 'center', marginTop: 16 },
  text: { fontFamily: Font.regular, fontSize: 15, lineHeight: 22, color: Colors.textSoft, textAlign: 'center', marginTop: 10 },
  primaryBtn: { flexDirection: 'row', gap: 8, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.green, paddingHorizontal: 28, paddingVertical: 14, borderRadius: 14, marginTop: 28, minWidth: 240 },
  primaryText: { fontFamily: Font.bold, fontSize: 16, color: '#fff' },
  secondaryBtn: { paddingVertical: 14, marginTop: 8 },
  secondaryText: { fontFamily: Font.medium, fontSize: 15, color: Colors.textSoft },
});
