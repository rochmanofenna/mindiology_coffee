// utils/featured.ts — which menu items Home shows under "Picked for you".
import type { AppCategory, AppMenuItem } from '@/services/api';

const PROMO = /promo|combo|package|paket/i;   // their pictures are posters with text, not food photos
const SIDES = /additional|tambahan/i;         // rice, bottled drinks, extras
const BEST = /best|signature|favou?rit/i;     // e.g. ESB's "BEST MINDIOLOGY"

/**
 * Items marked as recommended in ESB win. Otherwise alternate the outlet's "best" category
 * with one item from each other category, so the row isn't just the top of the menu.
 */
export function pickFeatured(menu: Record<string, AppCategory>, max = 8): AppMenuItem[] {
  const cats = Object.values(menu)
    .filter(c => !PROMO.test(c.label) && !SIDES.test(c.label))
    .map(c => ({ ...c, items: c.items.filter(i => !i.soldOut && !PROMO.test(i.name)) }));

  const marked = cats.flatMap(c => c.items.filter(i => i.rec));
  if (marked.length > 0) return marked.slice(0, max);

  const withPhoto = cats.map(c => ({ ...c, items: c.items.filter(i => i.imageUrl) }));
  const best = withPhoto.filter(c => BEST.test(c.label)).flatMap(c => c.items);
  const lists = withPhoto.filter(c => !BEST.test(c.label)).map(c => c.items);
  const others: AppMenuItem[] = [];
  for (let n = 0; others.length < max && lists.some(l => l.length > n); n++) {
    for (const l of lists) if (l[n]) others.push(l[n]);
  }

  const out: AppMenuItem[] = [];
  for (let n = 0; out.length < max && (n < best.length || n < others.length); n++) {
    for (const i of [best[n], others[n]]) {
      if (i && out.length < max && !out.some(o => o.id === i.id)) out.push(i);
    }
  }
  return out;
}
