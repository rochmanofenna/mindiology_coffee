// ─── services/api.ts ─── Expo app API client ───
// All ESB calls go through your middleware (server/index.ts)
import Constants from 'expo-constants';
import { tr } from '@/i18n';
import { getSession } from '@/services/session';

// Production middleware hosted on Railway. Can be overridden at build time
// via EXPO_PUBLIC_API_URL in eas.json, or in .env for local testing.
const PRODUCTION_API_URL = 'https://mindiologycoffee-production.up.railway.app';

function getApiBase(): string {
  // Explicit override always wins (works in both dev and prod)
  if (process.env.EXPO_PUBLIC_API_URL) return process.env.EXPO_PUBLIC_API_URL;

  if (!__DEV__) return PRODUCTION_API_URL;

  // In dev, derive middleware URL from Expo's dev server host
  const debuggerHost =
    Constants.expoConfig?.hostUri ??        // SDK 49+
    (Constants as any).manifest?.debuggerHost;  // older SDKs
  if (debuggerHost) {
    const host = debuggerHost.split(':')[0]; // strip metro port
    return `http://${host}:3001`;
  }
  return 'http://localhost:3001'; // web fallback
}

const API = getApiBase();

type Opts = { branch?: string; body?: any; method?: string; headers?: Record<string, string> };

const api = async (path: string, opts: Opts = {}) => {
  const url = new URL(`${API}${path}`);
  if (opts.branch) url.searchParams.set('branch', opts.branch);

  const session = getSession();
  const headers: Record<string, string> = {
    ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    // Our own account session (not ESB's). The server ignores it where it isn't needed.
    ...(session ? { Authorization: `Bearer ${session}` } : {}),
    ...(opts.headers || {}),
  };

  if (__DEV__) console.log(`[api] ${url}`);
  const res = await fetch(url.toString(), {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers,
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
  });
  if (!res.ok) {
    const text = await res.text();
    let body: any;
    try { body = JSON.parse(text); } catch { body = { message: text || `HTTP ${res.status}` }; }
    if (!body || typeof body !== 'object') body = { message: String(body) };
    const message = res.status === 429
      ? tr('common.tooMany')
      : (typeof body.message === 'string' && body.message) || `HTTP ${res.status}`;
    // A real Error (so Sentry groups it and shows a stack), keeping the server's fields.
    throw Object.assign(new Error(message), body, { message, status: res.status });
  }
  return res.json();
};

// ─── ESB Response Types ───

export interface ESBMenuItem {
  menuID: number;
  menuName: string;
  menuShortName: string;
  menuCode: string;
  sellPrice: number;
  originalSellPrice: number;
  price: number;
  originalPrice: number;
  flagTax: boolean;
  flagOtherTax: boolean;
  imageUrl: string;
  imageOptimUrl: string;
  imageThumbnailUrl: string;
  description: string;
  qty: number;
  flagSoldOut: boolean;
  flagRecommendation: number;
  menuIcons: { iconName: string; iconUrl: string }[];
  relatedMenus: { menuID: number; orderID: number }[];
  menuPackages: any[];
  menuExtras: {
    menuGroupID: number;
    menuGroup: string;
    minQty: number;
    maxQty: number;
    extras: {
      menuGroupID: number;
      menuExtraID: number;
      menuExtraName: string;
      menuExtraShortName: string;
      sellPrice: number;
      price: number;
      minExtraQty: number;
      maxExtraQty: number;
      flagSoldOut: boolean;
    }[];
  }[];
}

export interface ESBCategoryDetail {
  menuCategoryDetailID: number;
  menuCategoryDetailCode: string;
  menuCategoryDetailDesc: string;
  imageUrl: string | null;
  menus: ESBMenuItem[];
}

export interface ESBCategory {
  menuCategoryID: number;
  menuCategoryCode: string;
  menuCategoryDesc: string;
  imageUrl: string;
  menuCategoryDetails: ESBCategoryDetail[];
}

export interface ESBMenuResponse {
  rangeMenuPrice: { labelAveragePrice: string; averagePrice: number; currencySign: string };
  menuCategories: ESBCategory[];
}

export interface ESBBranchSettings {
  companyCode: string;
  branchCode: string;
  branchName: string;
  address: string;
  phone: string;
  latitude: number;
  longitude: number;
  taxName: string;
  taxValue: number;
  additionalTaxName: string;
  additionalTaxValue: number;
  isOpen: boolean;
  isTemporaryClosed: boolean;
  /** dayID 1 = Monday … 7 = Sunday, times "HH:MM" in branch local time (WIB) */
  businessHour?: { dayID: number; startTime: string; endTime: string; isOperatingDay: string }[];
  orderModes: { type: string; visitPurposeID: string; flagShowESBOrder: boolean }[];
  feature: {
    reservation?: { activeStatus: boolean };
    voucherUsage: boolean;
    pickup: { pickupType: { pickupNow: boolean; pickupLater: boolean } };
  };
  payment: {
    atCashier: boolean;
    online: { id: string; name: string; available: boolean }[];
  };
}

// ─── App Types ───

export interface AppMenuItem {
  id: string;
  menuID: number;
  name: string;
  price: number;       // Display price in K (sellPrice / 1000)
  apiPrice: number;    // Full Rupiah for ESB API calls
  desc: string;
  rec: boolean;
  spicy: boolean;
  soldOut: boolean;
  imageUrl: string;
  extras: {
    groupName: string;
    items: { id: number; name: string; price: number; apiPrice: number }[];
  }[];
  /**
   * ESB "menuPackages": choice groups such as Hot/Ice, spice level, flavour or
   * the components of a bundle. Groups with min > 0 are required — ESB accepts
   * an order without them, but the kitchen then doesn't know what to make.
   */
  packages: PackageGroup[];
}

export interface PackageGroup {
  groupId: number;
  groupName: string;
  min: number;
  max: number;
  options: { id: number; name: string; price: number; soldOut: boolean }[];
}

/** True if the item can't go straight into the cart without the user choosing something. */
export const requiresChoice = (item: Pick<AppMenuItem, 'packages'>) =>
  (item.packages ?? []).some(g => g.min > 0);

export interface AppCategory {
  key: string;
  label: string;
  emoji: string;
  items: AppMenuItem[];
  firstImageUrl: string;
}

export interface AppTabGroup {
  key: string;
  label: string;
  icon: string;
  categories: string[];
}

// ─── Transform Functions ───

function transformMenuItem(esb: ESBMenuItem): AppMenuItem {
  return {
    id: String(esb.menuID),
    menuID: esb.menuID,
    name: esb.menuName,
    price: esb.sellPrice / 1000,
    apiPrice: esb.sellPrice,
    desc: esb.description || '',
    rec: esb.flagRecommendation === 1,
    spicy: esb.menuIcons?.some(i => i.iconName === '200') ?? false,
    soldOut: esb.flagSoldOut,
    imageUrl: esb.imageOptimUrl || esb.imageUrl || '',
    extras: (esb.menuExtras || []).map(g => ({
      groupName: g.menuGroup,
      items: (g.extras || []).map(e => ({
        id: e.menuExtraID,
        name: e.menuExtraName,
        price: e.sellPrice / 1000,
        apiPrice: e.sellPrice,
      })),
    })),
    packages: (esb.menuPackages || [])
      .map((g: any): PackageGroup => ({
        groupId: g.menuGroupID,
        groupName: g.menuGroup || 'Pilihan',
        min: Number(g.minQty ?? 0),
        max: Math.max(1, Number(g.maxQty ?? 1)),
        options: (g.packages || []).map((o: any) => ({
          id: o.menuID,
          name: o.menuName,
          price: (o.sellPrice || 0) / 1000,
          soldOut: !!o.flagSoldOut,
        })),
      }))
      .filter((g: PackageGroup) => g.options.length > 0),
  };
}

const CATEGORY_EMOJIS: Record<string, string> = {
  'APP': '🍽', 'DES': '🍰', 'MAI': '🍗', 'JUI': '🧃', 'SOF': '🥤',
  'camilan': '🍘', 'ekstra': '➕', 'modifier': '⚙️',
  'nasimiekwetiawbakso': '🍜', 'nasimangkok': '🍚', 'nasimeremmelek': '🍛',
  'nasinusantara': '🍚', 'pastry': '🥐', 'QFAPP': '🥗', 'QFMAIN': '🍗',
  'QFSOUP': '🍲', 'RBSIJ': '🍚', 'KS-MS': '🥩', 'KS-KS': '🥩',
};

function getCategoryEmoji(code: string): string {
  for (const [prefix, emoji] of Object.entries(CATEGORY_EMOJIS)) {
    if (code.toLowerCase().startsWith(prefix.toLowerCase())) return emoji;
  }
  return '🍽';
}

const TAB_GROUP_MAP: Record<string, { label: string; icon: string }> = {
  'FOOD-SA-1': { label: 'Makanan', icon: '🍽' },
  'DRINK-SA-1': { label: 'Minuman', icon: '🥤' },
  'makanan': { label: 'Makanan', icon: '🍽' },
  'QFOOD': { label: 'Side Dish', icon: '🥗' },
  'KS-Makanan': { label: 'Steak', icon: '🥩' },
  'RBM': { label: 'Rice Bowl', icon: '🍚' },
};

export function transformMenuResponse(data: ESBMenuResponse): {
  tabGroups: AppTabGroup[];
  menu: Record<string, AppCategory>;
  allItems: AppMenuItem[];
} {
  const menu: Record<string, AppCategory> = {};
  const tabGroups: AppTabGroup[] = [];
  const allItems: AppMenuItem[] = [];

  for (const cat of data.menuCategories) {
    // MCE (and likely other production branches) leaves menuCategoryCode empty
    // for every category except one or two — the old `if (!code) continue`
    // here dropped 13 of 14 MCE categories and left only "Coffee" visible.
    // Keys are synthesized from menuCategoryID for untagged groups.
    const catKeys: string[] = [];

    for (const detail of cat.menuCategoryDetails) {
      const detailCode = detail.menuCategoryDetailCode || '';
      const key = detailCode || `cat-${detail.menuCategoryDetailID}`;
      const items = detail.menus
        .map(transformMenuItem)
        .filter(m => m.apiPrice > 0);

      if (items.length === 0) continue;

      const firstImage = items.find(i => i.imageUrl)?.imageUrl || '';
      menu[key] = {
        key,
        label: detail.menuCategoryDetailDesc,
        emoji: getCategoryEmoji(detailCode),
        items,
        firstImageUrl: firstImage,
      };
      catKeys.push(key);
      allItems.push(...items);
    }

    if (catKeys.length === 0) continue;

    const groupConfig = (cat.menuCategoryCode && TAB_GROUP_MAP[cat.menuCategoryCode]) || {
      label: cat.menuCategoryDesc || 'Lainnya',
      icon: '🍽',
    };

    tabGroups.push({
      key: cat.menuCategoryCode || `group-${cat.menuCategoryID}`,
      label: groupConfig.label,
      icon: groupConfig.icon,
      categories: catKeys,
    });
  }

  // Deduplicate tab groups by label (merges e.g. two "Makanan" groups)
  const merged: AppTabGroup[] = [];
  const seen = new Map<string, number>();
  for (const tg of tabGroups) {
    const idx = seen.get(tg.label);
    if (idx !== undefined) {
      merged[idx].categories.push(...tg.categories);
    } else {
      seen.set(tg.label, merged.length);
      merged.push({ ...tg });
    }
  }

  return { tabGroups: merged, menu, allItems };
}

// ─── API Functions ───

export const getBranches = (lat: number, lng: number) =>
  api(`/api/branches?lat=${lat}&lng=${lng}`);

export const getBranchSettings = (branch: string): Promise<ESBBranchSettings> =>
  api(`/api/branch/settings?branch=${branch}`);

export const getMenu = (branch: string, visitPurpose: string, memberCode?: string): Promise<ESBMenuResponse> =>
  api(`/api/menu?branch=${branch}&visitPurpose=${visitPurpose}${memberCode ? `&memberCode=${memberCode}` : ''}`);

export const getMenuDetail = (branch: string, visitPurpose: string, menuId: string) =>
  api(`/api/menu/detail?branch=${branch}&visitPurpose=${visitPurpose}&menuId=${menuId}`);

export const checkItems = (branch: string, salesMenus: any[], visitPurposeID: string) =>
  api('/api/order/check-items', { body: { branch, salesMenus, visitPurposeID } });

export const calculateTotal = (branch: string, orderData: any) =>
  api('/api/order/calculate', { body: { branch, ...orderData } });

export const saveOrder = (branch: string, orderData: any, userToken?: string) =>
  api('/api/order', { body: { branch, userToken, ...orderData } });

// Bayar di Kasir — ESB returns a qrData string for the cashier to scan from
// their POS. No amount/paymentMethodID in the request, no qrString/redirectURL
// in the response. Orders are finalized the moment ESB acknowledges.
export interface CashierQRResponse {
  qrData?: string;
  orderID?: string;
  queueNum?: string;
  data?: { qrData?: string; orderID?: string; queueNum?: string };
}

export const createCashierOrder = (branch: string, orderData: any): Promise<CashierQRResponse> =>
  api('/api/order/qr-data', { body: { branch, ...orderData } });

export const getOrder = (orderId: string, branch: string) =>
  api(`/api/order/${orderId}`, { branch });

export interface PaymentValidateResponse {
  companyCode: string;
  branchCode: string;
  status: 'pending' | 'settlement' | 'expired' | 'closed';
  flagPushToPOS: boolean | null;
  errorMessage: string;
  timeRemaining: number | null;
  vaNumber: string | null;
  qrString: string | null;
  paymentTotal: number | null;
}

export const validatePayment = (orderId: string, branch: string): Promise<PaymentValidateResponse> =>
  api(`/api/payment/validate/${orderId}`, { branch });

export const getVouchers = (branch: string, memberCode: string) =>
  api(`/api/vouchers?branch=${branch}&memberCode=${memberCode}`);

export const checkMembership = (branch: string, phone: string) =>
  api('/api/membership/check', { body: { branch, phoneNumber: phone, countryCode: '+62' } });

export interface MemberLookupResponse {
  memberID?: string;
  email?: string;
  phoneNumber?: string;
  fullName?: string;
}

export const lookupMember = (branch: string, key: string): Promise<MemberLookupResponse> =>
  api('/api/membership/lookup', { body: { branch, key } });

export const getPromotions = (branch: string, cartItems: any) =>
  api('/api/promotions', { body: { branch, ...cartItems } });

export const validatePromoPayment = (branch: string, data: any) =>
  api('/api/promotions/validate-payment', { body: { branch, ...data } });

export const checkDeliveryDistance = (branch: string, lat: number, lng: number) =>
  api(`/api/delivery/distance?branch=${branch}&lat=${lat}&lng=${lng}`);

export const getCourierCost = (branch: string, data: any) =>
  api('/api/delivery/courier-cost', { body: { branch, ...data } });

export const getReservationTimes = (branch: string, date: string) =>
  api(`/api/reservations/times?branch=${branch}&date=${date}`);

export const createReservation = (branch: string, data: any) =>
  api('/api/reservations', { body: { branch, ...data } });

export const getUserOrders = (userToken: string, page: number = 1) =>
  api('/api/user/orders', { body: { userToken, page } });

export interface UserAddress {
  addressID?: string | number;
  addressId?: string | number;
  label?: string;
  fullAddress?: string;
  address?: string;
  note?: string;
  latitude?: number;
  longitude?: number;
  isDefault?: boolean;
}

export const getUserAddresses = (userToken: string): Promise<UserAddress[] | { data: UserAddress[] }> =>
  api('/api/user/addresses', { headers: { 'x-user-token': userToken } });

/** Push token for the signed-in account (needs a server session). */
export const registerPushToken = (token: string, platform: string) =>
  api('/me/push-token', { body: { token, platform } });

/** Tell our server the app was opened (sent at most once a day, see utils/appOpen.ts). */
export const postAppOpen = (platform: string) => api('/api/app-open', { body: { platform } });

// ─── Server accounts ───
export interface ServerUser {
  id: string; email: string | null; name: string | null; phone: string | null;
  esbMemberCode: string | null; providers: string[];
  birthday?: { day: number; month: number } | null;
}
export interface ServerAuthResponse { sessionToken: string; user: ServerUser }

export const authWithApple = (identityToken: string, name?: string): Promise<ServerAuthResponse> =>
  api('/auth/apple', { body: { identityToken, name } });

export const authWithGoogle = (idToken: string): Promise<ServerAuthResponse> =>
  api('/auth/google', { body: { idToken } });

export const getMe = (): Promise<{ user: ServerUser }> => api('/me');

export const deleteMe = () => api('/me', { method: 'DELETE' });

/** Optional birthday (no year). Pass nulls to clear. */
export const putMyBirthday = (day: number | null, month: number | null): Promise<{ user: ServerUser }> =>
  api('/me/birthday', { method: 'PUT', body: { day, month } });
export const getPromoOptIn = (): Promise<{ optIn: boolean }> => api('/me/promos');
export const setPromoOptIn = (optIn: boolean): Promise<{ optIn: boolean }> =>
  api('/me/promos', { method: 'PUT', body: { optIn } });

// ESB Loop membership linking (verified with ESB's WhatsApp check)
export const startMembershipLink = (branch: string, lang?: 'id' | 'en'): Promise<{ url: string; expiresAt: string | null }> =>
  api('/me/membership/start', { body: { branch, lang } });

export interface MembershipVerifyResult {
  status: 'PENDING' | 'EXPIRED' | 'VERIFIED';
  phone?: string; memberCode?: string | null; name?: string | null; authkey?: string;
  /** Verified, not a member yet: the app can offer to join. */
  canJoin?: boolean;
  birthday?: { day: number; month: number } | null;
}
/** Register the verified phone as a new ESB Loop member. */
export const joinMembership = (): Promise<{ memberCode: string | null; verifyAgain?: boolean }> =>
  api('/me/membership/join', { body: {} });

// ─── Loyalty (ESB Loop through our server) ───
export interface LoyaltyProfile {
  linked: boolean;
  available?: boolean;
  reason?: 'relink' | 'unavailable';
  memberCode?: string | null;
  name?: string | null;
  points?: number;
  tier?: {
    name: string | null; level: number | null; iconUrl: string | null; nextName: string | null;
    spent: number | null; remainingSpend: number | null; nextQualification: number | null;
    visits: number | null; remainingVisits: number | null;
  };
}
export const getLoyalty = (fresh = false): Promise<LoyaltyProfile> => api(`/me/loyalty${fresh ? '?fresh=1' : ''}`);

export interface Reward { code: string; name: string; imageUrl: string | null; pointCost: number; discountAmount: number | null; endDate: string | null; stock: number | null }
export const getRewards = (): Promise<{ data: Reward[] }> => api('/me/rewards');
export const redeemReward = (code: string): Promise<{ voucherCode: string | null }> => api('/me/rewards/redeem', { body: { code } });

export interface MemberVoucher { code: string; name: string; imageUrl: string | null; expiredDate: string | null; status: string }
export const getMyVouchers = (): Promise<{ data: MemberVoucher[] }> => api('/me/vouchers');
export const activateVoucher = (code: string) => api('/me/vouchers/activate', { body: { code } });

/** Member vouchers/benefits usable in an app order at this outlet. */
export interface CheckoutVoucher {
  kind: 'voucher' | 'benefit'; type: 'amount' | 'item'; code: string; title: string;
  discount: number | null; minimumSpending: number; expiredAt: string;
  itemCode?: string; itemName?: string;
}
export const getCheckoutVouchers = (branch: string): Promise<{ data: CheckoutVoucher[] }> =>
  api(`/me/checkout-vouchers?branch=${encodeURIComponent(branch)}`);

export interface Promo { id: string; title: string; body: string; imageUrl: string; endDate: string | null }
/** Latest articles from mindiology.com (server/articles.ts) */
export interface Article { id: string; title: string; category: string; imageUrl: string; date: string | null; url: string }
export const getArticles = (): Promise<{ data: Article[] }> => api('/api/articles');
export const getPromos = (): Promise<{ data: Promo[] }> => api('/api/promos');
export interface LoyaltyTier { name: string; level: number; qualification: number; checkpoint: number | null; multiplier: number }
export interface LoyaltyProgram { earn: { spend: number; points: number }; welcomeBonus: number; completionBonus: number; expiry: string; tiers: LoyaltyTier[] }
export const getLoyaltyProgram = (): Promise<LoyaltyProgram> => api('/api/loyalty/program');
export const verifyMembershipLink = (branch: string): Promise<MembershipVerifyResult> =>
  api('/me/membership/verify', { body: { branch } });

/** Order history saved by our server, newest first. Pass nextBefore to get the next page. */
export const getMyOrders = (before?: string): Promise<{ data: any[]; nextBefore: string | null }> =>
  api(`/me/orders${before ? `?before=${encodeURIComponent(before)}` : ''}`);

// ─── Sign in with Apple token revocation (account deletion, guideline 5.1.1(v)) ───
export const revokeAppleToken = (authorizationCode: string) =>
  api('/api/auth/apple/revoke', { body: { authorizationCode } });
