// app/(tabs)/explore.tsx — Explore / Discovery Tab
import { useState, useMemo, useCallback } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, TextInput,
  StyleSheet, Image, ImageBackground, Dimensions, RefreshControl, Linking,
} from 'react-native';
import { useRouter } from 'expo-router';
import { CONFIG } from '@/constants/config';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import * as Haptics from 'expo-haptics';
import { Colors, Font, Spacing, Radius, Shadow, fmtPrice } from '@/constants/theme';
import { useBranch } from '@/context/BranchContext';
import { useCart } from '@/context/CartContext';
import { STORES } from '@/constants/stores';
import { PressableCard } from '@/components/PressableCard';
import { SectionHeader } from '@/components/SectionHeader';
import { useLang, type StringKey } from '@/i18n';
import { SkeletonLoader } from '@/components/SkeletonLoader';
import { titleCase } from '@/utils/formatting';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

const { width: SCREEN_W } = Dimensions.get('window');
const CARD_W = (SCREEN_W - 60) / 2;

// No 'Terbaru' — ESB has no 'new item' flag, so it labelled arbitrary items 'Baru'.
const FILTERS = (CONFIG.RESERVATIONS_ENABLED ? ['Semua', 'Menu', 'Reservasi'] : ['Semua', 'Menu']) as readonly string[];
const FILTER_LABEL: Record<string, StringKey> = { Semua: 'explore.all', Menu: 'explore.menu', Reservasi: 'explore.reservation' };

export default function ExploreScreen() {
  const { t } = useLang();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { quickAdd } = useCart();
  const { loading, error, allItems, tabGroups, menu, reload } = useBranch();
  const [search, setSearch] = useState('');
  const [activeFilter, setActiveFilter] = useState<string>('Semua');
  const [refreshing, setRefreshing] = useState(false);

  // --- Pull to refresh ---
  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await reload();
    setRefreshing(false);
  }, [reload]);

  // --- Search ---
  const searchResults = useMemo(() => {
    if (!search.trim()) return null;
    const q = search.toLowerCase();
    return allItems.filter(
      i => i.name.toLowerCase().includes(q) || i.desc.toLowerCase().includes(q),
    );
  }, [search, allItems]);

  // --- Menu highlights (rec items, fallback to items with images) ---
  const highlightItems = useMemo(() => {
    const recs = allItems.filter(i => i.rec);
    if (recs.length > 0) return recs.slice(0, 6);
    return allItems.filter(i => i.imageUrl).slice(0, 6);
  }, [allItems]);

  // --- Filter: Terbaru (last 12 reversed) ---
  // --- Filter: Menu (all items with images) ---
  const menuGridItems = useMemo(
    () => allItems.filter(i => i.imageUrl),
    [allItems],
  );

  // --- Filter handling ---
  const handleFilterPress = (filter: string) => {
    if (filter === 'Reservasi') {
      router.push('/reservation' as any);
      return;
    }
    setActiveFilter(filter);
  };

  // ==================== Render helpers ====================

  const renderItemCard = (item: typeof allItems[0], badge?: string) => (
    <PressableCard
      key={item.id}
      style={item.soldOut ? { ...styles.gridCard, opacity: 0.5 } : styles.gridCard}
      onPress={() => router.push(`/item/${item.id}`)}
    >
      <View style={styles.gridImageWrap}>
        {item.imageUrl ? (
          <Image source={{ uri: item.imageUrl }} style={styles.gridImage} />
        ) : (
          <View style={styles.gridImagePlaceholder}>
            <Ionicons name="cafe-outline" size={28} color={Colors.green} />
          </View>
        )}
        {badge && (
          <View style={styles.badge}>
            <Text style={styles.badgeText}>{badge}</Text>
          </View>
        )}
      </View>
      <View style={styles.gridInfo}>
        <Text style={styles.gridName} numberOfLines={2}>{titleCase(item.name)}</Text>
        <View style={styles.gridBottom}>
          <Text style={styles.gridPrice}>{fmtPrice(item.price)}</Text>
          {item.soldOut ? (
            <View style={styles.habisBadge}>
              <Text style={styles.habisText}>{t('item.soldOut')}</Text>
            </View>
          ) : (
            <TouchableOpacity
              style={styles.miniAdd}
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                quickAdd(item);
              }}
              activeOpacity={0.85}
            >
              <Ionicons name="add" size={16} color="#fff" />
            </TouchableOpacity>
          )}
        </View>
      </View>
    </PressableCard>
  );

  const renderLocations = () => {
    const withImages = allItems.filter(i => i.imageUrl);
    return (
      <View>
        {STORES.map((store, storeIndex) => {
          // Deterministic per-branch photo via modulo stride.
          const stride = Math.max(1, Math.floor(withImages.length / STORES.length) || 1);
          const thumbUrl = withImages[storeIndex * stride]?.imageUrl;
          return (
            <PressableCard key={store.id} style={styles.storeCard} onPress={() => Linking.openURL(`https://maps.google.com/?q=${store.lat},${store.lng}`)}>
              <View style={styles.storeThumbWrap}>
                {thumbUrl ? (
                  <Image source={{ uri: thumbUrl }} style={styles.storeThumbnail} />
                ) : (
                  <View style={styles.storeIconFallback}>
                    <Ionicons name="cafe" size={22} color={Colors.green} />
                  </View>
                )}
              </View>
              <View style={styles.storeInfo}>
                <Text style={styles.storeName}>{store.name}</Text>
                <Text style={styles.storeAddr} numberOfLines={1}>{store.addr}</Text>
                <Text style={styles.storeHours}>{store.hours} WIB</Text>
              </View>
              <View style={styles.storeNav}>
                <Ionicons name="navigate-outline" size={16} color="#fff" />
              </View>
            </PressableCard>
          );
        })}
      </View>
    );
  };

  const renderCategoryPills = () => (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.categoryScroll}
    >
      {tabGroups.map(tg => (
        <TouchableOpacity
          key={tg.key}
          style={styles.categoryPill}
          onPress={() => router.push('/menu' as any)}
          activeOpacity={0.85}
        >
          {(() => {
            // Real photo from the group's first category instead of a generic emoji
            const thumb = tg.categories.map(k => menu[k]?.firstImageUrl).find(Boolean);
            return thumb
              ? <Image source={{ uri: thumb }} style={styles.categoryThumb} />
              : <Ionicons name="restaurant-outline" size={16} color={Colors.green} />;
          })()}
          <Text style={styles.categoryLabel}>{titleCase(tg.label)}</Text>
        </TouchableOpacity>
      ))}
    </ScrollView>
  );

  // ==================== Main render ====================

  // --- Loading state ---
  if (loading && allItems.length === 0) {
    return (
      <View style={styles.container}>
        <View style={[styles.header, { paddingTop: insets.top + 8 }]}>
          <Text style={styles.title}>{t('explore.title')}</Text>
        </View>
        <SkeletonLoader variant="card" count={4} style={{ paddingHorizontal: Spacing.xxl }} />
      </View>
    );
  }

  // --- Error state ---
  if (error && allItems.length === 0) {
    return (
      <View style={styles.container}>
        <View style={[styles.header, { paddingTop: insets.top + 8 }]}>
          <Text style={styles.title}>{t('explore.title')}</Text>
        </View>
        <View style={styles.errorCard}>
          <Ionicons name="cloud-offline-outline" size={40} color={Colors.textSoft} />
          <Text style={styles.errorText}>{t('common.loadError')}</Text>
          <Text style={styles.errorSub}>{error}</Text>
          <TouchableOpacity style={styles.retryBtn} onPress={reload} activeOpacity={0.7}>
            <Text style={styles.retryText}>{t('common.retry')}</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={[styles.header, { paddingTop: insets.top + 8 }]}>
        <Text style={styles.title}>{t('explore.title')}</Text>
        <View style={styles.searchBox}>
          <Ionicons name="search" size={18} color={Colors.textSoft} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder={t('explore.search')}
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

      {/* Filter Chips */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.filterScroll}
        contentContainerStyle={styles.filterRow}
      >
        {FILTERS.map(f => (
          <TouchableOpacity
            key={f}
            style={[styles.filterChip, activeFilter === f && styles.filterChipActive]}
            onPress={() => handleFilterPress(f)}
            activeOpacity={0.7}
          >
            <Text style={[styles.filterText, activeFilter === f && styles.filterTextActive]}>
              {t(FILTER_LABEL[f] ?? 'explore.all')}
            </Text>
          </TouchableOpacity>
        ))}
      </ScrollView>

      {/* Scrollable content */}
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: 100 }}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={Colors.green}
            colors={[Colors.green]}
          />
        }
      >
        {/* ===== Search results mode ===== */}
        {searchResults ? (
          <View style={styles.section}>
            <Text style={styles.resultCount}>
              {t('menu.results', { n: searchResults.length, q: search })}
            </Text>
            {searchResults.slice(0, 20).map(item => (
              <PressableCard
                key={item.id}
                style={styles.searchCard}
                onPress={() => router.push(`/item/${item.id}`)}
              >
                <View style={styles.searchImageWrap}>
                  {item.imageUrl ? (
                    <Image source={{ uri: item.imageUrl }} style={styles.searchImage} />
                  ) : (
                    <View style={styles.searchImagePlaceholder}>
                      <Ionicons name="cafe-outline" size={18} color={Colors.green} />
                    </View>
                  )}
                </View>
                <View style={styles.searchInfo}>
                  <Text style={styles.searchName} numberOfLines={1}>{titleCase(item.name)}</Text>
                  <Text style={styles.searchDesc} numberOfLines={1}>{item.desc}</Text>
                </View>
                <Text style={styles.searchPrice}>{fmtPrice(item.price)}</Text>
              </PressableCard>
            ))}
          </View>
        ) : (
          <>
            {/* ===== Filter: Semua ===== */}
            {activeFilter === 'Semua' && (
              <>
                {/* Menu Highlights — 2-column grid */}
                <View style={styles.section}>
                  <SectionHeader
                    title={t('explore.highlights')}
                    onSeeAll={() => router.push('/menu' as any)}
                  />
                  {loading ? (
                    <SkeletonLoader variant="card" count={4} style={{ paddingHorizontal: 0 }} />
                  ) : (
                    <View style={styles.grid}>
                      {highlightItems.map(item => renderItemCard(item))}
                    </View>
                  )}
                </View>

                {/* Lokasi Kami */}
                <View style={styles.section}>
                  <SectionHeader title={t('common.ourLocations')} />
                  {renderLocations()}
                </View>

                {/* Kategori — hide "Lihat semua" if there's only one tab group (the link implies more) */}
                <View style={styles.section}>
                  <SectionHeader
                    title={t('explore.categories')}
                    onSeeAll={tabGroups.length > 1 ? () => router.push('/menu' as any) : undefined}
                  />
                  {renderCategoryPills()}
                </View>
              </>
            )}

            {/* ===== Filter: Menu — full grid of all items with images ===== */}
            {activeFilter === 'Menu' && (
              <View style={styles.section}>
                <SectionHeader
                  title={t('explore.allMenu')}
                  onSeeAll={() => router.push('/menu' as any)}
                />
                <View style={styles.grid}>
                  {menuGridItems.map(item => renderItemCard(item))}
                </View>
              </View>
            )}

          </>
        )}
      </ScrollView>
    </View>
  );
}

// ==================== Styles ====================

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.cream,
  },

  // Header
  header: {
    paddingHorizontal: Spacing.xxl,
  },
  title: {
    fontFamily: Font.displayBold,
    fontSize: 22,
    color: Colors.text,
    marginBottom: 12,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: Colors.white,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 11,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#E6E1D6',
  },
  searchInput: {
    flex: 1,
    fontFamily: Font.regular,
    fontSize: 14,
    color: Colors.text,
  },

  // Filter chips
  filterScroll: {
    flexGrow: 0,
    flexShrink: 0,
    height: 40, // explicit — without it the row was squeezed and chips rendered clipped top/bottom
    marginBottom: 20, // margin on the ScrollView itself — on contentContainerStyle it didn't separate the chips from the heading
  },
  filterRow: {
    gap: 8,
    paddingHorizontal: Spacing.xxl,
    alignItems: 'center',
  },
  filterChip: {
    height: 36,
    paddingHorizontal: 16,
    borderRadius: 18,
    backgroundColor: Colors.white,
    borderWidth: 1,
    borderColor: '#DDD6C8',
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterChipActive: {
    backgroundColor: Colors.green,
    borderColor: Colors.green,
  },
  filterText: {
    fontFamily: Font.semibold,
    fontSize: 13,
    color: Colors.text,
  },
  filterTextActive: {
    color: '#fff',
  },

  // Sections
  section: {
    paddingHorizontal: Spacing.xxl,
    marginBottom: 28,
  },
  resultCount: {
    fontFamily: Font.regular,
    fontSize: 12,
    color: Colors.textSoft,
    marginBottom: 12,
  },

  // Search results
  searchCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: Colors.white,
    borderRadius: Radius.md,
    padding: 10,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: '#EFEAE0',
    ...Shadow.sm,
  },
  searchImageWrap: {
    width: 52,
    height: 52,
    borderRadius: 10,
    overflow: 'hidden',
    backgroundColor: Colors.parchment,
  },
  searchImage: {
    width: '100%',
    height: '100%',
    resizeMode: 'cover',
  },
  searchImagePlaceholder: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchInfo: { flex: 1 },
  searchName: {
    fontFamily: Font.semibold,
    fontSize: 14,
    color: Colors.text,
    letterSpacing: -0.1,
  },
  searchDesc: {
    fontFamily: Font.regular,
    fontSize: 11,
    color: Colors.textSoft,
    marginTop: 2,
  },
  searchPrice: {
    fontFamily: Font.bold,
    fontSize: 14,
    color: Colors.greenForest,
    letterSpacing: -0.2,
  },

  // 2-column grid
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
  },
  gridCard: {
    width: CARD_W,
    borderRadius: Radius.md,
    overflow: 'hidden',
    backgroundColor: Colors.white,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#EFEAE0',
    ...Shadow.card,
  },
  // aspect-ratio-driven image container with cream fallback
  gridImageWrap: {
    width: '100%',
    aspectRatio: 4 / 3,
    backgroundColor: Colors.parchment,
    overflow: 'hidden',
    position: 'relative',
  },
  gridImage: {
    width: '100%',
    height: '100%',
    resizeMode: 'cover',
  },
  gridImagePlaceholder: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  gridInfo: {
    padding: 11,
  },
  gridName: {
    fontFamily: Font.semibold,
    fontSize: 13,
    color: Colors.text,
    lineHeight: 17,
    marginBottom: 6,
    letterSpacing: -0.1,
  },
  gridBottom: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  gridPrice: {
    fontFamily: Font.bold,
    fontSize: 14,
    color: Colors.greenForest,
    letterSpacing: -0.2,
  },
  habisBadge: { backgroundColor: Colors.hibiscusLight, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 },
  habisText: { fontFamily: Font.bold, fontSize: 10, color: Colors.hibiscus },
  miniAdd: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: Colors.green,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: Colors.green,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 4,
    elevation: 2,
  },

  // Badge
  badge: {
    position: 'absolute',
    top: 8,
    left: 8,
    backgroundColor: Colors.green,
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  badgeText: {
    fontFamily: Font.bold,
    fontSize: 10,
    color: '#fff',
  },

  // Promo cards
  promoScroll: {
    gap: 12,
    paddingRight: 4,
  },
  promoCard: {
    width: 280,
    height: 160,
    borderRadius: 16,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.15,
    shadowRadius: 20,
    elevation: 6,
  },
  promoBackground: {
    width: '100%',
    height: '100%',
  },
  promoGradient: {
    flex: 1,
    justifyContent: 'flex-end',
    padding: 16,
    borderRadius: 16,
  },
  promoTitle: {
    fontFamily: Font.bold,
    fontSize: 18,
    color: '#fff',
    marginBottom: 4,
  },
  promoDesc: {
    fontFamily: Font.regular,
    fontSize: 13,
    color: 'rgba(255,255,255,0.85)',
  },

  // Store / location cards
  storeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: Colors.white,
    borderRadius: Radius.md,
    padding: 14,
    marginBottom: 8,
    borderLeftWidth: 3,
    borderLeftColor: Colors.goldAccent,
    borderWidth: 1,
    borderColor: '#EFEAE0',
    ...Shadow.sm,
  },
  storeThumbWrap: {
    width: 56,
    height: 56,
    borderRadius: 12,
    overflow: 'hidden',
    backgroundColor: Colors.parchment,
  },
  storeThumbnail: {
    width: '100%',
    height: '100%',
    resizeMode: 'cover',
  },
  storeIconFallback: {
    width: '100%',
    height: '100%',
    backgroundColor: Colors.greenMint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  storeInfo: {
    flex: 1,
  },
  storeName: {
    fontFamily: Font.bold,
    fontSize: 13,
    color: Colors.text,
  },
  storeAddr: {
    fontFamily: Font.regular,
    fontSize: 11,
    color: Colors.textSoft,
    marginTop: 2,
  },
  storeHours: {
    fontFamily: Font.regular,
    fontSize: 11,
    color: Colors.green,
    marginTop: 2,
  },
  storeNav: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: Colors.green,
    alignItems: 'center',
    justifyContent: 'center',
  },

  // Category pills
  categoryScroll: {
    gap: 10,
    paddingRight: 4,
  },
  categoryPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: Colors.white,
    borderRadius: 20,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: '#E6E1D6',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 4,
    elevation: 1,
  },
  categoryIcon: {
    fontSize: 16,
  },
  categoryThumb: {
    width: 22,
    height: 22,
    borderRadius: 11,
  },
  categoryLabel: {
    fontFamily: Font.semibold,
    fontSize: 13,
    color: Colors.text,
  },

  // Error state
  errorCard: {
    margin: Spacing.xxl,
    padding: 32,
    backgroundColor: Colors.white,
    borderRadius: 16,
    alignItems: 'center',
    gap: 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 3,
  },
  errorText: {
    fontFamily: Font.bold,
    fontSize: 16,
    color: Colors.text,
  },
  errorSub: {
    fontFamily: Font.regular,
    fontSize: 13,
    color: Colors.textSoft,
    textAlign: 'center',
  },
  retryBtn: {
    marginTop: 8,
    backgroundColor: Colors.green,
    borderRadius: 12,
    paddingHorizontal: 24,
    paddingVertical: 12,
  },
  retryText: {
    fontFamily: Font.bold,
    fontSize: 14,
    color: '#fff',
  },
});
