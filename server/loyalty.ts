// server/loyalty.ts — ESB Loop for signed-in members: points, tier, rewards, vouchers,
// plus checkout vouchers (ESB Order) and promo banners (Loop CMS → Content & Promotions).
// The member's Loop session token stays in our database and is never sent to the app.
import express from 'express';
import * as Sentry from '@sentry/node';
import { pool } from './db';
import { requireUser, type AuthedRequest } from './accounts';
import { loopConfigured, loopRequest, LoopError } from './loop';

export const loyaltyRouter = express.Router();

const handle = (fn: (req: AuthedRequest, res: express.Response) => Promise<void>) =>
  (req: AuthedRequest, res: express.Response) => {
    fn(req, res).catch((err: any) => {
      if (err instanceof LoopError && err.status >= 400 && err.status < 500) {
        res.status(err.status === 401 ? 409 : 400).json({ error: true, code: err.status === 401 ? 'RELINK' : 'LOOP_REJECTED', message: err.message });
        return;
      }
      Sentry.captureException(err, { tags: { context: 'loyalty' } });
      console.error('[loyalty] Error:', err?.message || err);
      res.status(502).json({ error: true, code: 'LOYALTY_UNAVAILABLE', message: 'Loyalty is unavailable right now' });
    });
  };

type Member = { id: string; esb_member_code: string | null; loop_token: string | null };

async function memberOf(req: AuthedRequest): Promise<Member | null> {
  const r = await pool!.query<Member>('SELECT id, esb_member_code, loop_token FROM users WHERE id = $1', [req.userId]);
  return r.rows[0] ?? null;
}

/** Call Loop as the member. A rejected session is cleared so the app asks to verify again. */
async function asMember<T>(m: Member, method: 'GET' | 'POST', path: string, opts: { query?: Record<string, any>; body?: unknown } = {}): Promise<T> {
  if (!m.loop_token) throw new LoopError('Membership needs to be verified again', 401);
  try {
    return await loopRequest<T>(method, path, { ...opts, bearer: m.loop_token });
  } catch (err: any) {
    if (err?.status === 401) {
      await pool!.query('UPDATE users SET loop_token = NULL WHERE id = $1', [m.id]).catch(() => {});
      profileCache.delete(m.id);
    }
    throw err;
  }
}

const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));

// ─── GET /me/loyalty → points, tier and progress ───
const profileCache = new Map<string, { at: number; data: any }>();

loyaltyRouter.get('/me/loyalty', requireUser, handle(async (req, res) => {
  const m = await memberOf(req);
  if (!m?.esb_member_code && !m?.loop_token) { res.json({ linked: false }); return; }
  if (!loopConfigured() || !m.loop_token) {
    res.json({ linked: !!m.esb_member_code, available: false, reason: m.loop_token ? 'unavailable' : 'relink' });
    return;
  }
  const cached = profileCache.get(m.id);
  if (cached && Date.now() - cached.at < 60_000 && req.query.fresh !== '1') { res.json(cached.data); return; }
  const p = await asMember<any>(m, 'GET', '/app/member/identity');
  const t = p?.tier || {};
  const data = {
    linked: true,
    available: true,
    memberCode: p?.memberCode ?? m.esb_member_code,
    name: [p?.firstName, p?.lastName].filter(Boolean).join(' ').trim() || null,
    points: num(p?.pointAmount) ?? 0,
    tier: {
      name: t.currentTierName || t.tierName || null,
      level: num(t.level),
      iconUrl: t.iconUrl || null,
      nextName: t.nextTierName || null,
      // Progress to the next tier by spending (Loop also counts visits for some programmes)
      spent: num(t.currentSpendingAmount),
      remainingSpend: num(t.remainingSpendingAmount),
      nextQualification: num(t.nextQualification),
      visits: num(t.currentVisit),
      remainingVisits: num(t.remainingVisit),
    },
  };
  if (data.memberCode && data.memberCode !== m.esb_member_code) {
    await pool!.query('UPDATE users SET esb_member_code = $2 WHERE id = $1', [m.id, data.memberCode]).catch(() => {});
  }
  profileCache.set(m.id, { at: Date.now(), data });
  res.json(data);
}));

// ─── Rewards catalogue and redeeming points ───
loyaltyRouter.get('/me/rewards', requireUser, handle(async (req, res) => {
  const m = await memberOf(req);
  if (!m) { res.json({ data: [] }); return; }
  const list = await asMember<any[]>(m, 'GET', '/app/reward', { query: { page: 1, perPage: 50 } });
  res.json({
    data: (Array.isArray(list) ? list : []).filter(r => !Number(r?.flagExpired)).map(r => ({
      code: String(r.rewardCode),
      name: String(r.rewardName || ''),
      imageUrl: r.imageUrl || null,
      pointCost: num(r.pointCost) ?? 0,
      discountAmount: num(r.discountAmount),
      endDate: r.endDate || null,
      stock: num(r.rewardStock),
    })),
  });
}));

loyaltyRouter.post('/me/rewards/redeem', requireUser, handle(async (req, res) => {
  const code = String(req.body?.code || '');
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(code)) { res.status(400).json({ error: true, message: 'Invalid reward' }); return; }
  const m = await memberOf(req);
  if (!m) { res.status(401).json({ error: true }); return; }
  const voucherCode = await asMember<any>(m, 'POST', '/app/reward/redeem', { body: { rewardCode: code } });
  profileCache.delete(m.id); // points changed
  res.json({ voucherCode: typeof voucherCode === 'string' ? voucherCode : voucherCode?.voucherCode ?? null });
}));

// ─── The member's vouchers (redeemed rewards, birthday vouchers, …) ───
loyaltyRouter.get('/me/vouchers', requireUser, handle(async (req, res) => {
  const m = await memberOf(req);
  if (!m) { res.json({ data: [] }); return; }
  const list = await asMember<any[]>(m, 'GET', '/app/voucher', { query: { page: 1, perPage: 50 } });
  res.json({
    data: (Array.isArray(list) ? list : []).map(v => ({
      code: String(v.voucherCode),
      name: String(v.voucherName || ''),
      imageUrl: v.imageUrl || null,
      expiredDate: v.expiredDate || null,
      status: String(v.status || '').toLowerCase(), // available | active | claimed | expired
    })),
  });
}));

loyaltyRouter.post('/me/vouchers/activate', requireUser, handle(async (req, res) => {
  const code = String(req.body?.code || '');
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(code)) { res.status(400).json({ error: true, message: 'Invalid voucher' }); return; }
  const m = await memberOf(req);
  if (!m) { res.status(401).json({ error: true }); return; }
  await asMember(m, 'POST', '/app/voucher/active-voucher', { body: { voucherCode: code } });
  res.json({ activated: true });
}));

// ─── Vouchers and benefits usable in an app order (ESB Order, by member code) ───
const ESO_BASE = 'https://eso-api.esb.co.id';
loyaltyRouter.get('/me/checkout-vouchers', requireUser, handle(async (req, res) => {
  const branch = String(req.query.branch || '');
  if (!/^[A-Za-z0-9]{1,10}$/.test(branch)) { res.status(400).json({ error: true, message: 'Invalid branch' }); return; }
  const m = await memberOf(req);
  if (!m?.esb_member_code) { res.json({ data: [] }); return; }
  const r = await fetch(`${ESO_BASE}/qsv1/membership/voucher-list?memberCode=${encodeURIComponent(m.esb_member_code)}`, {
    headers: {
      Authorization: `Bearer ${process.env.ESB_STATIC_TOKEN}`,
      'Data-Company': process.env.ESB_COMPANY_CODE || '',
      'Data-Branch': branch,
    },
    signal: AbortSignal.timeout(20_000),
  });
  const body: any = await r.json().catch(() => ({}));
  if (!r.ok) { res.json({ data: [] }); return; } // no vouchers is the common case
  const d = body?.data ?? body;
  const out: any[] = [];
  for (const v of d?.vouchers?.amount ?? []) out.push({
    kind: 'voucher', type: 'amount', code: v.voucherCode, title: v.voucherDescription || v.voucherType,
    discount: num(v.discountAmount), minimumSpending: num(v.minimumSpending) ?? 0, expiredAt: v.expiredAt,
  });
  for (const v of d?.vouchers?.item ?? []) out.push({
    kind: 'voucher', type: 'item', code: v.voucherCode, title: v.voucherDescription || v.itemName,
    itemCode: v.itemCode, itemName: v.itemName, discount: num(v.discount), minimumSpending: num(v.minimumSpending) ?? 0, expiredAt: v.expiredAt,
  });
  for (const b of d?.benefits?.amount ?? []) out.push({
    kind: 'benefit', type: 'amount', code: b.benefitCode, title: b.benefitTypeName || b.description,
    discount: num(b.discountAmount), minimumSpending: num(b.minimumSpending) ?? 0, expiredAt: b.expiredDate,
  });
  for (const b of d?.benefits?.item ?? []) out.push({
    kind: 'benefit', type: 'item', code: b.benefitCode, title: b.benefitTypeName || b.description,
    itemCode: b.menuCode, itemName: b.menuName, discount: num(b.discountAmount), minimumSpending: num(b.minimumSpending) ?? 0, expiredAt: b.expiredDate,
  });
  res.json({ data: out.filter(v => v.code) });
}));

// ─── Promo banners (public; Loop CMS → Content & Promotions → Banners) ───
let promoCache: { at: number; data: any[] } | null = null;
const plain = (html: unknown) => String(html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const loopDate = (s: unknown) => {
  const m = String(s || '').match(/^(\d{2})-(\d{2})-(\d{4})(?: (\d{2}):(\d{2}))?/); // "31-08-2023 00:00", Jakarta time
  return m ? Date.parse(`${m[3]}-${m[2]}-${m[1]}T${m[4] || '00'}:${m[5] || '00'}:00+07:00`) : NaN;
};

loyaltyRouter.get('/api/promos', handle(async (_req, res) => {
  if (!loopConfigured()) { res.json({ data: [] }); return; }
  if (promoCache && Date.now() - promoCache.at < 10 * 60_000) { res.json({ data: promoCache.data }); return; }
  const list = await loopRequest<any[]>('GET', '/app/banner/list', { query: { page: 1 } });
  const now = Date.now();
  const data = (Array.isArray(list) ? list : [])
    .filter(b => Number(b.flagActive) === 1 && b.bannerImageURL)
    .filter(b => { const s = loopDate(b.startDate), e = loopDate(b.endDate); return (isNaN(s) || s <= now) && (isNaN(e) || e >= now); })
    .sort((a, b) => Number(a.orderID || 0) - Number(b.orderID || 0))
    .map(b => ({ id: String(b.bannerID), title: String(b.title || ''), body: plain(b.bannerDesc).slice(0, 400), imageUrl: b.bannerImageURL, endDate: b.endDate || null }));
  promoCache = { at: now, data };
  res.json({ data });
}));
