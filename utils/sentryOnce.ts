// utils/sentryOnce.ts — report an event to Sentry at most once per app session per key.
// Used where several screens/pollers can notice the same problem (e.g. a stuck order
// is seen by both the payment screen and the Orders tab).
import * as Sentry from '@sentry/react-native';

const reported = new Set<string>();

/** Returns true if this key hasn't been reported yet (and marks it reported). */
export function firstTime(key: string): boolean {
  if (reported.has(key)) return false;
  reported.add(key);
  return true;
}

/** One alert per stuck order: payment settled, but ESB never pushed it to the POS. */
export function reportStuckOrderOnce(orderId: string, extra: Record<string, unknown>) {
  if (!firstTime(`stuck:${orderId}`)) return;
  Sentry.captureMessage('Payment settled but flagPushToPOS stayed false', {
    level: 'warning',
    tags: { context: 'payment_reconciliation', orderId },
    extra,
  });
}
