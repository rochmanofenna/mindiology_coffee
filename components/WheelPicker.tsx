// components/WheelPicker.tsx — iOS-style scroll wheel in plain JS (no native picker,
// so it ships through EAS Update). Snaps to rows; the middle row is the value.
import { useEffect, useRef } from 'react';
import { View, Text, StyleSheet, Animated, Platform, type NativeSyntheticEvent, type NativeScrollEvent } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Colors, Font } from '@/constants/theme';

const ROW = 44;
const VISIBLE = 5; // odd, so one row sits in the middle
const PAD = ROW * Math.floor(VISIBLE / 2);
export const WHEEL_ROW = ROW;
export const WHEEL_HEIGHT = ROW * VISIBLE;

export function WheelPicker<T extends string | number>({
  items, value, onChange, width, label, showBand = true,
}: {
  items: { label: string; value: T }[];
  value: T;
  onChange: (v: T) => void;
  width?: number;
  label?: string;
  /** Off when several wheels share one band drawn by the parent. */
  showBand?: boolean;
}) {
  const ref = useRef<any>(null);
  const scrollY = useRef(new Animated.Value(0)).current;
  const index = Math.max(0, items.findIndex(i => i.value === value));
  const current = useRef(index);

  // Follow value changes made from outside (e.g. day clamped when the month changes)
  useEffect(() => {
    if (current.current !== index) {
      current.current = index;
      ref.current?.scrollTo({ y: index * ROW, animated: true });
    }
  }, [index]);

  const settle = (y: number) => {
    const i = Math.min(items.length - 1, Math.max(0, Math.round(y / ROW)));
    if (i !== current.current) {
      current.current = i;
      onChange(items[i].value);
    }
  };

  const onScroll = Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], {
    useNativeDriver: true,
    listener: (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const i = Math.min(items.length - 1, Math.max(0, Math.round(e.nativeEvent.contentOffset.y / ROW)));
      if (i !== current.current) {
        current.current = i;
        if (Platform.OS !== 'web') Haptics.selectionAsync().catch(() => {});
        onChange(items[i].value);
      }
    },
  });

  return (
    <View style={[styles.wrap, width ? { width } : { flex: 1 }]} accessibilityRole="adjustable" accessibilityLabel={label}
      accessibilityValue={{ text: items[index]?.label }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={(e) => {
        const next = e.nativeEvent.actionName === 'increment' ? index + 1 : index - 1;
        if (next >= 0 && next < items.length) onChange(items[next].value);
      }}
    >
      {/* Selection band behind the middle row */}
      {showBand && <View pointerEvents="none" style={styles.band} />}
      <Animated.ScrollView
        ref={ref}
        showsVerticalScrollIndicator={false}
        snapToInterval={ROW}
        decelerationRate="fast"
        contentOffset={{ x: 0, y: index * ROW }}
        onLayout={() => ref.current?.scrollTo({ y: current.current * ROW, animated: false })}
        contentContainerStyle={{ paddingVertical: PAD }}
        scrollEventThrottle={16}
        onScroll={onScroll}
        onMomentumScrollEnd={(e) => settle(e.nativeEvent.contentOffset.y)}
        onScrollEndDrag={(e) => settle(e.nativeEvent.contentOffset.y)}
      >
        {items.map((it, i) => {
          const center = i * ROW;
          const opacity = scrollY.interpolate({
            inputRange: [center - ROW * 2, center - ROW, center, center + ROW, center + ROW * 2],
            outputRange: [0.25, 0.5, 1, 0.5, 0.25],
            extrapolate: 'clamp',
          });
          const scale = scrollY.interpolate({
            inputRange: [center - ROW * 2, center, center + ROW * 2],
            outputRange: [0.86, 1, 0.86],
            extrapolate: 'clamp',
          });
          return (
            <Animated.View key={String(it.value)} style={[styles.row, { opacity, transform: [{ scale }] }]}>
              <Text style={styles.text}>{it.label}</Text>
            </Animated.View>
          );
        })}
      </Animated.ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { height: ROW * VISIBLE, overflow: 'hidden' },
  band: {
    position: 'absolute', left: 0, right: 0, top: PAD, height: ROW,
    borderRadius: 12, backgroundColor: Colors.greenMint,
  },
  row: { height: ROW, alignItems: 'center', justifyContent: 'center' },
  text: { fontFamily: Font.semibold, fontSize: 20, color: Colors.text },
});
