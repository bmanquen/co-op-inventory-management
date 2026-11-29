import type { Answer, Overlay, Result, Sources } from './app.contract.d.ts';
import { registerSync } from '@exact/background';

// The server's address, fixed at build: API_BASE_URL for a deploy (Expo Hosting's /api, see
// scripts/build-web.sh), else the local server.ts, which listens on it.
export const API = import.meta.env.API_BASE_URL ?? 'http://127.0.0.1:8787';
// Changes wait in this on-device database until the server takes them.
const OUTBOX = 'app:/data/outbox.db';
export const grants = `net.fetch ${API}\nsqlite.open ${OUTBOX}\ndevice.background-sync`;

type Row = { id: number; name: string; out: number; low: number };
type Line = { id: number; name: string; count: number };
const isRow = (v: unknown): v is Row =>
  v !== null && typeof v === 'object' && Number.isSafeInteger((v as Row).id) && typeof (v as Row).name === 'string' &&
  Number.isInteger((v as Row).out) && Number.isInteger((v as Row).low);
const isLine = (v: unknown): v is Line =>
  v !== null && typeof v === 'object' && Number.isSafeInteger((v as Line).id) && typeof (v as Line).name === 'string' && Number.isInteger((v as Line).count);

// The team code travels as a bearer token on every request.
const request = (code: string, path: string, init: RequestInit = {}, timeout = 10000) =>
  fetch(`${API}${path}`, { ...init, exactTimeout: timeout, headers: { authorization: `Bearer ${code}`, 'content-type': 'application/json' } });

// A read: undefined when the code was refused, so the screen can ask for it again.
async function read(code: string, path: string, timeout?: number): Promise<unknown[] | undefined> {
  const res = await request(code, path, {}, timeout);
  if (res.status === 401) return undefined;
  if (!res.ok) throw new Error(`The server answered ${res.status}.`);
  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new Error('The server returned an invalid list.');
  return body;
}

// A write: always a shaped reply, so the screen can say what went wrong.
async function write(code: string, path: string, init: RequestInit) {
  try {
    const res = await request(code, path, init);
    if (res.ok) return { ok: true, error: '' };
    const body = (await res.json().catch(() => ({}))) as { error?: unknown };
    return { ok: false, error: typeof body.error === 'string' ? body.error : 'The server had a problem. Try again.' };
  } catch (e) {
    if ((e as { code?: string }).code === 'bake') throw e; // no server at build
    return { ok: false, error: 'Can’t reach the server. Check your connection and try again.' };
  }
}

// The server's list with this device's own IDs for what it added, and its adds still waiting.
async function names(code: string, list: List, storage: Storage): Promise<Result<'loadStores'>> {
  if (code === '') return { code, denied: false, items: [], offline: false };
  // Waiting adds before the server's list, its IDs for them after: an add sent in between shows once, either way.
  const waiting = await queued(storage, code);
  const got = await fromDevice(storage, list, async (timeout) => {
    const body = await read(code, `/${list}`, timeout);
    if (!body) return 'denied';
    if (!body.every(isRow)) throw new Error('The server returned an invalid list.');
    return body.map((r) => ({ id: String(r.id), name: r.name, out: r.out, low: r.low }));
  });
  if (got === 'denied') return { code, denied: true, items: [], offline: false };
  const own = await ownIds(storage, list);
  const items = withAdds(got.value.map((r) => ({ ...r, id: own.get(r.id) ?? r.id })), waiting, list, { out: 0, low: 0 });
  return { code, denied: false, items: list === 'stores' ? await withWaitingTotals(storage, waiting, items) : items, offline: got.offline };
}

type List = 'products' | 'stores';
const isList = (list: string): list is List => list === 'products' || list === 'stores';

// Local-first: the device's database is what every screen shows. It holds the last lists the server sent
// and the changes it hasn't taken yet (the outbox); the server only ever updates that copy.
// +/−, typed counts and adds queue; deletes still need the server (they ask first, and are rare).
// Changes go out as they're made, at launch, when the connection comes back, on the 10 s poll, and in a
// background wake (registerSync) while any wait.
type Storage = Parameters<Sources['loadStock']>[2];
// One waiting change, its fields as POST /changes takes them. A store or product this device added
// offline is named by the change ID that added it, on the device and the server alike, so nothing
// waiting needs rewriting once the server takes the add. A new kind is one more member here and one
// more case in the server's applyChange.
type Queued = { id: string } & (
  | { kind: 'adjust'; storeId: string; productId: string; delta: number; at?: number } // no `at`: queued before typed counts
  | { kind: 'setCount'; storeId: string; productId: string; count: number; at: number }
  | { kind: 'add'; list: List; name: string }
);
const errCode = (e: unknown) => (e as { code?: string } | null)?.code;
// Off the network (no connection, or it timed out), as opposed to an answer the server gave.
const unreachable = (e: unknown) => ['Network', 'Timeout'].includes((e as { kind?: string } | null)?.kind ?? '');

// Work that runs one at a time, in the order it was asked for.
const inTurn = () => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  };
};
// Sends, so two never take the same change and the oldest always goes first.
const serial = inTurn();
// The database, one connection at a time (the web allows one); never held across a network call.
const local = inTurn();

// Opened per use, as Exact's fieldnotes does: an open database locks its file (another tab on the web).
// Undefined where this host has no app storage (a test drive without a store): then nothing queues.
const outbox = <T>(storage: Storage, work: (db: Awaited<ReturnType<Storage['sqlite']['open']>>) => Promise<T>) => local(async () => {
  let db;
  try {
    db = await storage.sqlite.open(OUTBOX);
  } catch (e) {
    if (errCode(e) === 'agent' || errCode(e) === 'unsupported') return undefined;
    throw e;
  }
  try {
    await db.transaction([
      // The outbox: every change the server hasn't taken yet, in order. `kind` says what it is and
      // `payload` holds its fields as JSON, so a new kind of change needs no new table.
      { sql: 'CREATE TABLE IF NOT EXISTS pending (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, code TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL)' },
      // The last lists the server sent (stores, products, each store's stock), to show while it can't be reached.
      { sql: 'CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, value TEXT NOT NULL)' },
      // Each store and product this device added: the server's ID for it, and the device's own.
      { sql: 'CREATE TABLE IF NOT EXISTS own (list TEXT NOT NULL, item_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (list, item_id))' },
    ]);
    // A device that queued taps before `pending` existed keeps them, in order, as adjust changes.
    if ((await db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outbox'")).rows.length) {
      const old = (await db.query('SELECT id, code, store, product, delta FROM outbox ORDER BY seq')).rows;
      await db.transaction([
        ...old.map(([id, code, store, product, delta]) => ({
          sql: "INSERT OR IGNORE INTO pending (id, code, kind, payload) VALUES (?, ?, 'adjust', ?)",
          params: [id, code, JSON.stringify({ storeId: String(store), productId: String(product), delta: Number(delta) })],
        })),
        { sql: 'DROP TABLE outbox' },
      ]);
    }
    return await work(db);
  } finally {
    await db.close();
  }
});
const remember = (storage: Storage, key: string, value: unknown) =>
  outbox(storage, (db) => db.execute('INSERT INTO seen VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value', [key, JSON.stringify(value)]));
const recall = async <T>(storage: Storage, key: string): Promise<T | undefined> => {
  const rows = (await outbox(storage, (db) => db.query('SELECT value FROM seen WHERE key = ?', [key])))?.rows ?? [];
  return rows.length ? JSON.parse(String(rows[0][0])) : undefined;
};

// Brings the device's copy of one list up to date, then answers with it. With a copy already kept, a weak
// signal gives up after 3 s and the copy shows, marked offline, instead of the screen waiting 10 s.
// With nothing kept yet (first launch), the server must answer.
async function fromDevice<T>(storage: Storage, key: string, fetchFresh: (timeout: number) => Promise<T | 'denied'>) {
  const kept = await recall<T>(storage, key);
  try {
    const fresh = await fetchFresh(kept === undefined ? 10000 : 3000);
    if (fresh === 'denied') return 'denied' as const;
    await remember(storage, key, fresh);
    return { value: fresh, offline: false };
  } catch (e) {
    if (!unreachable(e) || kept === undefined) throw e;
    return { value: kept, offline: true };
  }
}

type Lines = Result<'loadStock'>['lines'];
type Item = Result<'loadStores'>['items'][number];
// Products at a store with this many or fewer count as low; app.contract's `isLow` and the API match.
const LOW = 3;
const byName = <T extends { name: string }>(xs: T[]) => xs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
// A list with this device's waiting adds to it, in the server's order (by name).
const withAdds = <T extends { id: string; name: string }>(xs: T[], waiting: Queued[], list: List, rest: Omit<T, 'id' | 'name'>) => {
  const adds = waiting.filter((q) => q.kind === 'add' && q.list === list && !xs.some((x) => x.id === q.id));
  return adds.length ? byName([...xs, ...adds.map((q) => ({ ...rest, id: q.id, name: (q as { name: string }).name }) as T)]) : xs;
};
// A store's lines with this device's waiting changes on top, in the order they were made: its new
// products (at 0), taps and typed counts.
const withPending = (lines: Lines, waiting: Queued[], store: string) =>
  withAdds(lines, waiting, 'products', { count: 0 }).map((l) => ({
    ...l,
    count: waiting.reduce(
      (n, q) =>
        q.kind === 'add' || q.storeId !== store || q.productId !== l.id ? n : q.kind === 'setCount' ? q.count : Math.min(1_000_000, Math.max(0, n + q.delta)),
      l.count,
    ),
  }));

// A store's out and low totals with this device's waiting changes counted, from its kept stock list.
const withWaitingTotals = (storage: Storage, waiting: Queued[], items: Result<'loadStores'>['items']) =>
  Promise.all(
    items.map(async (s) => {
      const mine = waiting.some((q) => (q.kind === 'add' ? q.list === 'products' : q.storeId === s.id));
      const kept = mine ? await keptLines(storage, s.id) : undefined;
      if (!kept) return s;
      const counts = withPending(kept, waiting, s.id).map((l) => l.count);
      return { ...s, out: counts.filter((n) => n === 0).length, low: counts.filter((n) => n > 0 && n <= LOW).length };
    }),
  );
// The kept stock list for a store, by this device's IDs.
const keptLines = async (storage: Storage, store: string) => {
  const kept = await recall<Lines>(storage, `stock:${store}`);
  const own = await ownIds(storage, 'products');
  return kept?.map((l) => ({ ...l, id: own.get(l.id) ?? l.id }));
};
const ownIds = async (storage: Storage, list: List) =>
  new Map(((await outbox(storage, (db) => db.query('SELECT item_id, id FROM own WHERE list = ?', [list])))?.rows ?? []).map(([k, v]) => [String(k), String(v)]));

// Changes whose write hasn't answered yet: the overlay already shows taps and typed counts, so loadStock leaves those out.
const sending = new Set<string>();

const queued = async (storage: Storage, team: string): Promise<Queued[]> =>
  ((await outbox(storage, (db) => db.query('SELECT id, kind, payload FROM pending WHERE code = ? ORDER BY seq', [team])))?.rows ?? []).map(
    ([id, kind, payload]) => ({ ...JSON.parse(String(payload)), id: String(id), kind }) as Queued,
  );
const enqueue = (storage: Storage, team: string, { id, kind, ...payload }: Queued) =>
  outbox(storage, (db) => db.execute('INSERT INTO pending (id, code, kind, payload) VALUES (?, ?, ?, ?)', [id, team, kind, JSON.stringify(payload)]));
type Outcome = { id: string; ok: boolean; error?: string; retry?: boolean; itemId?: number };
// Sends waiting changes, oldest first, up to 100 a request; each carries its ID, so a resend after a lost
// reply counts once. A change the server refuses (its store or product was removed) is dropped and its
// reason returned. It stops, keeping the rest, when the network or the server fails, or at a change
// the server can't take yet (`retry`, such as a kind it doesn't know); then a background sync is asked
// for, so they go out even if the app isn't opened again.
async function flush(storage: Storage, team: string): Promise<string> {
  let refused = '';
  for (;;) {
    const batch = (await queued(storage, team)).slice(0, 100);
    if (!batch.length) return refused;
    const sent = Date.now();
    const res = await request(team, '/changes', { method: 'POST', body: JSON.stringify({ changes: batch }) }).catch((e) => {
      if (unreachable(e)) return undefined;
      throw e;
    });
    if (!res?.ok) return retryLater(refused);
    const body = (await res.json().catch(() => ({}))) as { results?: Outcome[]; now?: unknown };
    if (Number.isFinite(body.now)) await remember(storage, 'clock', (body.now as number) - (sent + Date.now()) / 2);
    const outcomes = (body.results ?? []).filter((o) => batch.some((q) => q.id === o.id));
    const done = outcomes.filter((o) => !o.retry);
    for (const o of done) if (!o.ok) refused = o.error ?? 'The server refused a change.';
    // An add the server took: its row's ID, so the server's lists show under the device's own.
    const own = done.flatMap((o) => {
      const q = batch.find((b) => b.id === o.id);
      return q?.kind === 'add' && o.itemId ? [{ sql: 'INSERT OR REPLACE INTO own VALUES (?, ?, ?)', params: [q.list, String(o.itemId), q.id] }] : [];
    });
    if (done.length) await outbox(storage, (db) => db.transaction([...own, ...done.map((o) => ({ sql: 'DELETE FROM pending WHERE id = ?', params: [o.id] }))]));
    if (done.length < batch.length) return retryLater(refused);
  }
}
// Where a host has no background sync, the reconnect, launch and poll paths still send them.
const retryLater = async (refused: string) => {
  await Promise.resolve()
    .then(() => registerSync({ tag: 'outbox' }))
    .catch(() => {});
  return refused;
};

// Saved on the device first, then sent; a change with no connection is kept and sent later.
// `online`: where this host keeps nothing on the device (a test drive without a store), sent as before.
async function save(storage: Storage, code: string, change: Queued, online: () => Promise<{ ok: boolean; error: string }>) {
  sending.add(change.id);
  try {
    if (!(await enqueue(storage, code, change))) return await online();
    // Kept either way: a send that fails here goes out with the next one.
    const refused = await serial(() => flush(storage, code)).catch(() => '');
    return { ok: refused === '', error: refused };
  } finally {
    sending.delete(change.id);
  }
}
// Now by the server's clock, as last measured: the time a typed count and a tap are ordered by.
const now = async (storage: Storage) => Date.now() + Math.round((await recall<number>(storage, 'clock')) ?? 0);
const post = (code: string, path: string, body: unknown) => write(code, path, { method: 'POST', body: JSON.stringify(body) });

const sources: Sources = {
  whichHost: async () => ({ web: exactHost() === 'web' }),
  checkCode: async ([code]) => {
    const reply = await write(code, '/stores', { method: 'GET' });
    return reply.ok || reply.error !== 'Wrong team code.' ? reply : { ok: false, error: 'Wrong team code.' };
  },
  loadStores: ([code], _kept, storage) => names(code, 'stores', storage),
  loadProducts: ([code], _kept, storage) => names(code, 'products', storage),
  // The device's copy of this store's counts, with its waiting changes on top: sent first, so a reply
  // that brings the server's counts already includes them.
  loadStock: ([code, store], _kept, storage) =>
    serial(async (): Promise<Result<'loadStock'>> => {
      if (code === '' || store === '') return { store, lines: [], waiting: 0, offline: false, dropped: '' };
      // A change the server refused, while sending here or in the background, is dropped; this answer says why, once.
      const dropped = (await flush(storage, code)) || ((await recall<string>(storage, 'dropped')) ?? '');
      if (dropped) await outbox(storage, (db) => db.execute("DELETE FROM seen WHERE key = 'dropped'"));
      const got = await fromDevice(storage, `stock:${store}`, async (timeout) => {
        const body = (await read(code, `/stores/${encodeURIComponent(store)}/stock`, timeout)) ?? [];
        if (!body.every(isLine)) throw new Error('The server returned an invalid stock list.');
        return body.map((l) => ({ id: String(l.id), name: l.name, count: l.count }));
      });
      const waiting = await queued(storage, code);
      const own = await ownIds(storage, 'products');
      const base = got === 'denied' ? [] : got.value.map((l) => ({ ...l, id: own.get(l.id) ?? l.id }));
      const lines = withPending(base, waiting.filter((q) => q.kind === 'add' || !sending.has(q.id)), store);
      return { store, lines, waiting: waiting.length, offline: got !== 'denied' && got.offline, dropped };
    }),
  // Sends what's waiting, when the connection comes back and in a background wake.
  sendWaiting: async ([code], _kept, storage) => {
    const refused = code === '' ? '' : await serial(() => flush(storage, code)).catch(() => '');
    if (refused) await remember(storage, 'dropped', refused);
    return { ok: true, error: '' };
  },
  adjustStock: async ([code, storeId, productId, delta], _kept, storage) =>
    save(storage, code, { id: crypto.randomUUID(), kind: 'adjust', storeId, productId, delta, at: await now(storage) }, () =>
      post(code, '/adjust', { storeId: Number(storeId), productId: Number(productId), delta }),
    ),
  // The latest typed count wins on the server, by when it was typed here (see its applyChange).
  setStock: async ([code, storeId, productId, count], _kept, storage) =>
    save(storage, code, { id: crypto.randomUUID(), kind: 'setCount', storeId, productId, count, at: await now(storage) }, () =>
      post(code, '/set', { storeId: Number(storeId), productId: Number(productId), count }),
    ),
  addName: async ([code, list, name], _kept, storage) => {
    if (!isList(list)) return { ok: false, error: 'Invalid list.' };
    const id = crypto.randomUUID();
    // A new store's stock, until the server sends it: every product, at 0.
    if (list === 'stores') await remember(storage, `stock:${id}`, ((await recall<Item[]>(storage, 'products')) ?? []).map((p) => ({ id: p.id, name: p.name, count: 0 })));
    return save(storage, code, { id, kind: 'add', list, name }, () => post(code, `/${list}`, { name }));
  },
  // Sent after what's waiting, so the server knows a store or product added here by its ID.
  removeName: async ([code, list, id], _kept, storage) => {
    if (!isList(list)) return { ok: false, error: 'Invalid list.' };
    await serial(() => flush(storage, code)).catch(() => '');
    return write(code, `/${list}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  // Sign-out: this device keeps nothing of the team's, neither its lists nor its waiting changes.
  clearDevice: async (_args, _kept, storage) => {
    await outbox(storage, (db) => db.transaction([{ sql: 'DELETE FROM pending' }, { sql: 'DELETE FROM seen' }, { sql: 'DELETE FROM own' }]));
    return { ok: true, error: '' };
  },
};
export const answer: Answer = (source, args, store, storage, native) => sources[source](args, store, storage, native);

// +/− and typed counts show at once; the server's answer replaces them once it has them.
type StockAnswer = Result<'loadStock'>;
export const overlay: Overlay = (source, args, answer, writes) => {
  if (source !== 'loadStock') return undefined;
  const [, store] = args as [string, string];
  const shown = answer as StockAnswer;
  let lines = shown.lines;
  for (const w of writes) {
    if (w.answered || (w.source !== 'adjustStock' && w.source !== 'setStock')) continue;
    const [, wStore, product, n] = w.args as [string, string, string, number];
    if (wStore !== store) continue;
    lines = lines.map((l) =>
      l.id !== product ? l : { ...l, count: w.source === 'setStock' ? n : Math.min(1_000_000, Math.max(0, l.count + n)) },
    );
  }
  return { ...shown, lines } as never;
};
