// The API for local dev and Exact's tests: `bun server.ts`. Production serves the same handler
// from Expo Hosting at /api (src/app/api/[...path]+api.ts).
// It talks to Turso (TURSO_DATABASE_URL, TURSO_AUTH_TOKEN) and checks TEAM_CODE on every request.
// `test` and `verify` set DB to a scratch file instead, so tests never touch Turso.
import { createClient } from '@libsql/client';
import { handle } from './src/server/api.ts';
import { SCHEMA } from './src/server/db.ts';

const db = process.env.DB
  ? createClient({ url: `file:${process.env.DB}` })
  : createClient({
      // @libsql/client refuses `turso:` URLs; the same host answers as `libsql:`.
      url: (process.env.TURSO_DATABASE_URL ?? 'file:data.db').replace(/^turso:/, 'libsql:'),
      authToken: process.env.TURSO_AUTH_TOKEN,
    });

// Every device signs in with one shared team code. Tests (a scratch DB) always use `test-code`.
const TEAM_CODE = process.env.DB ? 'test-code' : process.env.TEAM_CODE;
if (!TEAM_CODE) throw new Error('Set TEAM_CODE before starting server.ts');

await db.batch(SCHEMA, 'write');

// app.ts's local API address (its default). Not imported: app.ts imports Exact's modules, which only Exact's build reads.
Bun.serve({ hostname: '127.0.0.1', port: 8787, fetch: (req) => handle(req, db, TEAM_CODE) });
console.log('server.ts: http://127.0.0.1:8787');
