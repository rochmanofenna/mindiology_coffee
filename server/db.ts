// ─── server/db.ts ─── Postgres connection + schema ───
// Accounts are optional: without DATABASE_URL the server runs exactly as before
// (stateless ESB proxy) and the /auth + /me routes answer 503 ACCOUNTS_DISABLED.
import { Pool } from 'pg';

const DATABASE_URL = process.env.DATABASE_URL;

// TLS for every remote database (Supabase, Railway's public proxy); none for
// localhost or Railway's private network. sslmode is stripped from the URL
// because pg lets it override the `ssl` option below, which would make it
// reject Supabase's own certificate authority.
function poolConfig(url: string) {
  const local = /@(localhost|127\.0\.0\.1|[^/@:]+\.railway\.internal)[:/]/.test(url);
  const connectionString = url.replace(/([?&])sslmode=[^&]*&?/, '$1').replace(/[?&]$/, '');
  return {
    connectionString,
    ssl: local ? undefined : { rejectUnauthorized: false },
    max: 5,
  };
}

export const pool: Pool | null = DATABASE_URL ? new Pool(poolConfig(DATABASE_URL)) : null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  apple_sub       text UNIQUE,
  google_sub      text UNIQUE,
  email           text,
  name            text,
  phone           text,
  esb_member_code text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  last_login_at   timestamptz
);

CREATE TABLE IF NOT EXISTS orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  esb_order_id     text UNIQUE NOT NULL,
  user_id          uuid REFERENCES users(id) ON DELETE CASCADE,
  branch_code      text,
  mode             text,
  payment_method   text,
  total            numeric,
  items            jsonb NOT NULL DEFAULT '[]'::jsonb,
  esb_status       text,
  payment_status   text,
  payment_date     text,
  flag_push_to_pos boolean,
  queue_num        text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_user_created_idx ON orders (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS push_tokens (
  token      text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform   text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS push_tokens_user_idx ON push_tokens (user_id);

-- 1.0.2: optional birthday (day + month only, no year)
ALTER TABLE users ADD COLUMN IF NOT EXISTS birth_day smallint;
ALTER TABLE users ADD COLUMN IF NOT EXISTS birth_month smallint;

-- 1.0.2: ESB Loop member session (from Loop's WhatsApp check) and the phone's country code
ALTER TABLE users ADD COLUMN IF NOT EXISTS loop_token text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_country text;

-- 1.0.2: explicit opt-in to promotional notifications (App Store guideline 4.5.4)
ALTER TABLE users ADD COLUMN IF NOT EXISTS promo_opt_in boolean NOT NULL DEFAULT false;

-- Marketing numbers: which signed-in accounts opened the app, one row per account per day (WIB)
CREATE TABLE IF NOT EXISTS app_opens (
  user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day      date NOT NULL,
  platform text,
  PRIMARY KEY (user_id, day)
);
CREATE INDEX IF NOT EXISTS app_opens_day_idx ON app_opens (day);

-- Opens without an account: a plain daily count, nothing that identifies a person or device
CREATE TABLE IF NOT EXISTS guest_opens (
  day   date PRIMARY KEY,
  opens integer NOT NULL DEFAULT 0
);

-- Voucher, member benefit or promo code used on an order
ALTER TABLE orders ADD COLUMN IF NOT EXISTS voucher_kind text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS voucher_code text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS voucher_discount numeric;
`;

/** Create tables if they don't exist. Safe to run on every start. */
export async function migrate(): Promise<void> {
  if (!pool) return;
  await pool.query(SCHEMA);
}

export const accountsEnabled = () => !!pool && !!process.env.SESSION_SECRET;
