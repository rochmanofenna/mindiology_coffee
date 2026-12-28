// ─── server/accounts.ts ─── Server accounts: sign-in, sessions, order history ───
//
// The app signs in with Apple or Google on the phone, then sends the identity
// token here. We check the token's signature against Apple's / Google's public
// keys, find or create the user, and hand back our own session token. The app
// sends that session token (Authorization: Bearer …) on later requests.
import crypto from 'node:crypto';
import express from 'express';
import * as Sentry from '@sentry/node';
import { loopConfigured, loopRequest } from './loop';
import { pool, accountsEnabled } from './db';
import { timedRank } from './orderTiming';

// ─── Config ───
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const SESSION_TTL_S = 90 * 24 * 3600; // 90 days

const list = (v: string | undefined, fallback: string[]) =>
  v ? v.split(',').map(s => s.trim()).filter(Boolean) : fallback;

// Native Sign in with Apple tokens are issued for the app's bundle ID.
const APPLE_AUDIENCES = list(process.env.APPLE_AUDIENCES, ['com.kamarasan.app']);
// Google ID tokens carry the web client ID when the app passes webClientId,
// otherwise the iOS client ID. Google Cloud project "Mindiology" (mindiology-517512).
const GOOGLE_AUDIENCES = list(process.env.GOOGLE_AUDIENCES, [
  '854829252512-6c0mq1cindpg06gvqk90j5bovhjrhovd.apps.googleusercontent.com', // web
  '854829252512-39mqe4rjpnhartuga9hkofean16nhm0q.apps.googleusercontent.com', // iOS
]);

// Overridable only so the token checks can be tested against local keys.
const APPLE_JWKS = process.env.APPLE_JWKS_URL || 'https://appleid.apple.com/auth/keys';
const GOOGLE_JWKS = process.env.GOOGLE_JWKS_URL || 'https://www.googleapis.com/oauth2/v3/certs';

// ─── JWT helpers (RS256 identity tokens, HS256 sessions) ───
type Jwk = { kid: string; kty: string; n: string; e: string; alg?: string };
const jwksCache = new Map<string, { keys: Jwk[]; at: number }>();

async function getKeys(url: string, force = false): Promise<Jwk[]> {
  const cached = jwksCache.get(url);
  if (!force && cached && Date.now() - cached.at < 6 * 3600_000) return cached.keys;
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`JWKS fetch failed: ${r.status}`);
  const keys = ((await r.json()) as { keys: Jwk[] }).keys;
  jwksCache.set(url, { keys, at: Date.now() });
  return keys;
}

const b64json = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

class AuthError extends Error {
  status = 401;
}

/** Verify an RS256 identity token and its standard claims. Returns the payload. */
async function verifyIdentityToken(
  token: string,
  jwksUrl: string,
  issuers: string[],
  audiences: string[],
): Promise<Record<string, any>> {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new AuthError('Malformed token');
  const [h, p, sig] = parts;
  const header = b64json(h);
  if (header.alg !== 'RS256') throw new AuthError('Unexpected algorithm');

  let keys = await getKeys(jwksUrl);
  let jwk = keys.find(k => k.kid === header.kid);
  if (!jwk) {
    keys = await getKeys(jwksUrl, true); // keys rotate: refetch once
    jwk = keys.find(k => k.kid === header.kid);
  }
  if (!jwk) throw new AuthError('Unknown signing key');

  const key = crypto.createPublicKey({ key: jwk as any, format: 'jwk' });
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(sig, 'base64url'));
  if (!ok) throw new AuthError('Bad signature');

  const claims = b64json(p);
  const now = Math.floor(Date.now() / 1000);
  if (!issuers.includes(claims.iss)) throw new AuthError('Wrong issuer');
  const aud: string[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.some(a => audiences.includes(a))) throw new AuthError('Wrong audience');
  if (typeof claims.exp !== 'number' || claims.exp < now - 60) throw new AuthError('Token expired');
  if (!claims.sub) throw new AuthError('No subject');
  return claims;
}

function signSession(userId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ sub: userId, iat: now, exp: now + SESSION_TTL_S })).toString('base64url');
  const s = crypto.createHmac('sha256', SESSION_SECRET).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
}

function verifySession(token: string): string | null {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || !SESSION_SECRET) return null;
  const [h, p, s] = parts;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(`${h}.${p}`).digest();
  const given = Buffer.from(s, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const claims = b64json(p);
    if (typeof claims.exp !== 'number' || claims.exp < Math.floor(Date.now() / 1000)) return null;
    return typeof claims.sub === 'string' ? claims.sub : null;
  } catch {
    return null;
  }
}

// ─── Middleware ───
export type AuthedRequest = express.Request & { userId?: string };

/** Sets req.userId when a valid session token is sent; never rejects. */
export function optionalUser(req: AuthedRequest, _res: express.Response, next: express.NextFunction) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (m && accountsEnabled()) {
    const id = verifySession(m[1]);
    if (id) req.userId = id;
  }
  next();
}

function requireUser(req: AuthedRequest, res: express.Response, next: express.NextFunction) {
  if (!accountsEnabled()) {
    res.status(503).json({ error: true, code: 'ACCOUNTS_DISABLED', message: 'Accounts are not enabled' });
    return;
  }
  optionalUser(req, res, () => {
    if (!req.userId) {
      res.status(401).json({ error: true, code: 'UNAUTHORIZED', message: 'Sign in required' });
      return;
    }
    next();
  });
}

// ─── Users ───
type Provider = 'apple' | 'google';
const subColumn = (p: Provider) => (p === 'apple' ? 'apple_sub' : 'google_sub');

interface UserRow {
  id: string; email: string | null; name: string | null; phone: string | null;
  esb_member_code: string | null; apple_sub: string | null; google_sub: string | null;
  birth_day?: number | null; birth_month?: number | null;
  phone_country?: string | null; loop_token?: string | null;
}

const publicUser = (u: UserRow) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  phone: u.phone,
  esbMemberCode: u.esb_member_code,
  providers: [u.apple_sub && 'apple', u.google_sub && 'google'].filter(Boolean),
  birthday: u.birth_day && u.birth_month ? { day: u.birth_day, month: u.birth_month } : null,
  loyalty: !!u.loop_token,
});

/**
 * Find the user for this provider account, or create one. If the same verified
 * email already belongs to a user who hasn't linked this provider yet (e.g. Apple
 * on iPhone, now Google on Android), attach it to that user so history carries over.
 */
async function upsertUser(provider: Provider, sub: string, email: string | null, emailVerified: boolean, name: string | null): Promise<UserRow> {
  const col = subColumn(provider);
  const db = pool!;
  // Only keep emails the provider has verified: they're what accounts get linked by.
  if (!emailVerified) email = null;
  const existing = await db.query<UserRow>(`SELECT * FROM users WHERE ${col} = $1`, [sub]);
  if (existing.rows[0]) {
    const r = await db.query<UserRow>(
      `UPDATE users SET last_login_at = now(), updated_at = now(),
         email = COALESCE(email, $2), name = COALESCE(name, $3)
       WHERE id = $1 RETURNING *`,
      [existing.rows[0].id, email, name],
    );
    return r.rows[0];
  }
  const isRelay = !!email && email.endsWith('@privaterelay.appleid.com');
  if (email && emailVerified && !isRelay) {
    const byEmail = await db.query<UserRow>(
      `UPDATE users SET ${col} = $1, last_login_at = now(), updated_at = now(), name = COALESCE(name, $3)
       WHERE lower(email) = lower($2) AND ${col} IS NULL
       RETURNING *`,
      [sub, email, name],
    );
    if (byEmail.rows[0]) return byEmail.rows[0];
  }
  const created = await db.query<UserRow>(
    `INSERT INTO users (${col}, email, name, last_login_at) VALUES ($1, $2, $3, now()) RETURNING *`,
    [sub, email, name],
  );
  return created.rows[0];
}

// ─── Orders ───
/** The voucher, member benefit or promo code an order was placed with, if any. */
export function voucherUsed(orderData: any): { kind: string | null; code: string | null; discount: number | null } {
  const pick = (kind: string, code: unknown, discount?: unknown) => ({
    kind, code: String(code).slice(0, 80), discount: Number(discount) > 0 ? Number(discount) : null,
  });
  const v = orderData?.memberVoucher;
  if (v?.voucherCode) return pick('voucher', v.voucherCode, v.discount);
  const b = orderData?.memberBenefit;
  if (b?.benefitCode) return pick('benefit', b.benefitCode, b.discount);
  if (orderData?.promotionCode) return pick('promo', orderData.promotionCode);
  return { kind: null, code: null, discount: null };
}

/** Strip what we keep from ESB-bound order data and record the order for a signed-in user. */
export async function recordOrder(
  userId: string | undefined,
  branch: string,
  esbResponse: any,
  orderData: any,
  clientSummary: any,
) {
  if (!userId || !accountsEnabled()) return;
  const d = esbResponse?.data ?? esbResponse;
  const orderId = d?.orderID;
  if (!orderId) return;
  const items = Array.isArray(clientSummary?.items)
    ? clientSummary.items.slice(0, 50).map((i: any) => ({
        name: String(i?.name ?? '').slice(0, 120),
        qty: Number(i?.qty) || 0,
        price: Number(i?.price) || 0, // rupiah
      }))
    : [];
  const total = Number(orderData?.amount ?? clientSummary?.total) || null;
  const used = voucherUsed(orderData);
  try {
    await pool!.query(
      `INSERT INTO orders (esb_order_id, user_id, branch_code, mode, payment_method, total, items, queue_num,
                           voucher_kind, voucher_code, voucher_discount)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (esb_order_id) DO NOTHING`,
      [orderId, userId, branch, orderData?.orderType ?? null, orderData?.paymentMethodID ?? (clientSummary?.paymentMethod ?? null),
       total, JSON.stringify(items), d?.queueNum ?? null, used.kind, used.code, used.discount],
    );
  } catch (err) {
    Sentry.captureException(err, { tags: { context: 'record_order' } });
  }
}

/** Keep the stored order in step with what ESB reports. Fire and forget. */
export function updateOrderFromEsb(orderId: string, kind: 'payment' | 'order', esbResponse: any) {
  if (!accountsEnabled()) return;
  const d = esbResponse?.data ?? esbResponse;
  if (!d) return;
  const q = kind === 'payment'
    ? pool!.query(
        `UPDATE orders SET payment_status = COALESCE($2, payment_status),
           flag_push_to_pos = COALESCE($3, flag_push_to_pos), updated_at = now()
         WHERE esb_order_id = $1`,
        [orderId, d.status ?? null, typeof d.flagPushToPOS === 'boolean' ? d.flagPushToPOS : null],
      )
    : pool!.query(
        `UPDATE orders SET esb_status = COALESCE($2, esb_status), queue_num = COALESCE($3, queue_num),
           payment_status = COALESCE($4, payment_status), payment_date = COALESCE($5, payment_date),
           total = COALESCE(total, $6), updated_at = now()
         WHERE esb_order_id = $1`,
        [orderId, d.status ?? null, d.queueNum ?? null, d.salesPayment?.paymentStatus ?? null,
         d.salesPayment?.paymentDate ?? null, typeof d.grandTotal === 'number' ? d.grandTotal : null],
      );
  q.catch(err => Sentry.captureException(err, { tags: { context: 'update_order' } }));
}

/**
 * Status for history: ESB's own order status when it has moved past "New";
 * otherwise worked out from the payment (paid → Received, expired → Cancelled).
 * Unpaid orders older than an hour never got paid (QRIS expires in minutes).
 */
function historyStatus(o: any): string {
  const pay = String(o.payment_status ?? '').toLowerCase();
  const st = o.esb_status ? String(o.esb_status) : '';
  if (['expired', 'failed', 'cancelled', 'canceled', 'declined'].includes(pay)) return 'Cancelled';
  const paid = ['settlement', 'closed', 'paid', 'success'].includes(pay) && o.payment_date;
  if (paid) {
    // Same timer as live tracking (orderTiming.ts), so old orders end up Completed
    // even if nobody kept the app open while they were made.
    const rank = timedRank(o.payment_date);
    if (rank >= 3 || /^(completed?|done|served|selesai)$/i.test(st)) return 'Completed';
    if (rank === 2 || /^(ready|siap)/i.test(st)) return 'Ready';
    return 'Order Confirmed';
  }
  if (st && st.toLowerCase() !== 'new') return st;
  if (Date.now() - new Date(o.created_at).getTime() > 3600_000) return 'Cancelled';
  return 'New';
}

/** History rows in the same shape as ESB orders, so the app's existing parser reads them. */
function esbShaped(o: any) {
  return {
    orderID: o.esb_order_id,
    queueNum: o.queue_num ?? '',
    status: historyStatus(o),
    orderType: o.mode ?? '',
    branchCode: o.branch_code ?? '',
    grandTotal: o.total != null ? Number(o.total) : 0,
    transactionDate: new Date(o.created_at).toISOString(),
    salesPayment: {
      paymentMethodID: o.payment_method ?? undefined,
      paymentStatus: o.payment_status ?? undefined,
      paymentDate: o.payment_date ?? undefined,
    },
    flagPushToPOS: o.flag_push_to_pos ?? undefined,
    salesMenus: (o.items ?? []).map((i: any) => ({ menuName: i.name, qty: i.qty, sellPrice: i.price })),
  };
}

/** Push tokens for the customer who placed an order (for ESB status webhooks). */
export async function pushTokensForOrder(orderId: string): Promise<string[]> {
  if (!accountsEnabled()) return [];
  const r = await pool!.query<{ token: string }>(
    `SELECT p.token FROM push_tokens p JOIN orders o ON o.user_id = p.user_id WHERE o.esb_order_id = $1`,
    [orderId],
  );
  return r.rows.map(x => x.token);
}

// ─── Routes ───
export const accountsRouter = express.Router();

const handle = (fn: (req: AuthedRequest, res: express.Response) => Promise<void>) =>
  (req: AuthedRequest, res: express.Response) => {
    fn(req, res).catch((err: any) => {
      if (err instanceof AuthError) {
        res.status(401).json({ error: true, code: 'INVALID_TOKEN', message: err.message });
        return;
      }
      Sentry.captureException(err, { tags: { context: 'accounts' } });
      console.error('[accounts] Error:', err?.message || err);
      res.status(500).json({ error: true, message: 'Something went wrong' });
    });
  };

const cleanName = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 100) : null);

// POST /auth/apple { identityToken, name? }  → { sessionToken, user }
accountsRouter.post('/auth/apple', handle(async (req, res) => {
  if (!accountsEnabled()) { res.status(503).json({ error: true, code: 'ACCOUNTS_DISABLED', message: 'Accounts are not enabled' }); return; }
  const claims = await verifyIdentityToken(req.body?.identityToken, APPLE_JWKS, ['https://appleid.apple.com'], APPLE_AUDIENCES);
  const emailVerified = claims.email_verified === true || claims.email_verified === 'true';
  const user = await upsertUser('apple', claims.sub, claims.email ?? null, emailVerified, cleanName(req.body?.name));
  res.json({ sessionToken: signSession(user.id), user: publicUser(user) });
}));

// POST /auth/google { idToken }  → { sessionToken, user }
accountsRouter.post('/auth/google', handle(async (req, res) => {
  if (!accountsEnabled()) { res.status(503).json({ error: true, code: 'ACCOUNTS_DISABLED', message: 'Accounts are not enabled' }); return; }
  const claims = await verifyIdentityToken(req.body?.idToken, GOOGLE_JWKS, ['accounts.google.com', 'https://accounts.google.com'], GOOGLE_AUDIENCES);
  const user = await upsertUser('google', claims.sub, claims.email ?? null, claims.email_verified === true, cleanName(claims.name));
  res.json({ sessionToken: signSession(user.id), user: publicUser(user) });
}));

// GET /me
accountsRouter.get('/me', requireUser, handle(async (req, res) => {
  const r = await pool!.query<UserRow>('SELECT * FROM users WHERE id = $1', [req.userId]);
  if (!r.rows[0]) { res.status(401).json({ error: true, code: 'UNAUTHORIZED', message: 'Account not found' }); return; }
  res.json({ user: publicUser(r.rows[0]) });
}));

// POST /api/app-open { platform } — sent once a day per phone. Signed in: one row per account
// per day. Not signed in: adds one to that day's count, with nothing stored about the phone.
accountsRouter.post('/api/app-open', optionalUser, handle(async (req, res) => {
  if (!accountsEnabled()) { res.json({ ok: false }); return; }
  if (req.userId) {
    const platform = req.body?.platform === 'android' ? 'android' : req.body?.platform === 'ios' ? 'ios' : null;
    // SELECT … FROM users: a session for a deleted account records nothing.
    await pool!.query(
      `INSERT INTO app_opens (user_id, day, platform)
       SELECT id, (now() AT TIME ZONE 'Asia/Jakarta')::date, $2 FROM users WHERE id = $1
       ON CONFLICT (user_id, day) DO NOTHING`,
      [req.userId, platform],
    );
  } else {
    await pool!.query(
      `INSERT INTO guest_opens (day, opens) VALUES ((now() AT TIME ZONE 'Asia/Jakarta')::date, 1)
       ON CONFLICT (day) DO UPDATE SET opens = guest_opens.opens + 1`,
    );
  }
  res.json({ ok: true });
}));

// GET/PUT /me/promos { optIn }: promotional notifications are opt-in only (guideline 4.5.4).
accountsRouter.get('/me/promos', requireUser, handle(async (req, res) => {
  const r = await pool!.query<{ promo_opt_in: boolean }>('SELECT promo_opt_in FROM users WHERE id = $1', [req.userId]);
  res.json({ optIn: !!r.rows[0]?.promo_opt_in });
}));
accountsRouter.put('/me/promos', requireUser, handle(async (req, res) => {
  const optIn = req.body?.optIn === true;
  await pool!.query('UPDATE users SET promo_opt_in = $2 WHERE id = $1', [req.userId, optIn]);
  res.json({ optIn });
}));

// PUT /me/birthday { day, month } — optional; { day: null, month: null } clears it.
accountsRouter.put('/me/birthday', requireUser, handle(async (req, res) => {
  const day = req.body?.day == null ? null : Number(req.body.day);
  const month = req.body?.month == null ? null : Number(req.body.month);
  const clear = day === null && month === null;
  const daysIn = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const valid = !clear && Number.isInteger(day) && Number.isInteger(month)
    && month! >= 1 && month! <= 12 && day! >= 1 && day! <= daysIn[month! - 1];
  if (!clear && !valid) { res.status(400).json({ error: true, code: 'INVALID_BIRTHDAY', message: 'Invalid day or month' }); return; }
  const r = await pool!.query<UserRow>(
    'UPDATE users SET birth_day = $2, birth_month = $3, updated_at = now() WHERE id = $1 RETURNING *',
    [req.userId, day, month],
  );
  if (!r.rows[0]) { res.status(401).json({ error: true, code: 'UNAUTHORIZED', message: 'Account not found' }); return; }
  syncBirthdayToLoop(r.rows[0]).catch(() => {});
  res.json({ user: publicUser(r.rows[0]) });
}));

/**
 * Copy the birthday to ESB Loop so Loop's birthday vouchers fire. Loop keeps a full date,
 * so we only update it when Loop already knows the member's birth year.
 */
async function syncBirthdayToLoop(u: UserRow) {
  if (!loopConfigured() || !u.loop_token || !u.birth_day || !u.birth_month) return;
  try {
    const p = await loopRequest<any>('GET', '/app/member/identity', { bearer: u.loop_token });
    const year = String(p?.birthDate || '').match(/(\d{4})/)?.[1];
    if (!year || year === '1900') return;
    const birthDate = `${year}-${String(u.birth_month).padStart(2, '0')}-${String(u.birth_day).padStart(2, '0')}`;
    await loopRequest('POST', '/app/member/update', { bearer: u.loop_token, body: { birthDate } });
  } catch (err: any) {
    if (err?.status !== 401) Sentry.captureException(err, { tags: { context: 'loop_birthday' } });
  }
}

// DELETE /me — removes the user, their orders and push tokens (ON DELETE CASCADE).
accountsRouter.delete('/me', requireUser, handle(async (req, res) => {
  await pool!.query('DELETE FROM users WHERE id = $1', [req.userId]);
  res.json({ deleted: true });
}));

// GET /me/orders?before=<ISO date>&limit=20  → { data: [ESB-shaped orders], nextBefore }
accountsRouter.get('/me/orders', requireUser, handle(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
  const before = typeof req.query.before === 'string' && !Number.isNaN(Date.parse(req.query.before))
    ? new Date(req.query.before) : new Date(Date.now() + 60_000);
  const r = await pool!.query(
    `SELECT * FROM orders WHERE user_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT $3`,
    [req.userId, before, limit],
  );
  const rows = r.rows;
  res.json({
    data: rows.map(esbShaped),
    nextBefore: rows.length === limit ? new Date(rows[rows.length - 1].created_at).toISOString() : null,
  });
}));

// POST /me/push-token { token, platform }
export const savePushToken = handle(async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token.slice(0, 300) : '';
  if (!token) { res.status(400).json({ error: true, message: 'Missing token' }); return; }
  const platform = req.body?.platform === 'android' ? 'android' : req.body?.platform === 'ios' ? 'ios' : null;
  await pool!.query(
    `INSERT INTO push_tokens (token, user_id, platform) VALUES ($1, $2, $3)
     ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform, updated_at = now()`,
    [token, req.userId, platform],
  );
  res.json({ success: true });
});
accountsRouter.post('/me/push-token', requireUser, savePushToken);
export { requireUser };

// ─── ESB Loop membership linking (optional) ───
// The customer proves their phone number by sending a pre-filled WhatsApp message.
// Preferred path (ESB Loop credentials set): Loop's own WhatsApp check, which also
// returns a member session token, so we can show points, tier and rewards.
// Fallback: ESB Order's WhatsApp check (phone + member code only).
const ESB_AUTH_BASE = 'https://eso-api.esb.co.id';
const ESB_TIMEOUT = 30_000;

async function esbAuthPost(path: string, body: unknown, branch?: string) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${process.env.ESB_STATIC_TOKEN}`,
    'Data-Company': process.env.ESB_COMPANY_CODE || '',
  };
  if (branch) headers['Data-Branch'] = branch;
  const r = await fetch(`${ESB_AUTH_BASE}${path}`, {
    method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(ESB_TIMEOUT),
  });
  const data: any = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data?.message || `ESB ${r.status}`), { status: r.status });
  return data?.data ?? data;
}

/**
 * Country code + national number → digits with country code ("62812…", "1301…").
 * Without a country code, Indonesian forms are assumed ("08…", "+62…", "8…").
 */
export const normalizePhone = (raw: string, countryCode?: string | null) => {
  const p = String(raw || '').replace(/[^\d+]/g, '');
  const cc = String(countryCode || '').replace(/\D/g, '');
  if (cc) {
    if (p.startsWith('+')) return p.slice(1);
    if (p.startsWith(cc) && p.length > cc.length + 6) return p;
    return cc + p.replace(/^0+/, '');
  }
  if (p.startsWith('+')) return p.slice(1);
  if (p.startsWith('62')) return p;
  if (p.startsWith('0')) return `62${p.slice(1)}`;
  return p ? `62${p}` : '';
};

// Pending checks per user, so a code can only link the account that asked for it.
type Pending = { via: 'loop'; signature: string; expires: number } | { via: 'esb'; otp: string; expires: number };
const pendingLinks = new Map<string, Pending>();
const BRANCH_RE = /^[A-Za-z0-9]{1,10}$/;
const LINK_TEXT = {
  id: { request: 'Hai! Saya ingin menghubungkan akun Mindiology saya.', response: 'Verifikasi berhasil. Silakan kembali ke aplikasi Mindiology.' },
  en: { request: 'Hi! I want to link my Mindiology account.', response: 'Verified. Please go back to the Mindiology app.' },
};

// POST /me/membership/start { branch, lang }  → { url, expiresAt }
accountsRouter.post('/me/membership/start', requireUser, handle(async (req, res) => {
  const branch = BRANCH_RE.test(String(req.body?.branch || '')) ? String(req.body.branch) : undefined;
  const lang = req.body?.lang === 'en' ? 'en' : 'id';
  if (loopConfigured()) {
    try {
      const d = await loopRequest<any>('POST', '/app/whatsapp/generate-otp-v2', {
        body: {
          requestText: LINK_TEXT[lang].request, responseText: LINK_TEXT[lang].response,
          // Loop rejects app links (500 on "kamarasan://"): use our https page that opens the app.
        redirectUrl: `${process.env.PUBLIC_BASE_URL || 'https://mindiologycoffee-production.up.railway.app'}/open-app`, type: 'FL', language: lang,
        },
      });
      if (!d?.signature || !d?.otpMessageUrl) throw new Error('ESB Loop did not return a verification code');
      pendingLinks.set(req.userId!, { via: 'loop', signature: String(d.signature), expires: Date.now() + 10 * 60_000 });
      res.json({ url: d.otpMessageUrl, expiresAt: null });
      return;
    } catch (err) {
      // Loop down or rejecting: fall back to ESB Order's check so linking still works.
      console.warn('[membership] Loop start failed, using ESB Order check:', (err as any)?.status, (err as any)?.message);
      Sentry.captureException(err, { tags: { context: 'loop_link_start' } });
    }
  }
  const d = await esbAuthPost('/customer/whatsapp/generate-otp', {
    requestText: 'Hai! Saya ingin menghubungkan akun Mindiology saya dengan kode verifikasi:',
    responseText: 'Verifikasi berhasil! Silakan kembali ke aplikasi Mindiology.',
    redirectUrl: 'kamarasan://',
  }, branch);
  if (!d?.otp || !d?.otpMessageUrl) throw new Error('ESB did not return a verification code');
  pendingLinks.set(req.userId!, { via: 'esb', otp: String(d.otp), expires: Date.now() + 10 * 60_000 });
  res.json({ url: d.otpMessageUrl, expiresAt: d.expiresAt ?? null });
}));

/** Look up the member behind a verified phone with ESB Order (code + name), or null. */
async function esbMemberForPhone(phone: string, countryCode: string, branch?: string) {
  const national = phone.startsWith(countryCode.replace(/\D/g, '')) ? phone.slice(countryCode.replace(/\D/g, '').length) : phone;
  const st = await esbAuthPost('/qsv1/membership/check-member-status', { phoneNumber: national, countryCode }, branch);
  if (String(st?.status).toUpperCase() !== 'REGISTERED') return null;
  const m = await esbAuthPost('/qsv1/membership', { key: countryCode === '+62' ? phone : `${countryCode}${national}` }, branch);
  return m?.memberID ? { code: String(m.memberID), name: m?.fullName ? String(m.fullName) : null } : null;
}

// POST /me/membership/verify { branch }  → { status: PENDING | EXPIRED | VERIFIED, phone, memberCode, name, member }
accountsRouter.post('/me/membership/verify', requireUser, handle(async (req, res) => {
  const pending = pendingLinks.get(req.userId!);
  if (!pending || pending.expires < Date.now()) {
    pendingLinks.delete(req.userId!);
    res.json({ status: 'EXPIRED' });
    return;
  }
  const branch = BRANCH_RE.test(String(req.body?.branch || '')) ? String(req.body.branch) : undefined;

  let phone = '';
  let countryCode = '+62';
  let loopToken: string | null = null;
  let authkey = '';
  if (pending.via === 'loop') {
    const d = await loopRequest<any>('POST', '/app/whatsapp/get-status-otp', { body: { signature: pending.signature, type: 'FL' } });
    const status = String(d?.status || 'PENDING').toUpperCase();
    if (status === 'EXPIRED') { pendingLinks.delete(req.userId!); res.json({ status: 'EXPIRED' }); return; }
    if (status !== 'VERIFIED') { res.json({ status: 'PENDING' }); return; }
    countryCode = d?.countryCode ? `+${String(d.countryCode).replace(/\D/g, '')}` : '+62';
    phone = normalizePhone(d?.verifiedPhoneNumber, countryCode);
    loopToken = d?.accessToken ? String(d.accessToken) : null;
  } else {
    const d = await esbAuthPost('/customer/whatsapp/get-status-otp', { otp: pending.otp, appID: 'esoqs' });
    const status = String(d?.status || 'PENDING').toUpperCase();
    if (status === 'EXPIRED') { pendingLinks.delete(req.userId!); res.json({ status: 'EXPIRED' }); return; }
    if (status !== 'VERIFIED') { res.json({ status: 'PENDING' }); return; }
    if (d?.countryCode) countryCode = `+${String(d.countryCode).replace(/\D/g, '')}`;
    phone = normalizePhone(d.verifiedPhoneNumber, d?.countryCode ? countryCode : null);
    authkey = d.authkey || '';
  }
  pendingLinks.delete(req.userId!);
  if (!phone) { res.json({ status: 'EXPIRED' }); return; }

  // Who is this? Loop's own profile first (also gives points), then ESB Order.
  let memberCode: string | null = null;
  let fullName: string | null = null;
  let birthday: { day: number; month: number } | null = null;
  if (loopToken) {
    try {
      const m = await loopRequest<any>('GET', '/app/member/identity', { bearer: loopToken });
      if (m?.memberCode) memberCode = String(m.memberCode);
      fullName = [m?.firstName, m?.lastName].filter(Boolean).join(' ').trim() || null;
      birthday = parseLoopBirthDate(m?.birthDate);
    } catch (err: any) {
      if (err?.status !== 401 && err?.status !== 404) Sentry.captureException(err, { tags: { context: 'loop_identity' } });
    }
  }
  if (!memberCode) {
    try {
      const m = await esbMemberForPhone(phone, countryCode, branch);
      if (m) { memberCode = m.code; fullName = fullName || m.name; }
    } catch (err) {
      Sentry.captureException(err, { tags: { context: 'membership_lookup' } });
    }
  }

  const r = await pool!.query<UserRow>(
    `UPDATE users SET phone = $2, phone_country = $3, esb_member_code = $4, loop_token = $5,
       name = COALESCE(name, $6),
       birth_day = COALESCE(birth_day, $7), birth_month = COALESCE(birth_month, $8),
       updated_at = now()
     WHERE id = $1 RETURNING *`,
    [req.userId, phone, countryCode, memberCode, loopToken, fullName, birthday?.day ?? null, birthday?.month ?? null],
  );
  const u = r.rows[0];
  res.json({
    status: 'VERIFIED', phone, countryCode, memberCode, name: fullName, authkey,
    canJoin: !memberCode && !!loopToken,
    birthday: u?.birth_day && u?.birth_month ? { day: u.birth_day, month: u.birth_month } : null,
  });
}));

/** Loop dates come as "1990-08-28" or "28/08/1990". */
function parseLoopBirthDate(v: unknown): { day: number; month: number } | null {
  const s = String(v || '');
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return { day: +m[3], month: +m[2] };
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return { day: +m[1], month: +m[2] };
  return null;
}

// POST /me/membership/join — not a member yet: register this verified phone with ESB Loop.
accountsRouter.post('/me/membership/join', requireUser, handle(async (req, res) => {
  const r = await pool!.query<UserRow>('SELECT * FROM users WHERE id = $1', [req.userId]);
  const u = r.rows[0];
  if (!u?.phone || !u.loop_token || !loopConfigured()) {
    res.status(409).json({ error: true, code: 'VERIFY_FIRST', message: 'Verify your phone number first' });
    return;
  }
  if (u.esb_member_code) { res.json({ memberCode: u.esb_member_code }); return; }
  const cc = u.phone_country || '+62';
  const national = u.phone.slice(cc.replace(/\D/g, '').length);
  const parts = String(u.name || req.body?.name || 'Mindiology Member').trim().split(/\s+/);
  const firstName = parts[0].slice(0, 50);
  const lastName = (parts.slice(1).join(' ') || '-').slice(0, 50);
  // Members sign in with WhatsApp; the password is never shown or used by the app.
  const password = crypto.randomBytes(12).toString('base64url');
  await loopRequest('POST', '/app/auth/register', {
    body: { firstName, lastName, countryCode: cc, phoneNumber: national, password },
  });
  let memberCode: string | null = null;
  try {
    const m = await loopRequest<any>('GET', '/app/member/identity', { bearer: u.loop_token });
    memberCode = m?.memberCode ? String(m.memberCode) : null;
  } catch { /* token from before registration may not cover the new member */ }
  if (!memberCode) {
    try { memberCode = (await esbMemberForPhone(u.phone, cc))?.code ?? null; } catch { /* ignore */ }
  }
  await pool!.query('UPDATE users SET esb_member_code = $2, updated_at = now() WHERE id = $1', [req.userId, memberCode]);
  res.json({ memberCode, verifyAgain: !memberCode });
}));

// DELETE /me/membership — unlink (keeps the account and its orders)
accountsRouter.delete('/me/membership', requireUser, handle(async (req, res) => {
  await pool!.query(
    `UPDATE users SET phone = NULL, phone_country = NULL, esb_member_code = NULL, loop_token = NULL, updated_at = now() WHERE id = $1`,
    [req.userId],
  );
  res.json({ unlinked: true });
}));
