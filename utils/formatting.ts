// utils/formatting.ts — Shared display formatters
import { tr, getLang } from '@/i18n';

/**
 * Convert ALL-CAPS or inconsistent strings to Title Case.
 * "PICCOLO" → "Piccolo", "double espresso" → "Double Espresso".
 * Handles multiple whitespace characters and trims.
 */
export function titleCase(str: string | null | undefined): string {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .map((word) => (word.length > 0 ? word.charAt(0).toUpperCase() + word.slice(1) : ''))
    .join(' ');
}

/** Day names (Sunday first) in the current language. */
export function dayNames(short = false): string[] {
  if (getLang() === 'id') {
    return short ? ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'] : ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
  }
  return short ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] : ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
}

/** Full month names in the current language. */
export function monthsLong(): string[] {
  return getLang() === 'id'
    ? ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember']
    : ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
}

/** Short month names in the current language. */
export function monthsShort(): string[] {
  return getLang() === 'id'
    ? ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des']
    : ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
}

/**
 * Human-readable relative time in the current language.
 * Used for "last updated" indicators.
 * Input: ms timestamp (e.g., from Date.now()).
 */
export function relativeTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  const now = Date.now();
  const diffMs = Math.max(0, now - ms);
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 5) return tr('time.justNow');
  if (seconds < 60) return tr('time.secondsAgo', { n: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return tr('time.minutesAgo', { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return tr('time.hoursAgo', { n: hours });
  const days = Math.floor(hours / 24);
  return tr('time.daysAgo', { n: days });
}

/**
 * Format an ISO timestamp as "9 Apr, 16:11" (Indonesian short format).
 * Safe against invalid/empty strings.
 */
export function formatOrderTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const MONTHS = monthsShort();
  const day = d.getDate();
  const month = MONTHS[d.getMonth()];
  const hours = String(d.getHours()).padStart(2, '0');
  const mins = String(d.getMinutes()).padStart(2, '0');
  return `${day} ${month}, ${hours}:${mins}`;
}

/**
 * Format an ISO timestamp as just the short date "9 Apr" (for history list rows).
 */
export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const MONTHS = monthsShort();
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/**
 * Human-readable payment method label.
 * Production ESB uses IDs like "danaesb", "ovoesb", "cashier" — normalize for display.
 */
export function paymentMethodLabel(id: string | null | undefined): string {
  if (!id) return tr('pay.generic');
  const normalized = String(id).toLowerCase();
  if (normalized.includes('dana')) return 'DANA';
  if (normalized.includes('ovo')) return 'OVO';
  if (normalized.includes('gopay')) return 'GoPay';
  if (normalized.includes('shopeepay') || normalized.includes('shopee')) return 'ShopeePay';
  if (normalized.includes('qris')) return 'QRIS';
  if (normalized.includes('cashier') || normalized.includes('kasir')) return tr('pay.cashier');
  return titleCase(id);
}

/**
 * Human-readable order mode label.
 * Handles variants: "takeAway", "take_away", "take away", "pickup", etc.
 */
export function orderModeLabel(mode: string | null | undefined): string {
  if (!mode) return '';
  const normalized = String(mode).toLowerCase().replace(/[_\s]/g, '');
  if (normalized === 'takeaway' || normalized === 'pickup') return 'Take Away';
  if (normalized === 'dinein') return 'Dine In';
  if (normalized === 'delivery') return 'Delivery';
  return titleCase(mode);
}
