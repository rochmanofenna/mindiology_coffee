// server/articles.ts — latest articles from mindiology.com for the app's Home screen.
// The website keeps them in its own Supabase project. We read it with the same public
// (anon / publishable) key the website uses in the browser: never a service_role key.
import express from 'express';
import * as Sentry from '@sentry/node';

export const articlesRouter = express.Router();

const DB_URL = () => (process.env.WEBSITE_SUPABASE_URL || 'https://dvcagbfrhkmxrymjlznu.supabase.co').replace(/\/$/, '');
const KEY = () => process.env.WEBSITE_SUPABASE_KEY || '';
const SITE = 'https://mindiology.com';
const TTL = 10 * 60_000;
const RETRY = 60_000; // after a failure, leave the website alone for a minute

let cache: { until: number; data: any[] } = { until: 0, data: [] };

export function toArticle(a: any) {
  if (!a?.slug || !a?.title) return null;
  const image = String(a.image_url || '');
  return {
    id: String(a.id ?? a.slug),
    title: String(a.title).trim().slice(0, 160),
    category: String(a.category || '').slice(0, 40),
    imageUrl: image.startsWith('https://') ? image : '',
    date: a.created_at || null,
    url: `${SITE}/article/${encodeURIComponent(a.slug)}`,
  };
}

// GET /api/articles → { data: [...] }. Never fails: Home just hides the row when it's empty.
articlesRouter.get('/api/articles', async (_req, res) => {
  if (KEY() && Date.now() >= cache.until) {
    try {
      const q = 'select=id,title,slug,category,image_url,created_at&status=eq.published&order=created_at.desc&limit=6';
      const r = await fetch(`${DB_URL()}/rest/v1/articles?${q}`, {
        headers: { apikey: KEY(), accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) throw new Error(`articles: website answered ${r.status}`);
      const rows = await r.json();
      cache = { until: Date.now() + TTL, data: (Array.isArray(rows) ? rows : []).map(toArticle).filter(Boolean) };
    } catch (err) {
      cache = { until: Date.now() + RETRY, data: cache.data }; // keep showing the last good list
      Sentry.captureException(err, { tags: { context: 'articles' } });
    }
  }
  res.json({ data: cache.data });
});
