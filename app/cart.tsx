// app/cart.tsx — Premium Cart & Checkout Screen
import { useState, useRef, useEffect, useMemo } from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  StyleSheet,
  Image,
  Alert,
  Animated,
  Dimensions,
  TextInput,
  KeyboardAvoidingView,
  Platform,
  Linking,
  ActivityIndicator,
} from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import * as Haptics from 'expo-haptics';
import { Colors, Font, Spacing, fmtPrice } from '@/constants/theme';
import { CONFIG } from '@/constants/config';
import { titleCase } from '@/utils/formatting';
import type { PaymentMethod } from '@/constants/payments';
import { useBranch } from '@/context/BranchContext';
import { useCart, unitPrice, missingChoice, type CartItem } from '@/context/CartContext';
import { useLang, type StringKey } from '@/i18n';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth, isSocialLogin } from '@/context/AuthContext';
import { saveOrder, calculateTotal, getPromotions, checkItems, validatePromoPayment, checkDeliveryDistance, getCourierCost, createCashierOrder, getCheckoutVouchers, type CheckoutVoucher } from '@/services/api';
// Google Places autocomplete built inline — avoids broken react-native-uuid dep
import QRCode from 'react-native-qrcode-svg';
import { useOrder } from '@/context/OrderContext';
import { PhoneLinkSheet } from '@/components/PhoneLinkSheet';
import { setPendingCashierQr } from './payment-status';
import { storageGet } from '@/utils/cache';
import { PREFERRED_PAYMENT_KEY } from '@/app/payment-methods';

const { width: SCREEN_WIDTH } = Dimensions.get('window');

// ---------------------------------------------------------------------------
// Order Confirmation (shown after successful checkout)
// ---------------------------------------------------------------------------
function OrderConfirmation({
  total,
  items,
  points,
  orderMode,
  orderID,
  queueNum,
  qrData,
  onTrack,
  onHome,
}: {
  total: number;
  items: CartItem[];
  points: number;
  orderMode: string;
  orderID: string;
  queueNum: string;
  qrData?: string;
  onTrack: () => void;
  onHome: () => void;
}) {
  const { t } = useLang();
  const scaleAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    Animated.spring(scaleAnim, {
      toValue: 1,
      friction: 4,
      tension: 60,
      useNativeDriver: true,
    }).start();
  }, []);

  const modeLabel =
    orderMode === 'dineIn' ? 'Dine In' : orderMode === 'takeAway' ? 'Take Away' : 'Delivery';

  return (
    <ScrollView
      style={confirmStyles.scroll}
      contentContainerStyle={confirmStyles.container}
      showsVerticalScrollIndicator={false}
    >
      {/* Animated checkmark */}
      <Animated.View style={[confirmStyles.checkCircle, { transform: [{ scale: scaleAnim }] }]}>
        <Ionicons name="checkmark" size={40} color="#fff" />
      </Animated.View>

      <Text style={confirmStyles.title}>{t('confirm.title')}</Text>
      <Text style={confirmStyles.subtitle}>{t('confirm.subtitle')}</Text>
      <Text style={confirmStyles.points}>{t('confirm.points', { n: points })}</Text>

      {/* Queue number (if available) */}
      {queueNum ? (
        <View style={confirmStyles.queueBadge}>
          <Text style={confirmStyles.queueLabel}>{t('confirm.queue')}</Text>
          <Text style={confirmStyles.queueNum}>{queueNum}</Text>
        </View>
      ) : null}

      {/* QR Code for Pay at Cashier */}
      {qrData ? (
        <View style={confirmStyles.qrContainer}>
          <Text style={confirmStyles.qrLabel}>{t('confirm.showCashier')}</Text>
          <View style={confirmStyles.qrBox}>
            <QRCode value={qrData} size={180} backgroundColor="#fff" color={Colors.text} />
          </View>
        </View>
      ) : null}

      {/* Order summary card */}
      <View style={confirmStyles.receipt}>
        <Text style={confirmStyles.orderNum}>Order #{orderID}</Text>

        {items.map((it, i) => (
          <View key={i} style={confirmStyles.receiptRow}>
            <Text style={confirmStyles.receiptItem}>
              {it.qty} × {titleCase(it.name)}
            </Text>
            <Text style={confirmStyles.receiptPrice}>{fmtPrice(unitPrice(it) * it.qty)}</Text>
          </View>
        ))}

        <View style={confirmStyles.divider} />

        <View style={confirmStyles.receiptRow}>
          <Text style={confirmStyles.totalLabel}>{t('common.total')}</Text>
          <Text style={confirmStyles.totalVal}>{fmtPrice(total)}</Text>
        </View>

        <View style={[confirmStyles.receiptRow, { marginTop: 6 }]}>
          <Text style={confirmStyles.modeLabel}>{t('confirm.mode')}</Text>
          <Text style={confirmStyles.modeVal}>{modeLabel}</Text>
        </View>
      </View>

      {/* Primary: track order (hidden in staging mode) */}
      {CONFIG.REAL_ORDERS_ENABLED && (
        <TouchableOpacity activeOpacity={0.8} onPress={onTrack} style={{ width: '100%' }}>
          <LinearGradient
            colors={[Colors.green, Colors.greenDeep]}
            style={confirmStyles.primaryBtn}
          >
            <Text style={confirmStyles.primaryBtnText}>{t('common.trackOrder')}</Text>
          </LinearGradient>
        </TouchableOpacity>
      )}

      {/* Secondary: home */}
      <TouchableOpacity activeOpacity={0.8} onPress={onHome} style={confirmStyles.secondaryBtn}>
        <Text style={confirmStyles.secondaryBtnText}>{t('common.backHome')}</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}

// ---------------------------------------------------------------------------
// Main Cart Screen
// ---------------------------------------------------------------------------
type OrderMode = 'dineIn' | 'takeAway' | 'delivery';

// Table number is optional. ESB requires a tableName for dine-in orders,
// so send this when the customer leaves it empty.
const DEFAULT_TABLE_NAME = 'Dine In';

const ORDER_MODES: { key: OrderMode; label: string; icon: string }[] = [
  { key: 'dineIn', label: 'Dine In', icon: 'restaurant-outline' },
  { key: 'takeAway', label: 'Take Away', icon: 'bag-handle-outline' },
  { key: 'delivery', label: 'Delivery', icon: 'bicycle-outline' },
];

export default function CartScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { user, serverLinked } = useAuth();
  const { t } = useLang();
  const { cart, updateQty, removeItem, clearCart, subtotal, subtotalRupiah } = useCart();
  const { taxRate, serviceRate, branch: branchData, currentBranchCode, paymentMethods: branchPaymentMethods, isOpen: branchOpen, opensLabel, refreshOpenStatus, refreshMenu, allItems } = useBranch();
  // Check required choices against the live menu — carts saved before the picker existed have no `packages`.
  const lineMissingChoice = (item: CartItem) =>
    missingChoice({ packages: allItems.find(a => a.id === item.id)?.packages ?? item.packages, selectedPackages: item.selectedPackages });
  // Sold out = the live menu marks it sold out, it's gone from the menu, or a chosen option is sold out.
  const lineSoldOut = (item: CartItem) => {
    if (allItems.length === 0) return false; // menu not loaded yet
    const live = allItems.find(a => a.id === item.id);
    if (!live || live.soldOut) return true;
    const soldOutOptions = new Set(live.packages.flatMap(g => g.options.filter(o => o.soldOut).map(o => o.id)));
    return (item.selectedPackages ?? []).some(p => soldOutOptions.has(p.id));
  };
  // Fresh open/closed status and sold-out status every time the cart opens.
  useEffect(() => {
    refreshOpenStatus().catch(() => {});
    refreshMenu().catch(() => {});
  }, [refreshOpenStatus, refreshMenu]);
  const { addActiveOrder } = useOrder();

  const [orderMode, setOrderMode] = useState<OrderMode>('takeAway');
  // Filter the mode toggle to what ESB actually supports for this branch.
  // KCG, for example, only returns ['takeAway'] — showing Dine In there
  // would let the user build a cart just to hit an error at checkout.
  // Delivery needs Google Places for address search. Without a key the
  // autocomplete silently returns nothing and the user can't check out, so
  // hide the mode entirely rather than show a dead end.
  const supportedModes = useMemo(
    () => ORDER_MODES.filter(m =>
      !!branchData?.orderModes?.find(om => om.type === m.key)
      && (m.key !== 'delivery' || !!CONFIG.GOOGLE_PLACES_API_KEY),
    ),
    [branchData?.orderModes],
  );
  // If the current mode isn't supported at the newly-loaded branch (e.g. user
  // switched branches while keeping their selection), fall back to the first
  // supported one. Skip until branchData has loaded — don't reset on empty.
  useEffect(() => {
    if (supportedModes.length === 0) return;
    if (!supportedModes.find(m => m.key === orderMode)) {
      setOrderMode(supportedModes[0].key);
    }
  }, [supportedModes, orderMode]);

  const [loading, setLoading] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [lastOrder, setLastOrder] = useState<{
    items: CartItem[];
    total: number;
    points: number;
    orderID: string;
    queueNum: string;
    qrData?: string;
  } | null>(null);

  // Dine-in table number
  const [tableNumber, setTableNumber] = useState('');

  // Checkout retry state
  const [retryCount, setRetryCount] = useState(0);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);

  // Cooldown timer
  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = setInterval(() => {
      setCooldownSeconds(prev => {
        if (prev <= 1) { clearInterval(timer); return 0; }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownSeconds]);

  // Delivery state
  const [deliveryAddress, setDeliveryAddress] = useState('');
  const [deliveryLat, setDeliveryLat] = useState<number | null>(null);
  const [deliveryLng, setDeliveryLng] = useState<number | null>(null);
  const [deliveryFee, setDeliveryFee] = useState(0);
  const [deliveryCourierID, setDeliveryCourierID] = useState(0);
  const [deliveryChecked, setDeliveryChecked] = useState(false);
  const [deliveryError, setDeliveryError] = useState('');
  const [deliveryLoading, setDeliveryLoading] = useState(false);
  const [addressQuery, setAddressQuery] = useState('');
  const [placeSuggestions, setPlaceSuggestions] = useState<Array<{ placeId: string; description: string }>>([]);
  const [placesLoading, setPlacesLoading] = useState(false);
  const searchTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Debounced Google Places autocomplete search
  const handleAddressSearch = (text: string) => {
    setAddressQuery(text);
    setDeliveryChecked(false);
    setDeliveryError('');
    if (searchTimeout.current) clearTimeout(searchTimeout.current);
    if (text.length < 3) { setPlaceSuggestions([]); return; }

    searchTimeout.current = setTimeout(async () => {
      setPlacesLoading(true);
      try {
        const res = await fetch(
          `https://maps.googleapis.com/maps/api/place/autocomplete/json?input=${encodeURIComponent(text)}&components=country:id&language=id&key=${CONFIG.GOOGLE_PLACES_API_KEY}`
        );
        const data = await res.json();
        if (data.predictions) {
          setPlaceSuggestions(data.predictions.map((p: any) => ({
            placeId: p.place_id,
            description: p.description,
          })));
        }
      } catch {
        setPlaceSuggestions([]);
      } finally {
        setPlacesLoading(false);
      }
    }, 300);
  };

  // Fetch place details (lat/lng) when user selects a suggestion
  const handlePlaceSelect = async (placeId: string, description: string) => {
    setAddressQuery(description);
    setPlaceSuggestions([]);

    try {
      const res = await fetch(
        `https://maps.googleapis.com/maps/api/place/details/json?place_id=${placeId}&fields=geometry&key=${CONFIG.GOOGLE_PLACES_API_KEY}`
      );
      const data = await res.json();
      const loc = data.result?.geometry?.location;
      if (loc) {
        handleDeliveryAddressSelect(
          { description },
          { geometry: { location: loc }, formatted_address: description }
        );
      } else {
        setDeliveryError(t('cart.noCoords'));
      }
    } catch {
      setDeliveryError(t('cart.addressFailed'));
    }
  };

  // Payment method state
  const [paymentMethod, setPaymentMethod] = useState<string | null>(null);

  // memberVoucher / memberBenefit for calculate-total and Save Order (not Pay at Cashier:
  // the cashier applies member vouchers there).
  const memberFields = () => {
    const v = paymentMethod === 'cashier' ? null : selectedMV;
    if (!v) return { memberVoucher: null, memberBenefit: null };
    const disc = v.discount != null ? { discount: v.discount } : {};
    return v.kind === 'voucher'
      ? { memberVoucher: { voucherCode: v.code, ...disc, expiredAt: v.expiredAt }, memberBenefit: null }
      : { memberVoucher: null, memberBenefit: { benefitCode: v.code, ...disc, expiredAt: v.expiredAt } };
  };

  // Promo / voucher state
  const [showPromo, setShowPromo] = useState(false);
  const [promoCode, setPromoCode] = useState('');
  const [appliedVoucher, setAppliedVoucher] = useState<{ code: string; discount: number; name: string } | null>(null);
  const [promoLoading, setPromoLoading] = useState(false);
  const [showPhoneLinkSheet, setShowPhoneLinkSheet] = useState(false);

  // Member vouchers and benefits (ESB Loop, listed by ESB Order for this outlet)
  const [memberVouchers, setMemberVouchers] = useState<CheckoutVoucher[]>([]);
  const [selectedMV, setSelectedMV] = useState<CheckoutVoucher | null>(null);
  useEffect(() => {
    setSelectedMV(null);
    setMemberVouchers([]);
    if (!user?.esbLinked || !serverLinked || !currentBranchCode) return;
    getCheckoutVouchers(currentBranchCode).then(r => setMemberVouchers(r.data || [])).catch(() => {});
  }, [user?.esbLinked, serverLinked, currentBranchCode]);
  const mvBlocker = (v: CheckoutVoucher): string | null => {
    if (v.minimumSpending && subtotalRupiah < v.minimumSpending) return t('cart.minSpend', { amount: fmtPrice(v.minimumSpending / 1000) });
    if (v.type === 'item' && v.itemName && !cart.some(i => i.name.trim().toLowerCase() === v.itemName!.trim().toLowerCase())) {
      return t('cart.addItemFirst', { item: titleCase(v.itemName) });
    }
    return null;
  };
  // Drop a selection that no longer applies (cart changed)
  useEffect(() => { if (selectedMV && mvBlocker(selectedMV)) setSelectedMV(null); }, [cart, subtotalRupiah]);

  // Payment methods from branch settings (dynamic) or hardcoded fallback.
  // All ESB-listed methods are selectable; the universal payment-status screen
  // handles whatever ESB returns (QRIS, redirect, cashier, etc.).
  const availablePayments = branchPaymentMethods.filter(m => m.available);

  // Preferred method (set from Metode Pembayaran screen) wins; else first available.
  useEffect(() => {
    if (paymentMethod) return;
    (async () => {
      const preferred = await storageGet(PREFERRED_PAYMENT_KEY);
      const match = preferred && availablePayments.find(m => m.id === preferred);
      if (match) {
        setPaymentMethod(match.id);
      } else if (availablePayments[0]) {
        setPaymentMethod(availablePayments[0].id);
      }
    })();
  }, [branchPaymentMethods.length]);

  // ── Price calculations ──
  // ESB is the source of truth: it decides PB1, service charge (dine-in only,
  // e.g. 7.5% at MCE — none for take away) and rounding. We ask it for a live
  // quote whenever the cart changes and show exactly what the POS will charge.
  // The local estimate below is only a fallback while the quote loads / fails.
  // Amounts are in thousands (fmtPrice convention); round at the rupiah level.
  const [quote, setQuote] = useState<null | {
    subtotal: number; pb1: number; svc: number; discount: number; amount: number;
  }>(null);
  useEffect(() => {
    if (!CONFIG.REAL_ORDERS_ENABLED || cart.length === 0 || !currentBranchCode) return;
    const vp = branchData?.orderModes?.find(m => m.type === orderMode)?.visitPurposeID;
    if (!vp) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const r: any = await calculateTotal(currentBranchCode, {
          visitPurposeID: vp,
          orderType: orderMode,
          latitude: branchData?.latitude ?? -6.287,
          longitude: branchData?.longitude ?? 106.716,
          phoneNumber: '',
          salesMenus: cart.map((item, idx) => ({
            ID: idx + 1,
            menuID: item.menuID,
            qty: item.qty,
            extras: item.selectedExtras.map(e => ({ menuExtraID: e.id, qty: 1 })),
            packages: (item.selectedPackages ?? []).map((p, pi) => ({ ID: pi + 1, menuID: p.id, menuGroupID: p.groupId, qty: 1 })),
            notes: '',
            promotionDetailID: 0,
            promotionVoucherCode: null,
            rewardType: 'voucher',
          })),
          promotionCode: appliedVoucher?.code || '',
          vouchers: [], giftVoucher: null,
          ...memberFields(),
          memberID: user?.memberCode || null,
          userToken: user?.authkey || '',
          deliveryCourierID: 0,
          scheduledAt: null,
        });
        const d = r?.data ?? r;
        if (cancelled || d?.grandTotal == null) return;
        setQuote({
          subtotal: (d.subtotal ?? 0) / 1000,
          pb1: (d.pb1 ?? 0) / 1000,
          svc: (d.additionalTax ?? 0) / 1000,
          discount: (d.discountTotal ?? 0) / 1000,
          amount: (d.grandTotal - (d.roundingTotal ?? 0)) / 1000,
        });
      } catch {
        if (!cancelled) setQuote(null); // fall back to the local estimate
      }
    }, 350);
    return () => { cancelled = true; clearTimeout(t); };
  }, [cart, orderMode, currentBranchCode, branchData?.orderModes, appliedVoucher?.code, selectedMV?.code, paymentMethod === 'cashier']);

  // Is ESB able to reach this outlet's POS? ESB refuses every app order (any
  // payment method) with "Failed to connect to outlet" when it can't — check up
  // front so the customer sees why instead of an error after tapping Pesan.
  const [outletOffline, setOutletOffline] = useState(false);
  useEffect(() => {
    setOutletOffline(false);
    if (!CONFIG.REAL_ORDERS_ENABLED || cart.length === 0 || !currentBranchCode || !branchOpen) return;
    const vp = branchData?.orderModes?.find(m => m.type === orderMode)?.visitPurposeID;
    if (!vp) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        await checkItems(currentBranchCode, cart.map((item, idx) => ({
          ID: idx + 1, menuID: item.menuID, qty: item.qty,
          extras: item.selectedExtras.map(e => ({ menuExtraID: e.id, qty: 1 })),
          packages: (item.selectedPackages ?? []).map((p, pi) => ({ ID: pi + 1, menuID: p.id, menuGroupID: p.groupId, qty: 1 })),
          notes: '', promotionDetailID: 0, promotionVoucherCode: null, rewardType: 'voucher',
        })), vp);
      } catch (err: any) {
        if (!cancelled && /failed to connect to outlet/i.test(err?.message || '')) setOutletOffline(true);
      }
    }, 500);
    return () => { cancelled = true; clearTimeout(t); };
  }, [cart, orderMode, currentBranchCode, branchOpen, branchData?.orderModes]);

  const rupiahRound = (k: number) => Math.round(k * 1000) / 1000;
  const estSvcRate = orderMode === 'dineIn' ? serviceRate : 0; // ESB charges service on dine-in only
  const tax = quote ? quote.pb1 : rupiahRound(subtotal * taxRate);
  const svc = quote ? quote.svc : rupiahRound(subtotal * estSvcRate);
  const discount = quote && quote.discount > 0 ? quote.discount : (appliedVoucher?.discount || 0);
  const deliveryFeeK = orderMode === 'delivery' ? deliveryFee / 1000 : 0;
  const total = quote && orderMode !== 'delivery'
    ? quote.amount
    : Math.max(0, subtotal - discount + tax + svc + deliveryFeeK);
  const pctLabel = (part: number, rate: number) =>
    `${+((quote && subtotal > 0 ? part / subtotal : rate) * 100).toFixed(1)}%`;

  // Handlers ---------------------------------------------------------------
  const handleClearCart = () => {
    Alert.alert(t('cart.clearAll'), t('cart.clearConfirm'), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('common.delete'),
        style: 'destructive',
        onPress: () => {
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          clearCart();
        },
      },
    ]);
  };

  const handleQtyChange = (index: number, newQty: number) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    updateQty(index, newQty);
  };

  const handleRemoveItem = (index: number) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    removeItem(index);
  };

  const handleModeSwitch = (mode: OrderMode) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setOrderMode(mode);
    // Reset delivery state when switching away
    if (mode !== 'delivery') {
      setDeliveryChecked(false);
      setDeliveryError('');
      setDeliveryFee(0);
    }
  };

  const handleDeliveryAddressSelect = async (data: any, details: any) => {
    const lat = details?.geometry?.location?.lat;
    const lng = details?.geometry?.location?.lng;
    const address = data.description || details?.formatted_address || '';

    if (!lat || !lng) {
      setDeliveryError(t('cart.noCoords'));
      return;
    }

    setDeliveryAddress(address);
    setDeliveryLat(lat);
    setDeliveryLng(lng);
    setDeliveryLoading(true);
    setDeliveryError('');
    setDeliveryChecked(false);

    try {
      // Step 1: Check if address is within delivery radius
      const distResult = await checkDeliveryDistance(currentBranchCode, lat, lng);
      const isInRange = distResult.isInRange ?? distResult.data?.isInRange ?? distResult.inRange ?? true;

      if (!isInRange) {
        setDeliveryError('Maaf, lokasi kamu di luar jangkauan delivery. Coba pilih Take Away.');
        setDeliveryLoading(false);
        return;
      }

      // Step 2: Get courier cost
      const costResult = await getCourierCost(currentBranchCode, {
        latitude: lat,
        longitude: lng,
        address,
      });
      const fee = costResult.deliveryCost ?? costResult.data?.deliveryCost ?? costResult.cost ?? 0;
      const courierId = costResult.courierID ?? costResult.data?.courierID ?? 0;

      setDeliveryFee(fee);
      setDeliveryCourierID(courierId);
      setDeliveryChecked(true);
    } catch (err: any) {
      setDeliveryError(err?.message || t('cart.rangeFailed'));
    } finally {
      setDeliveryLoading(false);
    }
  };

  const handleApplyPromo = async () => {
    if (!promoCode || promoLoading) return;
    setPromoLoading(true);
    try {
      const result = await getPromotions(currentBranchCode, { voucherCode: promoCode, items: cart.map(i => ({ menuID: i.menuID, qty: i.qty })) });
      // Try to extract discount from various ESB response shapes
      const promoDiscount = result.discount || result.data?.discount || result.totalDiscount || 0;
      const name = result.promotionName || result.data?.name || promoCode;
      // ESB returns Rupiah if > 100, K if <= 100
      const discountK = typeof promoDiscount === 'number' && promoDiscount > 100 ? promoDiscount / 1000 : promoDiscount;
      if (discountK > 0 && discountK <= subtotal) {
        setAppliedVoucher({ code: promoCode, discount: discountK, name });
        setShowPromo(false);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      } else {
        Alert.alert(t('cart.promoInvalid'), t('cart.promoNotApplicable'));
      }
    } catch (err: any) {
      Alert.alert(t('common.failed'), err?.message || t('cart.promoNotFound'));
    } finally {
      setPromoLoading(false);
    }
  };

  // Guard against double-submit: the loading flag is async and slow connections
  // can fire a second checkout before the first render blocks the button. A ref
  // flips synchronously so double-taps never create duplicate ESB orders.
  const checkoutLockRef = useRef(false);

  const handleCheckout = async () => {
    if (checkoutLockRef.current) return;
    checkoutLockRef.current = true;

    if (!user) {
      checkoutLockRef.current = false;
      Alert.alert(t('cart.signInRequired'), t('cart.signInToOrder'), [
        { text: t('common.signIn'), onPress: () => router.push('/auth/welcome' as any) },
        { text: t('common.cancel'), style: 'cancel' },
      ]);
      return;
    }

    // Apple user without ESB link — ask for a phone number first.
    // PhoneLinkSheet collects the phone locally (no external app). Once
    // user.phone is set, checkout proceeds — ESB accepts orders with empty
    // userToken in the body (auth comes from ESB_STATIC_TOKEN in the
    // middleware; see server/index.ts:87).
    if (isSocialLogin(user) && !user.esbLinked && !user.phone) {
      checkoutLockRef.current = false;
      setShowPhoneLinkSheet(true);
      return;
    }

    // Phone-linked users need a valid authkey; Apple users without ESB link
    // can proceed with empty authkey (company token covers auth at the order endpoint).
    if (!user.authkey && !isSocialLogin(user)) {
      checkoutLockRef.current = false;
      Alert.alert(t('cart.sessionExpired'), t('cart.signInAgain'), [
        { text: t('common.signIn'), onPress: () => router.push('/auth/welcome' as any) },
        { text: t('common.cancel'), style: 'cancel' },
      ]);
      return;
    }

    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => {});
    setLoading(true);

    try {
      let orderId: string;
      let queueNum = '';

      if (CONFIG.REAL_ORDERS_ENABLED) {
        // REAL MODE: Submit to ESB (schema from Nando @ ESB)
        // Look up visit purpose ID from branch settings — production uses branch-specific IDs,
        // NOT the staging constants (staging: 65/63/64, production MCE: 64/65/6462).
        const modeEntry = branchData?.orderModes?.find(m => m.type === orderMode);
        const visitPurposeID = modeEntry?.visitPurposeID;
        if (!visitPurposeID) {
          throw new Error(t('cart.modeUnavailable'));
        }
        const phoneFormatted = (user?.phone || '').replace(/^\+/, '');
        const now = Date.now();

        const salesMenus = cart.map((item, idx) => ({
          ID: now + idx,
          menuID: item.menuID,
          qty: item.qty,
          extras: item.selectedExtras.map(e => ({ menuExtraID: e.id, qty: 1 })),
          packages: (item.selectedPackages ?? []).map((p, pi) => ({ ID: pi + 1, menuID: p.id, menuGroupID: p.groupId, qty: 1 })),
          notes: item.notes || '',
          promotionDetailID: 0,
          promotionVoucherCode: null,
          rewardType: 'voucher',
        }));

        // Indonesian numbers as 62… (the server sends them to ESB as 0…); others keep their country code.
        const phone62 = !phoneFormatted ? ''
          : phoneFormatted.startsWith('62') ? phoneFormatted
          : phoneFormatted.startsWith('8') || phoneFormatted.startsWith('0') ? `62${phoneFormatted.replace(/^0/, '')}`
          : `+${phoneFormatted}`;
        const summaryItems = () =>
          cart.map(i => ({ name: i.name, qty: i.qty, price: Math.round(unitPrice(i) * 1000) }));

        // ── Bayar di Kasir branch ─────────────────────────────────────────
        // Uses a SEPARATE ESB endpoint (/qsv1/order/qrData) wrapped by
        // createCashierOrder. No calculate-total, no saveOrder, no payment
        // polling — customer shows the returned qrData to the cashier, who
        // scans from their POS to finalize the order. (Felix @ ESB 2026-04-22)
        if (paymentMethod === 'cashier') {
          const cashierPayload = {
            orderType: orderMode,
            orderTypeName: null,
            visitPurposeID,
            fullName: user?.name || 'Guest',
            email: '',
            phoneNumber: phone62,
            deliveryAddress: orderMode === 'delivery' ? deliveryAddress : '',
            deliveryAddressInfo: '',
            latitude: orderMode === 'delivery' && deliveryLat ? deliveryLat : (branchData?.latitude ?? -6.287),
            longitude: orderMode === 'delivery' && deliveryLng ? deliveryLng : (branchData?.longitude ?? 106.716),
            memberID: user?.memberCode || null,
            salesMenus,
            tableName: orderMode === 'dineIn' ? (tableNumber.trim() || DEFAULT_TABLE_NAME) : null,
            scheduledAt: null,
            deliveryCourierID: orderMode === 'delivery' ? deliveryCourierID : 0,
            userToken: user?.authkey || '',
            clientSummary: { items: summaryItems(), total: Math.round(total * 1000) },
          };

          const cashierResult = await createCashierOrder(currentBranchCode, cashierPayload);
          const qrData = cashierResult.qrData || cashierResult.data?.qrData || '';
          orderId = cashierResult.orderID || cashierResult.data?.orderID || '';
          queueNum = cashierResult.queueNum || cashierResult.data?.queueNum || '';
          if (!qrData || !orderId) throw new Error(t('cart.cashierFailed'));

          addActiveOrder({
            orderId,
            queueNum,
            status: 'received',
            items: cart.map(i => ({ name: i.name, qty: i.qty, price: unitPrice(i) })),
            total,
            orderMode,
            createdAt: new Date().toISOString(),
            branchCode: currentBranchCode,
            paymentMethodID: 'cashier',
            cashierQr: qrData,
          });
          clearCart();
          setLoading(false);

          // qrData is a base64-encoded encrypted blob (+, /, =) — passing it
          // through URL params corrupts `+` to space and breaks POS decoding.
          // Hand it off via module-level state instead. See payment-status.tsx.
          setPendingCashierQr(qrData);
          router.replace({
            pathname: '/payment-status',
            params: {
              orderID: orderId,
              branchCode: currentBranchCode,
              queueNum,
              total: String(total),
              paymentMethod: 'cashier',
            },
          } as any);
          return;
        }

        // Step 1: Calculate Total — get ESB-verified amount
        const calcPayload = {
          visitPurposeID,
          orderType: orderMode,
          latitude: branchData?.latitude ?? -6.287,
          longitude: branchData?.longitude ?? 106.716,
          phoneNumber: phone62,
          salesMenus,
          promotionCode: appliedVoucher?.code || '',
          vouchers: [],
          giftVoucher: null,
          ...memberFields(),
          memberID: user?.memberCode || null,
          userToken: user?.authkey || '',
          deliveryCourierID: orderMode === 'delivery' ? deliveryCourierID : 0,
          scheduledAt: null,
        };

        const calcResult = await calculateTotal(currentBranchCode, calcPayload);
        const grandTotal = calcResult.grandTotal ?? calcResult.data?.grandTotal;
        const roundingTotal = calcResult.roundingTotal ?? calcResult.data?.roundingTotal ?? 0;
        if (!grandTotal) throw new Error(t('cart.totalFailed'));
        // ESB formula: amount = grandTotal - roundingTotal (roundingTotal is negative)
        const esbAmount = grandTotal - roundingTotal;

        // Step 2: Validate Promotion Payment (if promo applied)
        // ESB sequence: must validate promo BEFORE check-items and save-order
        if (appliedVoucher?.code) {
          await validatePromoPayment(currentBranchCode, {
            visitPurposeID,
            promotionCode: appliedVoucher.code,
            salesMenus,
            paymentMethodID: paymentMethod || 'dana',
          });
        }

        // Step 3: Check Items — verify POS outlet is online
        await checkItems(currentBranchCode, salesMenus, visitPurposeID);

        // Step 4: Save Order with ESB-verified amount
        const orderPayload = {
          orderType: orderMode,
          orderTypeName: null,
          fullName: user?.name || 'Guest',
          email: '',
          phoneNumber: phone62,
          visitPurposeID,
          deliveryAddress: orderMode === 'delivery' ? deliveryAddress : '',
          deliveryAddressInfo: '',
          latitude: orderMode === 'delivery' && deliveryLat ? deliveryLat : (branchData?.latitude ?? -6.287),
          longitude: orderMode === 'delivery' && deliveryLng ? deliveryLng : (branchData?.longitude ?? 106.716),
          memberID: user?.memberCode || null,
          salesMenus,
          promotionCode: appliedVoucher?.code || '',
          vouchers: [],
          paymentMethodID: paymentMethod || 'dana',
          amount: esbAmount,
          returnUrl: 'kamarasan://order/callback',
          refApp: null,
          userToken: user?.authkey || '',
          paymentPhoneNumber: phone62,
          tableName: orderMode === 'dineIn' ? (tableNumber.trim() || DEFAULT_TABLE_NAME) : null,
          tokenID: '',
          authenticationID: '',
          cvn: '',
          bin: '',
          customerNotes: null,
          additionalCustomerInfo: null,
          salesModeParams: false,
          giftVoucher: null,
          ...memberFields(),
          questionAnswer: [],
          deliveryCourierID: orderMode === 'delivery' ? deliveryCourierID : 0,
          scheduledAt: null,
          platformFees: [],
          // For our server's order history (names/prices in rupiah). Not sent to ESB.
          clientSummary: { items: summaryItems(), total: esbAmount },
        };

        const result = await saveOrder(currentBranchCode, orderPayload, user?.authkey);
        orderId = result.orderID || result.data?.orderID || result.id || '';
        queueNum = result.queueNum || result.data?.queueNum || '';

        const redirectURL = result.redirectURL || result.data?.redirectURL
          || result.redirectUrl || result.data?.redirectUrl
          || result.paymentUrl || result.data?.paymentUrl;
        // ESB returns qrString directly in the order response for QRIS — surfacing
        // it to the payment-status screen lets us render the QR instantly instead
        // of waiting for the first validatePayment poll (~4s saving).
        const qrString = result.qrString || result.data?.qrString || '';

        addActiveOrder({
          orderId,
          queueNum,
          status: 'waiting_payment',
          items: cart.map(i => ({ name: i.name, qty: i.qty, price: unitPrice(i) })),
          total,
          orderMode,
          createdAt: new Date().toISOString(),
          branchCode: currentBranchCode,
          paymentMethodID: paymentMethod || undefined,
        });
        clearCart();
        setLoading(false);

        // Always land on payment-status first (it polls ESB and shows paid / expired),
        // so an e-wallet page that fails to open — or a customer who comes back without
        // paying — never ends up on an empty cart.
        router.replace({
          pathname: '/payment-status',
          params: {
            orderID: orderId,
            branchCode: currentBranchCode,
            queueNum,
            total: String(total),
            paymentMethod: paymentMethod || '',
            qrString,
            redirectURL: redirectURL || '',
          },
        } as any);
        if (redirectURL) {
          // DANA/OVO/ShopeePay/GoPay — hand off to the wallet's payment page
          Linking.openURL(redirectURL).catch(() => {});
        }
      } else {
        // STAGING MODE: Simulate order
        await new Promise(resolve => setTimeout(resolve, CONFIG.SIMULATED_ORDER_DELAY));
        orderId = `KMR-${String(Math.floor(Math.random() * 90000) + 10000)}`;
        queueNum = `Q${Math.floor(Math.random() * 900) + 100}`;

        addActiveOrder({
          orderId,
          queueNum,
          status: 'received',
          items: cart.map(i => ({ name: i.name, qty: i.qty, price: unitPrice(i) })),
          total,
          orderMode,
          createdAt: new Date().toISOString(),
          branchCode: currentBranchCode,
        });
        clearCart();
        setLastOrder({
          items: [...cart],
          total,
          points: Math.round(subtotal),
          orderID: orderId,
          queueNum,
        });
        setLoading(false);
        setConfirmed(true);
      }
    } catch (err: any) {
      setLoading(false);
      const status = err?.status || err?.statusCode;
      const msg = typeof err?.message === 'string' ? err.message : '';
      const isRateLimit = status === 429 || msg.toLowerCase().includes('too many') || msg.toLowerCase().includes('terlalu banyak');
      const isServerError = status >= 500 || msg.toLowerCase().includes('internal server');

      if (isRateLimit) {
        setCooldownSeconds(30);
        Alert.alert(t('cart.waitTitle'), t('cart.waitBody'), [{ text: t('common.ok') }]);
      } else if (isServerError) {
        const newRetryCount = retryCount + 1;
        setRetryCount(newRetryCount);
        if (newRetryCount >= 3) {
          setRetryCount(0);
          Alert.alert(t('cart.connectFailed'), t('cart.serverDown'), [{ text: t('common.ok') }]);
        } else {
          setCooldownSeconds(3);
          Alert.alert(t('cart.serverError'), t('cart.retryIn', { n: newRetryCount }), [{ text: t('common.ok') }]);
        }
      } else if (/MENU_NOT_FOUND|SOLD_?OUT|NOT_AVAILABLE/i.test(`${msg} ${err?.code ?? ''}`)) {
        // An item sold out or was removed since the menu loaded: refresh so the cart shows which one.
        refreshMenu().catch(() => {});
        Alert.alert(t('cart.orderFailed'), t('cart.itemUnavailable'), [{ text: t('common.ok') }]);
      } else {
        if (/failed to connect to outlet/i.test(msg || '')) {
          // ESB can't reach this outlet's POS (online ordering not connected / POS offline)
          Alert.alert(t('cart.outletOfflineTitle'), t('cart.outletOfflineBody'), [{ text: t('common.ok') }]);
        } else {
          Alert.alert(t('cart.orderFailed'), msg || t('cart.genericError'), [{ text: t('common.ok') }]);
        }
      }
    } finally {
      checkoutLockRef.current = false;
    }
  };

  const handleTrackOrder = () => {
    setConfirmed(false);
    setLastOrder(null);
    // Navigate to order/tracking tab
    router.push('/(tabs)/order' as any);
  };

  const handleGoHome = () => {
    setConfirmed(false);
    setLastOrder(null);
    router.push('/');
  };

  // Confirmation screen ----------------------------------------------------
  if (confirmed && lastOrder) {
    return (
      <OrderConfirmation
        total={lastOrder.total}
        items={lastOrder.items}
        points={lastOrder.points}
        orderMode={orderMode}
        orderID={lastOrder.orderID}
        queueNum={lastOrder.queueNum}
        qrData={lastOrder.qrData}
        onTrack={handleTrackOrder}
        onHome={handleGoHome}
      />
    );
  }

  // Empty cart state -------------------------------------------------------
  if (cart.length === 0) {
    return (
      <View style={styles.emptyContainer}>
        {/* Back button */}
        <TouchableOpacity style={[styles.emptyBack, { top: insets.top + 8 }]} onPress={() => router.back()}>
          <Ionicons name="chevron-back" size={22} color={Colors.text} />
        </TouchableOpacity>

        <LinearGradient
          colors={[Colors.green, Colors.greenDeep]}
          style={styles.emptyIconCircle}
        >
          <Ionicons name="bag-outline" size={44} color="#fff" />
        </LinearGradient>

        <Text style={styles.emptyTitle}>{t('cart.emptyTitle')}</Text>
        <Text style={styles.emptySubtitle}>{t('cart.emptySub')}</Text>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={() => router.push('/menu' as any)}
          style={{ width: '100%' }}
        >
          <LinearGradient
            colors={[Colors.green, Colors.greenDeep]}
            style={styles.emptyBtn}
          >
            <Text style={styles.emptyBtnText}>{t('common.seeMenu')}</Text>
          </LinearGradient>
        </TouchableOpacity>
      </View>
    );
  }

  // Determine if checkout should be disabled
  const hasMissingChoice = cart.some(lineMissingChoice);
  const hasSoldOut = cart.some(lineSoldOut);
  const checkoutDisabled = cart.length === 0 || !branchOpen || outletOffline || hasSoldOut || hasMissingChoice || loading || cooldownSeconds > 0 || (!paymentMethod && availablePayments.length > 0) || (orderMode === 'delivery' && (!deliveryChecked || !!deliveryError));

  // Main cart view ---------------------------------------------------------
  return (
    <>
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <View style={styles.root}>
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {/* ---- Header ---- */}
        <View style={[styles.header, { paddingTop: insets.top + 8 }]}>
          <TouchableOpacity style={styles.backBtn} onPress={() => router.back()}>
            <Ionicons name="chevron-back" size={22} color={Colors.text} />
          </TouchableOpacity>

          <Text style={styles.headerTitle}>{t('cart.title')}</Text>

          <TouchableOpacity onPress={handleClearCart} hitSlop={8}>
            <Text style={styles.clearText}>{t('cart.clearAll')}</Text>
          </TouchableOpacity>
        </View>

        {/* ---- Outlet not reachable for online orders ---- */}
        {branchOpen && outletOffline && (
          <View style={styles.closedBanner}>
            <Ionicons name="cloud-offline-outline" size={18} color={Colors.greenDeep} />
            <Text style={styles.closedBannerText}>
              {t('cart.outletOfflineBody')}
            </Text>
          </View>
        )}

        {/* ---- Branch closed notice ---- */}
        {!branchOpen && (
          <View style={styles.closedBanner}>
            <Ionicons name="time-outline" size={18} color={Colors.greenDeep} />
            <Text style={styles.closedBannerText}>
              {t('cart.closedBanner')}{opensLabel ? ` ${opensLabel}.` : ''}
            </Text>
          </View>
        )}

        {/* ---- Order Mode Selector — only modes this branch actually supports ---- */}
        <View style={styles.modeRow}>
          {supportedModes.map((m) => {
            const active = orderMode === m.key;
            return (
              <TouchableOpacity
                key={m.key}
                activeOpacity={0.8}
                onPress={() => handleModeSwitch(m.key)}
                style={[
                  styles.modeBtn,
                  active ? styles.modeBtnActive : styles.modeBtnInactive,
                ]}
              >
                <Ionicons
                  name={m.icon as any}
                  size={16}
                  color={active ? '#fff' : Colors.text}
                  style={{ marginRight: 6 }}
                />
                <Text
                  style={[
                    styles.modeBtnLabel,
                    active ? styles.modeLabelActive : styles.modeLabelInactive,
                  ]}
                >
                  {m.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>

        {/* ---- Dine-In Table Number ---- */}
        {orderMode === 'dineIn' && (
          <View style={styles.tableRow}>
            <Ionicons name="grid-outline" size={14} color={Colors.green} />
            <TextInput
              style={styles.tableInput}
              value={tableNumber}
              onChangeText={setTableNumber}
              placeholder={t('cart.tablePlaceholder')}
              placeholderTextColor={Colors.textSoft + '88'}
              keyboardType="default"
              returnKeyType="done"
            />
          </View>
        )}

        {/* ---- Delivery Address ---- */}
        {orderMode === 'delivery' && (
          <View style={styles.deliverySection}>
            <Text style={styles.deliveryTitle}>{t('cart.deliveryAddress')}</Text>
            <TextInput
              style={[styles.deliveryInput, deliveryError ? { borderColor: Colors.hibiscus } : null]}
              value={addressQuery}
              onChangeText={handleAddressSearch}
              placeholder={t('cart.searchAddress')}
              placeholderTextColor={Colors.textSoft + '88'}
              returnKeyType="search"
            />

            {/* Autocomplete suggestions */}
            {placeSuggestions.length > 0 && (
              <View style={styles.suggestionsBox}>
                {placeSuggestions.map((s) => (
                  <TouchableOpacity
                    key={s.placeId}
                    style={styles.suggestionRow}
                    onPress={() => handlePlaceSelect(s.placeId, s.description)}
                  >
                    <Ionicons name="location-outline" size={14} color={Colors.textSoft} />
                    <Text style={styles.suggestionText} numberOfLines={2}>{s.description}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}

            {placesLoading && (
              <ActivityIndicator size="small" color={Colors.green} style={{ marginTop: 8 }} />
            )}

            {deliveryLoading && (
              <View style={styles.deliveryStatus}>
                <Text style={styles.deliveryStatusText}>{t('cart.checkingRange')}</Text>
              </View>
            )}

            {deliveryError ? (
              <View style={styles.deliveryErrorRow}>
                <Ionicons name="alert-circle" size={16} color={Colors.hibiscus} />
                <Text style={styles.deliveryErrorText}>{deliveryError}</Text>
              </View>
            ) : null}

            {deliveryChecked && !deliveryError && (
              <View style={styles.deliverySuccessRow}>
                <Ionicons name="checkmark-circle" size={16} color={Colors.green} />
                <Text style={styles.deliverySuccessText}>
                  {t('cart.deliveryFee')}: Rp {Math.round(deliveryFee).toLocaleString('id-ID')}
                </Text>
              </View>
            )}
          </View>
        )}

        {/* ---- Staging Banner ---- */}
        {!CONFIG.REAL_ORDERS_ENABLED && __DEV__ && (
          <View style={styles.stagingBanner}>
            <Ionicons name="flask-outline" size={14} color="#92400E" />
            <Text style={styles.stagingText}>{t('cart.staging')}</Text>
          </View>
        )}

        {/* ---- Branch Display ---- */}
        <View style={styles.branchRow}>
          <Ionicons name="location" size={14} color={Colors.green} />
          <Text style={styles.branchName} numberOfLines={1}>
            {branchData?.branchName || t('common.loading')}
          </Text>
        </View>

        {/* ---- Cart Items ---- */}
        <View style={styles.itemsSection}>
          {cart.map((item, i) => (
            <View key={`${item.id}-${i}`} style={styles.card}>
              {/* Thumbnail */}
              {item.imageUrl ? (
                <Image source={{ uri: item.imageUrl }} style={styles.thumb} />
              ) : (
                <View style={styles.thumbPlaceholder}>
                  <Ionicons name="restaurant-outline" size={22} color={Colors.greenMint} />
                </View>
              )}

              {/* Info column */}
              <View style={styles.cardInfo}>
                <Text style={styles.cardName} numberOfLines={2}>
                  {titleCase(item.name)}
                </Text>
                {((item.selectedPackages?.length ?? 0) + (item.selectedExtras?.length ?? 0)) > 0 && (
                  <Text style={styles.cardNotes} numberOfLines={2}>
                    {[...(item.selectedPackages ?? []), ...(item.selectedExtras ?? [])].map(e => titleCase(e.name)).join(', ')}
                  </Text>
                )}
                {lineSoldOut(item) ? (
                  <TouchableOpacity onPress={() => removeItem(i)}>
                    <Text style={[styles.cardNotes, { color: Colors.hibiscus, fontStyle: 'normal' }]}>
                      {t('cart.itemSoldOut')}
                    </Text>
                  </TouchableOpacity>
                ) : null}
                {lineMissingChoice(item) ? (
                  <TouchableOpacity onPress={() => { removeItem(i); router.push(`/item/${item.id}` as any); }}>
                    <Text style={[styles.cardNotes, { color: Colors.hibiscus, fontStyle: 'normal' }]}>
                      {t('cart.missingChoice')}
                    </Text>
                  </TouchableOpacity>
                ) : null}
                {item.notes ? (
                  <Text style={[styles.cardNotes, { fontStyle: 'italic' }]} numberOfLines={1}>
                    {item.notes}
                  </Text>
                ) : null}
              </View>

              {/* Right column: qty controls + price + trash */}
              <View style={styles.cardRight}>
                <View style={styles.qtyRow}>
                  <TouchableOpacity
                    style={styles.qtyBtn}
                    onPress={() => handleQtyChange(i, item.qty - 1)}
                  >
                    <Ionicons name="remove" size={14} color={Colors.text} />
                  </TouchableOpacity>
                  <Text style={styles.qtyText}>{item.qty}</Text>
                  <TouchableOpacity
                    style={styles.qtyBtnAdd}
                    onPress={() => handleQtyChange(i, item.qty + 1)}
                  >
                    <Ionicons name="add" size={14} color="#fff" />
                  </TouchableOpacity>
                </View>

                <Text style={styles.lineTotal}>{fmtPrice(unitPrice(item) * item.qty)}</Text>

                <TouchableOpacity
                  style={styles.trashBtn}
                  onPress={() => handleRemoveItem(i)}
                  hitSlop={8}
                >
                  <Ionicons name="trash-outline" size={15} color={Colors.badgeRed} />
                </TouchableOpacity>
              </View>
            </View>
          ))}
        </View>

        {/* ---- Price Breakdown ---- */}
        <View style={styles.breakdownCard}>
          {/* Subtotal */}
          <View style={styles.breakdownRow}>
            <Text style={styles.breakdownLabel}>{t('common.subtotal')}</Text>
            <Text style={styles.breakdownValue}>{fmtPrice(subtotal)}</Text>
          </View>

          {/* PB1 Tax */}
          <View style={styles.breakdownRow}>
            <Text style={styles.breakdownLabel}>
              {branchData?.taxName || 'PB1'} ({Math.round(taxRate * 1000) / 10}%)
            </Text>
            <Text style={styles.breakdownValue}>{fmtPrice(tax)}</Text>
          </View>

          {/* Service charge (only if > 0) */}
          {svc > 0 && (
            <View style={styles.breakdownRow}>
              <Text style={styles.breakdownLabel}>
                {branchData?.additionalTaxName || 'Service'} ({pctLabel(svc, estSvcRate)})
              </Text>
              <Text style={styles.breakdownValue}>{fmtPrice(svc)}</Text>
            </View>
          )}

          {/* Delivery fee (if delivery mode) */}
          {orderMode === 'delivery' && deliveryFee > 0 && (
            <View style={styles.breakdownRow}>
              <Text style={styles.breakdownLabel}>{t('cart.shipping')}</Text>
              <Text style={styles.breakdownValue}>{fmtPrice(deliveryFeeK)}</Text>
            </View>
          )}

          {/* Discount row (promo code and/or member voucher) */}
          {(appliedVoucher || (selectedMV && paymentMethod !== 'cashier')) && discount > 0 && (
            <View style={styles.breakdownRow}>
              <Text style={styles.breakdownLabel} numberOfLines={1}>
                {appliedVoucher ? t('cart.discountNamed', { name: appliedVoucher.name }) : t('cart.memberDiscount')}
              </Text>
              <Text style={[styles.breakdownValue, { color: Colors.hibiscus }]}>-{fmtPrice(discount)}</Text>
            </View>
          )}

          {/* Divider */}
          <View style={styles.breakdownDivider} />

          {/* Total */}
          <View style={styles.breakdownRow}>
            <Text style={styles.totalLabel}>{t('common.total')}</Text>
            <Text style={styles.totalValue}>{fmtPrice(total)}</Text>
          </View>
        </View>

        {/* ---- Payment Method Selection ---- */}
        <View style={styles.paymentSection}>
          <Text style={styles.paymentTitle}>{t('common.paymentMethods')}</Text>
          {availablePayments.map((method) => (
            <TouchableOpacity
              key={method.id}
              style={[styles.paymentCard, paymentMethod === method.id && styles.paymentCardActive]}
              onPress={() => { setPaymentMethod(method.id); Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); }}
            >
              <View style={styles.paymentIcon}>
                <Ionicons name={method.icon as any} size={20} color={paymentMethod === method.id ? Colors.green : Colors.textSoft} />
              </View>
              <Text style={styles.paymentName}>{method.id === 'cashier' ? t('pay.cashier') : method.name}</Text>
              {paymentMethod === method.id && <Ionicons name="checkmark-circle" size={20} color={Colors.green} />}
            </TouchableOpacity>
          ))}
        </View>

        {/* ---- Member vouchers (linked members) ---- */}
        {memberVouchers.length > 0 && (
          <View style={styles.promoSection}>
            <View style={styles.promoToggle}>
              <Ionicons name="ticket-outline" size={18} color={Colors.green} />
              <Text style={styles.promoToggleText}>{t('cart.memberVouchers')}</Text>
              <Text style={styles.mvCount}>{t('cart.memberVoucherCount', { n: memberVouchers.length })}</Text>
            </View>
            {paymentMethod === 'cashier' ? (
              <Text style={styles.mvNote}>{t('cart.memberVoucherCashier')}</Text>
            ) : memberVouchers.map(v => {
              const blocker = mvBlocker(v);
              const on = selectedMV?.code === v.code;
              return (
                <TouchableOpacity
                  key={`${v.kind}-${v.code}`}
                  style={[styles.mvRow, on && styles.mvRowOn, !!blocker && { opacity: 0.5 }]}
                  disabled={!!blocker}
                  onPress={() => { Haptics.selectionAsync().catch(() => {}); setSelectedMV(on ? null : v); }}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on, disabled: !!blocker }}
                >
                  <Ionicons name={on ? 'radio-button-on' : 'radio-button-off'} size={20} color={on ? Colors.green : Colors.textSoft} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.mvTitle} numberOfLines={1}>{v.title || v.code}</Text>
                    <Text style={styles.mvSub} numberOfLines={1}>
                      {blocker || [
                        v.type === 'amount' && v.discount ? `-${fmtPrice(v.discount / 1000)}` : v.itemName ? titleCase(v.itemName) : '',
                        v.minimumSpending ? t('cart.minSpend', { amount: fmtPrice(v.minimumSpending / 1000) }) : '',
                      ].filter(Boolean).join(' · ')}
                    </Text>
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
        )}

        {/* ---- Promo / Voucher Code ---- */}
        <View style={styles.promoSection}>
          <TouchableOpacity style={styles.promoToggle} onPress={() => setShowPromo(!showPromo)}>
            <Ionicons name="pricetag-outline" size={18} color={Colors.green} />
            <Text style={styles.promoToggleText}>
              {appliedVoucher ? t('cart.promoApplied', { name: appliedVoucher.name }) : t('cart.havePromo')}
            </Text>
            {appliedVoucher ? (
              <TouchableOpacity onPress={() => setAppliedVoucher(null)}>
                <Ionicons name="close-circle" size={18} color={Colors.hibiscus} />
              </TouchableOpacity>
            ) : (
              <Ionicons name={showPromo ? 'chevron-up' : 'chevron-down'} size={16} color={Colors.textSoft} />
            )}
          </TouchableOpacity>

          {showPromo && !appliedVoucher && (
            <View style={styles.promoInputRow}>
              <TextInput
                style={styles.promoInput}
                value={promoCode}
                onChangeText={setPromoCode}
                placeholder={t('cart.enterPromo')}
                placeholderTextColor={Colors.textSoft + '88'}
                autoCapitalize="characters"
              />
              <TouchableOpacity
                style={[styles.promoApplyBtn, !promoCode && { opacity: 0.5 }]}
                onPress={handleApplyPromo}
                disabled={!promoCode || promoLoading}
              >
                <Text style={styles.promoApplyText}>{promoLoading ? '...' : t('cart.apply')}</Text>
              </TouchableOpacity>
            </View>
          )}

          {appliedVoucher && (
            <View style={styles.discountRow}>
              <Text style={styles.discountLabel}>{t('cart.discount')}</Text>
              <Text style={styles.discountVal}>-{fmtPrice(appliedVoucher.discount)}</Text>
            </View>
          )}
        </View>

        {/* Bottom spacer for sticky button */}
        <View style={{ height: 110 }} />
      </ScrollView>

      {/* ---- Sticky Place Order Button ---- */}
      <View style={[styles.stickyBottom, { paddingBottom: insets.bottom + 12 }]}>
        <TouchableOpacity
          activeOpacity={0.8}
          onPress={handleCheckout}
          disabled={checkoutDisabled}
        >
          <LinearGradient
            colors={
              checkoutDisabled ? ['#7D8884', '#7D8884'] : [Colors.green, Colors.greenDeep]
            }
            style={[
              styles.checkoutBtn,
              checkoutDisabled && { opacity: 0.5 },
            ]}
          >
            <Text style={styles.checkoutBtnText}>
              {!branchOpen ? t('cart.branchClosed') : outletOffline ? t('cart.outletOfflineButton') : hasSoldOut ? t('cart.removeSoldOut') : hasMissingChoice ? t('cart.completeChoices') : loading ? t('cart.processing') : cooldownSeconds > 0 ? t('cart.waitSeconds', { n: cooldownSeconds }) : t('cart.orderNowPrice', { price: fmtPrice(total) })}
            </Text>
          </LinearGradient>
        </TouchableOpacity>
      </View>
    </View>
    </KeyboardAvoidingView>

    {/* Phone link sheet for Apple users without ESB link */}
    <PhoneLinkSheet
      visible={showPhoneLinkSheet}
      onClose={() => setShowPhoneLinkSheet(false)}
      onLinked={() => {
        setShowPhoneLinkSheet(false);
        // After linking, retry checkout
        handleCheckout();
      }}
      branchCode={currentBranchCode}
    />
    </>
  );
}

// ---------------------------------------------------------------------------
// Styles — Main Cart
// ---------------------------------------------------------------------------
const styles = StyleSheet.create({
  closedBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginHorizontal: Spacing.xl,
    marginBottom: Spacing.md,
    padding: 14,
    borderRadius: 14,
    backgroundColor: '#FBEFD8',
  },
  closedBannerText: {
    flex: 1,
    fontFamily: Font.medium,
    fontSize: 13,
    lineHeight: 18,
    color: Colors.text,
  },
  root: {
    flex: 1,
    backgroundColor: Colors.cream,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: 20,
  },

  // Header
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.xxl,
    paddingBottom: 12,
  },
  backBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: Colors.white,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.08,
    shadowRadius: 6,
    elevation: 3,
  },
  headerTitle: {
    fontFamily: Font.displayBold,
    fontSize: 24,
    color: Colors.text,
  },
  clearText: {
    fontFamily: Font.semibold,
    fontSize: 14,
    color: '#EF4444',
  },

  // Order Mode Selector
  modeRow: {
    flexDirection: 'row',
    marginHorizontal: Spacing.xxl,
    marginBottom: 16,
    gap: 8,
  },
  modeBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: 42,
    borderRadius: 12,
  },
  modeBtnActive: {
    backgroundColor: Colors.greenForest,
  },
  modeBtnInactive: {
    backgroundColor: Colors.white,
    borderWidth: 1,
    borderColor: '#E6E1D6',
  },
  modeBtnLabel: {
    fontSize: 13,
    fontFamily: Font.semibold,
  },
  modeLabelActive: {
    color: '#fff',
  },
  modeLabelInactive: {
    color: Colors.text,
  },

  // Delivery address
  deliverySection: { paddingHorizontal: Spacing.xxl, marginBottom: 12, zIndex: 10 },
  deliveryTitle: { fontFamily: Font.bold, fontSize: 14, color: Colors.text, marginBottom: 8 },
  deliveryInput: { fontFamily: Font.medium, fontSize: 14, color: Colors.text, backgroundColor: Colors.white, borderRadius: 12, borderWidth: 1, borderColor: '#E6E1D6', paddingHorizontal: 14, height: 44 },
  suggestionsBox: { backgroundColor: Colors.white, borderRadius: 12, marginTop: 4, shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.1, shadowRadius: 8, elevation: 3, overflow: 'hidden' },
  suggestionRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 12, paddingHorizontal: 14, borderBottomWidth: 1, borderBottomColor: '#ECE7DC' },
  suggestionText: { fontFamily: Font.regular, fontSize: 13, color: Colors.text, flex: 1 },
  deliveryStatus: { flexDirection: 'row', alignItems: 'center', marginTop: 8 },
  deliveryStatusText: { fontFamily: Font.medium, fontSize: 12, color: Colors.textSoft },
  deliveryErrorRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8, backgroundColor: '#FEF2F2', borderRadius: 8, padding: 10 },
  deliveryErrorText: { fontFamily: Font.medium, fontSize: 12, color: Colors.hibiscus, flex: 1 },
  deliverySuccessRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8, backgroundColor: Colors.greenMint + '40', borderRadius: 8, padding: 10 },
  deliverySuccessText: { fontFamily: Font.semibold, fontSize: 13, color: Colors.green },

  // Table number (dine-in)
  tableRow: { flexDirection: 'row', alignItems: 'center', marginHorizontal: Spacing.xxl, backgroundColor: Colors.white, borderRadius: 12, paddingVertical: 6, paddingHorizontal: 14, marginBottom: 12, gap: 6, borderWidth: 1.5, borderColor: Colors.greenMint, shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.04, shadowRadius: 4, elevation: 1 },
  tableInput: { flex: 1, fontFamily: Font.medium, fontSize: 13, color: Colors.text, paddingVertical: 6 },

  // Branch
  branchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: Spacing.xxl,
    backgroundColor: Colors.white,
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 14,
    marginBottom: 18,
    gap: 6,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.04,
    shadowRadius: 4,
    elevation: 1,
  },
  branchName: {
    flex: 1,
    fontFamily: Font.medium,
    fontSize: 13,
    color: Colors.textSoft,
  },

  // Items
  itemsSection: {
    paddingHorizontal: Spacing.xxl,
  },
  card: {
    flexDirection: 'row',
    backgroundColor: Colors.white,
    borderRadius: 16,
    padding: 12,
    marginBottom: 10,
    alignItems: 'center',
    gap: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 3,
  },
  thumb: {
    width: 56,
    height: 56,
    borderRadius: 10,
    backgroundColor: '#E3EFEC',
  },
  thumbPlaceholder: {
    width: 56,
    height: 56,
    borderRadius: 10,
    backgroundColor: '#E3EFEC',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardInfo: {
    flex: 1,
  },
  cardName: {
    fontFamily: Font.semibold,
    fontSize: 16,
    color: Colors.text,
    marginBottom: 2,
  },
  cardNotes: {
    fontFamily: Font.regular,
    fontSize: 12,
    color: Colors.textSoft,
    fontStyle: 'italic',
  },
  cardRight: {
    alignItems: 'center',
    gap: 6,
  },
  qtyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  qtyBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 1.5,
    borderColor: Colors.greenMint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  qtyBtnAdd: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: Colors.green,
    alignItems: 'center',
    justifyContent: 'center',
  },
  qtyText: {
    fontFamily: Font.bold,
    fontSize: 15,
    color: Colors.text,
    minWidth: 20,
    textAlign: 'center',
  },
  lineTotal: {
    fontFamily: Font.bold,
    fontSize: 14,
    color: '#062E2A',
  },
  trashBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#FECACA',
    alignItems: 'center',
    justifyContent: 'center',
  },

  // Price Breakdown
  breakdownCard: {
    marginHorizontal: Spacing.xxl,
    marginTop: 16,
    backgroundColor: Colors.white,
    borderRadius: 16,
    padding: 18,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 3,
  },
  breakdownRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  breakdownLabel: {
    fontFamily: Font.regular,
    fontSize: 14,
    color: Colors.textSoft,
  },
  breakdownValue: {
    fontFamily: Font.medium,
    fontSize: 14,
    color: Colors.textSoft,
  },
  breakdownDivider: {
    height: 1,
    backgroundColor: '#E6E1D6',
    marginVertical: 8,
  },
  totalLabel: {
    fontFamily: Font.extrabold,
    fontSize: 20,
    color: Colors.text,
  },
  totalValue: {
    fontFamily: Font.extrabold,
    fontSize: 20,
    color: Colors.text,
  },

  // Payment Method
  paymentSection: { paddingHorizontal: Spacing.xxl, marginTop: 16, marginBottom: 16 },
  paymentTitle: { fontFamily: Font.bold, fontSize: 16, color: Colors.text, marginBottom: 12 },
  paymentCard: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: Colors.white, borderRadius: 14, padding: 14, marginBottom: 8, borderWidth: 1.5, borderColor: '#ECE7DC', shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.04, shadowRadius: 4, elevation: 1 },
  paymentCardActive: { borderColor: Colors.green, backgroundColor: Colors.greenMint + '30' },
  paymentIcon: { width: 40, height: 40, borderRadius: 12, backgroundColor: '#F2EEE6', alignItems: 'center', justifyContent: 'center' },
  paymentName: { fontFamily: Font.semibold, fontSize: 14, color: Colors.text, flex: 1 },
  paymentCardDisabled: { opacity: 0.5, borderColor: '#ECE7DC' },
  comingSoonText: { fontFamily: Font.medium, fontSize: 11, color: Colors.brownLight },

  // Staging Banner
  stagingBanner: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: '#FEF3C7', paddingVertical: 8, paddingHorizontal: 16, borderRadius: 8, marginHorizontal: 24, marginBottom: 12 },
  stagingText: { fontFamily: Font.medium, fontSize: 12, color: '#92400E' },

  // Promo / Voucher
  promoSection: { paddingHorizontal: Spacing.xxl, marginBottom: 16 },
  promoToggle: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 12 },
  promoToggleText: { fontFamily: Font.semibold, fontSize: 14, color: Colors.green, flex: 1 },
  mvCount: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft },
  mvNote: { fontFamily: Font.regular, fontSize: 13, lineHeight: 19, color: Colors.textSoft, paddingBottom: 12 },
  mvRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, paddingHorizontal: 12, marginBottom: 8,
    borderRadius: 12, borderWidth: 1, borderColor: Colors.border, backgroundColor: '#FFFFFF',
  },
  mvRowOn: { borderColor: Colors.green, backgroundColor: Colors.greenMint },
  mvTitle: { fontFamily: Font.semibold, fontSize: 14, color: Colors.text },
  mvSub: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft, marginTop: 2 },
  promoInputRow: { flexDirection: 'row', gap: 8, marginTop: 4 },
  promoInput: { flex: 1, fontFamily: Font.regular, backgroundColor: Colors.white, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, fontSize: 14, color: Colors.text, borderWidth: 1, borderColor: '#ECE7DC', textTransform: 'uppercase' },
  promoApplyBtn: { backgroundColor: Colors.green, paddingHorizontal: 16, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  promoApplyText: { fontFamily: Font.bold, fontSize: 13, color: '#fff' },
  discountRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 },
  discountLabel: { fontFamily: Font.medium, fontSize: 13, color: Colors.hibiscus },
  discountVal: { fontFamily: Font.bold, fontSize: 13, color: Colors.hibiscus },

  // Sticky checkout
  stickyBottom: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    paddingHorizontal: Spacing.xxl,
    paddingTop: 12,
    backgroundColor: Colors.cream,
  },
  checkoutBtn: {
    height: 56,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: Colors.green,
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.3,
    shadowRadius: 16,
    elevation: 6,
  },
  checkoutBtnText: {
    fontFamily: Font.bold,
    color: '#fff',
    fontSize: 16,
  },

  // Empty state
  emptyContainer: {
    flex: 1,
    backgroundColor: Colors.cream,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 40,
  },
  emptyBack: {
    position: 'absolute',
    top: 0,
    left: 24,
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: Colors.white,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.08,
    shadowRadius: 6,
    elevation: 3,
  },
  emptyIconCircle: {
    width: 100,
    height: 100,
    borderRadius: 50,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 24,
  },
  emptyTitle: {
    fontFamily: Font.displayBold,
    fontSize: 22,
    color: Colors.text,
    marginBottom: 6,
  },
  emptySubtitle: {
    fontFamily: Font.regular,
    fontSize: 14,
    color: Colors.textSoft,
    textAlign: 'center',
    marginBottom: 28,
  },
  emptyBtn: {
    height: 52,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyBtnText: {
    fontFamily: Font.bold,
    color: '#fff',
    fontSize: 15,
  },
});

// ---------------------------------------------------------------------------
// Styles — Order Confirmation
// ---------------------------------------------------------------------------
const confirmStyles = StyleSheet.create({
  scroll: {
    flex: 1,
    backgroundColor: Colors.cream,
  },
  container: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: 36,
    minHeight: Dimensions.get('window').height,
  },
  checkCircle: {
    width: 88,
    height: 88,
    borderRadius: 44,
    backgroundColor: Colors.green,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 24,
    shadowColor: Colors.green,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.35,
    shadowRadius: 20,
    elevation: 8,
  },
  title: {
    fontFamily: Font.displayBold,
    fontSize: 28,
    color: Colors.text,
    marginBottom: 6,
  },
  subtitle: {
    fontFamily: Font.regular,
    fontSize: 14,
    color: Colors.textSoft,
    marginBottom: 6,
  },
  points: {
    fontFamily: Font.bold,
    fontSize: 14,
    color: Colors.green,
    marginBottom: 28,
  },
  queueBadge: {
    backgroundColor: Colors.green,
    borderRadius: 16,
    paddingVertical: 14,
    paddingHorizontal: 28,
    alignItems: 'center',
    marginBottom: 24,
    shadowColor: Colors.green,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.25,
    shadowRadius: 12,
    elevation: 5,
  },
  queueLabel: {
    fontFamily: Font.medium,
    fontSize: 12,
    color: 'rgba(255,255,255,0.85)',
    marginBottom: 4,
  },
  queueNum: {
    fontFamily: Font.displayBold,
    fontSize: 32,
    color: '#fff',
  },
  qrContainer: { alignItems: 'center', marginBottom: 24, width: '100%' },
  qrLabel: { fontFamily: Font.bold, fontSize: 14, color: Colors.textSoft, marginBottom: 12 },
  qrBox: { backgroundColor: '#fff', borderRadius: 16, padding: 20, shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.08, shadowRadius: 12, elevation: 3 },
  receipt: {
    backgroundColor: Colors.white,
    borderRadius: 16,
    padding: 18,
    width: '100%',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 3,
    marginBottom: 28,
  },
  orderNum: {
    fontFamily: Font.semibold,
    fontSize: 12,
    color: Colors.textSoft,
    marginBottom: 12,
  },
  receiptRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  receiptItem: {
    fontFamily: Font.regular,
    fontSize: 13,
    color: Colors.text,
    flex: 1,
  },
  receiptPrice: {
    fontFamily: Font.semibold,
    fontSize: 13,
    color: Colors.text,
  },
  divider: {
    height: 1,
    backgroundColor: '#E6E1D6',
    marginVertical: 10,
  },
  totalLabel: {
    fontFamily: Font.bold,
    fontSize: 15,
    color: Colors.text,
  },
  totalVal: {
    fontFamily: Font.bold,
    fontSize: 15,
    color: Colors.text,
  },
  modeLabel: {
    fontFamily: Font.regular,
    fontSize: 13,
    color: Colors.textSoft,
  },
  modeVal: {
    fontFamily: Font.medium,
    fontSize: 13,
    color: Colors.textSoft,
  },
  primaryBtn: {
    height: 54,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    width: '100%',
    shadowColor: Colors.green,
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.3,
    shadowRadius: 16,
    elevation: 6,
    marginBottom: 12,
  },
  primaryBtnText: {
    fontFamily: Font.bold,
    color: '#fff',
    fontSize: 16,
  },
  secondaryBtn: {
    width: '100%',
    height: 50,
    borderRadius: 14,
    borderWidth: 1.5,
    borderColor: Colors.green,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBtnText: {
    fontFamily: Font.bold,
    color: Colors.green,
    fontSize: 15,
  },
});
