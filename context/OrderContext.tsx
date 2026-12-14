// context/OrderContext.tsx — order tracking and history state manager
import React, { createContext, useContext, useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import * as Haptics from 'expo-haptics';
import * as Sentry from '@sentry/react-native';
import { getOrder, getUserOrders, getMyOrders, validatePayment } from '@/services/api';
import { getSession } from '@/services/session';
import { cacheGet, cacheSet, cacheClear } from '@/utils/cache';
import { useAuth } from '@/context/AuthContext';
import { tr } from '@/i18n';
import { firstTime, reportStuckOrderOnce } from '@/utils/sentryOnce';

// Stop polling an order after this many "not found" answers in a row from ESB.
const MAX_NOT_FOUND = 3;

const ACTIVE_ORDERS_KEY = 'cache:active_orders';
const HISTORY_KEY = 'cache:order_history';
// 10s — responsive enough for food ops without hammering ESB.
// If ESB rate-limits us, bump this back to 15-20s.
const POLL_INTERVAL_MS = 10_000;
// Delay before first poll after order creation — give ESB time to register the order.
const FIRST_POLL_DELAY_MS = 2_000;
// Delay before graduating a terminal order (completed/cancelled) to history.
// Gives the user a moment to see the final state in the active list.
const GRADUATE_DELAY_MS = 5_000;
const HISTORY_PAGE_SIZE = 10;
// Match payment-status.tsx: if validatePayment returns settlement but
// flagPushToPOS isn't true after this window, mark the order as stuck so the
// order card can show a recovery banner.
const PAYMENT_STUCK_THRESHOLD_MS = 30_000;

export type OrderStatus =
  | 'waiting_payment'
  | 'received'
  | 'processing'
  | 'ready'
  | 'completed'
  | 'cancelled';

export interface Order {
  orderId: string;
  queueNum: string;
  status: OrderStatus;
  items: Array<{ name: string; qty: number; price: number }>;
  total: number;
  orderMode: string;
  createdAt: string;
  branchCode: string;
  paymentMethodID?: string;
  /** ms timestamp of the most recent successful poll */
  lastPolledAt?: number;
  /**
   * Payment settled on ESB but the order never reached the POS terminal
   * (validatePayment returned status=settlement with flagPushToPOS !== true
   * after the stuck threshold). User paid real money — surface a banner so
   * they can contact the branch.
   */
  paymentStuck?: boolean;
  /**
   * Bayar di Kasir only: the qrData blob the cashier scans. The order does
   * NOT exist on the POS until that scan happens, so there is nothing to poll.
   */
  cashierQr?: string;
}

/** Bayar di Kasir orders live only on the phone until the cashier scans the QR. */
export const isCashierOrder = (o: Pick<Order, 'paymentMethodID'>) => o.paymentMethodID === 'cashier';
// Drop unscanned cashier orders from the active list after this long.
const CASHIER_ORDER_TTL_MS = 6 * 60 * 60 * 1000;
// Any order still "in progress" after this long is stale (e.g. the POS never
// reported it finished). Stop showing it as the live order on Home.
const ACTIVE_ORDER_MAX_AGE_MS = 12 * 60 * 60 * 1000;

const isStillActive = (o: Order, now = Date.now()) => {
  const age = now - new Date(o.createdAt).getTime();
  if (!Number.isFinite(age)) return false;
  return age < (isCashierOrder(o) ? CASHIER_ORDER_TTL_MS : ACTIVE_ORDER_MAX_AGE_MS);
};

interface OrderState {
  activeOrders: Order[];
  orderHistory: Order[];
  loadingHistory: boolean;
  historyError: string | null;
  addActiveOrder: (order: Order) => void;
  removeActiveOrder: (orderId: string) => void;
  /** Loads history from our server when signed in there, else ESB's (needs the ESB user token). */
  fetchHistory: (userToken?: string) => Promise<void>;
  loadMoreHistory: (userToken?: string) => Promise<void>;
  hasMoreHistory: boolean;
}

const OrderContext = createContext<OrderState | null>(null);

// ── ESB status mapping ─────────────────────────────────────────────────
// Empirically derived from production ESB responses (see server/samples/ESB_STATUS_MAP.md).
// Keys are LOWERCASED — we normalize before lookup.
// Unmapped values get captured to Sentry and return null.

const ESB_ORDER_STATUS_MAP: Record<string, OrderStatus> = {
  // Confirmed from production:
  'new': 'waiting_payment', // ESB returns "New" before payment is confirmed — we disambiguate with salesPayment.paymentStatus
  // Inferred — log via Sentry if encountered to confirm:
  'accepted': 'received',
  'confirmed': 'received',
  'received': 'received',
  'diterima': 'received',
  // ESB also returns multi-word variants after manual POS push:
  'order confirmed': 'received',
  'order accepted': 'received',
  'order received': 'received',
  'processing': 'processing',
  'inprogress': 'processing',
  'in_progress': 'processing',
  'preparing': 'processing',
  'diproses': 'processing',
  'ready': 'ready',
  'siap': 'ready',
  'served': 'completed',
  'siap_diambil': 'ready',
  'completed': 'completed',
  'complete': 'completed',
  'done': 'completed',
  'selesai': 'completed',
  'cancelled': 'cancelled',
  'canceled': 'cancelled',
  'void': 'cancelled',
  'voided': 'cancelled',
  'dibatalkan': 'cancelled',
};

const ESB_PAYMENT_VALIDATE_TERMINAL: Record<string, OrderStatus> = {
  // If the payment validate endpoint returns one of these, the order is cancelled-equivalent.
  'expired': 'cancelled',
  'failed': 'cancelled',
  'cancelled': 'cancelled',
  'canceled': 'cancelled',
  'declined': 'cancelled',
};

/**
 * Extract the order status from an ESB order detail response.
 * Applies disambiguation logic for the ambiguous "New" state using salesPayment.
 * Returns null for unmapped values and logs to Sentry.
 */
function extractStatus(result: any): OrderStatus | null {
  const raw = result?.status ?? result?.orderStatus ?? result?.order_status
    ?? result?.data?.status ?? result?.data?.orderStatus;

  if (raw == null) {
    Sentry.captureMessage('extractStatus: no status field found in ESB response', {
      level: 'warning',
      extra: {
        responseKeys: Object.keys(result || {}),
        dataKeys: Object.keys(result?.data || {}),
      },
    });
    return null;
  }

  const normalized = String(raw).toLowerCase().trim();
  const mapped = ESB_ORDER_STATUS_MAP[normalized];

  if (!mapped) {
    Sentry.captureMessage(`extractStatus: unmapped ESB status "${raw}"`, {
      level: 'error',
      extra: {
        rawStatus: raw,
        normalized,
        fullResponse: JSON.stringify(result).slice(0, 500),
      },
    });
    return null;
  }

  // Disambiguate "New" — ESB keeps orders in "New" state until the kitchen accepts.
  // If the payment is closed AND there's a paymentDate, the order is actually received.
  // Otherwise "New" means still waiting for payment.
  if (mapped === 'waiting_payment' && normalized === 'new') {
    const paymentStatus = String(result?.salesPayment?.paymentStatus ?? '').toLowerCase();
    const paymentDate = result?.salesPayment?.paymentDate;
    if (['closed', 'settlement', 'paid', 'success'].includes(paymentStatus) && paymentDate) {
      return 'received';
    }
    return 'waiting_payment';
  }

  return mapped;
}

/** Map a payment validate response to a terminal order status override, if applicable. */
function extractPaymentTerminalStatus(result: any): OrderStatus | null {
  const raw = result?.status ?? result?.paymentStatus ?? result?.data?.status;
  if (raw == null) return null;
  const normalized = String(raw).toLowerCase().trim();
  return ESB_PAYMENT_VALIDATE_TERMINAL[normalized] ?? null;
}

/** Best-effort mapping of an ESB history item to our Order shape. */
function mapToOrder(item: any): Order {
  return {
    orderId: item.orderID ?? item.orderId ?? item.order_id ?? item.id ?? '',
    queueNum: String(item.queueNum ?? item.queue_num ?? item.queueNumber ?? ''),
    status: extractStatus(item) ?? 'received',
    items: Array.isArray(item.salesMenus ?? item.items)
      ? (item.salesMenus ?? item.items).map((i: any) => ({
          name: String(i.menuName ?? i.name ?? i.itemName ?? ''),
          qty: Number(i.qty ?? i.quantity ?? 0),
          price: Number(i.sellPrice ?? i.price ?? 0) / 1000,
        }))
      : [],
    total: Number(item.grandTotal ?? item.total ?? item.totalAmount ?? 0) / 1000,
    orderMode: String(item.orderType ?? item.orderMode ?? item.order_mode ?? item.mode ?? ''),
    createdAt: String(item.transactionDate ?? item.createdAt ?? item.created_at ?? item.date ?? ''),
    branchCode: String(item.branchCode ?? item.branch_code ?? item.branch ?? ''),
    paymentMethodID: item.salesPayment?.paymentMethodID ?? item.paymentMethodID,
  };
}

export function OrderProvider({ children }: { children: ReactNode }) {
  const [activeOrders, setActiveOrders] = useState<Order[]>([]);
  const [orderHistory, setOrderHistory] = useState<Order[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [hasMoreHistory, setHasMoreHistory] = useState(true);
  const [historyPage, setHistoryPage] = useState(1);
  // Cursor for our server's history (GET /me/orders), when the user has a server account.
  const [historyBefore, setHistoryBefore] = useState<string | null>(null);
  const { user, isLoading: authLoading } = useAuth();
  const restoredRef = useRef(false);
  // True once the cached orders have been read back; until then don't overwrite the cache.
  const hydratedRef = useRef(false);

  // Mutable refs for use inside long-lived closures (polling intervals, AppState listener).
  // activeOrders state is captured via ref to avoid stale closures across interval ticks.
  const activeOrdersRef = useRef<Order[]>([]);
  const pollTimers = useRef<Map<string, ReturnType<typeof setInterval>>>(new Map());
  const notFoundCounts = useRef<Map<string, number>>(new Map());
  const appState = useRef<AppStateStatus>(AppState.currentState);

  // Keep ref in sync with state on every change.
  useEffect(() => {
    activeOrdersRef.current = activeOrders;
  }, [activeOrders]);

  // ── Persistence ───────────────────────────────────────────────────────

  // Restore active orders + history from cache once someone is signed in.
  useEffect(() => {
    if (authLoading || !user || restoredRef.current) return;
    restoredRef.current = true;
    (async () => {
      try {
        const cachedActive = await cacheGet<Order[]>(ACTIVE_ORDERS_KEY);
        const restored = (cachedActive ?? []).filter(o => isStillActive(o));
        if (restored.length > 0) {
          setActiveOrders(restored);
          // Start polling for restored orders that are still in-progress.
          restored.forEach(order => {
            if (order.status !== 'completed' && order.status !== 'cancelled') {
              startPolling(order);
            }
          });
        }
        const cachedHistory = await cacheGet<Order[]>(HISTORY_KEY);
        if (cachedHistory && cachedHistory.length > 0) {
          setOrderHistory(cachedHistory);
        }
      } catch (err) {
        Sentry.captureException(err, { tags: { context: 'order_restore_cache' } });
      } finally {
        hydratedRef.current = true;
      }
    })();
  }, [authLoading, user]);

  // Persist active orders on every change (debounced).
  const activeSaveTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!hydratedRef.current) return;
    if (activeSaveTimeout.current) clearTimeout(activeSaveTimeout.current);
    activeSaveTimeout.current = setTimeout(() => {
      if (activeOrders.length > 0) {
        cacheSet(ACTIVE_ORDERS_KEY, activeOrders).catch(err =>
          Sentry.captureException(err, { tags: { context: 'order_persist_active' } }),
        );
      } else {
        cacheClear(ACTIVE_ORDERS_KEY).catch(() => {});
      }
    }, 500);
    return () => { if (activeSaveTimeout.current) clearTimeout(activeSaveTimeout.current); };
  }, [activeOrders]);

  // Persist history on every change (debounced).
  const historySaveTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (historySaveTimeout.current) clearTimeout(historySaveTimeout.current);
    historySaveTimeout.current = setTimeout(() => {
      if (orderHistory.length > 0) {
        cacheSet(HISTORY_KEY, orderHistory.slice(0, 50)).catch(err =>
          Sentry.captureException(err, { tags: { context: 'order_persist_history' } }),
        );
      }
    }, 500);
    return () => { if (historySaveTimeout.current) clearTimeout(historySaveTimeout.current); };
  }, [orderHistory]);

  // ── Polling core ──────────────────────────────────────────────────────

  /**
   * Perform a single status check for an order. Extracted so it can be called
   * both from the interval tick and from the immediate-first-poll timeout.
   */
  const pollOrderNow = useCallback(async (order: Order) => {
    const currentOrders = activeOrdersRef.current;
    const currentOrder = currentOrders.find(o => o.orderId === order.orderId);

    // Order was removed from active list — no-op.
    if (!currentOrder) return;
    // Cashier orders aren't on ESB until scanned at the POS — nothing to poll.
    if (isCashierOrder(currentOrder)) return;

    // Check payment validity while order is still in waiting_payment state.
    // If payment validate returns a terminal status (expired/failed), override to cancelled.
    let paymentTerminal: OrderStatus | null = null;
    let paymentStuckNow = false;
    if (currentOrder.status === 'waiting_payment') {
      try {
        const payResult = await validatePayment(order.orderId, order.branchCode);
        paymentTerminal = extractPaymentTerminalStatus(payResult);

        // Trust-critical: settlement + POS didn't receive after the grace window.
        // We flag it here so the order tab can surface a recovery banner even
        // if the user already closed the payment-status screen.
        if (payResult?.status === 'settlement' && payResult?.flagPushToPOS !== true) {
          const elapsed = Date.now() - new Date(currentOrder.createdAt).getTime();
          if (elapsed > PAYMENT_STUCK_THRESHOLD_MS) {
            paymentStuckNow = true;
            reportStuckOrderOnce(order.orderId, {
              source: 'orders_tab',
              branchCode: order.branchCode,
              elapsedMs: elapsed,
              paymentTotal: payResult?.paymentTotal,
              flagPushToPOS: payResult?.flagPushToPOS,
            });
          }
        }
      } catch (err: any) {
        // Network errors are common during payment flow — only report non-404s.
        const status = err?.status ?? err?.response?.status;
        if (status && status !== 404) {
          Sentry.captureException(err, {
            tags: { context: 'payment_validate', orderId: order.orderId },
          });
        }
      }
    }

    // Fetch order status.
    let newStatus: OrderStatus | null = null;
    try {
      const result = await getOrder(order.orderId, order.branchCode);
      newStatus = extractStatus(result);
      notFoundCounts.current.delete(order.orderId);
    } catch (err: any) {
      const status = err?.status ?? err?.response?.status;
      if (status === 404) {
        // ESB doesn't know this order. After a few tries in a row, stop polling it
        // and report once, instead of reporting every 10 seconds.
        const n = (notFoundCounts.current.get(order.orderId) ?? 0) + 1;
        notFoundCounts.current.set(order.orderId, n);
        if (n >= MAX_NOT_FOUND) {
          const timer = pollTimers.current.get(order.orderId);
          if (timer) {
            clearInterval(timer);
            pollTimers.current.delete(order.orderId);
          }
          if (firstTime(`notfound:${order.orderId}`)) {
            Sentry.captureMessage('Order not found at ESB; polling stopped', {
              level: 'warning',
              tags: { context: 'order_polling', orderId: order.orderId },
              extra: { branchCode: order.branchCode, attempts: n },
            });
          }
        }
      } else if (firstTime(`pollerr:${order.orderId}`)) {
        Sentry.captureException(err, {
          tags: { context: 'order_polling', orderId: order.orderId },
        });
      }
      return;
    }

    // Payment terminal status wins over order status (if payment expired, order is cancelled).
    const finalStatus = paymentTerminal ?? newStatus;
    if (!finalStatus) return; // extractStatus already logged to Sentry

    // Update state only if status actually changed.
    if (finalStatus !== currentOrder.status) {
      setActiveOrders(prev =>
        prev.map(o =>
          o.orderId === order.orderId
            ? { ...o, status: finalStatus, paymentStuck: paymentStuckNow, lastPolledAt: Date.now() }
            : o,
        ),
      );

      // Haptic feedback on status change.
      if (finalStatus === 'ready') {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      } else if (finalStatus === 'cancelled') {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
      } else {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }

      // Terminal states — stop polling and graduate to history after a brief delay.
      if (finalStatus === 'completed' || finalStatus === 'cancelled') {
        const timer = pollTimers.current.get(order.orderId);
        if (timer) {
          clearInterval(timer);
          pollTimers.current.delete(order.orderId);
        }
        setTimeout(() => graduateToHistory(order.orderId), GRADUATE_DELAY_MS);
      }
    } else if (paymentStuckNow !== !!currentOrder.paymentStuck) {
      // Status unchanged but stuck-flag flipped — update without rerendering siblings.
      setActiveOrders(prev =>
        prev.map(o =>
          o.orderId === order.orderId
            ? { ...o, paymentStuck: paymentStuckNow, lastPolledAt: Date.now() }
            : o,
        ),
      );
    } else {
      // Still update lastPolledAt so the UI can show "last checked X seconds ago".
      setActiveOrders(prev =>
        prev.map(o =>
          o.orderId === order.orderId ? { ...o, lastPolledAt: Date.now() } : o,
        ),
      );
    }
  }, []);

  const startPolling = useCallback((order: Order) => {
    // Guard — don't start a duplicate timer.
    if (pollTimers.current.has(order.orderId)) return;
    if (isCashierOrder(order)) return;

    const timer = setInterval(() => {
      pollOrderNow(order).catch(err =>
        Sentry.captureException(err, {
          tags: { context: 'poll_interval', orderId: order.orderId },
        }),
      );
    }, POLL_INTERVAL_MS);

    pollTimers.current.set(order.orderId, timer);
  }, [pollOrderNow]);

  const stopPolling = useCallback((orderId: string) => {
    const timer = pollTimers.current.get(orderId);
    if (timer) {
      clearInterval(timer);
      pollTimers.current.delete(orderId);
    }
  }, []);

  // Clean up all intervals on unmount.
  useEffect(() => {
    return () => {
      pollTimers.current.forEach(timer => clearInterval(timer));
      pollTimers.current.clear();
    };
  }, []);

  // Orders belong to the signed-in account. Guests can't check out, so once auth
  // has settled with nobody signed in (sign-out, account deletion, guest mode),
  // drop any orders left on the device so the next person never sees them.
  useEffect(() => {
    if (authLoading || user) return;
    restoredRef.current = false;
    hydratedRef.current = false;
    pollTimers.current.forEach(timer => clearInterval(timer));
    pollTimers.current.clear();
    setActiveOrders([]);
    setOrderHistory([]);
    cacheClear(ACTIVE_ORDERS_KEY).catch(() => {});
    cacheClear(HISTORY_KEY).catch(() => {});
  }, [user, authLoading]);

  // Retire orders that have been "in progress" too long (checked every 10 min).
  useEffect(() => {
    const prune = () => setActiveOrders(prev => {
      const kept = prev.filter(o => o.status === 'completed' || o.status === 'cancelled' || isStillActive(o));
      prev.filter(o => !kept.includes(o)).forEach(o => stopPolling(o.orderId));
      return kept.length === prev.length ? prev : kept;
    });
    prune();
    const timer = setInterval(prune, 10 * 60 * 1000);
    return () => clearInterval(timer);
  }, [stopPolling]);

  // ── AppState: poll immediately when app comes back to foreground ──────

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      const wasBackground = appState.current.match(/inactive|background/);
      if (wasBackground && nextState === 'active') {
        // Resume aggressive polling on all active, non-terminal orders.
        activeOrdersRef.current.forEach(order => {
          if (order.status !== 'completed' && order.status !== 'cancelled') {
            pollOrderNow(order).catch(() => {});
          }
        });
      }
      appState.current = nextState;
    });
    return () => sub.remove();
  }, [pollOrderNow]);

  // ── Order graduation: active → history ────────────────────────────────

  const graduateToHistory = useCallback((orderId: string) => {
    setActiveOrders(prev => {
      const order = prev.find(o => o.orderId === orderId);
      if (order) {
        // Prepend the graduated order to history (most recent first).
        setOrderHistory(histPrev => {
          // Avoid duplicates if the history was recently fetched.
          if (histPrev.some(h => h.orderId === orderId)) return histPrev;
          return [order, ...histPrev];
        });
      }
      return prev.filter(o => o.orderId !== orderId);
    });
    stopPolling(orderId);
  }, [stopPolling]);

  // ── Active order mutations ────────────────────────────────────────────

  const addActiveOrder = useCallback((order: Order) => {
    setActiveOrders(prev => {
      // Avoid adding a duplicate if the order already exists.
      if (prev.some(o => o.orderId === order.orderId)) return prev;
      return [{ ...order, lastPolledAt: Date.now() }, ...prev];
    });

    if (order.status !== 'completed' && order.status !== 'cancelled' && !isCashierOrder(order)) {
      // First check runs after a short delay (give ESB time to register).
      setTimeout(() => {
        pollOrderNow(order).catch(() => {});
      }, FIRST_POLL_DELAY_MS);

      // Then start the recurring interval.
      startPolling(order);
    }
  }, [startPolling, pollOrderNow]);

  const removeActiveOrder = useCallback((orderId: string) => {
    stopPolling(orderId);
    setActiveOrders(prev => prev.filter(o => o.orderId !== orderId));
  }, [stopPolling]);

  // ── Order history ─────────────────────────────────────────────────────

  const parseHistoryResponse = (result: any): Order[] => {
    try {
      const list = Array.isArray(result)
        ? result
        : Array.isArray(result?.data)
          ? result.data
          : Array.isArray(result?.orders)
            ? result.orders
            : Array.isArray(result?.salesOrders)
              ? result.salesOrders
              : [];
      return list.map(mapToOrder);
    } catch (err) {
      Sentry.captureException(err, { tags: { context: 'parse_history' } });
      return [];
    }
  };

  const fetchHistory = useCallback(async (userToken?: string) => {
    // Prefer our server's history (works on any device); fall back to ESB's
    // per-member history for ESB-linked accounts.
    if (getSession()) {
      setLoadingHistory(true);
      setHistoryError(null);
      try {
        const result = await getMyOrders();
        setOrderHistory(parseHistoryResponse(result));
        setHistoryBefore(result?.nextBefore ?? null);
        setHasMoreHistory(!!result?.nextBefore);
      } catch (err: any) {
        if (err?.status !== 401 && err?.code !== 'ACCOUNTS_DISABLED') {
          Sentry.captureException(err, { tags: { context: 'fetch_history' } });
          setHistoryError(err?.message || tr('orders.historyFailed'));
        }
        setHasMoreHistory(false);
      } finally {
        setLoadingHistory(false);
      }
      return;
    }
    if (!userToken) return; // no server account and not ESB-linked: nothing to load
    setLoadingHistory(true);
    setHistoryError(null);
    try {
      const result = await getUserOrders(userToken, 1);
      const orders = parseHistoryResponse(result);
      setOrderHistory(orders);
      setHistoryPage(1);
      setHasMoreHistory(orders.length >= HISTORY_PAGE_SIZE);
    } catch (err: any) {
      Sentry.captureException(err, { tags: { context: 'fetch_history' } });
      setHistoryError(err?.message || tr('orders.historyFailed'));
      // Don't clear existing history on error — preserve last-known-good.
      setHasMoreHistory(false);
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  const loadMoreHistory = useCallback(async (userToken?: string) => {
    if (getSession()) {
      if (!historyBefore) { setHasMoreHistory(false); return; }
      setLoadingHistory(true);
      try {
        const result = await getMyOrders(historyBefore);
        const more = parseHistoryResponse(result);
        setOrderHistory(prev => [...prev, ...more.filter(o => !prev.some(p => p.orderId === o.orderId))]);
        setHistoryBefore(result?.nextBefore ?? null);
        setHasMoreHistory(!!result?.nextBefore);
      } catch (err) {
        Sentry.captureException(err, { tags: { context: 'load_more_history' } });
        setHasMoreHistory(false);
      } finally {
        setLoadingHistory(false);
      }
      return;
    }
    if (!userToken) { setHasMoreHistory(false); return; }
    const nextPage = historyPage + 1;
    setLoadingHistory(true);
    try {
      const result = await getUserOrders(userToken, nextPage);
      const orders = parseHistoryResponse(result);
      setOrderHistory(prev => [...prev, ...orders]);
      setHistoryPage(nextPage);
      setHasMoreHistory(orders.length >= HISTORY_PAGE_SIZE);
    } catch (err) {
      Sentry.captureException(err, { tags: { context: 'load_more_history' } });
      setHasMoreHistory(false);
    } finally {
      setLoadingHistory(false);
    }
  }, [historyPage, historyBefore]);

  return (
    <OrderContext.Provider
      value={{
        activeOrders,
        // Server history also contains orders that are still active; show those only once.
        orderHistory: orderHistory.filter(o => !activeOrders.some(a => a.orderId === o.orderId)),
        loadingHistory,
        historyError,
        addActiveOrder,
        removeActiveOrder,
        fetchHistory,
        loadMoreHistory,
        hasMoreHistory,
      }}
    >
      {children}
    </OrderContext.Provider>
  );
}

export function useOrder() {
  const ctx = useContext(OrderContext);
  if (!ctx) throw new Error('useOrder must be used within OrderProvider');
  return ctx;
}
