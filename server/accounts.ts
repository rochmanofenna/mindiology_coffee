// ─── server/accounts.ts ─── Server accounts: sign-in, sessions, order history ───
//
// The app signs in with Apple or Google on the phone, then sends the identity
// token here. We check the token's signature against Apple's / Google's public
// keys, find or create the user, and hand back our own session token. The app
// sends that session token (Authorization: Bearer …) on later requests.
import crypto from 'node:crypto';
import express from 'express';
import * as Sentry from '@sentry/node';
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
}

const publicUser = (u: UserRow) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  phone: u.phone,
  esbMemberCode: u.esb_member_code,
  providers: [u.apple_sub && 'apple', u.google_sub && 'google'].filter(Boolean),
  birthday: u.birth_day && u.birth_month ? { day: u.birth_day, month: u.birth_month } : null,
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
  try {
    await pool!.query(
      `INSERT INTO orders (esb_order_id, user_id, branch_code, mode, payment_method, total, items, queue_num)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (esb_order_id) DO NOTHING`,
      [orderId, userId, branch, orderData?.orderType ?? null, orderData?.paymentMethodID ?? (clientSummary?.paymentMethod ?? null),
       total, JSON.stringify(items), d?.queueNum ?? null],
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
  res.json({ user: publicUser(r.rows[0]) });
}));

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
// The customer proves their phone number with ESB's WhatsApp check: we ask ESB for
// a code, the app opens WhatsApp with a pre-filled message, the customer sends it,
// and ESB marks the code VERIFIED with the sender's phone number. Only then do we
// look up their ESB membership and save it on the account.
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

/** "08123…", "+628123…", "8123…" → "628123…" */
const normalizePhone = (raw: string) => {
  const p = String(raw || '').replace(/[^\d+]/g, '');
  if (p.startsWith('+62')) return p.slice(1);
  if (p.startsWith('62')) return p;
  if (p.startsWith('0')) return `62${p.slice(1)}`;
  return p ? `62${p}` : '';
};

// Codes we handed out, per user, so a code can only link the account that asked for it.
const pendingLinks = new Map<string, { otp: string; expires: number }>();
const BRANCH_RE = /^[A-Za-z0-9]{1,10}$/;

// POST /me/membership/start { branch }  → { url, expiresAt }
accountsRouter.post('/me/membership/start', requireUser, handle(async (req, res) => {
  const branch = BRANCH_RE.test(String(req.body?.branch || '')) ? String(req.body.branch) : undefined;
  const d = await esbAuthPost('/customer/whatsapp/generate-otp', {
    requestText: 'Hai! Saya ingin menghubungkan akun Mindiology saya dengan kode verifikasi:',
    responseText: 'Verifikasi berhasil! Silakan kembali ke aplikasi Mindiology.',
    redirectUrl: 'kamarasan://',
  }, branch);
  if (!d?.otp || !d?.otpMessageUrl) throw new Error('ESB did not return a verification code');
  pendingLinks.set(req.userId!, { otp: String(d.otp), expires: Date.now() + 10 * 60_000 });
  res.json({ url: d.otpMessageUrl, expiresAt: d.expiresAt ?? null });
}));

// POST /me/membership/verify { branch }  → { status: PENDING | EXPIRED | VERIFIED, ... }
accountsRouter.post('/me/membership/verify', requireUser, handle(async (req, res) => {
  const pending = pendingLinks.get(req.userId!);
  if (!pending || pending.expires < Date.now()) {
    pendingLinks.delete(req.userId!);
    res.json({ status: 'EXPIRED' });
    return;
  }
  const d = await esbAuthPost('/customer/whatsapp/get-status-otp', { otp: pending.otp, appID: 'esoqs' });
  const status = String(d?.status || 'PENDING').toUpperCase();
  if (status === 'EXPIRED') { pendingLinks.delete(req.userId!); res.json({ status: 'EXPIRED' }); return; }
  if (status !== 'VERIFIED') { res.json({ status: 'PENDING' }); return; }

  pendingLinks.delete(req.userId!);
  const phone = normalizePhone(d.verifiedPhoneNumber);
  if (!phone) { res.json({ status: 'EXPIRED' }); return; }
  const branch = BRANCH_RE.test(String(req.body?.branch || '')) ? String(req.body.branch) : undefined;

  // Is this phone an ESB member? (No member yet → we still save the verified phone.)
  let memberCode: string | null = null;
  let fullName: string | null = null;
  try {
    const st = await esbAuthPost('/qsv1/membership/check-member-status', { phoneNumber: phone, countryCode: '+62' }, branch);
    if (String(st?.status).toUpperCase() === 'REGISTERED') {
      const m = await esbAuthPost('/qsv1/membership', { key: phone }, branch);
      memberCode = m?.memberID ? String(m.memberID) : null;
      fullName = m?.fullName ? String(m.fullName) : null;
    }
  } catch (err) {
    Sentry.captureException(err, { tags: { context: 'membership_lookup' } });
  }

  await pool!.query(
    `UPDATE users SET phone = $2, esb_member_code = $3, name = COALESCE(name, $4), updated_at = now() WHERE id = $1`,
    [req.userId, phone, memberCode, fullName],
  );
  res.json({ status: 'VERIFIED', phone, memberCode, name: fullName, authkey: d.authkey || '' });
}));

// DELETE /me/membership — unlink (keeps the account and its orders)
accountsRouter.delete('/me/membership', requireUser, handle(async (req, res) => {
  await pool!.query(`UPDATE users SET phone = NULL, esb_member_code = NULL, updated_at = now() WHERE id = $1`, [req.userId]);
  res.json({ unlinked: true });
}));
