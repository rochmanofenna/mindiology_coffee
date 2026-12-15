// components/CustomTabBar.tsx — three tabs grouped on the left, a labelled
// "Order" button on the right (1.0.2: replaces the floating round button).
import { useEffect, useRef } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Animated } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { Colors, Font } from '@/constants/theme';
import { useCart } from '@/context/CartContext';
import { useOrder } from '@/context/OrderContext';
import type { BottomTabBarProps } from '@react-navigation/bottom-tabs';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLang, type StringKey } from '@/i18n';

const TAB_CONFIG: { name: string; label: StringKey; iconActive: keyof typeof Ionicons.glyphMap; iconInactive: keyof typeof Ionicons.glyphMap }[] = [
  { name: 'index', label: 'tab.home', iconActive: 'home', iconInactive: 'home-outline' },
  { name: 'explore', label: 'tab.explore', iconActive: 'compass', iconInactive: 'compass-outline' },
  { name: 'order', label: 'tab.order', iconActive: 'receipt', iconInactive: 'receipt-outline' },
];

export function CustomTabBar({ state, navigation }: BottomTabBarProps) {
  const { t } = useLang();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { cartCount } = useCart();
  const { activeOrders } = useOrder();
  const hasActiveOrders = activeOrders.length > 0;

  // Per-tab icon scale bounce
  const iconScales = useRef(TAB_CONFIG.map(() => new Animated.Value(1))).current;
  const prevIndex = useRef(state.index);
  useEffect(() => {
    if (state.index === prevIndex.current) return;
    prevIndex.current = state.index;
    const tabIdx = TAB_CONFIG.findIndex(tc => tc.name === state.routes[state.index]?.name);
    if (tabIdx < 0) return;
    iconScales[tabIdx].setValue(0.85);
    Animated.spring(iconScales[tabIdx], { toValue: 1, friction: 4, tension: 300, useNativeDriver: true }).start();
  }, [state.index]);

  // Small press feedback on the Order button
  const orderScale = useRef(new Animated.Value(1)).current;
  const pressOrder = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    Animated.sequence([
      Animated.timing(orderScale, { toValue: 0.95, duration: 70, useNativeDriver: true }),
      Animated.spring(orderScale, { toValue: 1, friction: 4, tension: 260, useNativeDriver: true }),
    ]).start();
    router.push('/menu' as any);
  };

  return (
    <View style={[styles.container, { paddingBottom: insets.bottom + 6 }]}>
      <View style={styles.tabs}>
        {TAB_CONFIG.map((tab, tabIndex) => {
          const routeIndex = state.routes.findIndex(r => r.name === tab.name);
          const isFocused = state.index === routeIndex;
          const onPress = () => {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
            const route = state.routes[routeIndex];
            if (!route) return;
            const event = navigation.emit({ type: 'tabPress', target: route.key, canPreventDefault: true });
            if (!isFocused && !event.defaultPrevented) navigation.navigate(route.name);
          };
          const showOrderDot = tab.name === 'order' && hasActiveOrders;
          return (
            <TouchableOpacity
              key={tab.name}
              style={styles.tab}
              onPress={onPress}
              activeOpacity={0.7}
              accessibilityRole="tab"
              accessibilityState={{ selected: isFocused }}
            >
              <Animated.View style={{ transform: [{ scale: iconScales[tabIndex] }] }}>
                <Ionicons
                  name={isFocused ? tab.iconActive : tab.iconInactive}
                  size={23}
                  color={isFocused ? Colors.greenDeep : '#7D8884'}
                />
                {showOrderDot && <View style={styles.orderDot} />}
              </Animated.View>
              <Text style={[styles.tabLabel, isFocused && styles.tabLabelActive]} numberOfLines={1}>
                {t(tab.label)}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <Animated.View style={{ transform: [{ scale: orderScale }] }}>
        <TouchableOpacity
          style={styles.orderBtn}
          activeOpacity={0.9}
          onPress={pressOrder}
          accessibilityRole="button"
          accessibilityLabel={t('tab.orderNow')}
        >
          <Ionicons name="restaurant" size={20} color="#FFFFFF" />
          <Text style={styles.orderBtnText}>{t('tab.orderNow')}</Text>
          {cartCount > 0 && (
            <View style={styles.cartBadge}>
              <Text style={styles.cartBadgeText}>{cartCount > 9 ? '9+' : cartCount}</Text>
            </View>
          )}
        </TouchableOpacity>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.cream,
    paddingTop: 10,
    paddingLeft: 12,
    paddingRight: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: Colors.border,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: -3 },
    shadowOpacity: 0.05,
    shadowRadius: 8,
    elevation: 8,
  },
  tabs: { flex: 1, flexDirection: 'row', alignItems: 'center' },
  tab: { width: 72, alignItems: 'center', justifyContent: 'center', gap: 3, paddingVertical: 2 },
  tabLabel: { fontFamily: Font.semibold, fontSize: 11, color: '#7D8884', letterSpacing: 0.2 },
  tabLabelActive: { color: Colors.greenDeep },
  orderBtn: {
    height: 52,
    minWidth: 128,
    paddingHorizontal: 20,
    borderRadius: 16,
    backgroundColor: Colors.green,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    shadowColor: Colors.green,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.28,
    shadowRadius: 10,
    elevation: 6,
  },
  orderBtnText: { fontFamily: Font.bold, fontSize: 16, color: '#FFFFFF', letterSpacing: 0.2 },
  cartBadge: {
    position: 'absolute',
    top: -7,
    right: -7,
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: Colors.gold,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 5,
    borderWidth: 2,
    borderColor: Colors.cream,
  },
  cartBadgeText: { fontFamily: Font.bold, fontSize: 11, color: Colors.greenDeep },
  // Presence dot for active orders on the Orders icon
  orderDot: {
    position: 'absolute',
    top: -2,
    right: -4,
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: Colors.green,
    borderWidth: 1.5,
    borderColor: Colors.cream,
  },
});
