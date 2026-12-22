// server/loyalty.ts — ESB Loop for signed-in members: points, tier, rewards, vouchers,
// plus checkout vouchers (ESB Order) and promo banners (Loop CMS → Content & Promotions).
// The member's Loop session token stays in our database and is never sent to the app.
import express from 'express';
import * as Sentry from '@sentry/node';
import { pool } from './db';
import { requireUser, type AuthedRequest } from './accounts';
import { loopConfigured, loopRequest, LoopError } from './loop';

export const loyaltyRouter = express.Router();

// Recent loyalty events for diagnosis (no tokens, no phone numbers). Read at GET /admin/loyalty-debug.
const diag: Array<Record<string, unknown>> = [];
const note = (e: Record<string, unknown>) => { diag.unshift({ at: new Date().toISOString(), ...e }); diag.length = Math.min(diag.length, 30); };
const isAdmin = (req: express.Request) => {
  const secret = process.env.ADMIN_TOKEN || '';
  const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return secret.length >= 16 && given === secret;
};
/** Expiry of a JWT-shaped token, without exposing the token. */
const tokenExpiry = (tok: string | null) => {
  try {
    const part = String(tok || '').split('.')[1];
    if (!part) return tok ? 'not a JWT' : null;
    const claims = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return claims.exp ? new Date(claims.exp * 1000).toISOString() : 'no exp';
  } catch { return 'unreadable'; }
};

const handle = (fn: (req: AuthedRequest, res: express.Response) => Promise<void>) =>
  (req: AuthedRequest, res: express.Response) => {
    fn(req, res).catch((err: any) => {
      note({ path: req.path, error: String(err?.message || err).slice(0, 200), status: err?.status ?? null, body: err?.body ? JSON.stringify(err.body).slice(0, 300) : null });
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
      note({ path, event: 'Loop rejected the member session; cleared it', tokenExpiry: tokenExpiry(m.loop_token) });
      await pool!.query('UPDATE users SET loop_token = NULL WHERE id = $1', [m.id]).catch(() => {});
      profileCache.delete(m.id);
    }
    throw err;
  }
}

/** Numbers from Loop may arrive as strings, sometimes formatted ("Rp2.000.000", "2,000,000.00", "0,00"). */
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let s = String(v).replace(/[^\d.,-]/g, '');
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s) || /^-?\d+,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.'); // 2.000.000 / 0,00
  else s = s.replace(/,/g, '');                                                                                          // 2,000,000.00
  const n = Number(s);
  return s !== '' && Number.isFinite(n) ? n : null;
};

// ─── GET /api/loyalty/program → how points and tiers work (public) ───
// Defaults are the rules read in the Loop CMS on 2026-12-21. Tiers are refreshed from
// Loop's tier list when it answers; anything Loop doesn't send keeps the default.
type ProgramTier = { name: string; level: number; qualification: number; checkpoint: number | null; multiplier: number };
const DEFAULT_PROGRAM = {
  earn: { spend: 1000, points: 1, basis: 'subtotal' as const },
  welcomeBonus: 20,
  completionBonus: 5,
  expiry: 'endOfYear' as const,
  tiers: [
    { name: 'White', level: 1, qualification: 0, checkpoint: null, multiplier: 1 },
    { name: 'Silver', level: 2, qualification: 2_000_000, checkpoint: 2_500_000, multiplier: 1.25 },
    { name: 'Gold', level: 3, qualification: 5_000_000, checkpoint: 5_500_000, multiplier: 1.5 },
    { name: 'Black', level: 4, qualification: 10_000_000, checkpoint: 10_500_000, multiplier: 2 },
  ] as ProgramTier[],
};
let programCache: { at: number; data: typeof DEFAULT_PROGRAM & { source: 'loop' | 'default' } } | null = null;

export async function loyaltyProgram(bearer?: string | null) {
  if (programCache && Date.now() - programCache.at < 10 * 60_000) return programCache.data;
  let tiers: ProgramTier[] | null = null;
  if (loopConfigured()) {
    for (const b of [undefined, bearer || undefined]) {
      try {
        const raw = await loopRequest<any>('GET', '/app/tier-benefit/tier-list', { bearer: b });
        const list: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : Array.isArray(raw?.tiers) ? raw.tiers : [];
        const mapped = list.map((t, i) => ({
          name: String(t.name || t.tierName || ''),
          level: num(t.level) ?? i + 1,
          qualification: num(t.qualificationAmount ?? t.qualification) ?? NaN,
          checkpoint: num(t.checkPointAmount ?? t.checkpointAmount),
          multiplier: num(t.multiplier) ?? 1,
        })).filter(t => t.name && Number.isFinite(t.qualification));
        if (mapped.length) { tiers = mapped.sort((a, b) => a.level - b.level); break; }
      } catch (err: any) {
        console.log('[loyalty] tier-list unavailable:', err?.message || err);
      }
      if (!bearer) break;
    }
  }
  const data = { ...DEFAULT_PROGRAM, tiers: tiers ?? DEFAULT_PROGRAM.tiers, source: (tiers ? 'loop' : 'default') as 'loop' | 'default' };
  // Keep Loop's answer 10 minutes; retry a fallback after 2.
  programCache = { at: tiers || !loopConfigured() ? Date.now() : Date.now() - 8 * 60_000, data };
  return data;
}

loyaltyRouter.get('/api/loyalty/program', handle(async (_req, res) => {
  res.json(await loyaltyProgram());
}));

// ─── GET /me/loyalty → points, tier and progress ───
const profileCache = new Map<string, { at: number; data: any }>();
let seenTierShape = false;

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
  // Loop's identity often leaves out the next tier; fill it from the tier table.
  note({ path: '/me/loyalty', tier: Object.fromEntries(['currentTierName', 'nextTierName', 'currentSpendingAmount', 'remainingSpendingAmount', 'nextQualification', 'currentVisit', 'remainingVisit'].map(k => [k, t[k]])), tierKeys: Object.keys(t), tokenExpiry: tokenExpiry(m.loop_token) });
  if (!seenTierShape) {
    seenTierShape = true;
    const pick = (k: string) => `${k}=${JSON.stringify(t[k])}`;
    console.log('[loyalty] identity tier:', Object.keys(t).join(','), '|', ['currentTierName', 'nextTierName', 'currentSpendingAmount', 'remainingSpendingAmount', 'nextQualification', 'currentVisit', 'remainingVisit'].map(pick).join(' '));
  }
  {
    const tiers = (await loyaltyProgram(m.loop_token).catch(() => DEFAULT_PROGRAM)).tiers;
    const lc = (v: unknown) => String(v ?? '').toLowerCase();
    const i = tiers.findIndex(x => lc(x.name) === lc(data.tier.name));
    if (!data.tier.nextName && i >= 0 && tiers[i + 1]) data.tier.nextName = tiers[i + 1].name;
    if (data.tier.nextName && !(data.tier.nextQualification && data.tier.nextQualification > 0)) {
      const next = tiers.find(x => lc(x.name) === lc(data.tier.nextName));
      if (next) data.tier.nextQualification = next.qualification;
    }
    // Loop's two spending fields are swapped. Seen for member SLML8 (White → Silver at Rp 2,000,000):
    //   before any purchase:            currentSpendingAmount 2,000,000 · remainingSpendingAmount 0
    //   after a Rp 4,000-subtotal order: the card showed Rp 4,000 "left" and a full bar
    // So remainingSpendingAmount is spend so far, and currentSpendingAmount is what's still needed.
    {
      const target = data.tier.nextQualification;
      const needed = data.tier.spent;          // Loop's currentSpendingAmount
      const spentSoFar = data.tier.remainingSpend; // Loop's remainingSpendingAmount
      if (target && target > 0) {
        const spent = spentSoFar != null ? spentSoFar : needed != null ? Math.max(0, target - needed) : 0;
        data.tier.spent = Math.min(spent, target);
        data.tier.remainingSpend = Math.max(0, target - data.tier.spent);
      }
    }
    if (data.tier.spent == null && data.tier.remainingSpend != null && data.tier.nextQualification) {
      data.tier.spent = Math.max(0, data.tier.nextQualification - data.tier.remainingSpend);
    }
    if (data.tier.spent == null && data.tier.nextQualification) data.tier.spent = 0;
  }
  if (data.memberCode && data.memberCode !== m.esb_member_code) {
    await pool!.query('UPDATE users SET esb_member_code = $2 WHERE id = $1', [m.id, data.memberCode]).catch(() => {});
  }
  note({ path: '/me/loyalty', sent: data.tier });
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

// GET /admin/loyalty-debug  (Authorization: Bearer <ADMIN_TOKEN>)
loyaltyRouter.get('/admin/loyalty-debug', handle(async (req, res) => {
  if (!isAdmin(req)) { res.status(401).json({ error: true, message: 'Not allowed' }); return; }
  const linked = pool ? (await pool.query<{ loop_token: string | null; esb_member_code: string | null }>(
    'SELECT loop_token, esb_member_code FROM users WHERE esb_member_code IS NOT NULL OR loop_token IS NOT NULL')).rows : [];
  res.json({
    loopConfigured: loopConfigured(),
    linkedMembers: linked.map(r => ({ memberCode: r.esb_member_code, hasLoopSession: !!r.loop_token, sessionExpiry: tokenExpiry(r.loop_token) })),
    recent: diag,
  });
}));
