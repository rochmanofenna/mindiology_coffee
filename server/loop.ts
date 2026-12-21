// server/loop.ts — ESB Loop Lite API client (loyalty: points, tier, rewards).
// Docs: https://developers.esb.co.id/loop/  ·  Credentials: Loop CMS → Settings →
// Security & Access → Open API Credential (ESB_LOOP_CLIENT_ID / ESB_LOOP_CLIENT_SECRET).
//
// Every public request carries X-Signature:
//   Base64( TIMESTAMP : HMAC_SHA256(METHOD:REQUEST_URL:SHA256(body without whitespace):TIMESTAMP, secret) : CLIENT_ID )
// The secret never leaves this server.
import crypto from 'node:crypto';

const LOOP_BASE = process.env.ESB_LOOP_BASE_URL || 'https://loop-lite.esb.co.id/api/web';
const TIMEOUT = 20_000;

export const loopConfigured = () =>
  !!(process.env.ESB_LOOP_CLIENT_ID && process.env.ESB_LOOP_CLIENT_SECRET);

/** What the signature's REQUEST_URL covers. ESB's example signs the bare path ("/app/auth/login"). */
type UrlMode = 'path' | 'pathWithQuery' | 'full';
let urlMode: UrlMode = (process.env.ESB_LOOP_SIGN_URL as UrlMode) || 'path';
/** How the body is normalized before hashing. ESB's docs strip all whitespace; fall back to the raw body. */
type BodyMode = 'stripped' | 'raw';
let bodyMode: BodyMode = 'stripped';

const sha256Hex = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

export function loopSignature(method: string, requestUrl: string, rawBody: string, ts = Math.floor(Date.now() / 1000), mode: BodyMode = 'stripped') {
  const id = process.env.ESB_LOOP_CLIENT_ID || '';
  const secret = process.env.ESB_LOOP_CLIENT_SECRET || '';
  const hashedBody = sha256Hex(mode === 'raw' ? rawBody : rawBody.replace(/\s+/g, ''));
  const toSign = `${method.toUpperCase()}:${requestUrl}:${hashedBody}:${ts}`;
  const sig = crypto.createHmac('sha256', secret).update(toSign, 'utf8').digest('hex');
  return Buffer.from(`${ts}:${sig}:${id}`, 'utf8').toString('base64');
}

function signedUrl(mode: UrlMode, path: string, query: string) {
  if (mode === 'full') return `${LOOP_BASE}${path}${query}`;
  if (mode === 'pathWithQuery') return `${path}${query}`;
  return path;
}

export class LoopError extends Error {
  constructor(message: string, public status: number, public body?: unknown) { super(message); }
}

/**
 * Call Loop. `path` is relative to the API base, e.g. "/app/brand".
 * Pass `bearer` for member endpoints (token from /app/auth/login or the WhatsApp OTP status).
 */
export async function loopRequest<T = any>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  opts: { query?: Record<string, string | number | undefined>; body?: unknown; bearer?: string; mode?: UrlMode } = {},
): Promise<T> {
  if (!loopConfigured()) throw new LoopError('ESB Loop is not configured', 503);
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.query || {})) if (v !== undefined && v !== '') qs.set(k, String(v));
  const query = qs.toString() ? `?${qs}` : '';
  const raw = opts.body === undefined ? '' : JSON.stringify(opts.body);
  const send = async (bm: BodyMode) => {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Signature': loopSignature(method, signedUrl(opts.mode || urlMode, path, query), raw, undefined, bm),
    };
    if (raw) headers['Content-Type'] = 'application/json';
    if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
    const r = await fetch(`${LOOP_BASE}${path}${query}`, {
      method, headers, body: raw || undefined, signal: AbortSignal.timeout(TIMEOUT),
    });
    const data: any = await r.json().catch(() => ({}));
    if (!r.ok || (typeof data?.code === 'number' && data.code >= 400)) {
      const status = r.ok ? Number(data.code) : r.status;
      throw new LoopError(data?.message || `ESB Loop ${status}`, status, data);
    }
    return data;
  };

  let data: any;
  try {
    data = await send(bodyMode);
  } catch (err: any) {
    // A body whose whitespace matters to ESB's hash: retry once the other way, keep what works.
    if (raw && /\s/.test(raw) && (err?.status === 401 || err?.status === 403)) {
      const other: BodyMode = bodyMode === 'stripped' ? 'raw' : 'stripped';
      try {
        data = await send(other);
        bodyMode = other;
      } catch (err2: any) {
        console.warn(`[loop] ${method} ${path} → ${err2?.status} ${String(err2?.message).slice(0, 160)}`);
        throw err2;
      }
    } else {
      console.warn(`[loop] ${method} ${path} → ${err?.status} ${String(err?.message).slice(0, 160)}`);
      throw err;
    }
  }
  return (data?.data ?? data) as T;
}

/**
 * Connection check: one signed, read-only request (brand list). If ESB rejects the
 * default signing form, try the other REQUEST_URL forms and keep the one that works.
 * Cached for 10 minutes so the health endpoint never hammers ESB.
 */
let lastCheck: { at: number; result: { ok: boolean; status?: number; mode?: UrlMode; message?: string } } | null = null;

/** Signed POST probe (read-only: asks whether a dummy number is a member). */
export async function loopPostCheck(kind: 'phone' | 'otp' = 'phone', variant: { v?: string; redirect?: string; lang?: string } = {}) {
  if (!loopConfigured()) return { ok: false, message: 'not configured' };
  try {
    const d = kind === 'otp'
      // Creates an unused WhatsApp code (expires on its own); shows whether linking can start.
      ? await loopRequest<any>('POST', variant.v === '1' ? '/app/whatsapp/generate-otp' : '/app/whatsapp/generate-otp-v2', {
          body: {
            requestText: 'Hai! Saya ingin menghubungkan akun Mindiology saya.', responseText: 'Verifikasi berhasil.',
            ...(variant.redirect === 'none' ? {} : { redirectUrl: variant.redirect === 'https' ? 'https://mindiologycoffee-production.up.railway.app/' : 'kamarasan://' }),
            type: 'FL',
            ...(variant.lang === 'none' ? {} : { language: 'id' }),
          },
        }).then(x => ({ status: x?.otpMessageUrl ? 'URL_OK' : 'NO_URL' }))
      : await loopRequest<any>('POST', '/app/auth/validate-phone-number', { body: { countryCode: '+62', phoneNumber: '81200000000' } });
    return { ok: true, bodyMode, status: d?.status ?? null };
  } catch (err: any) {
    return { ok: false, bodyMode, status: err?.status, message: String(err?.message || err).slice(0, 200), detail: err?.body?.message ?? null };
  }
}

export async function loopCheck(force = false) {
  if (!loopConfigured()) return { ok: false, message: 'not configured' };
  if (!force && lastCheck && Date.now() - lastCheck.at < 10 * 60_000) return lastCheck.result;
  const modes: UrlMode[] = [urlMode, ...(['path', 'pathWithQuery', 'full'] as UrlMode[]).filter(m => m !== urlMode)];
  let result: { ok: boolean; status?: number; mode?: UrlMode; message?: string } = { ok: false };
  for (const mode of modes) {
    try {
      await loopRequest('GET', '/app/brand', { query: { page: 1, perPage: 1 }, mode });
      urlMode = mode;
      result = { ok: true, mode };
      break;
    } catch (err: any) {
      result = { ok: false, status: err?.status, mode, message: String(err?.message || err).slice(0, 160) };
      if (err?.status !== 401 && err?.status !== 403) break; // not a signature problem: stop trying
    }
  }
  lastCheck = { at: Date.now(), result };
  return result;
}
