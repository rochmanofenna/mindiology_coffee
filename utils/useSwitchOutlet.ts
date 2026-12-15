// utils/useSwitchOutlet.ts — change the ordering outlet. Menus differ per outlet,
// so switching empties the cart: ask first when there's something in it.
import { Alert, Platform } from 'react-native';
import { useCart } from '@/context/CartContext';
import { useBranch } from '@/context/BranchContext';
import { useLang } from '@/i18n';

export function useSwitchOutlet() {
  const { cartCount } = useCart();
  const { setBranchCode, currentBranchCode } = useBranch();
  const { t } = useLang();

  return (branchCode: string, then?: () => void) => {
    const go = () => { if (branchCode !== currentBranchCode) setBranchCode(branchCode); then?.(); };
    if (!cartCount || branchCode === currentBranchCode) return go();
    if (Platform.OS === 'web') {
      if (window.confirm(`${t('home.switchOutletTitle')}\n\n${t('home.switchOutletBody')}`)) go();
      return;
    }
    Alert.alert(t('home.switchOutletTitle'), t('home.switchOutletBody'), [
      { text: t('common.cancel'), style: 'cancel' },
      { text: t('home.switchOutletConfirm'), style: 'destructive', onPress: go },
    ]);
  };
}
