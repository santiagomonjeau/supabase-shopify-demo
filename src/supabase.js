/**
 * Supabase access, split into two clients on purpose.
 *
 *   writeClient() -- service_role key, bypasses RLS. Only bin/sync.js uses it.
 *   readClient()  -- anon key, RLS grants SELECT and nothing else. This is what
 *                    the analyst agent's query layer runs on.
 *
 * The separation is the point: the analyst's read-only guarantee is enforced by
 * Postgres row-level security, not by an instruction in a prompt that a clever
 * question could talk its way around.
 */

import { createClient } from '@supabase/supabase-js';

import { supabaseReadConfig, supabaseWriteConfig } from './config.js';

const CLIENT_OPTIONS = {
  auth: { persistSession: false, autoRefreshToken: false },
  // We only use PostgREST. Nothing here needs realtime or storage.
  db: { schema: 'public' },
};

let _write = null;
let _read = null;

export function writeClient() {
  if (!_write) {
    const { url, key } = supabaseWriteConfig();
    _write = createClient(url, key, CLIENT_OPTIONS);
  }
  return _write;
}

export function readClient() {
  if (!_read) {
    // supabaseReadConfig() refuses a secret key in the publishable slot, so a
    // mixed-up .env fails loudly here rather than quietly reading with RLS off.
    const { url, key } = supabaseReadConfig();
    _read = createClient(url, key, CLIENT_OPTIONS);
  }
  return _read;
}

export class SupabaseError extends Error {
  constructor(message, { table, cause } = {}) {
    super(message);
    this.name = 'SupabaseError';
    this.table = table;
    this.cause = cause;
  }
}

/** PostgREST rejects very large payloads; chunk to stay well inside limits. */
const CHUNK_SIZE = 500;

function chunk(rows, size = CHUNK_SIZE) {
  const out = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

/**
 * Deduplicate rows by their natural key, keeping the last occurrence.
 *
 * Postgres refuses an INSERT ... ON CONFLICT that touches the same key twice in
 * one statement ("cannot affect row a second time"). Shopify can legitimately
 * hand us the same id twice across pages when a record is edited mid-sync, so
 * this is a real failure, not a theoretical one.
 */
export function dedupeByKey(rows, key = 'shopify_id') {
  const seen = new Map();
  for (const row of rows) seen.set(row[key], row);
  return [...seen.values()];
}

/**
 * Upsert rows on their natural key. This is what makes re-running the sync
 * update instead of duplicate.
 *
 * Returns the number of rows written.
 */
export async function upsertAll(table, rows, { conflictKey = 'shopify_id', client = writeClient() } = {}) {
  const unique = dedupeByKey(rows, conflictKey);
  if (unique.length === 0) return 0;

  let written = 0;

  for (const batch of chunk(unique)) {
    const { error, count } = await client
      .from(table)
      .upsert(batch, { onConflict: conflictKey, ignoreDuplicates: false, count: 'exact' });

    if (error) {
      throw new SupabaseError(
        `Failed to upsert ${batch.length} row(s) into "${table}": ${error.message}` +
          (error.hint ? `\nHint: ${error.hint}` : '') +
          (error.code === '42P01'
            ? `\nThe table does not exist. Run supabase/schema.sql in the Supabase SQL Editor first.`
            : ''),
        { table, cause: error }
      );
    }
    written += count ?? batch.length;
  }

  return written;
}

/** Open a sync_runs row. Returns its id. */
export async function startSyncRun(client = writeClient()) {
  const { data, error } = await client
    .from('sync_runs')
    .insert({ status: 'running' })
    .select('id')
    .single();

  if (error) {
    throw new SupabaseError(
      `Could not open a sync run: ${error.message}` +
        (error.code === '42P01'
          ? `\nRun supabase/schema.sql in the Supabase SQL Editor first.`
          : ''),
      { table: 'sync_runs', cause: error }
    );
  }
  return data.id;
}

/** Close a sync_runs row with counts, or with the failure reason. */
export async function finishSyncRun(id, patch, client = writeClient()) {
  const { error } = await client
    .from('sync_runs')
    .update({ finished_at: new Date().toISOString(), ...patch })
    .eq('id', id);

  // A bookkeeping failure must not mask the real error from the caller.
  if (error) console.error(`Warning: could not close sync run ${id}: ${error.message}`);
}

/** Timestamp of the last successful sync, or null. Drives incremental sync. */
export async function lastSuccessfulSyncAt(client = writeClient()) {
  const { data, error } = await client
    .from('sync_runs')
    .select('finished_at')
    .eq('status', 'success')
    .order('finished_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) return null;
  return data?.finished_at ?? null;
}
