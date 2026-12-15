// constants/config.ts — Feature flags and app configuration

// Determine environment from Expo env var or default to staging
// Release builds (and EAS Update bundles, which don't get eas.json's build env)
// default to production; only dev builds default to staging.
const ENV = (process.env.EXPO_PUBLIC_ENV || (__DEV__ ? 'staging' : 'production')) as 'staging' | 'production';

const ENV_CONFIG = {
  staging: {
    ESB_COMPANY_CODE: 'SAE',
    ESB_DEFAULT_BRANCH: 'MDOUT',
    ESB_BASE_URL: 'https://stg7.esb.co.id/api-ezo/web',
    API_BASE_URL: 'https://api-staging.kamarasan.app',
  },
  production: {
    ESB_COMPANY_CODE: 'MBLA',
    ESB_DEFAULT_BRANCH: 'MCE',
    ESB_BASE_URL: 'https://eso-api.esb.co.id',
    API_BASE_URL: 'https://mindiologycoffee-production.up.railway.app',
  },
};

// Public legal pages served by the Railway middleware (also set in App Store Connect)
export const PRIVACY_POLICY_URL = 'https://mindiologycoffee-production.up.railway.app/privacy';
export const SUPPORT_URL = 'https://mindiologycoffee-production.up.railway.app/support';

/**
 * Google Sign-In OAuth client IDs (Google Cloud project "Mindiology", mindiology-517512,
 * on rochmanofenna@gmail.com). The iOS client's reversed ID is the iosUrlScheme of the
 * google-signin plugin in app.json; keep them in sync. The web client ID is for the
 * server to verify Google sign-ins later. These IDs are public, not secrets.
 */
export const GOOGLE_IOS_CLIENT_ID = '854829252512-39mqe4rjpnhartuga9hkofean16nhm0q.apps.googleusercontent.com';
export const GOOGLE_WEB_CLIENT_ID = '854829252512-6c0mq1cindpg06gvqk90j5bovhjrhovd.apps.googleusercontent.com';

export const CONFIG = {
  // Current environment
  ENV,
  ...ENV_CONFIG[ENV],

  // Flip to true when ESB order submission is unblocked
  REAL_ORDERS_ENABLED: true,
  /**
   * Table reservations. OFF for 1.0: the app's payload never matched ESB's
   * /qsv1/reservation/transaction schema (ESB wants `pax`, likely name/phone too),
   * so every booking failed. Re-enable once ESB confirms the payload.
   */
  RESERVATIONS_ENABLED: false,

  // Simulated order delay in ms (staging only)
  SIMULATED_ORDER_DELAY: 1500,

  // ESB environment — matches ENV
  ESB_ENV: ENV,

  // Google Places API key (restrict to bundle ID in Google Console)
  GOOGLE_PLACES_API_KEY: process.env.EXPO_PUBLIC_GOOGLE_PLACES_KEY || '',
} as const;
