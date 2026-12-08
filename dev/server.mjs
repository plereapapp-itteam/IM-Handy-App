/* Local harness: runs the real Worker against node:sqlite with a D1 shim.
   Not deployed. It exists so the API can be tested without wrangler. */
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const db = new DatabaseSync(process.env.DB_FILE || ':memory:');
db.exec(readFileSync(join(ROOT, 'schema.sql'), 'utf8'));

/* D1 returns {results,success,meta} from all(), a row or null from first(),
   and takes bound params positionally. node:sqlite is close enough that the
   shim is this short. */
const wrap = (sql) => ({
  bind(...a) {
    const p = a.map((x) => (x === undefined ? null : x));
    return {
      all() { return { results: db.prepare(sql).all(...p), success: true, meta: {} } },
      first() { const r = db.prepare(sql).get(...p); return r === undefined ? null : r },
      run() { const r = db.prepare(sql).run(...p); return { success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } } },
      __sql: sql, __p: p,
    };
  },
  all() { return { results: db.prepare(sql).all(), success: true, meta: {} } },
  first() { const r = db.prepare(sql).get(); return r === undefined ? null : r },
  run() { const r = db.prepare(sql).run(); return { success: true, meta: { changes: r.changes } } },
});
const DB = {
  prepare: wrap,
  async batch(stmts) { return stmts.map((s) => (s.__sql && /^\s*(insert|update|delete)/i.test(s.__sql) ? s.run() : s.all())) },
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css', '.json': 'application/json', '.b64': 'text/plain', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2' };

const ASSETS = {
  async fetch(req) {
    const u = new URL(req.url);
    let p = decodeURIComponent(u.pathname);
    if (p.endsWith('/')) p += 'index.html';
    const f = join(ROOT, 'public', p);
    if (!f.startsWith(join(ROOT, 'public')) || !existsSync(f) || statSync(f).isDirectory())
      return new Response('Not found', { status: 404 });
    return new Response(readFileSync(f), { headers: { 'content-type': MIME[extname(f)] || 'application/octet-stream' } });
  },
};

const worker = (await import(join(ROOT, 'src/index.js'))).default;
/* A stand-in for the Cloudflare send_email binding, so the feedback route
   can be exercised end to end without actually mailing anyone. Set
   MAIL_FAILS=1 to check the Worker still reports stored-but-not-emailed. */
const sent = [];
const SEND_EMAIL = {
  async send(m) {
    if (process.env.MAIL_FAILS === '1') throw new Error('simulated mail failure');
    sent.push(m); console.log('[mail]', m.to[0].email, '|', m.subject);
  },
};
const env = { DB, ASSETS, DEV_TRAINER: '1', SEND_EMAIL,
  FEEDBACK_TO: 'contactus@ple-reap.site', FEEDBACK_FROM: 'noreply@ple-reap.site' };
if (process.env.NO_MAIL === '1') { delete env.SEND_EMAIL }

createServer(async (rq, rs) => {
  const chunks = []; for await (const c of rq) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const req = new Request('http://localhost' + rq.url, {
    method: rq.method, headers: rq.headers, body,
    duplex: body ? 'half' : undefined,
  });
  let res;
  try { res = await worker.fetch(req, env, {}) }
  catch (e) { console.error(e); res = new Response('harness error: ' + e.message, { status: 500 }) }
  rs.writeHead(res.status, Object.fromEntries(res.headers));
  rs.end(Buffer.from(await res.arrayBuffer()));
}).listen(8790, () => console.log('harness on http://localhost:8790'));
