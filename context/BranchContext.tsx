// context/BranchContext.tsx
import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { tr, useLang } from '@/i18n';
import {
  getBranchSettings, getMenu, transformMenuResponse,
  type ESBBranchSettings, type AppMenuItem, type AppCategory, type AppTabGroup,
} from '@/services/api';
import { type PaymentMethod, PAYMENT_METHODS } from '@/constants/payments';
import { CONFIG } from '@/constants/config';
import { cacheGet, cacheSet, cacheClear, MENU_TTL } from '@/utils/cache';

export type OrderMode = 'dineIn' | 'takeAway' | 'delivery';

export const ORDER_MODES: { key: OrderMode; label: string; icon: string }[] = [
  { key: 'takeAway', label: 'Take Away', icon: 'bag-handle-outline' },
  { key: 'dineIn', label: 'Dine In', icon: 'restaurant-outline' },
  { key: 'delivery', label: 'Delivery', icon: 'bicycle-outline' },
];

interface BranchState {
  /** Take Away / Dine In / Delivery, chosen on Home or in the cart. */
  orderMode: OrderMode;
  setOrderMode: (m: OrderMode) => void;
  /** The order types this outlet can actually take. */
  supportedModes: typeof ORDER_MODES;
  loading: boolean;
  error: string | null;
  branch: ESBBranchSettings | null;
  tabGroups: AppTabGroup[];
  menu: Record<string, AppCategory>;
  allItems: AppMenuItem[];
  taxRate: number;
  serviceRate: number;
  branchCode: string;
  visitPurposeID: string;
  paymentMethods: PaymentMethod[];
  reload: () => Promise<void>;
  setBranchCode: (code: string) => void;
  currentBranchCode: string;
  /** False when ESB says the branch is closed / temporarily closed, or we're outside business hours (WIB). */
  isOpen: boolean;
  /** e.g. "07:00 – 23:00" for today, from ESB businessHour */
  todayHours: string | null;
  /** e.g. "Buka pukul 07:00" / "Buka besok pukul 07:00" when closed */
  opensLabel: string | null;
  /** Re-fetch branch settings only (open status), e.g. when the cart opens. */
  refreshOpenStatus: () => Promise<void>;
  /** Re-fetch the menu (sold-out status) without showing a loading state. */
  refreshMenu: () => Promise<void>;
}

/** Current day (1 = Mon … 7 = Sun) and HH:MM in WIB (UTC+7), independent of the phone's time zone. */
function nowWIB(now: number) {
  const d = new Date(now + 7 * 3600_000);
  const day = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
  const hhmm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  return { day, hhmm };
}

export function computeOpenState(branch: ESBBranchSettings | null, now: number) {
  if (!branch) return { isOpen: true, todayHours: null as string | null, opensLabel: null as string | null };
  const hours = branch.businessHour ?? [];
  const { day, hhmm } = nowWIB(now);
  const today = hours.find(h => h.dayID === day);
  const todayOpen = !!today && today.isOperatingDay === 'open';
  const todayHours = todayOpen ? `${today!.startTime} – ${today!.endTime}` : null;
  const withinHours = hours.length === 0 ? true : todayOpen && hhmm >= today!.startTime && hhmm < today!.endTime;
  const isOpen = !branch.isTemporaryClosed && branch.isOpen !== false && withinHours;
  let opensLabel: string | null = null;
  if (!isOpen) {
    if (todayOpen && hhmm < today!.startTime) {
      opensLabel = tr('branch.opensAt', { time: today!.startTime });
    } else {
      for (let i = 1; i <= 7; i++) {
        const next = hours.find(h => h.dayID === ((day - 1 + i) % 7) + 1 && h.isOperatingDay === 'open');
        if (next) { opensLabel = tr(i === 1 ? 'branch.opensTomorrow' : 'branch.opensLater', { time: next.startTime }); break; }
      }
    }
  }
  return { isOpen, todayHours, opensLabel };
}

const BranchContext = createContext<BranchState | null>(null);

const DEFAULT_BRANCH = CONFIG.ESB_DEFAULT_BRANCH;
// Fallback only — real visit purpose IDs come from branchData.orderModes per branch.
// Staging uses 63/65/64; production uses different IDs (e.g. MCE: dineIn=64, takeAway=65, delivery=6462).
const FALLBACK_VISIT_PURPOSE = '65';

/** Find the visitPurposeID for a given order mode type from branch orderModes. */
export function getVisitPurposeID(
  branch: ESBBranchSettings | null,
  mode: 'dineIn' | 'takeAway' | 'delivery',
): string | null {
  const match = branch?.orderModes?.find(m => m.type === mode);
  return match?.visitPurposeID ?? null;
}

export function BranchProvider({ children }: { children: ReactNode }) {
  const [branchCode, setBranchCodeState] = useState(DEFAULT_BRANCH);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [branch, setBranch] = useState<ESBBranchSettings | null>(null);
  const [tabGroups, setTabGroups] = useState<AppTabGroup[]>([]);
  const [menu, setMenu] = useState<Record<string, AppCategory>>({});
  const [allItems, setAllItems] = useState<AppMenuItem[]>([]);

  const branchCodeRef = useRef(branchCode);
  branchCodeRef.current = branchCode;

  // Clear old branch cache on branch switch
  const prevBranchCode = useRef(branchCode);
  useEffect(() => {
    if (prevBranchCode.current !== branchCode) {
      cacheClear(`cache:menu_${prevBranchCode.current}`);
      prevBranchCode.current = branchCode;
    }
  }, [branchCode]);

  const load = useCallback(async () => {
    const code = branchCodeRef.current;
    setLoading(true);
    setError(null);

    // Stale-while-revalidate: serve cached data immediately
    const cachedMenu = await cacheGet<{ tabGroups: AppTabGroup[]; menu: Record<string, AppCategory>; allItems: AppMenuItem[] }>(`cache:menu_${code}`, MENU_TTL);
    const cachedBranch = await cacheGet<ESBBranchSettings>(`cache:branch_${code}`, MENU_TTL);

    let hadCache = false;
    if (cachedMenu && cachedBranch) {
      setBranch(cachedBranch);
      setTabGroups(cachedMenu.tabGroups);
      setMenu(cachedMenu.menu);
      setAllItems(cachedMenu.allItems);
      setLoading(false);
      hadCache = true;
      // Continue to fetch fresh data in background (don't return)
    }

    try {
      // Fetch branch settings first — needed to resolve the real visitPurposeID
      // before fetching menu, since production uses different IDs per branch.
      const branchData = await getBranchSettings(code);
      setBranch(branchData);
      await cacheSet(`cache:branch_${code}`, branchData);

      // Resolve menu visit purpose from branch orderModes (prefer takeAway; fall back to first).
      const menuVp =
        getVisitPurposeID(branchData, 'takeAway') ??
        branchData.orderModes?.[0]?.visitPurposeID ??
        FALLBACK_VISIT_PURPOSE;

      const menuData = await getMenu(code, menuVp);
      const transformed = transformMenuResponse(menuData);
      setTabGroups(transformed.tabGroups);
      setMenu(transformed.menu);
      setAllItems(transformed.allItems);
      await cacheSet(`cache:menu_${code}`, transformed);
    } catch (e: any) {
      console.error('BranchProvider load error:', e);
      // Only set error if there's no cached data already showing
      if (!hadCache) {
        setError(e.message || tr('common.loadError'));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [branchCode, load]);

  const [orderMode, setOrderMode] = useState<OrderMode>('takeAway');
  // Only what ESB supports for this outlet (KCG, for example, has no Dine In: showing it
  // would let the customer build a cart just to hit an error at checkout).
  // Delivery needs Google Places for address search. Without a key the autocomplete
  // returns nothing and nobody can check out, so it's hidden rather than a dead end.
  const supportedModes = useMemo(
    () => ORDER_MODES.filter(m =>
      !!branch?.orderModes?.find(om => om.type === m.key)
      && (m.key !== 'delivery' || !!CONFIG.GOOGLE_PLACES_API_KEY),
    ),
    [branch?.orderModes],
  );
  // The new outlet doesn't offer the current choice: fall back to the first it does.
  // Skip until the settings have loaded — don't reset on empty.
  useEffect(() => {
    if (supportedModes.length === 0) return;
    if (!supportedModes.find(m => m.key === orderMode)) setOrderMode(supportedModes[0].key);
  }, [supportedModes, orderMode]);

  const taxRate = (branch?.taxValue ?? 10) / 100;
  const serviceRate = (branch?.additionalTaxValue ?? 0) / 100;

  // Derive payment methods from ESB branch settings, fall back to hardcoded
  const paymentMethods: PaymentMethod[] = (() => {
    if (!branch?.payment) return PAYMENT_METHODS;
    const methods: PaymentMethod[] = [];
    // Online payment methods from ESB
    if (branch.payment.online?.length) {
      for (const m of branch.payment.online) {
        methods.push({
          id: m.id,
          name: m.name,
          // All ESB-listed methods are selectable — the universal payment-status
          // screen handles whatever ESB actually returns for this order.
          available: true,
          icon: m.id === 'qrisesb' ? 'qr-code-outline' : m.id === 'shopeeesb' ? 'cart-outline' : 'wallet-outline',
        });
      }
    }
    // Pay at cashier — uses a SEPARATE ESB endpoint (/qsv1/order/qrData), not
    // /qsv1/order. Returns a qrData string the customer shows to the cashier,
    // who scans it from their POS to finalize. Confirmed by Felix @ ESB
    // 2026-04-22. See handleCheckout in app/cart.tsx for the branching.
    if (branch.payment.atCashier) {
      methods.push({ id: 'cashier', name: 'Bayar di Kasir', available: true, icon: 'cash-outline' });
    }
    return methods.length > 0 ? methods : PAYMENT_METHODS;
  })();

  // Open/closed state — re-evaluated every minute and when the app returns to the foreground.
  const [now, setNow] = useState(Date.now());
  const refreshOpenStatus = useCallback(async () => {
    const code = branchCodeRef.current;
    try {
      const fresh = await getBranchSettings(code);
      if (branchCodeRef.current === code) setBranch(fresh);
      setNow(Date.now());
    } catch { /* keep last known */ }
  }, []);
  // Sold-out status changes during the day, so re-fetch the menu quietly when the
  // app comes back to the foreground and when the cart opens (not only on branch change).
  const refreshMenu = useCallback(async () => {
    const code = branchCodeRef.current;
    try {
      const branchData = await getBranchSettings(code);
      const menuVp =
        getVisitPurposeID(branchData, 'takeAway') ??
        branchData.orderModes?.[0]?.visitPurposeID ??
        FALLBACK_VISIT_PURPOSE;
      const transformed = transformMenuResponse(await getMenu(code, menuVp));
      if (branchCodeRef.current !== code) return;
      setBranch(branchData);
      setTabGroups(transformed.tabGroups);
      setMenu(transformed.menu);
      setAllItems(transformed.allItems);
      await cacheSet(`cache:menu_${code}`, transformed);
    } catch { /* keep last known */ }
  }, []);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    const sub = AppState.addEventListener('change', st => {
      if (st === 'active') { setNow(Date.now()); refreshMenu().catch(() => {}); }
    });
    return () => { clearInterval(t); sub.remove(); };
  }, []);
  useLang(); // re-render (and re-word opensLabel) when the language changes
  const { isOpen, todayHours, opensLabel } = computeOpenState(branch, now);

  // Current menu visit purpose ID — derived from branch settings, falls back if missing.
  const visitPurposeID =
    getVisitPurposeID(branch, 'takeAway') ??
    branch?.orderModes?.[0]?.visitPurposeID ??
    FALLBACK_VISIT_PURPOSE;

  return (
    <BranchContext.Provider value={{
      loading, error, branch,
      orderMode, setOrderMode, supportedModes,
      tabGroups, menu, allItems,
      taxRate, serviceRate,
      branchCode,
      visitPurposeID,
      paymentMethods,
      reload: load,
      setBranchCode: setBranchCodeState,
      currentBranchCode: branchCode,
      isOpen, todayHours, opensLabel, refreshOpenStatus, refreshMenu,
    }}>
      {children}
    </BranchContext.Provider>
  );
}

export function useBranch() {
  const ctx = useContext(BranchContext);
  if (!ctx) throw new Error('useBranch must be used within BranchProvider');
  return ctx;
}
