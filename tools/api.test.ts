// The REST API (src/server/api.ts) on its own, on an in-memory database: `bun test tools/`.
// The UI tests (app.test.contract) cover the paths the app takes; these cover the server's refusals.
import { createClient } from '@libsql/client';
import { beforeEach, expect, test } from 'bun:test';
import { handle } from '../src/server/api.ts';
import { SCHEMA } from '../src/server/db.ts';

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

test('the latest typed count wins, and taps made after it are added on top', async () => {
  await call('POST', '/stores', { name: 'Downtown' });
  await call('POST', '/products', { name: 'Decaf' });
  const set = (id: string, count: number, at: number) => ({ id, kind: 'setCount', storeId: 1, productId: 1, count, at });
  const tap = (id: string, delta: number, at: number) => ({ id, kind: 'adjust', storeId: 1, productId: 1, delta, at });
  const count = async (changes: unknown[]) => {
    const { results } = await json('POST', '/changes', { changes });
    expect(results.every((r: { ok: boolean }) => r.ok)).toBe(true);
    return (await json('GET', '/stores/1/stock'))[0].count;
  };
  // Phone B, online: types 4 at 2000, then taps +1.
  expect(await count([set('b1', 4, 2000), tap('b2', 1, 3000)])).toBe(5);
  // Phone A comes back online with a 10 it typed at 1000 and a +2 at 1500: both older than B's count.
  expect(await count([set('a1', 10, 1000), tap('a2', 2, 1500)])).toBe(5);
  // A count typed at 4000 replaces it; a tap made before that, arriving late, was counted by it.
  expect(await count([set('a3', 7, 4000), tap('c1', 3, 3500)])).toBe(7);
  expect(await count([tap('b3', 1, 5000)])).toBe(8);
  // A count typed at 4500 that arrives after that tap: it wins, and the tap from 5000 goes on top.
  expect(await count([set('c2', 20, 4500)])).toBe(21);
  // A resend changes nothing, and a clock ahead of the server's counts as now.
  expect(await count([set('c2', 20, 4500), set('c3', 30, Date.now() + 1e9)])).toBe(30);
  await Bun.sleep(2);
  expect(await count([tap('b4', 1, Date.now())])).toBe(31);
  expect((await json('POST', '/changes', { changes: [set('c4', 1, -5)] })).results).toEqual([{ id: 'c4', ok: false, error: 'Invalid request.' }]);
});

test('a store or product added offline is named by the device’s ID, and the same name is one row', async () => {
  const batch = async (changes: unknown[]) => (await json('POST', '/changes', { changes })).results;
  const add = (id: string, list: string, name: string) => ({ id, kind: 'add', list, name });
  // Phone A adds both, then taps the new product at the new store, all in one batch.
  expect(await batch([add('p-a', 'products', 'Oat milk'), add('s-a', 'stores', 'Uptown'), { id: 't1', kind: 'adjust', storeId: 's-a', productId: 'p-a', delta: 2 }])).toEqual([
    { id: 'p-a', ok: true, itemId: 1 },
    { id: 's-a', ok: true, itemId: 1 },
    { id: 't1', ok: true },
  ]);
  // Phone B added the same product offline under its own ID: it's the same row, so its taps count there.
  expect(await batch([add('p-b', 'products', ' oat MILK '), { id: 't2', kind: 'setCount', storeId: 1, productId: 'p-b', count: 9, at: Date.now() }, add('p-a', 'products', 'Oat milk')])).toEqual([
    { id: 'p-b', ok: true, itemId: 1 },
    { id: 't2', ok: true },
    { id: 'p-a', ok: true, itemId: 1 },
  ]);
  expect(await json('GET', '/products')).toEqual([{ id: 1, name: 'Oat milk', out: 0, low: 0 }]);
  expect(await json('GET', '/stores/s-a/stock')).toEqual([{ id: 1, name: 'Oat milk', count: 9 }]);
  // A product ID isn't a store, an ID nobody added is missing, and a bad list or name never gets in.
  expect(await batch([{ id: 't3', kind: 'adjust', storeId: 'p-a', productId: 1, delta: 1 }, add('x1', 'vendors', 'A'), add('x2', 'stores', ' ')])).toEqual([
    { id: 't3', ok: false, error: 'That product or store was removed. The list is up to date now.' },
    { id: 'x1', ok: false, error: 'Invalid request.' },
    { id: 'x2', ok: false, error: 'Invalid request.' },
  ]);
  // Deleting by the device's ID deletes the row; one never sent was never there.
  expect((await call('DELETE', '/products/p-b')).status).toBe(200);
  expect(await json('GET', '/products')).toEqual([]);
  expect((await call('DELETE', '/products/never-sent')).status).toBe(200);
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
  expect((await call('GET', '/nowhere')).status).toBe(404);
});
