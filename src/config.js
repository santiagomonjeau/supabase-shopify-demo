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

/** Write credentials. Only the sync job should ever call this. */
export function supabaseWriteConfig() {
  const env = require_(
    ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'],
    'The sync job writes with the service-role key so it can bypass RLS.'
  );
  return { url: env.SUPABASE_URL, key: env.SUPABASE_SERVICE_ROLE_KEY };
}

/** Read credentials. Used by the query layer behind the analyst agent. */
export function supabaseReadConfig() {
  const env = require_(
    ['SUPABASE_URL', 'SUPABASE_ANON_KEY'],
    'The query layer reads with the anon key; RLS grants it SELECT and nothing else.'
  );
  return { url: env.SUPABASE_URL, key: env.SUPABASE_ANON_KEY };
}

/** Presentation settings. Both have safe defaults, so neither is required. */
export function reportConfig() {
  return {
    timezone: (process.env.REPORT_TIMEZONE || 'UTC').trim(),
    currency: (process.env.REPORT_CURRENCY || 'USD').trim().toUpperCase(),
  };
}

export { ConfigError };
