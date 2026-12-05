// app/payment-status.tsx — Unified payment status screen
// Handles QRIS (QR display + countdown), DANA/OVO (verification polling), and Bayar di Kasir.
import { useEffect, useState, useRef } from 'react';
import { View, Text, StyleSheet, ActivityIndicator, TouchableOpacity, Animated, Linking } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import * as Haptics from 'expo-haptics';
import * as Sentry from '@sentry/react-native';
import QRCode from 'react-native-qrcode-svg';
import { validatePayment, type PaymentValidateResponse } from '@/services/api';
import { Colors, Font, Radius } from '@/constants/theme';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useBranch } from '@/context/BranchContext';
import { getBranchPhoneDigits } from '@/constants/stores';
import { useLang } from '@/i18n';
import { relativeTime } from '@/utils/formatting';

// Bayar di Kasir qrData handoff — kept in module-level state instead of
// route params because the base64 payload contains `+`, `/`, `=` which get
// mangled through expo-router URL serialization (+ → space). Corrupted qrData
// means POS scans garbage, silently rejects. Same pattern as welcome.tsx's
// pendingOtp. Consumed once on mount; held in a ref so re-renders keep it.
let pendingCashierQr: string | null = null;
export function setPendingCashierQr(qr: string) { pendingCashierQr = qr; }
export function consumePendingCashierQr() {
  const v = pendingCashierQr;
  pendingCashierQr = null;
  return v;
}

const POLL_INTERVAL = 4_000;
// Once we're in paid_but_not_pushed, slow the poll to conserve battery —
// the cashier may take a minute or more to act on the POS popup.
const SLOW_POLL_INTERVAL = 15_000;
// If payment settles but flagPushToPOS doesn't flip true within this window,
// assume the POS integration failed and show the recovery state. Customer
// already paid real money; silently leaving them on a loading spinner is
// worse than proactively telling them to contact the branch.
const STUCK_THRESHOLD_MS = 30_000;
// Hard cap on how long we'll keep hitting validatePayment. Beyond this, the
// phone stays on the recovery screen but we stop the network calls and
// surface the support path.
const MAX_TOTAL_POLL_DURATION = 30 * 60 * 1000;

type Mode =
  | 'loading'
  | 'qris'
  | 'redirect'
  | 'cashier'
  | 'success'
  | 'expired'
  | 'paid_but_not_pushed'
  | 'support_required';

const TERMINAL_MODES: Mode[] = ['success', 'expired', 'support_required'];

// Reuses the shared relative-time wording ("4 detik lalu" / "4 sec ago")
function formatTimeSince(timestamp: number): string {
  return relativeTime(timestamp);
}

export default function PaymentStatusScreen() {
  const params = useLocalSearchParams<{
    orderID: string;
    branchCode: string;
    queueNum?: string;
    total?: string;
    paymentMethod?: string;
    qrString?: string;
    redirectURL?: string;
  }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { branch } = useBranch();
  const { t } = useLang();

  const [mode, setMode] = useState<Mode>('loading');
  const [payData, setPayData] = useState<PaymentValidateResponse | null>(null);
  const [countdown, setCountdown] = useState(0);
  const [settlementAt, setSettlementAt] = useState<number | null>(null);
  const [, setTick] = useState(0); // drives the "time since" label refresh
  const scaleAnim = useRef(new Animated.Value(0)).current;
  const modeRef = useRef<Mode>('loading');
  useEffect(() => { modeRef.current = mode; }, [mode]);

  const { orderID, branchCode } = params;
  const paymentMethod = params.paymentMethod || '';
  const queueNum = params.queueNum || '';
  const total = params.total || '';
  const initialQrString = params.qrString || '';
  // Held in a ref so re-renders don't re-consume (consume is destructive).
  const cashierQrDataRef = useRef<string>(consumePendingCashierQr() || '');
  const cashierQrData = cashierQrDataRef.current;

  const fmtRp = (n: number) => `Rp ${n.toLocaleString('id-ID')}`;
  const displayAmount = payData?.paymentTotal
    ? fmtRp(payData.paymentTotal)
    : total
      ? `Rp ${(Number(total) * 1000).toLocaleString('id-ID')}`
      : '';

  const formatTime = (s: number) => {
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${m}:${sec.toString().padStart(2, '0')}`;
  };

  // ── Main polling lifecycle ────────────────────────────────────────────
  useEffect(() => {
    // Guard against missing route params — otherwise validatePayment would fire
    // with undefined args and the screen would stall on the loading state.
    if (!orderID || !branchCode) {
      setMode('expired');
      return;
    }

    if (paymentMethod === 'cashier') {
      setMode('cashier');
      return;
    }

    // Fast path: cart already extracted qrString from the order response, so we
    // can render the QR immediately while the first poll runs in the background.
    if (initialQrString) {
      setPayData(prev => prev ?? ({ qrString: initialQrString } as PaymentValidateResponse));
      setMode('qris');
    }

    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let active = true;
    const startTime = Date.now();
    let pollCount = 0;

    const stopPolling = () => {
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    };

    /** Interpret a validatePayment response. Transitions mode where appropriate. */
    const applyPollResult = (data: PaymentValidateResponse, elapsedMs: number) => {
      setPayData(data);
      if (data.timeRemaining != null) setCountdown(data.timeRemaining);

      if (data.status === 'settlement') {
        // Capture the moment settlement was first observed so the stuck-state
        // UI can show "paid X ago" to both the customer and the cashier.
        setSettlementAt(prev => prev ?? Date.now());

        // Happy path: payment settled AND the POS terminal got the order.
        if (data.flagPushToPOS === true) {
          setMode('success');
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
          return;
        }
        // Already showing recovery screen — keep polling (slower), the cashier
        // may push manually; we'll detect flagPushToPOS flipping to true.
        if (modeRef.current === 'paid_but_not_pushed') return;

        // Trust-critical: payment settled but POS never confirmed. After a
        // 30s grace window (null may briefly mean "still processing") we
        // surface the recovery screen so the customer can reach the branch.
        if (elapsedMs > STUCK_THRESHOLD_MS) {
          setMode('paid_but_not_pushed');
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
          Sentry.captureMessage('Payment settled but flagPushToPOS stayed false', {
            level: 'warning',
            tags: { context: 'payment_reconciliation' },
            extra: {
              orderID,
              branchCode,
              elapsedMs,
              pollCount,
              paymentTotal: data.paymentTotal,
              flagPushToPOS: data.flagPushToPOS,
              errorMessage: data.errorMessage,
            },
          });
        }
        return;
      }

      if (data.status === 'expired' || data.status === 'closed') {
        setMode('expired');
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
      }
    };

    const doPoll = async () => {
      pollCount += 1;
      const elapsedMs = Date.now() - startTime;
      try {
        const data = await validatePayment(orderID, branchCode);
        if (!active) return;

        Sentry.addBreadcrumb({
          category: 'payment_polling',
          message: 'Poll cycle',
          level: 'info',
          data: {
            orderID,
            pollCount,
            status: data.status,
            flagPushToPOS: data.flagPushToPOS,
            timeRemaining: data.timeRemaining,
            elapsedMs,
            mode: modeRef.current,
          },
        });

        applyPollResult(data, elapsedMs);
      } catch {
        // Network errors — keep polling
      }
    };

    /** Self-scheduling loop so interval can change based on mode. */
    const schedulePoll = () => {
      if (!active) return;
      if (TERMINAL_MODES.includes(modeRef.current)) return;

      const elapsedMs = Date.now() - startTime;
      if (elapsedMs > MAX_TOTAL_POLL_DURATION) {
        setMode('support_required');
        Sentry.captureMessage('Payment polling timed out after 30min', {
          level: 'error',
          tags: { context: 'payment_reconciliation_timeout' },
          extra: {
            orderID,
            branchCode,
            elapsedMs,
            pollCount,
            lastKnownMode: modeRef.current,
          },
        });
        return;
      }

      const delay = modeRef.current === 'paid_but_not_pushed' ? SLOW_POLL_INTERVAL : POLL_INTERVAL;
      pollTimer = setTimeout(async () => {
        await doPoll();
        schedulePoll();
      }, delay);
    };

    // Initial fetch determines starting mode.
    (async () => {
      pollCount += 1;
      try {
        const data = await validatePayment(orderID, branchCode);
        if (!active) return;

        Sentry.addBreadcrumb({
          category: 'payment_polling',
          message: 'Initial poll',
          level: 'info',
          data: {
            orderID,
            status: data.status,
            flagPushToPOS: data.flagPushToPOS,
            timeRemaining: data.timeRemaining,
            hasQrString: !!data.qrString,
          },
        });

        setPayData(data);

        // Immediate terminal states bypass the grace window.
        if (data.status === 'settlement' && data.flagPushToPOS === true) {
          setSettlementAt(Date.now());
          setMode('success');
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
          return;
        }
        if (data.status === 'expired' || data.status === 'closed') {
          setMode('expired');
          return;
        }
        if (data.status === 'settlement') {
          setSettlementAt(Date.now());
        } else {
          setMode(data.qrString ? 'qris' : 'redirect');
        }
        if (data.timeRemaining != null) setCountdown(data.timeRemaining);
        schedulePoll();
      } catch {
        if (!active) return;
        // First fetch failed — assume redirect mode (DANA/OVO), start polling
        setMode('redirect');
        schedulePoll();
      }
    })();

    return () => {
      active = false;
      stopPolling();
    };
  }, [orderID, branchCode, paymentMethod]);

  // Keep the "paid X ago" label fresh while we're on the recovery screen.
  useEffect(() => {
    if (mode !== 'paid_but_not_pushed' || !settlementAt) return;
    const t = setInterval(() => setTick(x => x + 1), 15_000);
    return () => clearInterval(t);
  }, [mode, settlementAt]);

  // ── QRIS countdown (visual, decrements locally every second) ──────────
  useEffect(() => {
    if (mode !== 'qris' || countdown <= 0) return;
    const timer = setInterval(() => {
      setCountdown(prev => {
        if (prev <= 1) {
          setMode('expired');
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [mode]);

  // ── Success: animate + navigate to order tracking ─────────────────────
  useEffect(() => {
    if (mode !== 'success') return;
    Animated.spring(scaleAnim, {
      toValue: 1,
      friction: 4,
      tension: 60,
      useNativeDriver: true,
    }).start();
    const timer = setTimeout(() => router.replace('/(tabs)/order' as any), 2000);
    return () => clearTimeout(timer);
  }, [mode]);

  // ── Render ────────────────────────────────────────────────────────────
  const padStyle = { paddingTop: insets.top + 40, paddingBottom: insets.bottom + 20 };

  if (mode === 'loading') {
    return (
      <View style={[s.container, padStyle]}>
        <ActivityIndicator size="large" color={Colors.green} />
        <Text style={s.subtitle}>{t('paystat.loading')}</Text>
      </View>
    );
  }

  if (mode === 'success') {
    return (
      <View style={[s.container, padStyle]}>
        <Animated.View style={[s.checkCircle, { transform: [{ scale: scaleAnim }] }]}>
          <Ionicons name="checkmark" size={48} color="#fff" />
        </Animated.View>
        <Text style={s.title}>{t('paystat.success')}</Text>
        <Text style={s.subtitle}>{t('paystat.redirecting')}</Text>
      </View>
    );
  }

  if (mode === 'expired') {
    return (
      <View style={[s.container, padStyle]}>
        <View style={s.expiredCircle}>
          <Ionicons name="close" size={48} color="#fff" />
        </View>
        <Text style={s.title}>{t('paystat.failed')}</Text>
        <Text style={s.subtitle}>{t('paystat.expired')}</Text>
        <TouchableOpacity style={s.outlineBtn} onPress={() => router.replace('/(tabs)/order' as any)}>
          <Text style={s.outlineBtnText}>{t('paystat.viewOrder')}</Text>
        </TouchableOpacity>
      </View>
    );
  }

  if (mode === 'paid_but_not_pushed') {
    const branchLabel =
      (branch?.branchCode === branchCode ? branch?.branchName : null) || t('orders.theCashier');
    const supportMessage = encodeURIComponent(
      `Halo, pembayaran untuk pesanan #${orderID}${displayAmount ? ` (${displayAmount})` : ''} sudah berhasil, tetapi pesanan belum masuk ke kitchen. Mohon dibantu push manual dari ESB Order Dashboard.`,
    );
    const contactUrl = `mailto:hello@kamarasan.app?subject=${encodeURIComponent(`Konfirmasi pesanan ${orderID}`)}&body=${supportMessage}`;

    return (
      <View style={[s.container, padStyle]}>
        <View style={s.warnCircle}>
          <Ionicons name="alert" size={44} color="#fff" />
        </View>
        <Text style={s.title}>{t('orders.paymentReceived')}</Text>
        <Text style={s.subtitle}>
          {t('paystat.stuckExplain', { branch: branchLabel })}
        </Text>

        <View style={s.orderIdBox}>
          <Text style={s.orderIdLabel}>{t('common.orderNumber')}</Text>
          <Text style={s.orderIdValue}>{orderID}</Text>
          {displayAmount ? <Text style={s.orderIdAmount}>{displayAmount}</Text> : null}
          {settlementAt ? (
            <Text style={s.orderIdTimeSince}>{t('paystat.paidAgo', { time: formatTimeSince(settlementAt) })}</Text>
          ) : null}
        </View>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={() => Linking.openURL(contactUrl).catch(() => {})}
          style={{ width: '100%', marginTop: 24 }}
        >
          <LinearGradient colors={[Colors.green, Colors.greenDeep]} style={s.primaryBtn}>
            <Ionicons name="mail-outline" size={20} color="#fff" style={{ marginRight: 8 }} />
            <Text style={s.primaryBtnText}>{t('common.emailSupport')}</Text>
          </LinearGradient>
        </TouchableOpacity>

        <TouchableOpacity style={s.outlineBtn} onPress={() => router.replace('/(tabs)/order' as any)}>
          <Text style={s.outlineBtnText}>{t('paystat.viewOrder')}</Text>
        </TouchableOpacity>
      </View>
    );
  }

  if (mode === 'support_required') {
    const supportUrl = `mailto:hello@kamarasan.app?subject=${encodeURIComponent(`Bantuan pesanan ${orderID}`)}&body=${encodeURIComponent(
      `Halo, saya butuh bantuan untuk pesanan #${orderID}${displayAmount ? ` (${displayAmount})` : ''}. Pembayaran sudah diterima tetapi pesanan belum terkonfirmasi di outlet.`,
    )}`;

    return (
      <View style={[s.container, padStyle]}>
        <View style={s.warnCircle}>
          <Ionicons name="help" size={44} color="#fff" />
        </View>
        <Text style={s.title}>{t('paystat.needHelp')}</Text>
        <Text style={s.subtitle}>
          {t('paystat.needHelpExplain')}
        </Text>

        <View style={s.orderIdBox}>
          <Text style={s.orderIdLabel}>{t('common.orderNumber')}</Text>
          <Text style={s.orderIdValue}>{orderID}</Text>
          {displayAmount ? <Text style={s.orderIdAmount}>{displayAmount}</Text> : null}
        </View>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={() => Linking.openURL(supportUrl).catch(() => {})}
          style={{ width: '100%', marginTop: 24 }}
        >
          <LinearGradient colors={[Colors.green, Colors.greenDeep]} style={s.primaryBtn}>
            <Ionicons name="mail-outline" size={20} color="#fff" style={{ marginRight: 8 }} />
            <Text style={s.primaryBtnText}>{t('paystat.contactSupport')}</Text>
          </LinearGradient>
        </TouchableOpacity>

        <TouchableOpacity style={s.outlineBtn} onPress={() => router.replace('/(tabs)/order' as any)}>
          <Text style={s.outlineBtnText}>{t('paystat.viewOrder')}</Text>
        </TouchableOpacity>
      </View>
    );
  }

  if (mode === 'cashier') {
    // New flow (2026-04-22): /qsv1/order/qrData returns a QR the customer
    // shows on-screen; the cashier scans it from their POS to finalize. The
    // older queue-number-only fallback still renders if qrData is missing.
    return (
      <View style={[s.container, padStyle]}>
        <Text style={s.header}>{t('pay.cashier')}</Text>
        {cashierQrData ? (
          <>
            <Text style={s.subtitle}>{t('paystat.showQrToCashier')}</Text>
            <View style={[s.qrCard, { marginTop: 16 }]}>
              <QRCode value={cashierQrData} size={240} backgroundColor="#fff" color={Colors.text} />
            </View>
          </>
        ) : (
          <View style={s.queueBox}>
            <Text style={s.queueLabel}>{t('confirm.queue')}</Text>
            <Text style={s.queueNum}>{queueNum || '-'}</Text>
          </View>
        )}
        {displayAmount ? <Text style={s.amount}>{displayAmount}</Text> : null}
        {orderID ? (
          <View style={s.orderIdBox}>
            <Text style={s.orderIdLabel}>{t('common.orderNumber')}</Text>
            <Text style={s.orderIdValue}>{orderID}</Text>
          </View>
        ) : null}
        {branch?.branchName ? (
          <Text style={s.branchName}>{branch.branchName}</Text>
        ) : null}
        <Text style={s.hint}>
          {cashierQrData
            ? t('paystat.cashierScans')
            : t('paystat.showQueue')}
        </Text>
        <TouchableOpacity
          activeOpacity={0.8}
          onPress={() => router.replace('/(tabs)/order' as any)}
          style={{ width: '100%', marginTop: 32 }}
        >
          <LinearGradient colors={[Colors.green, Colors.greenDeep]} style={s.primaryBtn}>
            <Text style={s.primaryBtnText}>{t('common.trackOrder')}</Text>
          </LinearGradient>
        </TouchableOpacity>
      </View>
    );
  }

  if (mode === 'qris') {
    return (
      <View style={[s.container, padStyle]}>
        <Text style={s.header}>{t('paystat.scanToPay')}</Text>
        <View style={s.qrCard}>
          {payData?.qrString ? (
            <QRCode value={payData.qrString} size={250} backgroundColor="#fff" color={Colors.text} />
          ) : (
            <ActivityIndicator size="large" color={Colors.green} />
          )}
        </View>
        {displayAmount ? <Text style={s.amount}>{displayAmount}</Text> : null}
        {countdown > 0 && (
          <Text style={[s.countdown, countdown < 60 && s.countdownUrgent]}>
            {formatTime(countdown)}
          </Text>
        )}
        <View style={s.waitingRow}>
          <ActivityIndicator size="small" color={Colors.gold} />
          <Text style={s.waitingText}>{t('paystat.waiting')}</Text>
        </View>
      </View>
    );
  }

  // mode === 'redirect' (DANA/OVO/ShopeePay/GoPay verification)
  return (
    <View style={[s.container, padStyle]}>
      <ActivityIndicator size="large" color={Colors.green} style={{ marginBottom: 24 }} />
      <Text style={s.header}>{t('paystat.verifying')}</Text>
      <Text style={s.subtitle}>{t('paystat.verifyingSub')}</Text>
      {displayAmount ? <Text style={[s.amount, { marginTop: 24 }]}>{displayAmount}</Text> : null}
      {params.redirectURL ? (
        // Lets the customer get back to the wallet's payment page if they closed it,
        // or if it didn't open automatically.
        <TouchableOpacity
          style={[s.primaryBtn, { marginTop: 28, alignSelf: 'stretch', backgroundColor: Colors.green }]}
          onPress={() => Linking.openURL(params.redirectURL!).catch(() => {})}
          activeOpacity={0.85}
        >
          <Text style={s.primaryBtnText}>{t('paystat.openPayment')}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const s = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.cream,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
  header: {
    fontFamily: Font.displayBold,
    fontSize: 26,
    color: Colors.text,
    marginBottom: 16,
    textAlign: 'center',
  },
  title: {
    fontFamily: Font.displayBold,
    fontSize: 24,
    color: Colors.text,
    marginTop: 20,
    textAlign: 'center',
  },
  subtitle: {
    fontFamily: Font.medium,
    fontSize: 14,
    color: Colors.textSoft,
    marginTop: 8,
    textAlign: 'center',
  },
  amount: {
    fontFamily: Font.bold,
    fontSize: 28,
    color: Colors.text,
    marginTop: 16,
  },
  // ── QRIS ──
  qrCard: {
    backgroundColor: '#fff',
    padding: 20,
    borderRadius: Radius.lg,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 290,
    minWidth: 290,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 16,
    elevation: 4,
  },
  countdown: {
    fontFamily: Font.semibold,
    fontSize: 20,
    color: Colors.green,
    marginTop: 12,
  },
  countdownUrgent: {
    color: Colors.hibiscus,
  },
  waitingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 20,
  },
  waitingText: {
    fontFamily: Font.medium,
    fontSize: 14,
    color: Colors.textSoft,
  },
  // ── Cashier ──
  queueBox: {
    alignItems: 'center',
    marginVertical: 24,
  },
  queueLabel: {
    fontFamily: Font.medium,
    fontSize: 14,
    color: Colors.textSoft,
    marginBottom: 8,
  },
  queueNum: {
    fontFamily: Font.displayBlack,
    fontSize: 72,
    color: Colors.greenDeep,
    lineHeight: 80,
  },
  branchName: {
    fontFamily: Font.semibold,
    fontSize: 14,
    color: Colors.textSoft,
    marginTop: 8,
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  hint: {
    fontFamily: Font.regular,
    fontSize: 14,
    color: Colors.textSoft,
    marginTop: 16,
    textAlign: 'center',
  },
  // ── Success / Expired circles ──
  checkCircle: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: Colors.green,
    alignItems: 'center',
    justifyContent: 'center',
  },
  expiredCircle: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: Colors.hibiscus,
    alignItems: 'center',
    justifyContent: 'center',
  },
  warnCircle: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: Colors.gold,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  // ── paid_but_not_pushed details box ──
  orderIdBox: {
    marginTop: 20,
    paddingVertical: 16,
    paddingHorizontal: 24,
    backgroundColor: Colors.white,
    borderRadius: Radius.lg,
    alignItems: 'center',
    minWidth: 240,
    borderWidth: 1,
    borderColor: Colors.gold + '55',
  },
  orderIdLabel: {
    fontFamily: Font.semibold,
    fontSize: 10,
    color: Colors.textSoft,
    letterSpacing: 1.4,
    textTransform: 'uppercase',
    marginBottom: 4,
  },
  orderIdValue: {
    fontFamily: Font.bold,
    fontSize: 18,
    color: Colors.text,
    letterSpacing: 0.5,
  },
  orderIdAmount: {
    fontFamily: Font.semibold,
    fontSize: 14,
    color: Colors.greenDeep,
    marginTop: 6,
  },
  orderIdTimeSince: {
    fontFamily: Font.regular,
    fontSize: 11,
    color: Colors.textSoft,
    marginTop: 8,
    fontStyle: 'italic',
  },
  // ── Buttons ──
  primaryBtn: {
    paddingVertical: 16,
    borderRadius: Radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
  },
  primaryBtnText: {
    fontFamily: Font.bold,
    fontSize: 16,
    color: '#fff',
  },
  outlineBtn: {
    paddingVertical: 14,
    paddingHorizontal: 32,
    borderRadius: Radius.md,
    borderWidth: 1.5,
    borderColor: Colors.green,
    marginTop: 24,
  },
  outlineBtnText: {
    fontFamily: Font.semibold,
    fontSize: 15,
    color: Colors.green,
  },
});
