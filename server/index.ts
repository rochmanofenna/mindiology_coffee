// ─── server/index.ts ─── Kamarasan × ESB Middleware ───
// Real endpoints from ESB OpenAPI spec v3.0.3
// Deploy: Railway ($5/mo) or Vercel Edge Functions (free)

// IMPORTANT: instrument.ts must be the FIRST import so Sentry can hook
// into Express, http, and fetch before they're loaded.
import './instrument';
import * as Sentry from '@sentry/node';
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
import { migrate, accountsEnabled, pool } from './db';
import { accountsRouter, optionalUser, requireUser, savePushToken, recordOrder, updateOrderFromEsb, pushTokensForOrder, type AuthedRequest } from './accounts';
import { withTimedStatus } from './orderTiming';
import { loopConfigured, loopCheck, loopPostCheck } from './loop';
import { loyaltyRouter } from './loyalty';
import { articlesRouter } from './articles';
import { publicMenuRouter } from './publicMenu';

const app = express();

// ─── Security: CORS whitelist ───
const ALLOWED_ORIGINS = process.env.NODE_ENV === 'production'
  ? ['https://kamarasan.app', 'https://www.kamarasan.app']
  : undefined; // allow all in dev
app.use(cors(ALLOWED_ORIGINS ? { origin: ALLOWED_ORIGINS } : undefined));
app.use(helmet());
app.use(express.json({ limit: '1mb' }));

// ─── Security: Rate limiting ───
// Railway sits in front of us as one reverse proxy. Without this, req.ip is the
// proxy's address and every customer shares a single rate-limit bucket.
app.set('trust proxy', 1);

// Limits are per client IP. Indonesian mobile carriers put many phones behind one
// IP (CGNAT), and the app polls order/payment status every 10s, so reads get a
// generous budget; only order creation is kept tight.
const TOO_MANY = { error: true, code: 'RATE_LIMITED', message: 'Terlalu banyak permintaan. Coba lagi nanti.' };
const limiter = (max: number, message = TOO_MANY) =>
  rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, message });
const globalLimiter = limiter(600);
const otpLimiter = limiter(5, { ...TOO_MANY, message: 'Terlalu banyak permintaan OTP. Coba lagi nanti.' });
const orderReadLimiter = limiter(300);   // quotes, item checks, status polling
const orderCreateLimiter = limiter(30);  // placing orders / cashier QR
app.use('/api/', globalLimiter);
app.use('/api/auth/whatsapp/', otpLimiter);
app.use('/api/order', (req, res, next) =>
  req.method === 'POST' && (req.path === '/' || req.path === '' || req.path === '/qr-data')
    ? orderCreateLimiter(req, res, next)
    : orderReadLimiter(req, res, next));
app.use('/api/membership/', limiter(60));
app.use('/auth/', limiter(20));   // sign-in: token checks
app.use('/me', limiter(120));
app.use('/api/app-open', limiter(10));

// ─── Security: Input validation helpers ───
const PATTERNS = {
  branch: /^[A-Za-z0-9]{1,10}$/,
  orderId: /^[A-Za-z0-9\-]{1,40}$/,
  menuId: /^[A-Za-z0-9\-]{1,30}$/,
  visitPurpose: /^\d{1,5}$/,
  latLng: /^-?\d{1,3}(\.\d{1,10})?$/,
  date: /^\d{4}-\d{2}-\d{2}$/,
  memberCode: /^[A-Za-z0-9]{0,30}$/,
  otp: /^[A-Za-z0-9]{1,20}$/,
};

function validate(value: any, pattern: RegExp, name: string): string {
  const str = String(value || '');
  if (!pattern.test(str)) throw { status: 400, message: `Invalid ${name}` };
  return str;
}

/** Sanitize error for client — never leak raw ESB responses */
function safeError(err: any): { status: number; body: { error: true; message: string } } {
  // Detect fetch timeout (AbortSignal.timeout fires TimeoutError; manual abort fires AbortError)
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    Sentry.captureException(err);
    return { status: 504, body: { error: true, message: 'ESB tidak merespons. Silakan coba lagi.' } };
  }
  const status = typeof err?.status === 'number' && err.status >= 400 ? err.status : 500;
  const message = typeof err?.message === 'string' && err.message.length < 200
    ? err.message
    : 'Terjadi kesalahan. Silakan coba lagi.';
  // Report server-side errors (5xx) to Sentry. Client errors (4xx) are
  // expected (validation, auth, branch not found, etc.) and would only spam.
  if (status >= 500) {
    Sentry.captureException(err);
  }
  return { status, body: { error: true, message } };
}

// ─── ESB Config (from OpenAPI spec) ───
const ESB_TIMEOUT = 30_000; // 30s — prevents indefinite hangs if ESB is slow/down

const ESB_BASE = process.env.ESB_ENV === 'staging'
  ? 'https://stg7.esb.co.id/api-ezo/web'   // Staging
  : 'https://eso-api.esb.co.id';             // Production
// Auth endpoints use production URL (staging doesn't support /customer/ path)
const ESB_AUTH_BASE = 'https://eso-api.esb.co.id';
const ESB_TOKEN      = process.env.ESB_STATIC_TOKEN;
const COMPANY_CODE   = process.env.ESB_COMPANY_CODE;
const DEFAULT_BRANCH = process.env.ESB_DEFAULT_BRANCH || 'MDOUT';

if (!ESB_TOKEN) throw new Error('Missing ESB_STATIC_TOKEN env var');
if (!COMPANY_CODE) throw new Error('Missing ESB_COMPANY_CODE env var');

// ─── ESB fetch helper ───
const esb = async (
  path: string,
  opts: { method?: string; body?: any; branch?: string; userToken?: string } = {}
) => {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${opts.userToken || ESB_TOKEN}`,
    'Data-Company': COMPANY_CODE,
  };
  if (opts.branch) headers['Data-Branch'] = opts.branch;

  const res = await fetch(`${ESB_BASE}${path}`, {
    method: opts.method || 'GET',
    headers,
    signal: AbortSignal.timeout(ESB_TIMEOUT),
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
  });

  const data = await res.json();
  if (!res.ok) throw { status: res.status, ...data };
  return data;
};

// ═══════════════════════════════════════
// 1. BRANCHES
// ═══════════════════════════════════════

// GET /api/branches?lat=-6.28&lng=106.71
app.get('/api/branches', async (req, res) => {
  try {
    const lat = validate(req.query.lat || '-6.28', PATTERNS.latLng, 'lat');
    const lng = validate(req.query.lng || '106.71', PATTERNS.latLng, 'lng');
    const data = await esb(`/qsv1/branch/${lat}/${lng}`);
    res.json(data);
  } catch (err: any) {
    console.error(`[branches] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// GET /api/branch/settings?branch=MIND1
app.get('/api/branch/settings', async (req, res) => {
  try {
    const branch = validate(req.query.branch, PATTERNS.branch, 'branch');
    const data = await esb('/qsv1/setting/branch', { branch });
    res.json(data);
  } catch (err: any) {
    console.error(`[branch-settings] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// ═══════════════════════════════════════
// 2. MENU
// ═══════════════════════════════════════

// GET /api/menu?branch=MIND1&visitPurpose=65
app.get('/api/menu', async (req, res) => {
  try {
    const branch = validate(req.query.branch, PATTERNS.branch, 'branch');
    const visitPurpose = validate(req.query.visitPurpose, PATTERNS.visitPurpose, 'visitPurpose');
    const memberCode = req.query.memberCode ? validate(req.query.memberCode, PATTERNS.memberCode, 'memberCode') : '';
    const path = memberCode
      ? `/qsv1/menu/${visitPurpose}?memberCode=${memberCode}`
      : `/qsv1/menu/${visitPurpose}`;
    const data = await esb(path, { branch });
    res.json(data);
  } catch (err: any) {
    console.error(`[menu] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// GET /api/menu/detail?branch=MIND1&visitPurpose=65&menuId=MNU001
app.get('/api/menu/detail', async (req, res) => {
  try {
    const branch = validate(req.query.branch, PATTERNS.branch, 'branch');
    const visitPurpose = validate(req.query.visitPurpose, PATTERNS.visitPurpose, 'visitPurpose');
    const menuId = validate(req.query.menuId, PATTERNS.menuId, 'menuId');
    const data = await esb(`/qsv1/menu/detail/${visitPurpose}/${menuId}`, { branch });
    res.json(data);
  } catch (err: any) {
    console.error(`[menu-detail] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// ═══════════════════════════════════════
// 3. ORDER FLOW
// ═══════════════════════════════════════

// Make app orders look like ESB's own orders, which the POS Lite tablet saves fine.
// Our orders failed Push To POS with 404 "Membership not found" (Emerald, 12 and
// 14 Dec 2026). The differences from ESB's own printed order (MBLAMCEFHJNHI):
// - memberID: we sent "" when there's no member; ESB's own order has null, so an
//   empty string is probably looked up as a member ID.
// - phoneNumber: we sent 62xxxxxxxx; ESB's own order has 0xxxxxxxx.
function asEsbOrder(orderData: any) {
  if (!orderData || typeof orderData !== 'object') return orderData;
  const out = { ...orderData };
  if ('memberID' in out && !out.memberID) out.memberID = null;
  if (typeof out.phoneNumber === 'string' && /^62\d{8,}$/.test(out.phoneNumber)) {
    out.phoneNumber = '0' + out.phoneNumber.slice(2);
  }
  return out;
}

// POST /api/order/check-items
// Call BEFORE calculate-total to verify POS is online
app.post('/api/order/check-items', async (req, res) => {
  try {
    const { branch, ...body } = req.body;
    validate(branch, PATTERNS.branch, 'branch');
    const data = await esb('/qsv1/order/check-items', { method: 'POST', branch, body });
    res.json(data);
  } catch (err: any) {
    console.error(`[check-items] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// POST /api/order/calculate
app.post('/api/order/calculate', async (req, res) => {
  try {
    const { branch, ...rawOrder } = req.body;
    validate(branch, PATTERNS.branch, 'branch');
    const orderData = asEsbOrder(rawOrder);
    const data = await esb('/qsv1/order/calculate-total', { method: 'POST', branch, body: orderData });
    res.json(data);
  } catch (err: any) {
    console.error(`[calculate] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// POST /api/order
app.post('/api/order', optionalUser, async (req: AuthedRequest, res) => {
  try {
    // clientSummary (item names/prices for order history) is ours, not ESB's.
    const { branch, clientSummary, ...rawOrder } = req.body;
    validate(branch, PATTERNS.branch, 'branch');
    const orderData = asEsbOrder(rawOrder);
    console.log(`[order] Submitting to ESB for branch ${branch}`);
    const data = await esb('/qsv1/order', { method: 'POST', branch, body: orderData });
    console.log(`[order] ESB response: orderID=${data?.orderID || data?.data?.orderID || 'unknown'}`);
    await recordOrder(req.userId, branch, data, orderData, clientSummary);
    res.json(data);
  } catch (err: any) {
    console.error(`[order] ESB error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// POST /api/order/qr-data — Bayar di Kasir (Pay at Cashier)
// ESB exposes a DIFFERENT endpoint for cashier orders than for online payment
// orders (/qsv1/order). The response includes a qrData string the customer
// displays on-screen; the cashier scans it from the POS to finalize the order.
// No paymentMethodID, no amount, no calculate-total — ESB doesn't charge the
// customer here, it just registers the order and returns the handoff QR.
app.post('/api/order/qr-data', optionalUser, async (req: AuthedRequest, res) => {
  try {
    const { branch, clientSummary, ...rawOrder } = req.body;
    validate(branch, PATTERNS.branch, 'branch');
    const orderData = asEsbOrder(rawOrder);
    console.log(`[order-qr] Submitting cashier QR order to ESB for branch ${branch}`);
    const data = await esb('/qsv1/order/qrData', { method: 'POST', branch, body: orderData });
    console.log(`[order-qr] ESB response: orderID=${data?.orderID || data?.data?.orderID || 'unknown'}`);
    await recordOrder(req.userId, branch, data, { ...orderData, paymentMethodID: 'cashier' }, clientSummary);
    res.json(data);
  } catch (err: any) {
    console.error(`[order-qr] ESB error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// GET /api/order/:orderId?branch=MIND1
app.get('/api/order/:orderId', async (req, res) => {
  try {
    const orderId = validate(req.params.orderId, PATTERNS.orderId, 'orderId');
    const branch = validate(req.query.branch, PATTERNS.branch, 'branch');
    const data = withTimedStatus(await esb(`/qsv1/order/${orderId}`, { branch }));
    updateOrderFromEsb(orderId, 'order', data);
    res.json(data);
  } catch (err: any) {
    console.error(`[order-track] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// GET /api/payment/validate/:orderId?branch=MIND1
app.get('/api/payment/validate/:orderId', async (req, res) => {
  try {
    const orderId = validate(req.params.orderId, PATTERNS.orderId, 'orderId');
    const branch = validate(req.query.branch, PATTERNS.branch, 'branch');
    const data = await esb(`/qsv1/payment/validate/${orderId}`, { branch });
    updateOrderFromEsb(orderId, 'payment', data);
    res.json(data);
  } catch (err: any) {
    console.error(`[payment-validate] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// ═══════════════════════════════════════
// 4. LOYALTY / VOUCHERS
// ═══════════════════════════════════════

// GET /api/vouchers?branch=MIND1&memberCode=xxx
app.get('/api/vouchers', async (req, res) => {
  try {
    const branch = validate(req.query.branch, PATTERNS.branch, 'branch');
    const memberCode = validate(req.query.memberCode, PATTERNS.memberCode, 'memberCode');
    const data = await esb(`/qsv1/membership/voucher-list?memberCode=${memberCode}`, { branch });
    res.json(data);
  } catch (err: any) {
    console.error(`[vouchers] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// POST /api/membership/lookup
// ESB exposes member data via POST /qsv1/membership with { key: phoneNumber }.
// Returns { memberID, email, phoneNumber, fullName }. Used after check-member-status
// confirms REGISTERED to populate the user's actual name.
app.post('/api/membership/lookup', async (req, res) => {
  try {
    const { branch, key } = req.body;
    if (!key) throw { status: 400, message: 'Missing key' };
    const data = await esb('/qsv1/membership', {
      method: 'POST',
      branch: branch || DEFAULT_BRANCH,
      body: { key },
    });
    res.json(data);
  } catch (err: any) {
    console.error(`[membership-lookup] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// POST /api/membership/check
app.post('/api/membership/check', async (req, res) => {
  try {
    const { branch, phoneNumber, countryCode } = req.body;
    validate(branch || DEFAULT_BRANCH, PATTERNS.branch, 'branch');
    const esbRes = await fetch(`${ESB_AUTH_BASE}/qsv1/membership/check-member-status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${ESB_TOKEN}`,
        'Data-Branch': branch || DEFAULT_BRANCH,
      },
      signal: AbortSignal.timeout(ESB_TIMEOUT),
      body: JSON.stringify({ phoneNumber, countryCode: countryCode || '+62' }),
    });
    const data = await esbRes.json();
    if (!esbRes.ok) throw { status: esbRes.status, ...data };
    res.json(data);
  } catch (err: any) {
    console.error(`[membership] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// ═══════════════════════════════════════
// 5. PROMOTIONS
// ═══════════════════════════════════════

// POST /api/promotions — list available promotions for a visit purpose
app.post('/api/promotions', async (req, res) => {
  try {
    const { branch, visitPurposeID, scheduledAt } = req.body;
    validate(branch, PATTERNS.branch, 'branch');
    const data = await esb('/qsv1/promotion', {
      method: 'POST',
      branch,
      body: { visitPurposeID, ...(scheduledAt ? { scheduledAt } : {}) },
    });
    res.json(data);
  } catch (err: any) {
    console.error(`[promotions] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// POST /api/promotions/validate-payment
app.post('/api/promotions/validate-payment', async (req, res) => {
  try {
    const { branch, ...body } = req.body;
    validate(branch, PATTERNS.branch, 'branch');
    const data = await esb('/qsv1/promotion/validate-payment', { method: 'POST', branch, body });
    res.json(data);
  } catch (err: any) {
    console.error(`[promotions-validate] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// ═══════════════════════════════════════
// 6. WEBHOOKS (ESB → your server)
// ═══════════════════════════════════════

// ─── Webhook auth: verify shared secret ───
// ESB (per Nando, 2026-04) no longer documents webhooks — these handlers are
// effectively dead code. Keeping the routes + secret verification in place so
// we can re-enable later if ESB adds webhooks back. For now, warn if the
// secret is unset in prod rather than refusing to start.
const WEBHOOK_SECRET = process.env.ESB_WEBHOOK_SECRET?.trim();
if (process.env.ESB_ENV === 'production' && !WEBHOOK_SECRET) {
  console.warn('[webhook] ESB_WEBHOOK_SECRET not set — webhook endpoints are unauthenticated (currently unused by ESB)');
}
function verifyWebhook(req: express.Request): boolean {
  if (!WEBHOOK_SECRET) return true;
  const provided = req.headers['x-webhook-secret'] || req.headers['x-esb-signature'];
  return provided === WEBHOOK_SECRET;
}

// ESB sends order updates here every 60s for 30 min
app.post('/webhooks/esb/order', async (req, res) => {
  if (!verifyWebhook(req)) { res.status(401).json({ error: true, message: 'Unauthorized' }); return; }
  const { orderID, status } = req.body;
  console.log(`Order ${orderID}: ${status}`);

  // Send push notification if we have the customer's token
  if (orderID && status) {
    const statusLabels: Record<string, string> = {
      processing: 'Pesanan sedang diproses',
      ready: 'Pesanan siap diambil!',
      completed: 'Pesanan selesai',
      cancelled: 'Pesanan dibatalkan',
    };
    const label = statusLabels[status];
    if (label) sendPushForOrder(orderID, 'Kamarasan', `${label} (${orderID})`);
  }

  res.json({ pushOrderStatus: "true" });
});

// ESB sends when order is ready for pickup
app.post('/webhooks/esb/pickup', async (req, res) => {
  if (!verifyWebhook(req)) { res.status(401).json({ error: true, message: 'Unauthorized' }); return; }
  const { orderID } = req.body;
  console.log(`Order ${orderID} ready for pickup!`);
  if (orderID) sendPushForOrder(orderID, 'Kamarasan', `Pesanan ${orderID} siap diambil!`);
  res.json({ received: true });
});

// ═══════════════════════════════════════
// 7. USER AUTH (WhatsApp OTP)
// ═══════════════════════════════════════

// POST /api/auth/whatsapp/send-otp
app.post('/api/auth/whatsapp/send-otp', async (req, res) => {
  try {
    const { branch } = req.body;
    console.log(`[auth] Generating WhatsApp OTP (branch: ${branch})`);
    // Use production URL for auth (staging doesn't support /customer/ endpoints)
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${ESB_TOKEN}`,
      'Data-Company': COMPANY_CODE,
    };
    if (branch) headers['Data-Branch'] = branch;

    const esbRes = await fetch(`${ESB_AUTH_BASE}/customer/whatsapp/generate-otp`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(ESB_TIMEOUT),
      body: JSON.stringify({
        requestText: "Hai! Saya ingin login ke Kamarasan dengan kode verifikasi:",
        responseText: "Verifikasi berhasil! Klik link di bawah ini untuk melanjutkan pesanan kamu 🤩\n\n{{redirectUrl}}",
        redirectUrl: "kamarasan://auth/callback",
      }),
    });
    const data = await esbRes.json();
    if (!esbRes.ok) throw { status: esbRes.status, ...data };
    res.json(data);
  } catch (err: any) {
    console.error(`[auth-otp] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// POST /api/auth/whatsapp/verify
app.post('/api/auth/whatsapp/verify', async (req, res) => {
  try {
    const { otp } = req.body;
    console.log(`[auth] Verifying OTP: ***`);
    // Use production URL for auth endpoints
    const esbRes = await fetch(`${ESB_AUTH_BASE}/customer/whatsapp/get-status-otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${ESB_TOKEN}`,
        'Data-Company': COMPANY_CODE,
      },
      signal: AbortSignal.timeout(ESB_TIMEOUT),
      body: JSON.stringify({ otp, appID: 'esoqs' }),
    });
    const data = await esbRes.json();
    if (!esbRes.ok) throw { status: esbRes.status, ...data };
    res.json(data);
  } catch (err: any) {
    console.error(`[auth-verify] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// ═══════════════════════════════════════
// 8. DELIVERY
// ═══════════════════════════════════════

// GET /api/delivery/distance?branch=MIND1&lat=-6.28&lng=106.71
app.get('/api/delivery/distance', async (req, res) => {
  try {
    const branch = validate(req.query.branch, PATTERNS.branch, 'branch');
    const lat = validate(req.query.lat, PATTERNS.latLng, 'lat');
    const lng = validate(req.query.lng, PATTERNS.latLng, 'lng');
    const data = await esb(`/qsv1/map/distance/${lat}/${lng}`, { branch });
    res.json(data);
  } catch (err: any) {
    console.error(`[delivery-distance] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// POST /api/delivery/courier-cost
app.post('/api/delivery/courier-cost', async (req, res) => {
  try {
    const { branch, ...body } = req.body;
    validate(branch, PATTERNS.branch, 'branch');
    const data = await esb('/qsv1/map/delivery-courier', { method: 'POST', branch, body });
    res.json(data);
  } catch (err: any) {
    console.error(`[courier-cost] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// ═══════════════════════════════════════
// 9. RESERVATIONS
// ═══════════════════════════════════════

// GET /api/reservations/times?branch=MIND1&date=2026-03-10
app.get('/api/reservations/times', async (req, res) => {
  try {
    const branch = validate(req.query.branch, PATTERNS.branch, 'branch');
    const date = validate(req.query.date, PATTERNS.date, 'date');
    const data = await esb(`/qsv1/reservation/time?reservationDate=${date}`, { branch });
    res.json(data);
  } catch (err: any) {
    console.error(`[reservations-times] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// POST /api/reservations
app.post('/api/reservations', async (req, res) => {
  try {
    const { branch, ...body } = req.body;
    validate(branch, PATTERNS.branch, 'branch');
    const data = await esb('/qsv1/reservation/transaction', { method: 'POST', branch, body });
    res.json(data);
  } catch (err: any) {
    console.error(`[reservations-create] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// ═══════════════════════════════════════
// 10. USER SESSION
// ═══════════════════════════════════════

// ─── Sign in with Apple: token revocation on account deletion ───
// Guideline 5.1.1(v) / TN3194. The app re-authenticates the user at deletion
// time and sends us a fresh authorizationCode; we exchange it for a refresh
// token and immediately revoke it. No Apple tokens are ever stored.
// Env: APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY (.p8 contents; literal
// "\n" sequences are accepted), APPLE_CLIENT_ID (defaults to the bundle ID).
const APPLE_CLIENT_ID = process.env.APPLE_CLIENT_ID || 'com.kamarasan.app';

function appleClientSecret(): string | null {
  const teamId = process.env.APPLE_TEAM_ID;
  const keyId = process.env.APPLE_KEY_ID;
  const pem = process.env.APPLE_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (!teamId || !keyId || !pem) return null;
  const b64 = (v: object | Buffer) =>
    (Buffer.isBuffer(v) ? v : Buffer.from(JSON.stringify(v))).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: 'ES256', kid: keyId });
  const payload = b64({ iss: teamId, iat: now, exp: now + 300, aud: 'https://appleid.apple.com', sub: APPLE_CLIENT_ID });
  const sig = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), { key: pem, dsaEncoding: 'ieee-p1363' });
  return `${header}.${payload}.${b64(sig)}`;
}

async function appleForm(path: string, params: Record<string, string>) {
  const r = await fetch(`https://appleid.apple.com${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await r.text();
  let data: any = {};
  try { data = text ? JSON.parse(text) : {}; } catch { /* revoke returns empty body */ }
  return { ok: r.ok, status: r.status, data };
}

const appleRevokeLimiter = rateLimit({ windowMs: 60_000, max: 5 });

app.post('/api/auth/apple/revoke', appleRevokeLimiter, async (req, res) => {
  const code = typeof req.body?.authorizationCode === 'string' ? req.body.authorizationCode : '';
  if (!code || code.length > 512) {
    return res.status(400).json({ error: true, message: 'authorizationCode required' });
  }
  const clientSecret = appleClientSecret();
  if (!clientSecret) {
    console.error('[apple-revoke] APPLE_TEAM_ID / APPLE_KEY_ID / APPLE_PRIVATE_KEY not configured');
    return res.status(503).json({ error: true, message: 'Apple revocation not configured' });
  }
  try {
    const tok = await appleForm('/auth/token', {
      client_id: APPLE_CLIENT_ID, client_secret: clientSecret,
      code, grant_type: 'authorization_code',
    });
    if (!tok.ok) {
      console.error('[apple-revoke] token exchange failed:', tok.status, tok.data?.error);
      return res.status(502).json({ error: true, message: 'Token exchange failed' });
    }
    const token = tok.data.refresh_token || tok.data.access_token;
    const hint = tok.data.refresh_token ? 'refresh_token' : 'access_token';
    const rev = await appleForm('/auth/revoke', {
      client_id: APPLE_CLIENT_ID, client_secret: clientSecret,
      token, token_type_hint: hint,
    });
    if (!rev.ok) {
      console.error('[apple-revoke] revoke failed:', rev.status, rev.data?.error);
      return res.status(502).json({ error: true, message: 'Revoke failed' });
    }
    res.json({ revoked: true });
  } catch (err: any) {
    Sentry.captureException(err, { tags: { context: 'apple_revoke' } });
    console.error('[apple-revoke] Error:', err.message || err);
    res.status(502).json({ error: true, message: 'Revoke failed' });
  }
});

// POST /api/user/auth
app.post('/api/user/auth', async (req, res) => {
  try {
    const esbRes = await fetch(`${ESB_AUTH_BASE}/v1/user/auth`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Data-Company': COMPANY_CODE,
      },
      signal: AbortSignal.timeout(ESB_TIMEOUT),
      body: JSON.stringify(req.body),
    });
    const data = await esbRes.json();
    if (!esbRes.ok) throw { status: esbRes.status, ...data };
    res.json(data);
  } catch (err: any) {
    console.error(`[user-auth] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// POST /api/user/orders (paginated history)
app.post('/api/user/orders', async (req, res) => {
  try {
    const { userToken, page } = req.body;
    if (!userToken) throw { status: 401, message: 'Missing userToken' };
    const esbRes = await fetch(`${ESB_AUTH_BASE}/v1/user/order`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${userToken}`,
        'Data-Company': COMPANY_CODE,
      },
      signal: AbortSignal.timeout(ESB_TIMEOUT),
      ...(page ? { body: JSON.stringify({ page: String(page) }) } : {}),
    });
    const data = await esbRes.json();
    if (!esbRes.ok) throw { status: esbRes.status, ...data };
    res.json(data);
  } catch (err: any) {
    console.error(`[user-orders] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// GET /api/user/addresses
app.get('/api/user/addresses', async (req, res) => {
  try {
    const userToken = req.headers['x-user-token'] as string;
    if (!userToken) throw { status: 401, message: 'Missing x-user-token header' };
    const esbRes = await fetch(`${ESB_AUTH_BASE}/v1/user/address`, {
      headers: {
        'Authorization': `Bearer ${userToken}`,
        'Data-Company': COMPANY_CODE,
      },
      signal: AbortSignal.timeout(ESB_TIMEOUT),
    });
    const data = await esbRes.json();
    if (!esbRes.ok) throw { status: esbRes.status, ...data };
    res.json(data);
  } catch (err: any) {
    console.error(`[user-addresses] Error:`, err.message || err);
    const { status, body } = safeError(err);
    res.status(status).json(body);
  }
});

// ═══════════════════════════════════════
// 11. PUSH NOTIFICATIONS
// ═══════════════════════════════════════

// Push tokens live in Postgres (push_tokens), linked to the signed-in user via
// POST /me/push-token. This older route now needs a session too, and no longer
// takes or logs a phone number.
app.post('/api/push/register', requireUser, savePushToken);

/** Send an Expo push notification to the customer who placed this order. */
async function sendPushForOrder(orderId: string, title: string, body: string) {
  try {
    const tokens = await pushTokensForOrder(orderId);
    if (!tokens.length) return;
    await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(tokens.map(to => ({ to, title, body, sound: 'default', channelId: 'orders' }))),
    });
  } catch (err) {
    console.error(`[push] Failed for order ${orderId}:`, err);
  }
}

// Promo broadcast to signed-in customers who opted in to promotions and allowed notifications.
// POST /admin/broadcast  Authorization: Bearer <ADMIN_TOKEN>
// { title, body, screen?: "/rewards" | "/menu" | ..., dryRun?: true }
app.post('/admin/broadcast', limiter(5), async (req, res) => {
  const secret = process.env.ADMIN_TOKEN || '';
  const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const ok = secret.length >= 16 && given.length === secret.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret));
  if (!ok) { res.status(401).json({ error: true, message: 'Not allowed' }); return; }
  if (!pool) { res.status(503).json({ error: true, message: 'Accounts are off' }); return; }
  const title = String(req.body?.title || '').trim().slice(0, 80);
  const body = String(req.body?.body || '').trim().slice(0, 240);
  const screen = typeof req.body?.screen === 'string' && /^\/[a-z0-9/_-]*$/i.test(req.body.screen) ? req.body.screen : null;
  if (!title || !body) { res.status(400).json({ error: true, message: 'title and body are required' }); return; }
  // Only customers who turned on "Promotions & offers" in the app (guideline 4.5.4).
  const { rows } = await pool.query<{ token: string }>(
    'SELECT p.token FROM push_tokens p JOIN users u ON u.id = p.user_id WHERE u.promo_opt_in');
  const tokens = rows.map(r => r.token).filter(t => /^ExponentPushToken\[/.test(t) || /^ExpoPushToken\[/.test(t));
  if (req.body?.dryRun) { res.json({ dryRun: true, recipients: tokens.length, title, body, screen }); return; }
  let sent = 0, failed = 0;
  const dead: string[] = [];
  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100);
    try {
      const r = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(chunk.map(to => ({ to, title, body, sound: 'default', data: screen ? { screen } : {} }))),
      });
      const j: any = await r.json().catch(() => ({}));
      (Array.isArray(j?.data) ? j.data : []).forEach((t: any, k: number) => {
        if (t?.status === 'ok') sent++;
        else { failed++; if (t?.details?.error === 'DeviceNotRegistered') dead.push(chunk[k]); }
      });
    } catch (err) {
      failed += chunk.length;
      console.error('[broadcast] chunk failed:', err);
    }
  }
  if (dead.length) await pool.query('DELETE FROM push_tokens WHERE token = ANY($1)', [dead]).catch(() => {});
  console.log(`[broadcast] "${title}" → sent ${sent}, failed ${failed}, removed ${dead.length}`);
  res.json({ recipients: tokens.length, sent, failed, removed: dead.length });
});

// ═══════════════════════════════════════
// HEALTH CHECK
// ═══════════════════════════════════════

// "Back to the app" page: Loop's WhatsApp message links here after verification.
app.get('/open-app', (_req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'");
  res.type('html').send(`<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Mindiology</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;background:#F6F3EC;color:#10211E;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;text-align:center;padding:24px}
a{display:inline-block;margin-top:18px;background:#0C6B61;color:#fff;text-decoration:none;padding:14px 26px;border-radius:14px;font-weight:600}</style></head>
<body><div><h1 style="font-size:22px">Nomor terverifikasi · Number verified</h1>
<p>Kembali ke aplikasi Mindiology · Go back to the Mindiology app</p>
<a href="kamarasan://">Buka Mindiology · Open Mindiology</a></div>
<script>setTimeout(function(){location.href='kamarasan://'},300)</script></body></html>`);
});

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', accounts: accountsEnabled(), loop: loopConfigured() });
});

// ESB Loop connection check: one signed read-only request, cached 10 minutes.
// Shows only whether ESB accepted our signature — never keys or member data.
app.get('/api/loop/check', limiter(10), async (req, res) => {
  const r: any = req.query.post === '1' || req.query.post === 'otp'
    ? await loopPostCheck(req.query.post === 'otp' ? 'otp' : 'phone', {
        v: String(req.query.v || ''), redirect: String(req.query.redirect || ''), lang: String(req.query.lang || ''),
      })
    : await loopCheck(req.query.force === '1').catch((e: any) => ({ ok: false, message: String(e?.message || e) }));
  res.status(r.ok ? 200 : 502).json(r);
});

// ═══════════════════════════════════════
// PRIVACY POLICY  (public — linked from App Store listing)
// ═══════════════════════════════════════

const PRIVACY_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mindiology — Privacy Policy</title>
<style>
  :root { color-scheme: light; }
  body { font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         max-width: 720px; margin: 40px auto; padding: 0 24px; color: #222; background: #FDF6EC; }
  h1 { font-size: 28px; margin-bottom: 4px; color: #1B5E3B; }
  h2 { font-size: 18px; margin-top: 32px; color: #1B5E3B; }
  .updated { color: #777; font-size: 13px; margin-bottom: 32px; }
  a { color: #1B5E3B; }
  ul { padding-left: 20px; }
  li { margin: 6px 0; }
</style>
</head>
<body>
<h1>Mindiology Privacy Policy</h1>
<p class="updated">Last updated: December 22, 2026</p>

<p>This Privacy Policy explains how Mindiology ("we", "our", "the app") handles information
when you use our iOS and Android apps, published by PT Mindiology Boga Lestari, Jakarta, Indonesia.</p>

<h2>1. Information we collect</h2>
<ul>
  <li><strong>Apple ID (Sign in with Apple)</strong> — When you choose to sign in, Apple
      provides us an anonymous user identifier and, at your discretion, your name and a
      relay or real email address. We do not receive your Apple password.</li>
  <li><strong>Google account (Sign in with Google)</strong> — When you choose to
      sign in with Google, Google shares your Google account ID, name and email address
      with the app. We do not receive your Google password.</li>
  <li><strong>Your Mindiology account</strong> — When you sign in, we keep an account on
      our server with your Apple or Google account ID, and your name and email address if
      the provider shares a verified one. This lets you see your order history on any
      device you sign in on.</li>
  <li><strong>Phone number</strong> — You may optionally enter a phone number at checkout
      so the restaurant can confirm your order; it is sent to our point-of-sale provider
      (ESB) with your order. If you choose to link your Mindiology membership, you confirm
      your number by sending a WhatsApp message to ESB, and we save the verified number and
      your member code on your account so your app orders count for your membership. We do
      not use your number for marketing or share it with other third parties.</li>
  <li><strong>Membership, points and rewards (optional)</strong> — If you link or join the
      Mindiology membership, your name, phone number and member code are held in our loyalty
      program, which ESB runs for us (ESB Loop). We keep a membership access token on our
      server so the app can show your points, tier, rewards and vouchers.</li>
  <li><strong>Birthday (optional)</strong> — If you add it, we save the day and month on your
      account, never the year. You can skip, change or remove it at any time. If you have
      linked a membership that already has a date of birth, we may update it there too.</li>
  <li><strong>Order data</strong> — Items, quantities, totals, branch, payment status and
      timestamps needed to fulfil your order. Orders placed while signed in are saved on
      your account so you can see your order history.</li>
  <li><strong>Device push notification token</strong> — Saved on your account and used
      to send order status updates, if you grant notification permission. We send news about
      promotions and rewards only if you turn on <em>Promotions &amp; offers</em> in the
      account menu. It is off by default and you can turn it off at any time.</li>
  <li><strong>App use</strong> — For signed-in accounts, we save the days you opened the app
      and any voucher or promo code used on an order, so we can see how the app is doing. If
      you are not signed in, we only add one to a daily total that is not linked to you or
      your phone.</li>
  <li><strong>Diagnostic data</strong> — Anonymised crash and performance data via
      Sentry to keep the app reliable. No personally identifiable information is sent
      by default.</li>
</ul>

<h2>2. What we do NOT collect</h2>
<ul>
  <li>We do not collect your location.</li>
  <li>We do not access your contacts, camera, microphone, photos, or calendar.</li>
  <li>We do not require any third-party messaging application. WhatsApp is only used if
      you choose to link a membership.</li>
  <li>We do not sell or rent any data to third parties.</li>
</ul>

<h2>3. How we use your information</h2>
<p>Only to: (a) authenticate you via Sign in with Apple or Sign in with Google, (b) place and fulfil your
order through our point-of-sale provider (ESB), (c) show your order history and, if you link
it, your membership, points and rewards, (d) send you order status notifications if enabled,
(e) send you promotions if you opt in, (f) offer birthday treats if you add your birthday, and
(g) understand how the app is used and improve it.</p>

<h2>4. Data retention</h2>
<p>Your Mindiology account and the order history saved on it are kept until you delete
your account. Order records are also retained by our point-of-sale provider (ESB) for as
long as required by Indonesian tax and consumer protection law. On-device data (cart,
cached user profile, phone number) is removed when you delete the app, log out,
or tap <em>Hapus Akun</em> (Delete Account) in the account menu.</p>

<h2>5. Account deletion</h2>
<p>You can delete your account at any time from inside the app: tap your avatar on Home
(or open the Profile tab in older versions) →
<em>Delete Account</em> (<em>Hapus Akun</em>). This deletes your Mindiology account, the
order history and push token saved on it, and all locally cached data, signs you out and
revokes the app's Sign in with Apple or Google access. Your loyalty membership, which also
works at our outlets, is separate and is not deleted automatically; email us to have it
removed. To request
deletion without the app, or deletion of order history from our backend, see
<a href="/delete-account">/delete-account</a> or email us at
<a href="mailto:hello@kamarasan.app">hello@kamarasan.app</a>.</p>

<h2>6. Children</h2>
<p>Mindiology is not directed to children under 13 and we do not knowingly
collect data from children.</p>

<h2>7. Contact</h2>
<p>Questions, data access requests, or deletion requests:
<a href="mailto:hello@kamarasan.app">hello@kamarasan.app</a>.</p>

<h2>8. Changes</h2>
<p>If we change this policy, we will update the date above and, for material
changes, notify you inside the app before the change takes effect.</p>
</body>
</html>`;

app.get('/privacy', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.type('html').send(PRIVACY_HTML);
});

// ═══════════════════════════════════════
// SUPPORT PAGE  (public — App Store "Support URL")
// ═══════════════════════════════════════

const SUPPORT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mindiology — Support</title>
<style>
  :root { color-scheme: light; }
  body { font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         max-width: 720px; margin: 40px auto; padding: 0 24px; color: #222; background: #FDF6EC; }
  h1 { font-size: 28px; margin-bottom: 4px; color: #1B5E3B; }
  h2 { font-size: 18px; margin-top: 32px; color: #1B5E3B; }
  a { color: #1B5E3B; }
  ul { padding-left: 20px; }
  li { margin: 6px 0; }
</style>
</head>
<body>
<h1>Mindiology Support</h1>
<p>Help for the Mindiology ordering app, published by PT Mindiology Boga Lestari, Jakarta, Indonesia.</p>

<h2>Contact us</h2>
<p>Email: <a href="mailto:hello@kamarasan.app">hello@kamarasan.app</a><br>
We usually reply within 1–2 business days. For an order in progress, please include
your order number or queue number (Nomor Antrian).</p>

<h2>Orders and payments</h2>
<ul>
  <li>Your queue number and order status are shown in the app under the Orders tab.</li>
  <li>If you paid but your order doesn't appear at the counter, show your queue number
      to the cashier or email us with your order number.</li>
  <li>For "Bayar di Kasir" (pay at cashier), show the QR code from the app at the counter.</li>
</ul>

<h2>Account</h2>
<ul>
  <li>Sign in with Apple or Google, or browse the menu without an account.</li>
  <li>To delete your account, tap your avatar on Home (or open the Profile tab in older versions) and tap "Delete Account" ("Hapus Akun").
      To request deletion without the app, or of server-side data, see
      <a href="/delete-account">Delete your account</a>.</li>
</ul>

<h2>Our branches</h2>
<ul>
  <li>Mindiology Coffee Emerald (Bintaro)</li>
  <li>Mindiology Coffee Danareksa</li>
  <li>Mindiology Coffee Fortune Padel</li>
  <li>Sandwicherie Lakeside</li>
  <li>Kamarasan Citra Garden</li>
</ul>

<p><a href="/privacy">Privacy Policy</a></p>
</body>
</html>`;

app.get('/support', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.type('html').send(SUPPORT_HTML);
});

// Account deletion web page — Google Play requires a web link (in the Data safety
// form) where users can request account and data deletion without the app.
const DELETE_ACCOUNT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mindiology — Delete your account</title>
<style>
  :root { color-scheme: light; }
  body { font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         max-width: 720px; margin: 40px auto; padding: 0 24px; color: #222; background: #FDF6EC; }
  h1 { font-size: 28px; margin-bottom: 4px; color: #1B5E3B; }
  h2 { font-size: 18px; margin-top: 32px; color: #1B5E3B; }
  a { color: #1B5E3B; }
  ul, ol { padding-left: 20px; }
  li { margin: 6px 0; }
  .id { margin-top: 48px; padding-top: 24px; border-top: 1px solid #e3d9c8; }
</style>
</head>
<body>
<h1>Delete your Mindiology account</h1>
<p>Mindiology is the ordering app for Mindiology Coffee, Sandwicherie Lakeside and Kamarasan,
published by PT Mindiology Boga Lestari, Jakarta, Indonesia.</p>

<h2>In the app</h2>
<ol>
  <li>Tap your avatar at the top left of Home (or open the <strong>Profile</strong> tab in older versions).</li>
  <li>Tap <strong>Delete Account</strong> and confirm.</li>
</ol>
<p>This deletes your Mindiology account and the order history saved on it, everything the app
stores on your phone (your profile, phone number, cart and order list), signs you out, and revokes
the app's access to your Sign in with Apple or Google account.</p>

<h2>Without the app</h2>
<p>Email <a href="mailto:hello@kamarasan.app?subject=Delete%20my%20Mindiology%20account">hello@kamarasan.app</a>
with the subject <em>"Delete my Mindiology account"</em> and include the phone number you used for orders.
We will confirm by email and complete the deletion within 30 days.</p>

<h2>What is deleted, and what we keep</h2>
<ul>
  <li><strong>Deleted:</strong> your name, email and phone number linked to the app, and your order history
      linked to that phone number.</li>
  <li><strong>Kept:</strong> sales records that Indonesian tax law requires us to retain (for example the
      transactions recorded at our cashiers), for the legally required period only.</li>
  <li><strong>Loyalty membership:</strong> it also works at our outlets, so it is not deleted automatically.
      Email us and we will remove it too.</li>
</ul>

<div class="id">
<h1>Hapus akun Mindiology</h1>
<h2>Di aplikasi</h2>
<ol>
  <li>Ketuk avatar di kiri atas Beranda (atau buka tab <strong>Profil</strong> di versi lama).</li>
  <li>Ketuk <strong>Hapus Akun</strong> dan konfirmasi.</li>
</ol>
<p>Akun Mindiology-mu beserta riwayat pesanan yang tersimpan di dalamnya akan dihapus, begitu juga
semua data aplikasi di ponselmu (profil, nomor telepon, keranjang, dan daftar pesanan). Kamu akan keluar,
dan akses aplikasi ke akun Apple atau Google-mu dicabut.</p>
<h2>Tanpa aplikasi</h2>
<p>Kirim email ke <a href="mailto:hello@kamarasan.app?subject=Hapus%20akun%20Mindiology">hello@kamarasan.app</a>
dengan subjek <em>"Hapus akun Mindiology"</em> dan sertakan nomor telepon yang kamu pakai untuk memesan.
Kami akan mengonfirmasi lewat email dan menyelesaikan penghapusan dalam 30 hari.</p>
<h2>Yang dihapus dan yang disimpan</h2>
<ul>
  <li><strong>Dihapus:</strong> nama, email, dan nomor telepon yang terhubung dengan aplikasi, serta riwayat
      pesanan yang terkait dengan nomor tersebut.</li>
  <li><strong>Disimpan:</strong> catatan penjualan yang wajib kami simpan menurut hukum pajak Indonesia,
      hanya selama jangka waktu yang diwajibkan.</li>
  <li><strong>Member loyalitas:</strong> juga berlaku di outlet kami, jadi tidak terhapus otomatis.
      Kirim email dan kami akan menghapusnya juga.</li>
</ul>
</div>

<p><a href="/privacy">Privacy Policy</a> · <a href="/support">Support</a></p>
</body>
</html>`;

app.get('/delete-account', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.type('html').send(DELETE_ACCOUNT_HTML);
});

// Accounts: /auth/apple, /auth/google, /me, /me/orders, /me/push-token
app.use(accountsRouter);
app.use(loyaltyRouter);
app.use(articlesRouter);
app.use(publicMenuRouter(esb));

// Convenience redirect if someone hits the root of the middleware domain.
app.get('/', (_req, res) => res.redirect(302, '/privacy'));

// Verification endpoint — only available in non-production for testing Sentry wiring.
// Hit GET /api/debug-sentry to confirm error reporting reaches the dashboard.
if (process.env.ESB_ENV !== 'production') {
  app.get('/api/debug-sentry', (_req, _res) => {
    throw new Error('Sentry verification: this is an intentional test error');
  });
}

// Sentry error handler — MUST be after all routes, before any other error middleware.
Sentry.setupExpressErrorHandler(app);

// Fallthrough error handler — sanitizes errors for the client.
// 4-arg signature is required so Express recognizes this as an error handler.
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = typeof err?.status === 'number' && err.status >= 400 ? err.status : 500;
  res.status(status).json({ error: true, message: 'Terjadi kesalahan. Silakan coba lagi.' });
});

const PORT = process.env.PORT || 3001;
migrate()
  .catch(err => {
    // Don't take ordering down if the database is unreachable: accounts just fail.
    console.error('[db] migration failed:', err?.message || err);
    Sentry.captureException(err, { tags: { context: 'db_migrate' } });
  })
  .finally(() => {
    app.listen(PORT, () => console.log(`Kamarasan API on :${PORT} (${process.env.ESB_ENV}) accounts=${accountsEnabled()}`));
  });
