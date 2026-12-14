// app/menu.tsx — Menu Screen (standalone stack screen, accessed via center button)
import { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { View, Text, ScrollView, TouchableOpacity, TextInput, FlatList, StyleSheet, type NativeSyntheticEvent, type NativeScrollEvent } from 'react-native';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Colors, Font, Spacing, fmtPrice } from '@/constants/theme';
import { useBranch } from '@/context/BranchContext';
import { useCart } from '@/context/CartContext';
import { MenuItemRow } from '@/components/MenuItemRow';
import { SkeletonLoader } from '@/components/SkeletonLoader';
import { titleCase } from '@/utils/formatting';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLang } from '@/i18n';

export default function MenuScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { quickAdd, cartCount, subtotal } = useCart();
  const { t } = useLang();
  const { loading, error, reload, tabGroups, menu, allItems } = useBranch();
  // Optional ?cat=<categoryKey> (from Home's category chips) jumps to that section.
  const { cat } = useLocalSearchParams<{ cat?: string }>();
  const [search, setSearch] = useState('');

  // One long list: every ESB category is a section, in menu order (parent groups flattened away).
  const sections = useMemo(() => {
    const seen = new Set<string>();
    const out: { key: string; title: string; group: string; groupSize: number; items: typeof allItems }[] = [];
    for (const g of tabGroups) {
      for (const k of g.categories) {
        const c = menu[k];
        if (!c?.items?.length || seen.has(k)) continue;
        seen.add(k);
        out.push({ key: k, title: titleCase(c.label), group: titleCase(g.label), groupSize: g.categories.length, items: c.items });
      }
    }
    // The POS can have several categories with the same name (e.g. three "Additional").
    // Tell them apart by their parent group so the chips aren't ambiguous.
    const count: Record<string, number> = {};
    for (const s of out) count[s.title] = (count[s.title] ?? 0) + 1;
    return out.map(({ group, groupSize, ...s }) => ({
      ...s,
      title: count[s.title] > 1 && group.toLowerCase() !== s.title.toLowerCase()
        ? (groupSize === 1 ? group : `${s.title} · ${group}`)
        : s.title,
    }));
  }, [tabGroups, menu]);

  // Section positions (y within the list) and chip positions (x within the chip row)
  const listRef = useRef<ScrollView>(null);
  const chipRowRef = useRef<ScrollView>(null);
  const sectionY = useRef<Record<string, number>>({});
  const chipX = useRef<Record<string, { x: number; w: number }>>({});
  const jumpingTo = useRef<string | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const shownActive = activeKey ?? sections[0]?.key ?? null;

  // Keep the active chip in view in the horizontal chip row
  useEffect(() => {
    const c = shownActive ? chipX.current[shownActive] : undefined;
    if (c) chipRowRef.current?.scrollTo({ x: Math.max(0, c.x - 24), animated: true });
  }, [shownActive]);

  const jumpTo = useCallback((key: string, animated = true) => {
    const y = sectionY.current[key];
    if (y == null) return;
    jumpingTo.current = key;
    setActiveKey(key);
    listRef.current?.scrollTo({ y: Math.max(0, y - 4), animated });
    setTimeout(() => { jumpingTo.current = null; }, animated ? 600 : 50);
  }, []);

  // Deep link from Home (?cat=...): jump once the section has been laid out
  const didInitialJump = useRef(false);
  const onSectionLayout = (key: string, y: number) => {
    sectionY.current[key] = y;
    if (!didInitialJump.current && cat && key === cat) {
      didInitialJump.current = true;
      setTimeout(() => jumpTo(key, false), 0);
    }
  };

  // Scroll spy: the active section is the last one whose top has passed the top of the list
  const onListScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (jumpingTo.current) return;
    const y = e.nativeEvent.contentOffset.y + 24;
    let current = sections[0]?.key ?? null;
    for (const sec of sections) {
      const top = sectionY.current[sec.key];
      if (top != null && top <= y) current = sec.key;
    }
    // At the very bottom, the last (possibly short) section is the active one
    const { contentOffset, layoutMeasurement, contentSize } = e.nativeEvent;
    if (contentOffset.y + layoutMeasurement.height >= contentSize.height - 8) {
      current = sections[sections.length - 1]?.key ?? current;
    }
    if (current !== activeKey) setActiveKey(current);
  };

  const searchResults = useMemo(() => {
    if (!search.trim()) return null;
    const q = search.toLowerCase();
    return allItems.filter(i => i.name.toLowerCase().includes(q) || i.desc.toLowerCase().includes(q));
  }, [search, allItems]);

  return (
    <View style={styles.container}>
      {/* Header with back button */}
      <View style={[styles.header, { paddingTop: insets.top + 8 }]}>
        <View style={styles.headerRow}>
          <TouchableOpacity style={styles.backBtn} onPress={() => router.back()}>
            <Ionicons name="close" size={22} color={Colors.text} />
          </TouchableOpacity>
          <Text style={styles.title}>{t('menu.title')}</Text>
          <View style={{ width: 36 }} />
        </View>
        <View style={styles.searchBox}>
          <Ionicons name="search" size={18} color={Colors.textSoft} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder={t('menu.search')}
            placeholderTextColor={Colors.textSoft}
            style={styles.searchInput}
          />
          {search.length > 0 && (
            <TouchableOpacity onPress={() => setSearch('')}>
              <Ionicons name="close-circle" size={18} color={Colors.textSoft} />
            </TouchableOpacity>
          )}
        </View>
      </View>

      {loading ? (
        <SkeletonLoader count={5} height={90} style={{ paddingHorizontal: Spacing.xxl }} />
      ) : error ? (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 40 }}>
          <View style={styles.errorCard}>
            <Ionicons name="alert-circle" size={40} color={Colors.hibiscus} />
            <Text style={styles.errorText}>{t('common.loadError')}</Text>
            <TouchableOpacity style={styles.retryBtn} onPress={() => reload()}>
              <Text style={styles.retryBtnText}>{t('common.retry')}</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : searchResults ? (
        <FlatList
          data={searchResults}
          keyExtractor={item => item.id}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          renderItem={({ item }) => (
            <MenuItemRow
              item={item}
              onTap={() => router.push(`/item/${item.id}`)}
              onAdd={() => quickAdd(item)}
              fmtPrice={fmtPrice}
            />
          )}
          ListHeaderComponent={
            <Text style={styles.searchCount}>{t('menu.results', { n: searchResults.length, q: search })}</Text>
          }
          contentContainerStyle={[styles.listContent, cartCount > 0 && { paddingBottom: 160 }]}
          showsVerticalScrollIndicator={false}
        />
      ) : (
        <>
          {/* Category chips — fixed under the search bar; tap to jump, highlight follows the scroll */}
          <View>
            <ScrollView
              ref={chipRowRef}
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.tabRow}
            >
              {sections.map(sec => {
                const active = shownActive === sec.key;
                return (
                  <TouchableOpacity
                    key={sec.key}
                    style={[styles.tabChip, active && styles.tabChipActive]}
                    onPress={() => jumpTo(sec.key)}
                    onLayout={e => { chipX.current[sec.key] = { x: e.nativeEvent.layout.x, w: e.nativeEvent.layout.width }; }}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                  >
                    <Text style={[styles.tabChipText, active && styles.tabChipTextActive]}>{sec.title}</Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>

          <ScrollView
            ref={listRef}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            onScroll={onListScroll}
            scrollEventThrottle={32}
            contentContainerStyle={{ paddingBottom: cartCount > 0 ? 160 : 40 }}
          >
            {sections.map((sec, i) => (
              <View
                key={sec.key}
                style={[styles.section, i > 0 && styles.sectionDivider]}
                onLayout={e => onSectionLayout(sec.key, e.nativeEvent.layout.y)}
              >
                <View style={styles.sectionHeader}>
                  <Text style={styles.sectionTitle}>{sec.title}</Text>
                  <Text style={styles.sectionCount}>{t('common.items', { n: sec.items.length })}</Text>
                </View>
                {sec.items.map(item => (
                  <MenuItemRow
                    key={item.id}
                    item={item}
                    onTap={() => router.push(`/item/${item.id}`)}
                    onAdd={() => quickAdd(item)}
                    fmtPrice={fmtPrice}
                  />
                ))}
              </View>
            ))}
          </ScrollView>
        </>
      )}

      {/* Floating Cart Bar */}
      {cartCount > 0 && (
        <TouchableOpacity style={styles.cartBar} activeOpacity={0.9} onPress={() => router.push('/cart' as any)}>
          <View style={styles.cartBarLeft}>
            <View style={styles.cartBadge}>
              <Text style={styles.cartBadgeText}>{cartCount}</Text>
            </View>
            <Text style={styles.cartBarLabel}>{t('menu.viewCart')}</Text>
          </View>
          <Text style={styles.cartBarPrice}>{fmtPrice(subtotal)}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.cream },
  header: { paddingHorizontal: Spacing.xxl },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  backBtn: { width: 36, height: 36, borderRadius: 12, backgroundColor: Colors.white, alignItems: 'center', justifyContent: 'center', shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.06, shadowRadius: 4, elevation: 2 },
  title: { fontFamily: Font.displayBold, fontSize: 22, color: Colors.text },
  searchBox: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: Colors.white, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 11, marginBottom: 14, borderWidth: 1, borderColor: '#E6E1D6' },
  searchInput: { flex: 1, fontFamily: Font.regular, fontSize: 14, color: Colors.text },
  searchCount: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft, marginBottom: 10, paddingHorizontal: Spacing.xxl },
  listContent: { paddingHorizontal: Spacing.xxl, paddingBottom: 40 },

  tabRow: { gap: 8, paddingHorizontal: Spacing.xxl, paddingBottom: 12 },
  tabChip: { height: 38, paddingHorizontal: 16, borderRadius: 19, backgroundColor: 'transparent', borderWidth: 1, borderColor: '#DDD6C8', alignItems: 'center', justifyContent: 'center' },
  tabChipActive: { backgroundColor: Colors.green, borderColor: Colors.green, shadowColor: Colors.green, shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.2, shadowRadius: 6, elevation: 3 },
  tabChipText: { fontFamily: Font.semibold, fontSize: 13, color: Colors.brown },
  tabChipTextActive: { color: '#fff' },

  section: { paddingHorizontal: Spacing.xxl, paddingTop: 8, paddingBottom: 8 },
  sectionDivider: { borderTopWidth: 1, borderTopColor: '#ECE7DC', marginTop: 8, paddingTop: 20 },
  sectionHeader: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 12 },
  sectionTitle: { fontFamily: Font.displayBold, fontSize: 20, color: Colors.text },
  sectionCount: { fontFamily: Font.regular, fontSize: 13, color: Colors.textSoft },

  errorCard: { backgroundColor: Colors.white, borderRadius: 20, paddingVertical: 32, paddingHorizontal: 28, alignItems: 'center' as const, gap: 14, shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.08, shadowRadius: 12, elevation: 3 },
  errorText: { fontFamily: Font.semibold, fontSize: 16, color: Colors.text, textAlign: 'center' as const },
  retryBtn: { marginTop: 4, backgroundColor: Colors.green, borderRadius: 14, paddingVertical: 12, paddingHorizontal: 28 },
  retryBtnText: { fontFamily: Font.bold, fontSize: 14, color: '#fff' },

  // Floating cart bar
  cartBar: { position: 'absolute', bottom: 30, left: Spacing.xxl, right: Spacing.xxl, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: Colors.green, borderRadius: 16, paddingVertical: 16, paddingHorizontal: 20, shadowColor: Colors.green, shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.3, shadowRadius: 16, elevation: 8 },
  cartBarLeft: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  cartBadge: { width: 24, height: 24, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.25)', alignItems: 'center', justifyContent: 'center' },
  cartBadgeText: { fontFamily: Font.bold, fontSize: 12, color: '#fff' },
  cartBarLabel: { fontFamily: Font.bold, fontSize: 15, color: '#fff' },
  cartBarPrice: { fontFamily: Font.extrabold, fontSize: 16, color: '#fff' },
});
