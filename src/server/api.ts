/// <reference types="node" />
// The Exact app's REST API. Expo Hosting serves it at /api/* (src/app/api/[...path]+api.ts);
// server.ts serves it on 127.0.0.1:8787 for local dev and Exact's tests.
import type { Client } from '@libsql/client/web';
import { createHash, timingSafeEqual } from 'node:crypto';

const MAX_COUNT = 1_000_000;
// Products at a store with this many or fewer count as low; app.contract's `isLow` matches.
const LOW = 3;
const isId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const sha = (s: string) => createHash('sha256').update(s).digest();

// The web app's page may be another origin (local dev): every answer, and the preflight, allows it.
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, DELETE' };
const send = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });
const REMOVED = 'That product or store was removed. The list is up to date now.';
const removed = () => send({ error: REMOVED }, 409);
const BOTH_EXIST = 'EXISTS (SELECT 1 FROM stores WHERE id = ?1) AND EXISTS (SELECT 1 FROM products WHERE id = ?2)';

// Builds already on phones read row IDs as numbers and refuse a list with any other, so a list they
// ask for (no `?ids=text`) leaves out the stores and products added by UUID, until they update.
const forOld = <T extends { id: unknown }>(rows: T[], old: boolean) =>
  old ? rows.filter((r) => /^\d+$/.test(String(r.id))).map((r) => ({ ...r, id: Number(r.id) })) : rows.map((r) => ({ ...r, id: String(r.id) }));

// Each name with how many products are out (0) and low (1–3) there; products answer 0 for both.
// Old builds' totals count only the products they see.
const names = async (db: Client, list: List, old: boolean) =>
  forOld(
    (
      await db.execute(
        list === 'stores'
          ? `SELECT s.id, s.name,
               coalesce(sum(p.id IS NOT NULL AND coalesce(st.count, 0) = 0), 0) AS out,
               coalesce(sum(p.id IS NOT NULL AND coalesce(st.count, 0) BETWEEN 1 AND ${LOW}), 0) AS low
             FROM stores s LEFT JOIN products p ON ${old ? "p.id NOT GLOB '*[^0-9]*'" : '1'} LEFT JOIN stock st ON st.store_id = s.id AND st.product_id = p.id
             GROUP BY s.id ORDER BY s.name`
          : 'SELECT id, name, 0 AS out, 0 AS low FROM products ORDER BY name',
      )
    ).rows.map((r) => ({ id: r.id, name: String(r.name), out: Number(r.out), low: Number(r.low) })),
    old,
  );

type List = 'products' | 'stores';
// A change's ID, and a store's or product's: a UUID a phone made, or a number from before (as text).
const isKey = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{1,64}$/.test(v);
// Builds already on phones send row IDs as numbers.
const keyOf = (v: unknown) => (isId(v) ? String(v) : isKey(v) ? v : undefined);
const INVALID = 'Invalid request.';
const taken = (name: string) => `“${name}” is already on the list.`;

type Applied = { r: 'applied' } | { r: 'refused'; error: string } | { r: 'unknown' };
// One change from a device's outbox, applied at most once by its ID: `applied` the first time and on
// every resend after a lost reply, `refused` (the device drops it and says why), or `unknown` for a kind
// this server doesn't handle yet (a newer app), which the device keeps and resends.
// - adjust: adds its delta (a typed count is sent as one too: the typed number less the one shown).
// - add: a new store or product, whose ID is the change's (a UUID the device made); a name already on
//   the list, in any case, is refused.
async function applyChange(db: Client, c: Record<string, unknown>): Promise<Applied> {
  if (!isKey(c.id)) return { r: 'refused', error: INVALID };
  const { id } = c;
  if (c.kind === 'add') {
    const { list } = c;
    const name = typeof c.name === 'string' ? c.name.trim() : '';
    if ((list !== 'products' && list !== 'stores') || !name || name.length > 100) return { r: 'refused', error: 'Enter a name of up to 100 characters.' };
    // One statement, so two people adding the same name at once can't both get in.
    // shortcut: SQLite's lower() folds A–Z only, so "Café" and "CAFÉ" both get in; fine for store and product names.
    // shortcut: a resend after the item was deleted adds it again; keep added IDs if that ever happens.
    const res = await db.execute({
      sql: `INSERT INTO ${list} (id, name) SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM ${list} WHERE id = ?1 OR lower(name) = lower(?2))`,
      args: [id, name],
    });
    if (res.rowsAffected > 0) return { r: 'applied' };
    // Named as it's stored ("Downtown"), not as typed ("downtown"), so people see which row matches.
    const same = await db.execute({ sql: `SELECT id, name FROM ${list} WHERE id = ?1 OR lower(name) = lower(?2) ORDER BY id = ?1 DESC LIMIT 1`, args: [id, name] });
    const row = same.rows[0];
    // A resend of this add, not another row that happens to have its ID.
    if (row && String(row.id) === id) return String(row.name).toLowerCase() === name.toLowerCase() ? { r: 'applied' } : { r: 'refused', error: INVALID };
    return { r: 'refused', error: taken(String(row?.name ?? name)) };
  }
  if (c.kind !== 'adjust') return { r: 'unknown' };
  const [storeId, productId, { delta }] = [keyOf(c.storeId), keyOf(c.productId), c];
  if (!storeId || !productId || !Number.isInteger(delta) || Math.abs(delta as number) > MAX_COUNT) return { r: 'refused', error: INVALID };
  // The count and its history row change together, and only if this ID was never applied.
  const once = `${BOTH_EXIST} AND NOT EXISTS (SELECT 1 FROM stock_changes WHERE id = ?5)`;
  const [res] = await db.batch(
    [
      {
        sql: `INSERT INTO stock SELECT ?1, ?2, max(0, ?3) WHERE ${once} ON CONFLICT DO UPDATE SET count = min(?4, max(0, count + ?3))`,
        args: [storeId, productId, delta as number, MAX_COUNT, id],
      },
      { sql: `INSERT INTO stock_changes SELECT ?5, ?1, ?2, ?3, ?4 WHERE ${once}`, args: [storeId, productId, delta as number, Date.now(), id] },
    ],
    'write',
  );
  if (res.rowsAffected > 0) return { r: 'applied' };
  const seen = await db.execute({ sql: 'SELECT 1 FROM stock_changes WHERE id = ?', args: [id] });
  return seen.rows.length ? { r: 'applied' } : { r: 'refused', error: REMOVED };
}

// Read-only: the store's locations, items (names, SKUs, barcodes), stock, and sales. No _WRITE scope.
const SQUARE_SCOPES = 'MERCHANT_PROFILE_READ ITEMS_READ INVENTORY_READ ORDERS_READ';
const page = (message: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(`<!doctype html><meta name="viewport" content="width=device-width"><title>Co-op Inventory</title><p style="font:20px system-ui;margin:2em">${message}</p>`, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });

// A store owner approves read-only Square access in their own browser, so no team code here.
// GET /square/connect is the approve link: it sends them to Square with a random `state`, kept in a
// cookie. Square sends them back to GET /square/callback (the Redirect URL set in Square's Developer
// Console) with a one-time code, which is swapped for tokens while it's still valid (minutes).
// SQUARE_APP_ID and SQUARE_APP_SECRET come from that console; SQUARE_ENV=sandbox uses Square's test site.
// shortcut: anyone with the link can connect their own Square account, which only adds a row nobody
// reads yet; check merchants against the stores list once sales sync reads this table.
async function square(req: Request, path: string, db: Client): Promise<Response> {
  const [appId, secret] = [process.env.SQUARE_APP_ID, process.env.SQUARE_APP_SECRET];
  if (!appId || !secret) return page('Square isn’t set up on this server yet.', 500);
  const host = process.env.SQUARE_ENV === 'sandbox' ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';
  if (path === '/square/connect') {
    const state = crypto.randomUUID();
    // session=false makes the owner sign in, so they approve with the right Square account.
    const to = `${host}/oauth2/authorize?${new URLSearchParams({ client_id: appId, scope: SQUARE_SCOPES, session: 'false', state })}`;
    return new Response(null, { status: 302, headers: { location: to, 'set-cookie': `square_state=${state}; Path=/; Max-Age=900; HttpOnly; Secure; SameSite=Lax` } });
  }
  const q = new URL(req.url).searchParams;
  const clear = { 'set-cookie': 'square_state=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax' };
  if (q.get('error')) return page('Square access wasn’t approved, so nothing was connected. You can close this page.', 200, clear);
  const state = req.headers.get('cookie')?.match(/(?:^|;\s*)square_state=([\w-]+)/)?.[1];
  const code = q.get('code');
  // Only the browser that opened the approve link gets this far, so nobody can slip in another account's code.
  if (!code || !state || q.get('state') !== state) return page('This approval link expired. Open the approve link again.', 400, clear);
  const res = await fetch(`${host}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: appId, client_secret: secret, code, grant_type: 'authorization_code' }),
  });
  const t = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const fields = [t.merchant_id, t.access_token, t.refresh_token, t.expires_at];
  if (!res.ok || !fields.every((f) => typeof f === 'string' && f)) return page('Square didn’t accept the approval. Open the approve link again.', 502, clear);
  // Approving again (or from the other store on the same account) replaces the tokens.
  await db.execute({
    sql: `INSERT INTO square_connections VALUES (?1, ?2, ?3, ?4, ?5)
          ON CONFLICT (merchant_id) DO UPDATE SET access_token = ?2, refresh_token = ?3, expires_at = ?4, connected_at = ?5`,
    args: [...(fields as string[]), Date.now()],
  });
  return page('Connected. Co-op Inventory can now read this store’s sales, and never changes anything in Square. You can close this page.', 200, clear);
}

// `teamCode` is the one code every device signs in with, sent as `Authorization: Bearer <code>`.
export async function handle(req: Request, db: Client, teamCode: string): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  // Expo Hosting mounts the API at /api; the local server at the root.
  const path = new URL(req.url).pathname.replace(/^\/api(?=\/)/, '');
  if (path === '/health') return new Response('ok');
  if (req.method === 'GET' && (path === '/square/connect' || path === '/square/callback')) return square(req, path, db);
  const given = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
  if (!timingSafeEqual(sha(given), sha(teamCode))) return send({ error: 'Wrong team code.' }, 401);

  const [, list, id, sub] = path.split('/');
  const isList = list === 'products' || list === 'stores';
  // Such as `DELETE :list/:id` for DELETE /stores/4.
  const route = `${req.method} ${isList ? ':list' : list}${id ? '/:id' : ''}${sub ? `/${sub}` : ''}`;
  const json = req.method === 'POST' ? await req.json().catch(() => null) : null;
  const body = json !== null && typeof json === 'object' ? json : {};
  const old = new URL(req.url).searchParams.get('ids') !== 'text';

  switch (route) {
    case 'GET :list':
      return send(await names(db, list as List, old));
    // An add from a build already on a phone, which has no ID of its own: the next number.
    // Numbered above every number used, deleted ones too (`retired`): a tap still waiting for a deleted
    // store or product would otherwise land on the new one that took its number.
    case 'POST :list': {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 100) return send({ error: 'Enter a name of up to 100 characters.' }, 400);
      const res = await db.execute({
        sql: `INSERT INTO ${list} (id, name) SELECT 1 + max(
                (SELECT coalesce(max(CAST(id AS INTEGER)), 0) FROM ${list} WHERE id NOT GLOB '*[^0-9]*'),
                (SELECT coalesce(max(n), 0) FROM retired WHERE list = ?2)), ?1
              WHERE NOT EXISTS (SELECT 1 FROM ${list} WHERE lower(name) = lower(?1))`,
        args: [name, list],
      });
      if (res.rowsAffected === 0) {
        const same = await db.execute({ sql: `SELECT name FROM ${list} WHERE lower(name) = lower(?) LIMIT 1`, args: [name] });
        return send({ error: taken(String(same.rows[0]?.name ?? name)) }, 409);
      }
      return send({ ok: true }, 201);
    }
    // Deleting a product or store deletes its stock counts too.
    case 'DELETE :list/:id': {
      if (!isKey(id)) return send({ error: INVALID }, 400);
      await db.batch(
        [
          { sql: `DELETE FROM ${list} WHERE id = ?`, args: [id] },
          // Keeps the highest number deleted, so an old build's add never takes it again.
          { sql: `INSERT INTO retired SELECT ?1, CAST(?2 AS INTEGER) WHERE ?2 NOT GLOB '*[^0-9]*' ON CONFLICT DO UPDATE SET n = max(n, excluded.n)`, args: [list, id] },
          { sql: `DELETE FROM stock WHERE ${list === 'stores' ? 'store_id' : 'product_id'} = ?`, args: [id] },
        ],
        'write',
      );
      return send({ ok: true });
    }
    // Every product with its count at one store; a product with no stock row counts 0.
    case 'GET :list/:id/stock': {
      if (list !== 'stores' || !isKey(id)) break;
      const rs = await db.execute({
        sql: 'SELECT p.id, p.name, coalesce(s.count, 0) AS count FROM products p LEFT JOIN stock s ON s.product_id = p.id AND s.store_id = ? ORDER BY p.name',
        args: [id],
      });
      return send(forOld(rs.rows.map((r) => ({ id: r.id, name: String(r.name), count: Number(r.count) })), old));
    }
    // A typed count from a build already on a phone, which sends the number itself.
    case 'POST set': {
      const { count } = body;
      const [storeId, productId] = [keyOf(body.storeId), keyOf(body.productId)];
      if (!storeId || !productId || !Number.isInteger(count) || count < 0 || count > MAX_COUNT) return send({ error: INVALID }, 400);
      const res = await db.execute({
        sql: `INSERT INTO stock SELECT ?1, ?2, ?3 WHERE ${BOTH_EXIST} ON CONFLICT DO UPDATE SET count = ?3`,
        args: [storeId, productId, count],
      });
      return res.rowsAffected === 0 ? removed() : send({ ok: true });
    }
    // A +/− from a build already on a phone, one at a time (before POST /changes); `changeId` when it
    // was queued, so a resend counts once.
    case 'POST adjust': {
      const { storeId, productId, delta, changeId } = body;
      if (keyOf(storeId) === undefined || keyOf(productId) === undefined) return send({ error: INVALID }, 400);
      const a = await applyChange(db, { id: changeId ?? crypto.randomUUID(), kind: 'adjust', storeId, productId, delta });
      return a.r === 'applied' ? send({ ok: true }) : a.r === 'refused' && a.error === REMOVED ? removed() : send({ error: INVALID }, 400);
    }
    // A batch of outbox changes, applied in order. It stops at a change the device must keep and
    // resend, so later changes (which may depend on it) wait too.
    // shortcut: one database round trip per change; put them in one db.batch if catching up gets slow.
    case 'POST changes': {
      const { changes } = body;
      if (!Array.isArray(changes) || changes.length < 1 || changes.length > 100) return send({ error: INVALID }, 400);
      const results = [];
      for (const c of changes) {
        const a: Applied = c !== null && typeof c === 'object' ? await applyChange(db, c) : { r: 'refused', error: INVALID };
        const id = c?.id;
        if (a.r === 'unknown') {
          results.push({ id, ok: false, retry: true, error: 'This server can’t take that change yet.' });
          break;
        }
        results.push(a.r === 'applied' ? { id, ok: true } : { id, ok: false, error: a.error });
      }
      return send({ results });
    }
  }
  return send({ error: isList ? 'Invalid request.' : 'Not found.' }, isList ? 400 : 404);
}
