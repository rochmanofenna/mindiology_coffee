// components/StatusBarStrip.tsx — solid strip behind the clock and battery, so scrolling
// content doesn't show through them. Place it last inside the screen's root view.
import React from 'react';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Colors } from '@/constants/theme';

export function StatusBarStrip({ color = Colors.cream }: { color?: string }) {
  const { top } = useSafeAreaInsets();
  return (
    <View
      pointerEvents="none"
      style={{ position: 'absolute', top: 0, left: 0, right: 0, height: top, backgroundColor: color }}
    />
  );
}
