// components/OutletCard.tsx — outlet with its storefront photo.
// Full width on Explore; fixed width in Home's horizontal strip.
import { View, Text, Image, TouchableOpacity, StyleSheet, Linking } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Colors, Font } from '@/constants/theme';
import type { StoreInfo } from '@/constants/stores';
import { useLang } from '@/i18n';

export function OutletCard({
  store, width, photoHeight = 170, onOrder,
}: { store: StoreInfo; width?: number; photoHeight?: number; onOrder: () => void }) {
  const { t } = useLang();
  const directions = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    Linking.openURL(`https://maps.google.com/?q=${store.lat},${store.lng}`).catch(() => {});
  };
  return (
    <View style={[styles.card, width ? { width } : null]}>
      {store.photo ? (
        <Image source={store.photo} style={[styles.photo, { height: photoHeight }]} accessibilityLabel={store.name} />
      ) : (
        <View style={[styles.photo, styles.photoFallback, { height: photoHeight }]}>
          <Ionicons name="storefront-outline" size={28} color={Colors.textSoft} />
        </View>
      )}
      <View style={styles.info}>
        <View style={{ flex: 1 }}>
          <Text style={styles.name} numberOfLines={1}>{store.name}</Text>
          <Text style={styles.addr} numberOfLines={1}>{store.addr}</Text>
          <Text style={styles.hours}>{store.hours} WIB</Text>
        </View>
      </View>
      <View style={styles.actions}>
        <TouchableOpacity style={styles.dirBtn} onPress={directions} accessibilityRole="link">
          <Ionicons name="navigate-outline" size={16} color={Colors.green} />
          <Text style={styles.dirText}>{t('common.navigate')}</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.orderBtn}
          onPress={() => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {}); onOrder(); }}
          accessibilityRole="button"
        >
          <Text style={styles.orderText}>{t('outlet.order')}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#FFFFFF', borderRadius: 20, overflow: 'hidden',
    borderWidth: 1, borderColor: Colors.border,
  },
  photo: { width: '100%', resizeMode: 'cover', backgroundColor: Colors.parchment },
  photoFallback: { alignItems: 'center', justifyContent: 'center' },
  info: { flexDirection: 'row', paddingHorizontal: 14, paddingTop: 12 },
  name: { fontFamily: Font.bold, fontSize: 15, color: Colors.text },
  addr: { fontFamily: Font.regular, fontSize: 12, color: Colors.textSoft, marginTop: 2 },
  hours: { fontFamily: Font.medium, fontSize: 12, color: Colors.green, marginTop: 3 },
  actions: { flexDirection: 'row', gap: 8, padding: 12 },
  dirBtn: {
    flex: 1, height: 40, borderRadius: 12, borderWidth: 1, borderColor: Colors.border,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
  },
  dirText: { fontFamily: Font.semibold, fontSize: 13, color: Colors.green },
  orderBtn: {
    flex: 1, height: 40, borderRadius: 12, backgroundColor: Colors.green,
    alignItems: 'center', justifyContent: 'center',
  },
  orderText: { fontFamily: Font.semibold, fontSize: 14, color: '#FFFFFF' },
});
