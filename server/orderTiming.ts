// ─── server/orderTiming.ts ─── order progress by timer ───
// No outlet's POS reports an order as ready: POS Lite (Emerald, Fortune Padel)
// just prints the receipt and marks the sale "Berhasil", with no status buttons
// (checked on the Emerald tablet, 14 Dec 2026), and ESB keeps the order at
// "New". So once an order is paid we move it along by time:
//   paid → Order Confirmed → Ready (after ORDER_READY_MINUTES)
//        → Completed (after ORDER_DONE_MINUTES, which moves it to history).
// If ESB ever reports a later step itself (Ready, Completed), that wins.
// Cancelled or unpaid orders are left as ESB reports them.

const minutes = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
export const READY_MS = minutes('ORDER_READY_MINUTES', 10) * 60_000;
export const DONE_MS = minutes('ORDER_DONE_MINUTES', 60) * 60_000;

const PAID = ['settlement', 'closed', 'paid', 'success'];
const CANCELLED = ['cancelled', 'canceled', 'void', 'voided', 'dibatalkan', 'expired', 'failed', 'declined'];
// Rank of the steps we report; anything ESB reports at or above "Ready" is kept.
const RANK: Record<string, number> = {
  ready: 2, siap: 2, siap_diambil: 2,
  completed: 3, complete: 3, done: 3, served: 3, selesai: 3,
};
const STEP = ['Order Confirmed', 'Order Confirmed', 'Ready', 'Completed'];

/** Time-based step for a paid order: 1 = confirmed, 2 = ready, 3 = completed. */
export function timedRank(paymentDate: string | Date | null | undefined, now = Date.now()): number {
  const t = paymentDate ? new Date(paymentDate).getTime() : NaN;
  if (!Number.isFinite(t)) return 1;
  const elapsed = now - t;
  return elapsed >= DONE_MS ? 3 : elapsed >= READY_MS ? 2 : 1;
}

/** Rewrites status on an ESB order (Get Order response) for a paid order. Original kept in esbStatus. */
export function withTimedStatus(order: any, now = Date.now()) {
  if (!order || typeof order !== 'object') return order;
  const status = String(order.status ?? '').toLowerCase().trim();
  const pay = order.salesPayment ?? {};
  const payStatus = String(pay.paymentStatus ?? '').toLowerCase();
  if (CANCELLED.includes(status) || CANCELLED.includes(payStatus)) return order;
  if (!PAID.includes(payStatus) || !pay.paymentDate) return order;
  const esbRank = Math.max(
    RANK[status] ?? 0,
    ...(order.salesMenus ?? []).map((m: any) => RANK[String(m?.statusName ?? '').toLowerCase().trim()] ?? 0),
  );
  if (esbRank >= 3) return order;
  const rank = Math.max(timedRank(pay.paymentDate, now), esbRank);
  return { ...order, esbStatus: order.status, status: STEP[rank] };
}
