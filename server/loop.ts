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

const sha256Hex = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

export function loopSignature(method: string, requestUrl: string, rawBody: string, ts = Math.floor(Date.now() / 1000)) {
  const id = process.env.ESB_LOOP_CLIENT_ID || '';
  const secret = process.env.ESB_LOOP_CLIENT_SECRET || '';
  const hashedBody = sha256Hex(rawBody.replace(/\s+/g, ''));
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
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Signature': loopSignature(method, signedUrl(opts.mode || urlMode, path, query), raw),
  };
  if (raw) headers['Content-Type'] = 'application/json';
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;

  const r = await fetch(`${LOOP_BASE}${path}${query}`, {
    method, headers, body: raw || undefined, signal: AbortSignal.timeout(TIMEOUT),
  });
  const data: any = await r.json().catch(() => ({}));
  if (!r.ok || (typeof data?.code === 'number' && data.code >= 400)) {
    throw new LoopError(data?.message || `ESB Loop ${r.status}`, r.status, data);
  }
  return (data?.data ?? data) as T;
}

/**
 * Connection check: one signed, read-only request (brand list). If ESB rejects the
 * default signing form, try the other REQUEST_URL forms and keep the one that works.
 * Cached for 10 minutes so the health endpoint never hammers ESB.
 */
let lastCheck: { at: number; result: { ok: boolean; status?: number; mode?: UrlMode; message?: string } } | null = null;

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
