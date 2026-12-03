// The REST API (src/server/api.ts) on its own, on an in-memory database: `bun test tools/`.
// The UI tests (app.test.contract) cover the paths the app takes; these cover the server's refusals.
import { createClient } from '@libsql/client';
import { beforeEach, expect, test } from 'bun:test';
import { handle } from '../src/server/api.ts';
import { SCHEMA, migrate } from '../src/server/db.ts';

let db: ReturnType<typeof createClient>;
beforeEach(async () => {
  db = createClient({ url: ':memory:' });
  await db.batch(SCHEMA, 'write');
});

const call = (method: string, path: string, body?: unknown, code = 'team') =>
  handle(new Request(`http://x/api${path}`, { method, headers: { authorization: `Bearer ${code}` }, body: body && JSON.stringify(body) }), db, 'team');
const json = async (method: string, path: string, body?: unknown) => (await call(method, path, body)).json();

test('only the team code gets in', async () => {
  expect((await call('GET', '/stores', undefined, 'nope')).status).toBe(401);
  expect((await call('GET', '/stores', undefined, '')).status).toBe(401);
  expect((await call('GET', '/stores')).status).toBe(200);
});

test('a store counts its products out (0) and low (1 to 3)', async () => {
  await call('POST', '/stores', { name: 'Downtown' });
  for (const name of ['A', 'B', 'C', 'D']) await call('POST', '/products', { name });
  await call('POST', '/set', { storeId: 1, productId: 2, count: 3 });
  await call('POST', '/set', { storeId: 1, productId: 3, count: 4 });
  // A has no stock row (0, out), B is 3 (low), C is 4 (neither), D is set to 0 (out).
  await call('POST', '/set', { storeId: 1, productId: 4, count: 0 });
  expect(await json('GET', '/stores')).toEqual([{ id: 1, name: 'Downtown', out: 2, low: 1 }]);
});

test('+/− never goes below 0, and adds up when two people tap at once', async () => {
  await call('POST', '/stores', { name: 'Downtown' });
  await call('POST', '/products', { name: 'Decaf' });
  await call('POST', '/adjust', { storeId: 1, productId: 1, delta: -2 });
  await Promise.all([1, 1, 1].map((delta) => call('POST', '/adjust', { storeId: 1, productId: 1, delta })));
  expect(await json('GET', '/stores/1/stock')).toEqual([{ id: 1, name: 'Decaf', count: 3 }]);
});

test('a queued change sent twice counts once and is kept in the history', async () => {
  await call('POST', '/stores', { name: 'Downtown' });
  await call('POST', '/products', { name: 'Decaf' });
  const change = { storeId: 1, productId: 1, delta: 2, changeId: 'phone-a-1' };
  // Two sends at once (a retry racing its lost reply) and one later: all answered OK, applied once.
  const sends = await Promise.all([call('POST', '/adjust', change), call('POST', '/adjust', change)]);
  expect(sends.map((r) => r.status)).toEqual([200, 200]);
  expect((await call('POST', '/adjust', change)).status).toBe(200);
  await call('POST', '/adjust', { ...change, delta: -5, changeId: 'phone-b-1' });
  expect(await json('GET', '/stores/1/stock')).toEqual([{ id: 1, name: 'Decaf', count: 0 }]);
  const history = (await db.execute('SELECT id, delta FROM stock_changes ORDER BY id')).rows.map((r) => [r.id, r.delta]);
  expect(history).toEqual([['phone-a-1', 2], ['phone-b-1', -5]]);
  // A new change for a removed store is refused, so the device can drop it; a bad ID never gets in.
  await call('DELETE', '/stores/1');
  expect((await call('POST', '/adjust', { ...change, changeId: 'phone-a-2' })).status).toBe(409);
  expect((await call('POST', '/adjust', { ...change, changeId: 'no spaces' })).status).toBe(400);
  expect((await db.execute('SELECT count(*) AS n FROM stock_changes')).rows[0].n).toBe(2);
});

test('a batch of changes applies in order, once each, and stops at a kind it does not know', async () => {
  await call('POST', '/stores', { name: 'Downtown' });
  await call('POST', '/products', { name: 'Decaf' });
  const tap = (id: string, delta: number, productId = 1) => ({ id, kind: 'adjust', storeId: 1, productId, delta });
  const batch = async (changes: unknown[]) => (await json('POST', '/changes', { changes })).results;
  // -5 at 0 stays 0, then +3: order matters. The resend of c1 and a tap on a missing product apply nothing.
  expect(await batch([tap('c1', -5), tap('c2', 3), tap('c1', -5), tap('c3', 1, 9), { id: 'c4', kind: 'adjust' }])).toEqual([
    { id: 'c1', ok: true },
    { id: 'c2', ok: true },
    { id: 'c1', ok: true },
    { id: 'c3', ok: false, error: 'That product or store was removed. The list is up to date now.' },
    { id: 'c4', ok: false, error: 'Invalid request.' },
  ]);
  // A kind from a newer app: kept for later, and nothing after it runs.
  expect(await batch([{ id: 'c5', kind: 'rename' }, tap('c6', 1)])).toEqual([{ id: 'c5', ok: false, retry: true, error: 'This server can’t take that change yet.' }]);
  expect(await json('GET', '/stores/1/stock')).toEqual([{ id: 1, name: 'Decaf', count: 3 }]);
  // A tap sent one at a time by an older build counts once against the same history.
  expect((await call('POST', '/adjust', { storeId: 1, productId: 1, delta: 1, changeId: 'c2' })).status).toBe(200);
  expect((await db.execute('SELECT id FROM stock_changes ORDER BY id')).rows.map((r) => r.id)).toEqual(['c1', 'c2']);
  expect((await call('POST', '/changes', { changes: [] })).status).toBe(400);
});

test('a store or product added on a phone keeps its UUID, and a name already on the list is refused', async () => {
  const batch = async (changes: unknown[]) => (await json('POST', '/changes', { changes })).results;
  const add = (id: string, list: string, name: string) => ({ id, kind: 'add', list, name });
  const tap = (id: string, storeId: unknown, productId: unknown, delta: number) => ({ id, kind: 'adjust', storeId, productId, delta });
  const p = '6f1c2a9e-0000-4000-8000-000000000001';
  const st = '6f1c2a9e-0000-4000-8000-000000000002';
  // Phone A adds both, then taps the new product at the new store: +2, then a typed 7 sent as +5.
  expect(await batch([add(p, 'products', 'Oat milk'), add(st, 'stores', 'Uptown'), tap('t1', st, p, 2), tap('t2', st, p, 5)])).toEqual([
    { id: p, ok: true },
    { id: st, ok: true },
    { id: 't1', ok: true },
    { id: 't2', ok: true },
  ]);
  // Phone B added the same name offline under its own UUID: refused, and its tap on it finds nothing.
  // A resend of A's add is the same row.
  expect(await batch([add('b-1', 'products', ' oat MILK '), tap('t3', st, 'b-1', 1), add(p, 'products', 'Oat milk')])).toEqual([
    { id: 'b-1', ok: false, error: '“Oat milk” is already on the list.' },
    { id: 't3', ok: false, error: 'That product or store was removed. The list is up to date now.' },
    { id: p, ok: true },
  ]);
  expect(await json('GET', '/products?ids=text')).toEqual([{ id: p, name: 'Oat milk', out: 0, low: 0 }]);
  expect(await json('GET', `/stores/${st}/stock?ids=text`)).toEqual([{ id: p, name: 'Oat milk', count: 7 }]);
  // A build already on a phone sees only numbered rows, as numbers; its adds take the next number.
  expect(await json('GET', '/products')).toEqual([]);
  expect((await call('POST', '/products', { name: 'Decaf' })).status).toBe(201);
  expect(await json('GET', '/products')).toEqual([{ id: 1, name: 'Decaf', out: 0, low: 0 }]);
  expect((await call('POST', '/adjust', { storeId: st, productId: 1, delta: 3 })).status).toBe(200);
  expect(await json('GET', `/stores/${st}/stock?ids=text`)).toEqual([
    { id: '1', name: 'Decaf', count: 3 },
    { id: p, name: 'Oat milk', count: 7 },
  ]);
  // A bad list or name never gets in, and deleting by UUID deletes the row and its counts.
  expect(await batch([add('x1', 'vendors', 'A'), add('x2', 'stores', ' ')])).toEqual([
    { id: 'x1', ok: false, error: 'Enter a name of up to 100 characters.' },
    { id: 'x2', ok: false, error: 'Enter a name of up to 100 characters.' },
  ]);
  expect((await call('DELETE', `/products/${p}`)).status).toBe(200);
  expect(await json('GET', `/stores/${st}/stock?ids=text`)).toEqual([{ id: '1', name: 'Decaf', count: 3 }]);
});

test('a deleted number is never reused, so a late tap for it never lands on another item', async () => {
  await call('POST', '/stores', { name: 'Downtown' });
  await call('POST', '/products', { name: 'Decaf' });
  await call('POST', '/products', { name: 'Oat milk' });
  await call('DELETE', '/products/2');
  await call('POST', '/products', { name: 'Chai' });
  expect(await json('GET', '/products')).toEqual([
    { id: 3, name: 'Chai', out: 0, low: 0 },
    { id: 1, name: 'Decaf', out: 0, low: 0 },
  ]);
  // A tap queued for Oat milk before it was deleted arrives late: refused, and Chai stays at 0.
  expect((await call('POST', '/adjust', { storeId: 1, productId: 2, delta: 5, changeId: 'late-1' })).status).toBe(409);
  expect(await json('GET', '/stores/1/stock')).toEqual([
    { id: 3, name: 'Chai', count: 0 },
    { id: 1, name: 'Decaf', count: 0 },
  ]);
  // An add whose ID is another row's is refused, not taken as a resend of it.
  expect((await json('POST', '/changes', { changes: [{ id: '1', kind: 'add', list: 'products', name: 'Brand new' }] })).results).toEqual([
    { id: '1', ok: false, error: 'Invalid request.' },
  ]);
  // Old builds' store totals count only the products they see: Decaf and Chai, not a phone-added Mocha.
  await json('POST', '/changes', { changes: [{ id: 'u-1', kind: 'add', list: 'products', name: 'Mocha' }] });
  expect(await json('GET', '/stores')).toEqual([{ id: 1, name: 'Downtown', out: 2, low: 0 }]);
  expect(await json('GET', '/stores?ids=text')).toEqual([{ id: '1', name: 'Downtown', out: 3, low: 0 }]);
});

test('a database from before text IDs keeps its rows, numbered as before', async () => {
  db = createClient({ url: ':memory:' });
  await db.batch(
    [
      'CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)',
      'CREATE TABLE stores (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)',
      'CREATE TABLE stock (store_id INTEGER NOT NULL, product_id INTEGER NOT NULL, count INTEGER NOT NULL CHECK (count >= 0), PRIMARY KEY (store_id, product_id))',
      "INSERT INTO stores (name) VALUES ('Downtown'), ('Airport'), ('Closed')",
      "DELETE FROM stores WHERE name = 'Closed'",
      "INSERT INTO products (name) VALUES ('Decaf')",
      'INSERT INTO stock VALUES (2, 1, 4)',
    ],
    'write',
  );
  await migrate(db);
  await migrate(db); // a second start changes nothing
  expect(await json('GET', '/stores/2/stock')).toEqual([{ id: 1, name: 'Decaf', count: 4 }]);
  expect((await call('POST', '/adjust', { storeId: 2, productId: 1, delta: 1, changeId: 'c1' })).status).toBe(200);
  expect(await json('GET', '/stores?ids=text')).toEqual([
    { id: '2', name: 'Airport', out: 0, low: 0 },
    { id: '1', name: 'Downtown', out: 1, low: 0 },
  ]);
  expect((await db.execute("SELECT typeof(store_id) AS t, count FROM stock")).rows.map((r) => [r.t, r.count])).toEqual([['text', 5]]);
  expect((await call('POST', '/stores', { name: 'Uptown' })).status).toBe(201);
  // Store 3 was deleted before the move, so it's never handed out again.
  expect((await db.execute("SELECT id FROM stores WHERE name = 'Uptown'")).rows[0].id).toBe('4');
});

test('a count for a removed store is refused, and removing a store removes its counts', async () => {
  await call('POST', '/stores', { name: 'Downtown' });
  await call('POST', '/products', { name: 'Decaf' });
  await call('POST', '/set', { storeId: 1, productId: 1, count: 5 });
  expect((await call('DELETE', '/stores/1')).status).toBe(200);
  expect((await db.execute('SELECT count(*) AS n FROM stock')).rows[0].n).toBe(0);
  expect((await call('POST', '/adjust', { storeId: 1, productId: 1, delta: 1 })).status).toBe(409);
  expect((await db.execute('SELECT count(*) AS n FROM stock')).rows[0].n).toBe(0);
});

test('bad input is refused', async () => {
  await call('POST', '/stores', { name: 'Downtown' });
  await call('POST', '/products', { name: 'Decaf' });
  expect((await call('POST', '/stores', { name: 'x'.repeat(101) })).status).toBe(400);
  expect((await call('POST', '/stores', { name: '   ' })).status).toBe(400);
  // A name already there, in any case, is refused; the same name in the other list is fine.
  const dup = await call('POST', '/stores', { name: ' downtown ' });
  expect(dup.status).toBe(409);
  expect((await dup.json()).error).toBe('“Downtown” is already on the list.');
  expect((await call('POST', '/products', { name: 'Downtown' })).status).toBe(201);
  expect((await call('POST', '/set', { storeId: 1, productId: 1, count: 1_000_001 })).status).toBe(400);
  expect((await call('POST', '/set', { storeId: 1, productId: 1, count: 1.5 })).status).toBe(400);
  expect((await call('DELETE', '/stores/1.5')).status).toBe(400);
  expect((await call('GET', '/stores/1.5/stock')).status).toBe(400);
  expect((await call('POST', '/changes', { changes: [{ id: 'c9', kind: 'adjust', storeId: 1, productId: 1, delta: 1.5 }] })).status).toBe(200);
  expect((await call('GET', '/nowhere')).status).toBe(404);
});

test('a store owner approves read-only Square access, and only their own browser can finish it', async () => {
  Object.assign(process.env, { SQUARE_APP_ID: 'app', SQUARE_APP_SECRET: 'secret', SQUARE_ENV: '' });
  const get = (path: string, cookie = '') => handle(new Request(`http://x/api${path}`, { headers: { cookie } }), db, 'team');
  const start = await get('/square/connect');
  expect(start.status).toBe(302);
  const to = new URL(start.headers.get('location')!);
  expect(to.origin + to.pathname).toBe('https://connect.squareup.com/oauth2/authorize');
  expect(to.searchParams.get('scope')!.split(' ').every((s) => s.endsWith('_READ'))).toBe(true);
  expect(to.searchParams.has('session')).toBe(false);
  const state = to.searchParams.get('state')!;
  expect(start.headers.get('set-cookie')).toContain(`square_state=${state};`);

  const sent: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ merchant_id: 'M1', access_token: 'a1', refresh_token: 'r1', expires_at: '2027-01-02T00:00:00Z' });
  }) as typeof fetch;
  try {
    // No cookie, a wrong state, or a decline never reaches Square.
    expect((await get(`/square/callback?code=c&state=${state}`)).status).toBe(400);
    expect((await get('/square/callback?code=c&state=other', `square_state=${state}`)).status).toBe(400);
    expect((await get('/square/callback?error=access_denied', `square_state=${state}`)).status).toBe(200);
    expect(sent).toEqual([]);
    const stub = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
    expect((await get(`/square/callback?code=c&state=${state}`, `square_state=${state}`)).status).toBe(502);
    globalThis.fetch = stub;
    const done = await get(`/square/callback?code=c&state=${state}`, `a=b; square_state=${state}`);
    expect(done.status).toBe(200);
    expect(sent).toEqual([{ client_id: 'app', client_secret: 'secret', code: 'c', grant_type: 'authorization_code' }]);
  } finally {
    globalThis.fetch = realFetch;
  }
  const rows = (await db.execute('SELECT merchant_id, access_token, refresh_token FROM square_connections')).rows.map((r) => [r.merchant_id, r.access_token, r.refresh_token]);
  expect(rows).toEqual([['M1', 'a1', 'r1']]);
});
