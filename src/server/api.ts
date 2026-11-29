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

// Each name with how many products are out (0) and low (1–3) there; products answer 0 for both.
const names = async (db: Client, list: 'products' | 'stores') =>
  (
    await db.execute(
      list === 'stores'
        ? `SELECT s.id, s.name,
             coalesce(sum(p.id IS NOT NULL AND coalesce(st.count, 0) = 0), 0) AS out,
             coalesce(sum(p.id IS NOT NULL AND coalesce(st.count, 0) BETWEEN 1 AND ${LOW}), 0) AS low
           FROM stores s LEFT JOIN products p ON 1 LEFT JOIN stock st ON st.store_id = s.id AND st.product_id = p.id
           GROUP BY s.id ORDER BY s.name`
        : 'SELECT id, name, 0 AS out, 0 AS low FROM products ORDER BY name',
    )
  ).rows.map((r) => ({ id: Number(r.id), name: String(r.name), out: Number(r.out), low: Number(r.low) }));

const isChangeId = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{1,64}$/.test(v);
type List = 'products' | 'stores';

// A store or product as a change names it: its row ID, or the ID a device gave it when it added it
// offline. Null when no such row was added (yet), undefined when it's neither.
async function rowOf(db: Client, list: List, ref: unknown): Promise<number | null | undefined> {
  if (typeof ref === 'string' && /^\d+$/.test(ref)) ref = Number(ref); // from a path
  if (isId(ref)) return ref;
  if (!isChangeId(ref)) return undefined;
  const rs = await db.execute({ sql: 'SELECT item_id FROM added WHERE id = ? AND list = ?', args: [ref, list] });
  return rs.rows.length ? Number(rs.rows[0].item_id) : null;
}

// When a change was made, by the device's clock (corrected by the `now` each POST /changes answers);
// a clock still ahead of the server's counts as now.
const madeAt = (at: unknown) => (at === undefined ? Date.now() : Number.isSafeInteger(at) && (at as number) > 0 ? Math.min(at as number, Date.now()) : NaN);

type Applied = { r: 'applied' | 'removed' | 'invalid' | 'unknown'; itemId?: number };
// One change from a device's outbox, applied at most once by its ID: `applied` the first time and on
// every resend after a lost reply, `removed` when its store or product is gone, `invalid` for bad fields,
// `unknown` for a kind this server doesn't handle yet (a newer app), which the device keeps and resends.
// Each kind records its ID with its effect in the same batch.
// - adjust: adds its delta, unless a count typed after it already counted the shelf.
// - setCount: the latest typed count wins, with the taps made after it added on top.
// - add: a new store or product; a name already on the list (another device added it too) is that one.
async function applyChange(db: Client, c: Record<string, unknown>): Promise<Applied> {
  if (!isChangeId(c.id)) return { r: 'invalid' };
  const { id } = c;
  if (c.kind === 'add') {
    const list = c.list;
    const name = typeof c.name === 'string' ? c.name.trim() : '';
    if ((list !== 'products' && list !== 'stores') || !name || name.length > 100) return { r: 'invalid' };
    await db.batch(
      [
        {
          sql: `INSERT INTO ${list} (name) SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM ${list} WHERE lower(name) = lower(?1)) AND NOT EXISTS (SELECT 1 FROM added WHERE id = ?2)`,
          args: [name, id],
        },
        { sql: `INSERT OR IGNORE INTO added SELECT ?2, ?3, id FROM ${list} WHERE lower(name) = lower(?1) ORDER BY id LIMIT 1`, args: [name, id, list] },
      ],
      'write',
    );
    const itemId = await rowOf(db, list, id);
    return itemId ? { r: 'applied', itemId } : { r: 'invalid' }; // an ID already used for the other list
  }
  if (c.kind !== 'adjust' && c.kind !== 'setCount') return { r: 'unknown' };
  const at = madeAt(c.at);
  const [storeId, productId] = [await rowOf(db, 'stores', c.storeId), await rowOf(db, 'products', c.productId)];
  if (storeId === undefined || productId === undefined || Number.isNaN(at)) return { r: 'invalid' };
  if (storeId === null || productId === null) return { r: 'removed' };
  // When the latest typed count for this product at this store was typed.
  const counted = 'coalesce((SELECT max(at) FROM stock_counts WHERE store_id = ?1 AND product_id = ?2), 0)';
  let writes;
  if (c.kind === 'adjust') {
    const { delta } = c;
    if (!Number.isInteger(delta) || Math.abs(delta as number) > MAX_COUNT) return { r: 'invalid' };
    // The count and its history row change together, and only if this ID was never applied.
    const once = `${BOTH_EXIST} AND NOT EXISTS (SELECT 1 FROM stock_changes WHERE id = ?5)`;
    writes = [
      {
        sql: `INSERT INTO stock SELECT ?1, ?2, max(0, ?3) WHERE ${once} AND ?6 > ${counted} ON CONFLICT DO UPDATE SET count = min(?4, max(0, count + ?3))`,
        args: [storeId, productId, delta as number, MAX_COUNT, id, at],
      },
      { sql: `INSERT INTO stock_changes SELECT ?5, ?1, ?2, ?3, ?6 WHERE ${once}`, args: [storeId, productId, delta as number, MAX_COUNT, id, at] },
    ];
  } else {
    const { count } = c;
    if (!Number.isInteger(count) || (count as number) < 0 || (count as number) > MAX_COUNT) return { r: 'invalid' };
    const once = `${BOTH_EXIST} AND NOT EXISTS (SELECT 1 FROM stock_counts WHERE id = ?5)`;
    // shortcut: a tap clamped at 0 before the count counts in full here; a tap below 0 is rare (− is off at 0).
    const total = `min(?4, max(0, ?3 + coalesce((SELECT sum(delta) FROM stock_changes WHERE store_id = ?1 AND product_id = ?2 AND at > ?6), 0)))`;
    writes = [
      {
        sql: `INSERT INTO stock SELECT ?1, ?2, ${total} WHERE ${once} AND ?6 >= ${counted} ON CONFLICT DO UPDATE SET count = excluded.count`,
        args: [storeId, productId, count as number, MAX_COUNT, id, at],
      },
      { sql: `INSERT INTO stock_counts SELECT ?5, ?1, ?2, ?3, ?6 WHERE ${once}`, args: [storeId, productId, count as number, MAX_COUNT, id, at] },
    ];
  }
  const [, history] = await db.batch(writes, 'write');
  if (history.rowsAffected > 0) return { r: 'applied' };
  const table = c.kind === 'adjust' ? 'stock_changes' : 'stock_counts';
  const seen = await db.execute({ sql: `SELECT 1 FROM ${table} WHERE id = ?`, args: [id] });
  return { r: seen.rows.length ? 'applied' : 'removed' };
}

// `teamCode` is the one code every device signs in with, sent as `Authorization: Bearer <code>`.
export async function handle(req: Request, db: Client, teamCode: string): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  // Expo Hosting mounts the API at /api; the local server at the root.
  const path = new URL(req.url).pathname.replace(/^\/api(?=\/)/, '');
  if (path === '/health') return new Response('ok');
  const given = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
  if (!timingSafeEqual(sha(given), sha(teamCode))) return send({ error: 'Wrong team code.' }, 401);

  const [, list, id, sub] = path.split('/');
  const isList = list === 'products' || list === 'stores';
  // Such as `DELETE :list/:id` for DELETE /stores/4.
  const route = `${req.method} ${isList ? ':list' : list}${id ? '/:id' : ''}${sub ? `/${sub}` : ''}`;
  const json = req.method === 'POST' ? await req.json().catch(() => null) : null;
  const body = json !== null && typeof json === 'object' ? json : {};

  switch (route) {
    case 'GET :list':
      return send(await names(db, list as 'products' | 'stores'));
    case 'POST :list': {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 100) return send({ error: 'Enter a name of up to 100 characters.' }, 400);
      // One statement, so two people adding the same name at once can't both get in.
      // shortcut: SQLite's lower() folds A–Z only, so "Café" and "CAFÉ" both get in; fine for store and product names.
      const res = await db.execute({
        sql: `INSERT INTO ${list} (name) SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM ${list} WHERE lower(name) = lower(?1))`,
        args: [name],
      });
      if (res.rowsAffected === 0) {
        // Named as it's stored ("Downtown"), not as typed ("downtown"), so people see which row matches.
        const same = await db.execute({ sql: `SELECT name FROM ${list} WHERE lower(name) = lower(?) LIMIT 1`, args: [name] });
        return send({ error: `“${String(same.rows[0]?.name ?? name)}” is already on the list.` }, 409);
      }
      return send({ ok: true }, 201);
    }
    // Deleting a product or store deletes its stock counts too.
    case 'DELETE :list/:id': {
      const n = await rowOf(db, list as List, id);
      if (n === undefined) return send({ error: 'Invalid request.' }, 400);
      if (n === null) return send({ ok: true }); // added offline and never sent, so it was never there
      await db.batch(
        [
          { sql: `DELETE FROM ${list} WHERE id = ?`, args: [n] },
          { sql: `DELETE FROM stock WHERE ${list === 'stores' ? 'store_id' : 'product_id'} = ?`, args: [n] },
        ],
        'write',
      );
      return send({ ok: true });
    }
    // Every product with its count at one store; a product with no stock row counts 0.
    case 'GET :list/:id/stock': {
      const store = list === 'stores' ? await rowOf(db, list, id) : undefined;
      if (!store) break;
      const rs = await db.execute({
        sql: 'SELECT p.id, p.name, coalesce(s.count, 0) AS count FROM products p LEFT JOIN stock s ON s.product_id = p.id AND s.store_id = ? ORDER BY p.name',
        args: [store],
      });
      return send(rs.rows.map((r) => ({ id: Number(r.id), name: String(r.name), count: Number(r.count) })));
    }
    // A typed count or a +/− from a build that sends them as they happen (before POST /changes), as a
    // change made now, so it's in the history the typed-count rule reads. `changeId`: a queued tap,
    // resent until it's taken.
    case 'POST set':
    case 'POST adjust': {
      const { storeId, productId, count, delta, changeId } = body;
      if (!isId(storeId) || !isId(productId)) return send({ error: 'Invalid request.' }, 400);
      const kind = list === 'set' ? 'setCount' : 'adjust';
      const { r } = await applyChange(db, { id: changeId ?? crypto.randomUUID(), kind, storeId, productId, count, delta });
      return r === 'applied' ? send({ ok: true }) : r === 'removed' ? removed() : send({ error: 'Invalid request.' }, 400);
    }
    // A batch of outbox changes, applied in order. It stops at a change the device must keep and
    // resend, so later changes (which may depend on it) wait too.
    // shortcut: one database round trip per change; put them in one db.batch if catching up gets slow.
    case 'POST changes': {
      const { changes } = body;
      if (!Array.isArray(changes) || changes.length < 1 || changes.length > 100) return send({ error: 'Invalid request.' }, 400);
      const results = [];
      for (const c of changes) {
        const { r, itemId } = c !== null && typeof c === 'object' ? await applyChange(db, c) : { r: 'invalid' };
        const id = c?.id;
        if (r === 'unknown') {
          results.push({ id, ok: false, retry: true, error: 'This server can’t take that change yet.' });
          break;
        }
        // An add answers the row it became, so the device can match the server's lists to its own IDs.
        results.push(r === 'applied' ? { id, ok: true, ...(itemId && { itemId }) } : { id, ok: false, error: r === 'removed' ? REMOVED : 'Invalid request.' });
      }
      // The server's time, so a device whose clock is off can stamp its changes by this one's.
      return send({ results, now: Date.now() });
    }
  }
  return send({ error: isList ? 'Invalid request.' : 'Not found.' }, isList ? 400 : 404);
}
