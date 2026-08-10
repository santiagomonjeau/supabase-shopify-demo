/**
 * Central config. Every secret enters the process here and nowhere else.
 *
 * Design note: config is validated *per capability*, not all at once. The sync
 * job needs the Shopify token and the Supabase service-role key; the analyst
 * agent's query layer needs only the anon key. Splitting the checks means the
 * read-only path never has a reason to hold a write credential.
 */

import { config as loadDotenv } from 'dotenv';

loadDotenv();

class ConfigError extends Error {
  constructor(missing, hint) {
    super(
      `Missing required environment variable(s): ${missing.join(', ')}\n` +
        `${hint}\n` +
        `Copy .env.example to .env and fill in the blanks. See README.md.`
    );
    this.name = 'ConfigError';
  }

  /** For problems where the variable is set but wrong, not absent. */
  static invalid(message) {
    const error = new ConfigError(['-'], '');
    error.message = `${message}\nSee .env.example and README.md.`;
    return error;
  }
}

function require_(keys, hint) {
  const missing = keys.filter((k) => !process.env[k] || !process.env[k].trim());
  if (missing.length) throw new ConfigError(missing, hint);
  return Object.fromEntries(keys.map((k) => [k, process.env[k].trim()]));
}

/** Credentials for reading the Shopify Admin GraphQL API. */
export function shopifyConfig() {
  const env = require_(
    ['SHOPIFY_STORE_DOMAIN', 'SHOPIFY_ADMIN_ACCESS_TOKEN'],
    'The sync job cannot reach Shopify without a store domain and an Admin API access token.'
  );
  const domain = env.SHOPIFY_STORE_DOMAIN.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const apiVersion = (process.env.SHOPIFY_API_VERSION || '2026-07').trim();
  return {
    domain,
    accessToken: env.SHOPIFY_ADMIN_ACCESS_TOKEN,
    apiVersion,
    graphqlUrl: `https://${domain}/admin/api/${apiVersion}/graphql.json`,
  };
}

// This project uses the current Supabase API key format only -- `sb_secret_…`
// and `sb_publishable_…`. The legacy service_role / anon JWTs are deliberately
// not supported: those keys can only be rotated wholesale, whereas the current
// format can be named, rotated and revoked one key at a time.
const SECRET_PREFIX = 'sb_secret_';
const PUBLISHABLE_PREFIX = 'sb_publishable_';

/**
 * Normalise the Supabase project URL.
 *
 * The dashboard shows several URLs and it is easy to copy the REST endpoint
 * (`https://<ref>.supabase.co/rest/v1/`) instead of the project URL. supabase-js
 * appends `/rest/v1/` itself, so the doubled path yields PGRST125 "Invalid path
 * specified in request URL" on every single call -- an error that looks like a
 * permissions problem and sends you hunting in the wrong place.
 */
export function normaliseSupabaseUrl(raw) {
  let url = String(raw).trim().replace(/\/+$/, '');
  url = url.replace(/\/(rest|auth|storage|realtime)\/v1$/i, '');
  if (!/^https?:\/\//.test(url)) {
    throw ConfigError.invalid(`SUPABASE_URL must start with https:// (got ${JSON.stringify(raw)}).`);
  }
  return url;
}

/**
 * The one mistake that would silently void the read-only guarantee is a secret
 * key sitting in the publishable slot: everything keeps working, but RLS is
 * bypassed and nothing looks wrong. So both keys are checked by prefix, in both
 * directions, before either client is constructed.
 */
export function assertPublishableKey(key, varName = 'SUPABASE_PUBLISHABLE_KEY') {
  if (key.startsWith(SECRET_PREFIX)) {
    throw ConfigError.invalid(
      `${varName} contains a SECRET key (${SECRET_PREFIX}…).\n` +
        `A secret key bypasses row-level security, which would silently void the ` +
        `analyst agent's read-only guarantee. Use the publishable key instead.`
    );
  }
  if (!key.startsWith(PUBLISHABLE_PREFIX)) {
    throw ConfigError.invalid(
      `${varName} does not look like a Supabase publishable key (expected ${PUBLISHABLE_PREFIX}…).\n` +
        `Legacy anon JWTs are not supported. Copy the publishable key from ` +
        `Project Settings > API Keys.`
    );
  }
}

export function assertSecretKey(key, varName = 'SUPABASE_SECRET_KEY') {
  if (key.startsWith(PUBLISHABLE_PREFIX)) {
    throw ConfigError.invalid(
      `${varName} contains a PUBLISHABLE key (${PUBLISHABLE_PREFIX}…).\n` +
        `The sync job needs write access. Use a secret key instead.`
    );
  }
  if (!key.startsWith(SECRET_PREFIX)) {
    throw ConfigError.invalid(
      `${varName} does not look like a Supabase secret key (expected ${SECRET_PREFIX}…).\n` +
        `Legacy service_role JWTs are not supported. Create one under ` +
        `Project Settings > API Keys > Secret keys.`
    );
  }
}

/** Write credentials. Only the sync job should ever call this. */
export function supabaseWriteConfig() {
  const env = require_(
    ['SUPABASE_URL', 'SUPABASE_SECRET_KEY'],
    'The sync job writes with a secret key, which bypasses RLS.'
  );
  assertSecretKey(env.SUPABASE_SECRET_KEY);
  return {
    url: normaliseSupabaseUrl(env.SUPABASE_URL),
    key: env.SUPABASE_SECRET_KEY,
    keyName: 'SUPABASE_SECRET_KEY',
  };
}

/** Read credentials. Used by the query layer behind the analyst agent. */
export function supabaseReadConfig() {
  const env = require_(
    ['SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY'],
    'The query layer reads with the publishable key; it resolves to the anon role, ' +
      'which RLS grants SELECT and nothing else.'
  );
  assertPublishableKey(env.SUPABASE_PUBLISHABLE_KEY);
  return {
    url: normaliseSupabaseUrl(env.SUPABASE_URL),
    key: env.SUPABASE_PUBLISHABLE_KEY,
    keyName: 'SUPABASE_PUBLISHABLE_KEY',
  };
}

/** Presentation settings. Both have safe defaults, so neither is required. */
export function reportConfig() {
  return {
    timezone: (process.env.REPORT_TIMEZONE || 'UTC').trim(),
    currency: (process.env.REPORT_CURRENCY || 'USD').trim().toUpperCase(),
  };
}

export { ConfigError };
