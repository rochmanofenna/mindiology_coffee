// context/CartContext.tsx
import React, { createContext, useContext, useState, useCallback, useEffect, useRef, type ReactNode } from 'react';
import { router } from 'expo-router';
import { requiresChoice, type AppMenuItem } from '@/services/api';
import { cacheGet, cacheSet, cacheClear, CART_KEY } from '@/utils/cache';
import { useBranch } from '@/context/BranchContext';

export interface SelectedExtra {
  id: number;
  name: string;
  price: number;
}

export interface SelectedPackage {
  groupId: number;
  id: number;
  name: string;
  price: number;
}

export interface CartItem extends AppMenuItem {
  qty: number;
  selectedExtras: SelectedExtra[];
  /** ESB package choices (Hot/Ice, spice level, bundle components). Older cached carts lack it. */
  selectedPackages?: SelectedPackage[];
  notes: string;
  /** Composite key for dedup: item id + sorted extra ids */
  cartKey: string;
}

interface CartContextType {
  cart: CartItem[];
  addToCart: (item: AppMenuItem, qty?: number, extras?: SelectedExtra[], notes?: string, packages?: SelectedPackage[]) => void;
  /** "+" buttons on lists: adds directly, or opens the item page when a choice is required. */
  quickAdd: (item: AppMenuItem) => void;
  updateQty: (index: number, newQty: number) => void;
  removeItem: (index: number) => void;
  clearCart: () => void;
  cartCount: number;
  subtotal: number;
  subtotalRupiah: number;
}

const CartContext = createContext<CartContextType | null>(null);

export function CartProvider({ children }: { children: ReactNode }) {
  const [cart, setCart] = useState<CartItem[]>([]);

  // Restore cart from AsyncStorage on mount
  useEffect(() => {
    cacheGet<CartItem[]>(CART_KEY).then(cached => {
      if (cached && cached.length > 0) setCart(cached);
    });
  }, []);

  // Save cart to AsyncStorage on every change (debounced)
  const saveTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (saveTimeout.current) clearTimeout(saveTimeout.current);
    saveTimeout.current = setTimeout(() => {
      if (cart.length > 0) {
        cacheSet(CART_KEY, cart);
      } else {
        cacheClear(CART_KEY);
      }
    }, 500);
    return () => { if (saveTimeout.current) clearTimeout(saveTimeout.current); };
  }, [cart]);

  const addToCart = useCallback((item: AppMenuItem, qty = 1, extras: SelectedExtra[] = [], notes = '', packages: SelectedPackage[] = []) => {
    const extraIds = extras.map(e => e.id).sort().join(',');
    const pkgIds = packages.map(p => `${p.groupId}-${p.id}`).sort().join(',');
    const cartKey = `${item.id}:${extraIds}:${pkgIds}:${notes.trim()}`;
    setCart(prev => {
      const idx = prev.findIndex(c => c.cartKey === cartKey);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], qty: next[idx].qty + qty };
        return next;
      }
      return [...prev, { ...item, qty, selectedExtras: extras, selectedPackages: packages, notes, cartKey }];
    });
  }, []);

  const quickAdd = useCallback((item: AppMenuItem) => {
    if (item.soldOut) return; // sold out: never add
    if (requiresChoice(item)) {
      router.push(`/item/${item.id}` as any);
    } else {
      addToCart(item);
    }
  }, [addToCart]);

  const updateQty = useCallback((index: number, newQty: number) => {
    if (newQty < 1) {
      setCart(prev => prev.filter((_, i) => i !== index));
    } else {
      setCart(prev => prev.map((it, i) => (i === index ? { ...it, qty: newQty } : it)));
    }
  }, []);

  const removeItem = useCallback((index: number) => {
    setCart(prev => prev.filter((_, i) => i !== index));
  }, []);

  const clearCart = useCallback(() => {
    setCart([]);
    cacheClear(CART_KEY);
  }, []);

  // Clear cart when user switches branches — menus differ per branch
  const { branchCode } = useBranch();
  const prevBranchRef = useRef(branchCode);
  useEffect(() => {
    if (prevBranchRef.current && branchCode && prevBranchRef.current !== branchCode) {
      clearCart();
    }
    prevBranchRef.current = branchCode;
  }, [branchCode, clearCart]);

  const subtotal = cart.reduce((sum, item) => {
    return sum + unitPrice(item) * item.qty;
  }, 0);
  const subtotalRupiah = cart.reduce((sum, item) => sum + (item.apiPrice ?? item.price * 1000) * item.qty, 0);
  const cartCount = cart.reduce((sum, item) => sum + item.qty, 0);

  return (
    <CartContext.Provider
      value={{ cart, addToCart, quickAdd, updateQty, removeItem, clearCart, cartCount, subtotal, subtotalRupiah }}
    >
      {children}
    </CartContext.Provider>
  );
}

/** A cart line missing a required package choice (e.g. saved before the picker existed). */
export function missingChoice(item: Pick<CartItem, 'packages' | 'selectedPackages'>) {
  return (item.packages ?? []).some(g =>
    g.min > 0 && (item.selectedPackages ?? []).filter(p => p.groupId === g.groupId).length < g.min);
}

/** Price of one unit including extras and package surcharges (thousands). */
export function unitPrice(item: Pick<CartItem, 'price' | 'selectedExtras' | 'selectedPackages'>) {
  return item.price
    + (item.selectedExtras ?? []).reduce((s, e) => s + e.price, 0)
    + (item.selectedPackages ?? []).reduce((s, p) => s + p.price, 0);
}

export function useCart() {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error('useCart must be used within CartProvider');
  return ctx;
}
