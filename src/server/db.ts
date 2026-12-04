// The web (HTTP) client is the one that runs in Expo Hosting's Workers runtime.
import { createClient } from "@libsql/client/web";

let client: ReturnType<typeof createClient> | undefined;
// Created on first request: Expo Hosting loads this module at deploy time, before env vars exist.
export const db = () => {
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) throw new Error("TURSO_DATABASE_URL is not set on the server");
  return (client ??= createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN }));
};

// The tables, for Expo Hosting (below) and server.ts alike, so tests run on production's schema.
// IDs are text: a phone names a store or product it adds with a UUID it makes, offline or not, and the
// server keeps it; rows from before then keep their numbers, as text ("1").
// No foreign keys: Turso's HTTP connections don't keep PRAGMA foreign_keys, so the API checks references itself.
const TABLES: Record<string, string> = {
  products: 'id TEXT PRIMARY KEY, name TEXT NOT NULL',
  stores: 'id TEXT PRIMARY KEY, name TEXT NOT NULL',
  stock: 'store_id TEXT NOT NULL, product_id TEXT NOT NULL, count INTEGER NOT NULL CHECK (count >= 0), PRIMARY KEY (store_id, product_id)',
  // Each +/− (and typed count, sent as its difference) a device queued, by the ID it made: a resend is
  // applied once. Also the stock history; `at` is when the server took it.
  stock_changes: 'id TEXT PRIMARY KEY, store_id TEXT NOT NULL, product_id TEXT NOT NULL, delta INTEGER NOT NULL, at INTEGER NOT NULL',
  // The highest number each list has deleted, so an old build's add (numbered) never reuses it.
  retired: 'list TEXT PRIMARY KEY, n INTEGER NOT NULL',
  // One row per approved Square account.
  // shortcut: tokens are unencrypted; encrypt them before more stores connect.
  square_connections: 'merchant_id TEXT PRIMARY KEY, access_token TEXT NOT NULL, refresh_token TEXT NOT NULL, expires_at TEXT NOT NULL, connected_at INTEGER NOT NULL',
  // One row per approved Clover merchant. `expires_at` is the access token's, in Unix seconds; 0 for a token the
  // merchant made in their own dashboard (no refresh token), which doesn't expire.
  // shortcut: tokens are unencrypted; encrypt them before more stores connect.
  clover_connections: 'merchant_id TEXT PRIMARY KEY, access_token TEXT NOT NULL, refresh_token TEXT NOT NULL, expires_at INTEGER NOT NULL, connected_at INTEGER NOT NULL',
};
export const SCHEMA = Object.entries(TABLES).map(([t, cols]) => `CREATE TABLE IF NOT EXISTS ${t} (${cols})`);

// Creates the tables, and rebuilds any from before text IDs (integer `id` or `store_id`) with its rows,
// in one transaction; TEXT columns store the old numbers as text.
// shortcut: two server instances migrating at once both copy the same rows; fine for a one-time move.
export async function migrate(db: { batch: Client['batch']; execute: Client['execute'] }) {
  await db.batch(SCHEMA, 'write');
  const old = [];
  for (const [t, cols] of Object.entries(TABLES)) {
    if (t === 'retired') continue;
    const key = t === 'products' || t === 'stores' ? 'id' : 'store_id';
    const rs = await db.execute({ sql: `SELECT type FROM pragma_table_info('${t}') WHERE name = ?`, args: [key] });
    if (String(rs.rows[0]?.type).toUpperCase() !== 'INTEGER') continue;
    // AUTOINCREMENT's high-water mark goes with the table: keep it, so a deleted number stays retired.
    if (t === 'products' || t === 'stores') old.push(`INSERT INTO retired SELECT name, seq FROM sqlite_sequence WHERE name = '${t}' ON CONFLICT DO UPDATE SET n = max(n, excluded.n)`);
    old.push(`CREATE TABLE ${t}_text (${cols})`, `INSERT INTO ${t}_text SELECT * FROM ${t}`, `DROP TABLE ${t}`, `ALTER TABLE ${t}_text RENAME TO ${t}`);
  }
  if (old.length) await db.batch(old, 'write');
}
type Client = ReturnType<typeof createClient>;

let schema: Promise<unknown> | undefined;
// Create tables once per server instance; a failed attempt is retried on the next request.
export const ready = () =>
  (schema ??= migrate(db()).catch((e) => {
      schema = undefined;
      throw e;
    }));
