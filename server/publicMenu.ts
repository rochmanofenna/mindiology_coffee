// server/publicMenu.ts — the live ESB menu as a small read-only feed for mindiology.com.
// Public on purpose (any site may read it): names, prices, photos, sold-out. No orders, no
// customer data. Cached, so website traffic never turns into ESB traffic.
import express from 'express';
import cors from 'cors';
import * as Sentry from '@sentry/node';

export const OUTLETS: Record<string, string> = {
  MCE: 'Mindiology Coffee Emerald',
  MCFP: 'Mindiology Coffee Fortune Padel',
  MCEDR: 'Mindiology Coffee Danareksa',
  SLE: 'Sandwicherie Lakeside',
  KCG: 'Kamarasan Citra Garden',
};
const TTL = 5 * 60_000;
const RETRY = 30_000;

type Esb = (path: string, opts?: any) => Promise<any>;
interface Feed { branch: string; outlet: string; updatedAt: string; categories: { name: string; items: any[] }[] }

export function toFeed(branch: string, raw: any): Feed {
  const byName = new Map<string, any[]>();
  for (const cat of raw?.menuCategories ?? []) {
    for (const d of cat.menuCategoryDetails ?? []) {
      const name = String(d.menuCategoryDetailDesc || cat.menuCategoryDesc || 'Lainnya').trim();
      const list = byName.get(name) ?? [];
      for (const m of d.menus ?? []) {
        if (!(Number(m.sellPrice) > 0)) continue;
        list.push({
          id: String(m.menuID),
          name: String(m.menuName || '').trim(),
          description: String(m.description || '').trim(),
          price: Number(m.sellPrice),
          imageUrl: m.imageOptimUrl || m.imageUrl || null,
          soldOut: !!m.flagSoldOut,
        });
      }
      if (list.length) byName.set(name, list);
    }
  }
  return {
    branch, outlet: OUTLETS[branch], updatedAt: new Date().toISOString(),
    categories: [...byName].map(([name, items]) => ({ name, items })),
  };
}

export function publicMenuRouter(esb: Esb) {
  const router = express.Router();
  const cache = new Map<string, { until: number; feed: Feed | null }>();
  const loading = new Map<string, Promise<void>>();

  const load = async (branch: string) => {
    try {
      const s = await esb('/qsv1/setting/branch', { branch });
      const modes = (s?.data ?? s)?.orderModes ?? [];
      const vp = (modes.find((m: any) => m.type === 'takeAway') ?? modes[0])?.visitPurposeID;
      if (!vp) throw new Error(`public menu: no order mode for ${branch}`);
      const m = await esb(`/qsv1/menu/${vp}`, { branch });
      const feed = toFeed(branch, m?.data ?? m);
      if (!feed.categories.length) throw new Error(`public menu: ESB sent an empty menu for ${branch}`);
      cache.set(branch, { until: Date.now() + TTL, feed });
    } catch (err: any) {
      cache.set(branch, { until: Date.now() + RETRY, feed: cache.get(branch)?.feed ?? null }); // keep the last good menu
      Sentry.captureException(err instanceof Error ? err : new Error(`public menu: ${err?.message || 'ESB error'}`), { tags: { context: 'public_menu', branch } });
    }
  };

  router.use('/api/public', cors({ origin: '*', methods: ['GET'] }));

  router.get('/api/public/outlets', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({ data: Object.entries(OUTLETS).map(([branch, name]) => ({ branch, name })) });
  });

  router.get('/api/public/menu', async (req, res) => {
    const branch = String(req.query.branch || 'MCE').toUpperCase();
    if (!Object.hasOwn(OUTLETS, branch)) { res.status(400).json({ error: true, message: 'Unknown outlet', outlets: Object.keys(OUTLETS) }); return; }
    if (!(Date.now() < (cache.get(branch)?.until ?? 0))) {
      if (!loading.has(branch)) loading.set(branch, load(branch).finally(() => loading.delete(branch)));
      await loading.get(branch); // many visitors at once still make one ESB call
    }
    const feed = cache.get(branch)?.feed;
    if (!feed) { res.status(503).json({ error: true, message: 'Menu is unavailable right now' }); return; }
    res.set('Cache-Control', 'public, max-age=60');
    res.json(feed);
  });

  return router;
}
