// constants/theme.ts
// Mindiology — "Lotus" design system (teal from the app icon, warm paper, one saffron accent)

export const Colors = {
  cream: '#F6F3EC',
  parchment: '#EFEAE0',
  gold: '#E0A23A',
  goldLight: '#F4DDB0',
  green: '#0C6B61',
  greenDeep: '#062E2A',
  greenLight: '#1A8A7D',
  greenMint: '#E3EFEC',
  hibiscus: '#B23A48',
  hibiscusLight: '#F7E1E4',
  brown: '#3E4B48',
  brownLight: '#6B7774',
  espresso: '#10211E',
  white: '#FFFFFF',
  text: '#10211E',
  textSoft: '#5C6966',
  border: '#E6E1D6',
  shadow: 'rgba(6,46,42,0.08)',
  shadowMd: 'rgba(6,46,42,0.14)',
  transparent: 'transparent',
  // Legacy aliases — kept so existing screens keep compiling; all map into the Lotus palette
  greenForest: '#062E2A',
  greenSage: '#0C6B61',
  greenPale: '#CFE7E2',
  badgeRed: '#D64545',
  muted: '#6B7774',
  goldAccent: '#E0A23A',
  textBody: '#3E4B48',
} as const;

// Font families — loaded in _layout.tsx via expo-google-fonts
export const Font = {
  regular: 'DMSans_400Regular',
  medium: 'DMSans_500Medium',
  semibold: 'DMSans_600SemiBold',
  bold: 'DMSans_700Bold',
  extrabold: 'DMSans_800ExtraBold',
  // Display serif for brand/headings
  display: 'Fraunces_600SemiBold',
  displayBold: 'Fraunces_600SemiBold',
  displayBlack: 'Fraunces_700Bold',
  displayMedium: 'Fraunces_500Medium',
} as const;

export const Spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
  xxxl: 32,
} as const;

export const Radius = {
  sm: 8,
  md: 14,
  lg: 18,
  xl: 22,
  full: 999,
} as const;

// Consistent shadow presets
export const Shadow = {
  sm: { shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 4, elevation: 1 },
  md: { shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.08, shadowRadius: 8, elevation: 3 },
  lg: { shadowColor: '#000', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.12, shadowRadius: 12, elevation: 4 },
  green: { shadowColor: Colors.green, shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.2, shadowRadius: 12, elevation: 4 },
  card: { shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.08, shadowRadius: 12, elevation: 3 },
  promo: { shadowColor: '#000', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.15, shadowRadius: 20, elevation: 6 },
  action: { shadowColor: '#000', shadowOffset: { width: 0, height: 3 }, shadowOpacity: 0.12, shadowRadius: 16, elevation: 4 },
} as const;

// Format price: 30 → "Rp 30.000". Rounded to whole rupiah: ESB can return
// fractional taxes (service charge 2512.5 showed as "Rp 2.512,5").
// Display only; amounts sent to ESB are never formatted.
export function fmtPrice(price: number): string {
  return `Rp ${Math.round(price * 1000).toLocaleString('id-ID')}`;
}

/** @deprecated Use fmtPrice instead — identical behavior */
export const fmtRupiah = fmtPrice;
