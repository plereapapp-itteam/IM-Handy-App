/* PLE REAP Medicine — Worker
 *
 * Serves both apps as static assets and answers /api/* from D1.
 *
 * Three roles, told apart on the server, never by what the browser claims:
 *   admin      a trainer whose row in `trainers` says role = 'admin'
 *              (or whose email is in ADMIN_EMAILS). Sees and manages
 *              everything: all trainers, all residents, all codes, the audit.
 *   trainer    signs in on the Guild with a password alone; each trainer's
 *              password is unique and finds their account (accounts made by
 *              an administrator; the first administrator is created once,
 *              with the Guild password as proof). A sign-in is a session
 *              cookie the Worker checks on every /api/t/* call. Sees only the
 *              residents assigned to them and the codes they made.
 *              (Cloudflare Access still works as an alternative if
 *              ACCESS_TEAM_DOMAIN / ACCESS_AUD are ever configured.)
 *   resident   identified by their personal resident code, sent as
 *              X-Resident-Code. Sees only their own record.
 *
 * Residents join with an enrollment ACCESS CODE a trainer generated. The
 * server looks the code up, checks it is active, unexpired and not used up,
 * and assigns the new resident to the trainer who made it. The browser never
 * says which trainer: it cannot choose or change that.
 *
 * The resident can never read a station's examiner material: the only OSCE
 * rows they can fetch are their own session's candidate packet and the feed
 * the examiner has already released.
 */
import { STEPS } from './schema.js';

const JSON_H = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

const json = (o, status = 200, extra) =>
  new Response(JSON.stringify(o), { status, headers: { ...JSON_H, ...(extra || {}) } });
const bad = (msg, status = 400) => json({ error: msg }, status);
const now = () => Date.now();
const str = (v, max = 200) => (v == null ? '' : String(v)).trim().slice(0, max);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/* A code a tired person can read off a whiteboard and type on a phone:
   no 0/O, no 1/I/l, no vowels, so it cannot spell anything unfortunate. */
const ALPHABET = '23456789BCDFGHJKMNPQRSTVWXYZ';
function makeCode(n = 8) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  let s = '';
  for (let i = 0; i < n; i++) s += ALPHABET[b[i] % ALPHABET.length];
  return s.slice(0, 4) + '-' + s.slice(4);
}
const normCode = (v) => str(v, 40).toUpperCase().replace(/\s+/g, '');

/* ------------------------------------------------------------- schema */

let SCHEMA_OK = false;
async function ensureSchema(env) {
  if (SCHEMA_OK) return;
  let at = 0;
  try {
    const r = await env.DB.prepare("SELECT v FROM meta WHERE k = 'schema'").first();
    at = r ? Number(r.v) || 0 : 0;
  } catch (e) { at = 0; }
  if (at < STEPS.length) {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)').run();
    for (let i = at; i < STEPS.length; i++) {
      /* one round trip per step keeps a fresh install inside D1's
         per-request query limit; if a column already exists (two Workers
         upgrading at once) redo the step one statement at a time */
      try { await env.DB.batch(STEPS[i].map((sql) => env.DB.prepare(sql))); }
      catch (e) {
        for (const sql of STEPS[i]) {
          try { await env.DB.prepare(sql).run(); }
          catch (e2) { if (!/duplicate column/i.test(String(e2 && e2.message))) throw e2; }
        }
      }
      await env.DB.prepare(
        "INSERT INTO meta (k, v) VALUES ('schema', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"
      ).bind(String(i + 1)).run();
    }
  }
  SCHEMA_OK = true;
}

async function audit(env, actor, role, action, target, detail) {
  try {
    await env.DB.prepare(
      'INSERT INTO audit (actor, role, action, target, detail, at) VALUES (?,?,?,?,?,?)'
    ).bind(String(actor || '?'), role || null, action, target == null ? null : String(target),
           detail ? JSON.stringify(detail).slice(0, 4000) : null, now()).run();
  } catch (e) { console.error('audit', e && e.message); }
}

/* ----------------------------------------------------- trainer identity */

/* Trainer identity comes from the signed JWT Cloudflare Access attaches
   (Cf-Access-Jwt-Assertion), verified here against the team's public keys.
   The plain email header is NOT trusted on its own: on any hostname Access
   does not cover (e.g. the workers.dev address) a caller could set it. If
   ACCESS_TEAM_DOMAIN / ACCESS_AUD are not configured, trainer routes stay
   closed. */
let CERTS = null, CERTS_AT = 0;
const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

async function accessKeys(team, force) {
  if (!force && CERTS && now() - CERTS_AT < 3600000) return CERTS;
  const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error('Access certs ' + r.status);
  CERTS = (await r.json()).keys || [];
  CERTS_AT = now();
  return CERTS;
}

async function accessEmail(req, env) {
  const team = (env.ACCESS_TEAM_DOMAIN || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const aud = env.ACCESS_AUD || '';
  const jwt = req.headers.get('cf-access-jwt-assertion') || '';
  if (!team || !aud || !jwt || team.includes('PASTE') || aud.includes('PASTE')) return null;
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  let head, body;
  try {
    head = JSON.parse(new TextDecoder().decode(b64u(parts[0])));
    body = JSON.parse(new TextDecoder().decode(b64u(parts[1])));
  } catch (e) { return null; }
  if (head.alg !== 'RS256') return null;
  let jwk = (await accessKeys(team)).find((k) => k.kid === head.kid);
  if (!jwk) jwk = (await accessKeys(team, true)).find((k) => k.kid === head.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]),
    new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) return null;
  const t = Math.floor(now() / 1000);
  const auds = Array.isArray(body.aud) ? body.aud : [body.aud];
  if (!auds.includes(aud)) return null;
  if (body.exp && body.exp < t) return null;
  if (body.nbf && body.nbf > t + 60) return null;
  if (body.iss && body.iss !== `https://${team}`) return null;
  return body.email || null;
}

/* ------------------------------------------------ built-in trainer sign-in */
/* Passwords never reach the Worker. The browser stretches them first
   (PBKDF2-SHA256, 210,000 rounds) and sends only that key. The Worker keeps
   a lookup hash of the key (to find whose password it is: sign-in asks for
   nothing else) and a separately salted SHA-256 to verify it. A stolen database still
   costs an attacker the full stretching per guess, and the Worker stays well
   inside its CPU budget. Sessions are random tokens in an HttpOnly cookie;
   only their hash is stored. */
const COOKIE = 'tg_s';
const DAY = 86400000;
const KEY_RE = /^[A-Za-z0-9+/=]{40,64}$/;
const enc = new TextEncoder();
function b64(bytes) { let t = ''; bytes.forEach((x) => (t += String.fromCharCode(x))); return btoa(t) }
async function sha256b64(text) { return b64(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)))) }
function randTok(n) { const b = new Uint8Array(n); crypto.getRandomValues(b); return b64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }
function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const pwHash = (salt, key) => sha256b64(salt + ':' + key);
function cookieOf(req, name) {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}

async function sessionEmail(req, env) {
  const tok = cookieOf(req, COOKIE);
  if (!tok) return null;
  const th = await sha256b64(tok);
  const s = await env.DB.prepare('SELECT email, expires_at, last_used FROM sessions WHERE token_hash = ?').bind(th).first();
  if (!s || s.expires_at < now()) return null;
  if (!s.last_used || now() - s.last_used > 10 * 60000) {
    await env.DB.prepare('UPDATE sessions SET last_used = ? WHERE token_hash = ?').bind(now(), th).run();
  }
  return s.email;
}
async function newSession(env, req, email, remember) {
  const tok = randTok(32);
  const ttl = remember ? 30 * DAY : 12 * 3600000;
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now()).run();
  await env.DB.prepare('INSERT INTO sessions (token_hash, email, created_at, expires_at, last_used, ua) VALUES (?,?,?,?,?,?)')
    .bind(await sha256b64(tok), email, now(), now() + ttl, now(), str(req.headers.get('user-agent'), 200)).run();
  return COOKIE + '=' + tok + '; Path=/; HttpOnly; Secure; SameSite=Lax' + (remember ? '; Max-Age=' + 30 * 86400 : '');
}
const CLEAR = COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0';

/* With no username, guesses are limited per network address: 10 wrong
   passwords in 15 minutes locks that address out for the rest of the window,
   and 200 across everyone pauses sign-in for all (a sign of a real attack). */
async function tooMany(env, email, ip) {
  const since = now() - 15 * 60000;
  const a = email ? await env.DB.prepare('SELECT COUNT(*) AS n FROM login_fail WHERE email = ? AND at > ?').bind(email, since).first() : { n: 0 };
  const b = await env.DB.prepare('SELECT COUNT(*) AS n FROM login_fail WHERE ip = ? AND at > ?').bind(ip || 'local', since).first();
  const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM login_fail WHERE at > ?').bind(since).first();
  return (a && a.n >= 8) || (b && b.n >= 10) || (c && c.n >= 200);
}
const lookupOf = (key) => sha256b64('lookup:' + key);
/* Set a trainer's password. Passwords double as usernames, so two trainers
   may not share one. */
async function setPassword(env, email, key, mustChange) {
  const lk = await lookupOf(key);
  const clash = await env.DB.prepare('SELECT email FROM trainers WHERE pw_lookup = ? AND email <> ?').bind(lk, email).first();
  if (clash) return 'That password is already in use. Choose a different one.';
  const salt = randTok(16);
  await env.DB.prepare('UPDATE trainers SET pw_hash = ?, pw_salt = ?, pw_lookup = ?, pw_set_at = ?, must_change = ? WHERE email = ?')
    .bind(await pwHash(salt, key), salt, lk, now(), mustChange ? 1 : 0, email).run();
  return null;
}
const newHandle = () => 'trainer-' + randTok(6).toLowerCase().replace(/[^a-z0-9]/g, 'x');
const failed = (env, email, ip) =>
  env.DB.prepare('INSERT INTO login_fail (email, ip, at) VALUES (?,?,?)').bind(email || null, ip || 'local', now()).run();

async function authApi(req, env, path) {
  const ip = req.headers.get('cf-connecting-ip') || '';
  const meRow = async (email) => email
    ? env.DB.prepare('SELECT email, name, role, active, must_change FROM trainers WHERE email = ?').bind(email).first()
    : null;
  const pub = (r) => ({ email: r.email, name: r.name, role: r.role, mustChange: !!r.must_change });

  if (path === '/api/t/auth/status' && req.method === 'GET') {
    const any = await env.DB.prepare('SELECT 1 AS x FROM trainers WHERE pw_lookup IS NOT NULL AND active = 1 LIMIT 1').first();
    const email = await trainerEmail(req, env);
    const r = await meRow(email ? email.toLowerCase() : null);
    const ok = r && r.active;
    return json({ setup: !any, signedIn: !!ok, me: ok ? pub(r) : null, guildPassword: !!env.GUILD_PASSWORD });
  }

  if (path === '/api/t/auth/setup' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const any = await env.DB.prepare('SELECT 1 AS x FROM trainers WHERE pw_lookup IS NOT NULL AND active = 1 LIMIT 1').first();
    if (any) return bad('The Guild is already set up. Sign in instead.', 409);
    if (!env.GUILD_PASSWORD) return bad('First add the GUILD_PASSWORD secret in Cloudflare (im-handy-app → Settings → Variables and Secrets), then try again.', 400);
    if (await tooMany(env, null, ip)) return bad('Too many attempts. Wait 15 minutes and try again.', 429);
    if (!safeEq(String(b.setupKey || ''), env.GUILD_PASSWORD)) { await failed(env, null, ip); return bad('That is not the Guild password.', 403); }
    if (!KEY_RE.test(String(b.key || ''))) return bad('Choose a password.');
    /* reuse an administrator row if one exists, otherwise make one */
    let row = await env.DB.prepare("SELECT email FROM trainers WHERE role = 'admin' ORDER BY created_at LIMIT 1").first();
    let email = row && row.email;
    if (!email) {
      email = 'admin';
      await env.DB.prepare(
        "INSERT OR IGNORE INTO trainers (email, name, role, active, created_at, created_by) VALUES (?, 'Administrator', 'admin', 1, ?, 'setup')"
      ).bind(email, now()).run();
    }
    await env.DB.prepare("UPDATE trainers SET role = 'admin', active = 1, name = COALESCE(name, 'Administrator') WHERE email = ?").bind(email).run();
    const why = await setPassword(env, email, b.key, false);
    if (why) return bad(why, 409);
    await audit(env, email, 'admin', 'trainer.setup_admin', email, null);
    const r = await meRow(email);
    return json({ me: pub(r) }, 200, { 'set-cookie': await newSession(env, req, email, true) });
  }

  if (path === '/api/t/auth/login' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const key = String(b.key || '');
    if (!KEY_RE.test(key)) return bad('Enter your password.');
    if (await tooMany(env, null, ip)) return bad('Too many attempts. Wait 15 minutes and try again.', 429);
    const r = await env.DB.prepare('SELECT email, name, role, active, must_change, pw_hash, pw_salt FROM trainers WHERE pw_lookup = ?').bind(await lookupOf(key)).first();
    const good = r && r.pw_hash && safeEq(await pwHash(r.pw_salt, key), r.pw_hash);
    if (!good) { await failed(env, null, ip); return bad('That password is not right.', 401); }
    if (!r.active) return bad('Your trainer account has been deactivated. Ask an administrator.', 403);
    await env.DB.prepare('UPDATE trainers SET last_seen = ? WHERE email = ?').bind(now(), r.email).run();
    await audit(env, r.email, r.role, 'trainer.sign_in', r.email, null);
    return json({ me: pub(r) }, 200, { 'set-cookie': await newSession(env, req, r.email, b.remember !== false) });
  }

  if (path === '/api/t/auth/logout' && req.method === 'POST') {
    const tok = cookieOf(req, COOKIE);
    if (tok) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256b64(tok)).run();
    return json({ ok: true }, 200, { 'set-cookie': CLEAR });
  }

  if (path === '/api/t/auth/password' && req.method === 'POST') {
    const email = await trainerEmail(req, env);
    if (!email) return bad('Sign in first.', 401);
    const b = await req.json().catch(() => ({}));
    if (!KEY_RE.test(String(b.next || ''))) return bad('Choose a new password.');
    const r = await env.DB.prepare('SELECT email, role, active, pw_hash, pw_salt FROM trainers WHERE email = ?').bind(email.toLowerCase()).first();
    if (!r || !r.active) return bad('Your trainer account has been deactivated.', 403);
    if (await tooMany(env, r.email, ip)) return bad('Too many attempts. Wait 15 minutes and try again.', 429);
    if (r.pw_hash && !safeEq(await pwHash(r.pw_salt, String(b.current || '')), r.pw_hash)) {
      await failed(env, r.email, ip); return bad('Your current password is not right.', 403);
    }
    const why = await setPassword(env, r.email, b.next, false);
    if (why) return bad(why, 409);
    /* sign out everywhere else; this device stays signed in */
    const tok = cookieOf(req, COOKIE), th = tok ? await sha256b64(tok) : '';
    await env.DB.prepare('DELETE FROM sessions WHERE email = ? AND token_hash <> ?').bind(r.email, th).run();
    await audit(env, r.email, r.role, 'trainer.password_change', r.email, null);
    return json({ ok: true });
  }
  return null;
}

async function trainerEmail(req, env) {
  if (env.DEV_TRAINER && req.headers.get('x-dev-trainer')) return req.headers.get('x-dev-trainer'); /* local harness only */
  const s = await sessionEmail(req, env);
  if (s) return s;
  return accessEmail(req, env);   /* only if Cloudflare Access is configured */
}

const adminList = (env) => String(env.ADMIN_EMAILS || '').toLowerCase().split(/[\s,;]+/).filter((x) => x && x.includes('@'));

/* Who is calling, and as what. A trainer row is created the first time a
   person Access let through calls the API. The very first one becomes admin
   when ADMIN_EMAILS is empty, so a fresh install is never without one. */
async function trainerCtx(req, env) {
  const raw = await trainerEmail(req, env);
  if (!raw) return { err: bad('Please sign in to the Trainer\u2019s Guild.', 401) };
  const email = raw.toLowerCase();
  const admins = adminList(env);
  let row = await env.DB.prepare('SELECT email, name, role, active, must_change FROM trainers WHERE email = ?').bind(email).first();
  if (!row) {
    let role = admins.includes(email) ? 'admin' : 'trainer';
    if (!admins.length) {
      const any = await env.DB.prepare("SELECT 1 AS x FROM trainers WHERE role = 'admin' AND active = 1 LIMIT 1").first();
      if (!any) role = 'admin';
    }
    await env.DB.prepare(
      'INSERT OR IGNORE INTO trainers (email, role, active, created_at, created_by, last_seen) VALUES (?,?,1,?,?,?)'
    ).bind(email, role, now(), 'access', now()).run();
    await audit(env, email, role, 'trainer.first_sign_in', email, { role });
    row = { email, name: null, role, active: 1 };
  } else {
    if (admins.includes(email) && row.role !== 'admin') {
      await env.DB.prepare("UPDATE trainers SET role = 'admin' WHERE email = ?").bind(email).run();
      row.role = 'admin';
    }
    await env.DB.prepare('UPDATE trainers SET last_seen = ? WHERE email = ?').bind(now(), email).run();
  }
  if (!row.active) return { err: bad('Your trainer account has been deactivated. Ask an administrator.', 403) };
  return { email, name: row.name, role: row.role, admin: row.role === 'admin', mustChange: !!row.must_change };
}

/* May this trainer see / act on this resident? Admins: always. */
async function ownResident(env, who, id) {
  const r = await env.DB.prepare('SELECT id, name, trainer, active FROM residents WHERE id = ?').bind(id | 0).first();
  if (!r) return null;
  if (who.admin || r.trainer === who.email) return r;
  return null;
}

/* ------------------------------------------------------------ resident */

async function residentOf(req, env) {
  const code = normCode(req.headers.get('x-resident-code'));
  if (!code) return null;
  const r = await env.DB.prepare(
    'SELECT id, code, name, year, cohort, email, trainer FROM residents WHERE code = ? AND active = 1'
  ).bind(code).first();
  if (r) {
    /* last_seen is what the Activity Monitor calls "last active"; writing it
       on every request is one cheap UPDATE and saves a heartbeat endpoint. */
    await env.DB.prepare('UPDATE residents SET last_seen = ? WHERE id = ?').bind(now(), r.id).run();
  }
  return r || null;
}

async function residentByBody(env, b) {
  const code = normCode(b && b.code);
  return code ? env.DB.prepare('SELECT id FROM residents WHERE code = ? AND active = 1').bind(code).first() : null;
}

/* Why an access code cannot be used right now, or null if it can. */
async function codeProblem(env, c) {
  if (!c) return 'That access code does not exist. Check it with your trainer.';
  if (!c.active) return 'That access code has been deactivated. Ask your trainer for a new one.';
  if (c.expires_at && c.expires_at < now()) return 'That access code has expired. Ask your trainer for a new one.';
  if (c.max_uses) {
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM residents WHERE access_code_id = ?').bind(c.id).first();
    if (n && n.n >= c.max_uses) return 'That access code has reached its limit. Ask your trainer for a new one.';
  }
  const t = await env.DB.prepare('SELECT active FROM trainers WHERE email = ?').bind(c.trainer).first();
  if (!t || !t.active) return 'That access code belongs to a trainer who is no longer active.';
  return null;
}

async function saveSummary(env, rid, b) {
  const data = b && b.data;
  if (!data || typeof data !== 'object') return false;
  const txt = JSON.stringify(data);
  if (txt.length > 60000) return false;
  const overall = b.overall == null ? null : Math.max(0, Math.min(100, Number(b.overall) || 0));
  await env.DB.prepare(
    `INSERT INTO resident_summary (resident_id, data, overall, status, updated_at) VALUES (?,?,?,?,?)
     ON CONFLICT(resident_id) DO UPDATE SET data = excluded.data, overall = excluded.overall,
       status = excluded.status, updated_at = excluded.updated_at`
  ).bind(rid, txt, overall, str(b.status, 30) || null, now()).run();
  return true;
}

/* Everything one resident's record holds, for the resident themself or a
   trainer allowed to see them. */
async function residentRecord(env, id) {
  const r = await env.DB.prepare(
    `SELECT r.id, r.code, r.name, r.email, r.year, r.cohort, r.institution, r.mobile, r.active,
            r.trainer, r.created_at, r.enrolled_at, r.last_seen,
            t.name AS trainer_name, a.code AS access_code, a.label AS access_label
       FROM residents r LEFT JOIN trainers t ON t.email = r.trainer
       LEFT JOIN access_codes a ON a.id = r.access_code_id WHERE r.id = ?`
  ).bind(id).first();
  if (!r) return null;
  const sm = await env.DB.prepare('SELECT data, overall, status, updated_at FROM resident_summary WHERE resident_id = ?').bind(id).first();
  const papers = await env.DB.prepare(
    `SELECT p.id, p.title, p.minutes, a.status, a.score, a.max, a.started_at, a.submitted_at
       FROM paper_assign a JOIN papers p ON p.id = a.paper_id WHERE a.resident_id = ? ORDER BY p.created_at DESC`
  ).bind(id).all();
  const osce = await env.DB.prepare(
    `SELECT id, station_no, station_id, phase, score, max, created_at, closed_at, trainer
       FROM osce_sessions WHERE resident_id = ? ORDER BY created_at DESC LIMIT 50`
  ).bind(id).all();
  const ev = await env.DB.prepare(
    'SELECT plate, kind, detail, score, max, at FROM events WHERE resident_id = ? ORDER BY at DESC LIMIT 60'
  ).bind(id).all();
  const pk = await env.DB.prepare('SELECT COUNT(*) AS n, MAX(updated_at) AS at FROM progress WHERE resident_id = ?').bind(id).first();
  let summary = null;
  if (sm) { try { summary = { ...JSON.parse(sm.data), overall: sm.overall, status: sm.status, updatedAt: sm.updated_at } } catch (e) {} }
  return {
    profile: r, summary,
    papers: papers.results || [], osce: osce.results || [], events: ev.results || [],
    sync: { keys: pk ? pk.n : 0, at: pk ? pk.at : null },
  };
}

async function residentApi(req, env, path, url) {
  /* sendBeacon cannot set headers, so a page being closed sends its code in
     the body instead. Same lookup, different envelope. */
  if (path === '/api/state' && url.searchParams.get('beacon') === '1' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const r = await residentByBody(env, b);
    if (!r) return json({ saved: 0 });
    const list = Array.isArray(b.entries) ? b.entries.slice(0, 400) : [];
    if (!list.length) return json({ saved: 0 });
    const t = now();
    const st = env.DB.prepare(
      `INSERT INTO progress (resident_id, k, v, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(resident_id, k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`);
    await env.DB.batch(list
      .filter((e) => e && typeof e[0] === 'string' && typeof e[1] === 'string' && e[1].length < 400000)
      .map((e) => st.bind(r.id, e[0], e[1], t)));
    return json({ saved: list.length });
  }
  if (path === '/api/summary' && url.searchParams.get('beacon') === '1' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const r = await residentByBody(env, b);
    return json({ saved: r ? await saveSummary(env, r.id, b) : false });
  }

  /* --- enroll with a trainer's access code ------------------------ */
  if (path === '/api/enroll' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const code = normCode(b.accessCode);
    const name = str(b.name, 120);
    const email = str(b.email, 160).toLowerCase();
    if (!code) return bad('Enter the access code your trainer gave you.');
    if (name.length < 3) return bad('Enter your full name.');
    if (!EMAIL_RE.test(email)) return bad('Enter a valid email address.');
    const c = await env.DB.prepare('SELECT * FROM access_codes WHERE code = ?').bind(code).first();
    if (!c) {
      const personal = await env.DB.prepare('SELECT 1 AS x FROM residents WHERE code = ?').bind(code).first();
      if (personal) return bad('That code is already linked to a resident. Enter it on the first screen to sign in.', 409);
    }
    const why = await codeProblem(env, c);
    if (why) return bad(why, c ? 403 : 404);
    const dup = await env.DB.prepare('SELECT id FROM residents WHERE email = ?').bind(email).first();
    if (dup) return bad('This email is already enrolled. Sign in with your own access code (shown when you enrolled), or ask your trainer for it.', 409);
    const t = now();
    for (let i = 0; i < 5; i++) {
      const mine = makeCode();
      try {
        const r = await env.DB.prepare(
          `INSERT INTO residents (code, name, email, year, cohort, institution, mobile, trainer, access_code_id,
                                  created_by, created_at, enrolled_at, last_seen)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id, code, name, email, year, cohort, institution, trainer`
        ).bind(mine, name, email, str(b.year, 20) || c.year || null, c.cohort || null,
               str(b.institution, 160) || null, str(b.mobile, 30) || null, c.trainer, c.id,
               'enroll:' + c.code, t, t, t).first();
        await audit(env, 'resident:' + email, 'resident', 'resident.enroll', r.id, { accessCode: c.code, trainer: c.trainer });
        const tr = await env.DB.prepare('SELECT name FROM trainers WHERE email = ?').bind(c.trainer).first();
        return json({ resident: { ...r, trainer_name: tr && tr.name } });
      } catch (e) {
        const m = String(e && e.message);
        if (/residents\.email|ux_res_email/i.test(m)) return bad('This email is already enrolled.', 409);
        if (!/UNIQUE/i.test(m)) throw e; /* personal code collision: draw again */
      }
    }
    return bad('Could not enroll you just now. Try again.', 500);
  }

  /* --- sign in with a personal resident code ----------------------- */
  if (path === '/api/enrol' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const code = normCode(b.code);
    if (!code) return bad('No code given.');
    const r = await env.DB.prepare(
      'SELECT id, code, name, email, year, cohort, institution, trainer FROM residents WHERE code = ? AND active = 1'
    ).bind(code).first();
    if (!r) {
      /* a group enrollment code: usable, but we need to know who is joining */
      const ac = await env.DB.prepare('SELECT * FROM access_codes WHERE code = ?').bind(code).first();
      if (ac) {
        const why = await codeProblem(env, ac);
        if (why) return bad(why, 403);
        const tr = await env.DB.prepare('SELECT name FROM trainers WHERE email = ?').bind(ac.trainer).first();
        return json({ needsDetails: true, label: ac.label || null, trainer: (tr && tr.name) || ac.trainer });
      }
      return bad('That access code is not valid. Check it with your trainer.', 404);
    }
    await env.DB.prepare('UPDATE residents SET last_seen = ? WHERE id = ?').bind(now(), r.id).run();
    return json({ resident: r });
  }

  const me = await residentOf(req, env);
  if (!me) return bad('Enter the code your trainer gave you.', 401);

  /* --- my own record ------------------------------------------------ */
  if (path === '/api/me' && req.method === 'GET') {
    const rec = await residentRecord(env, me.id);
    /* the resident sees their record, not the trainer-only bits */
    delete rec.sync;
    return json(rec);
  }
  if (path === '/api/me' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    /* only these fields: trainer, email, code and status are not theirs to set */
    const name = str(b.name, 120);
    if (name && name.length < 3) return bad('Enter your full name.');
    await env.DB.prepare(
      `UPDATE residents SET name = COALESCE(NULLIF(?, ''), name), year = ?, institution = ?, mobile = ? WHERE id = ?`
    ).bind(name, str(b.year, 20) || null, str(b.institution, 160) || null, str(b.mobile, 30) || null, me.id).run();
    await audit(env, 'resident:' + (me.email || me.id), 'resident', 'resident.profile_update', me.id, null);
    return json({ ok: true });
  }
  if (path === '/api/summary' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    return json({ saved: await saveSummary(env, me.id, b) });
  }

  /* --- progress mirror ------------------------------------------- */
  if (path === '/api/state' && req.method === 'GET') {
    const since = Number(url.searchParams.get('since') || 0);
    const rs = await env.DB.prepare(
      'SELECT k, v, updated_at FROM progress WHERE resident_id = ? AND updated_at > ? ORDER BY updated_at'
    ).bind(me.id, since).all();
    return json({ now: now(), entries: rs.results || [] });
  }
  if (path === '/api/state' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const list = Array.isArray(b.entries) ? b.entries.slice(0, 400) : [];
    if (!list.length) return json({ saved: 0 });
    const t = now();
    const st = env.DB.prepare(
      `INSERT INTO progress (resident_id, k, v, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(resident_id, k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`
    );
    await env.DB.batch(
      list
        .filter((e) => e && typeof e[0] === 'string' && typeof e[1] === 'string' && e[1].length < 400000)
        .map((e) => st.bind(me.id, e[0], e[1], t))
    );
    return json({ saved: list.length, at: t });
  }

  /* --- activity stream -------------------------------------------- */
  if (path === '/api/event' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    if (!b.plate || !b.kind) return bad('plate and kind are required');
    /* the app may report when something happened (a test finished offline),
       but never in the future and never more than a week back */
    let at = Number(b.at) || now();
    if (at > now() || at < now() - 7 * 86400000) at = now();
    await env.DB.prepare(
      'INSERT INTO events (resident_id, plate, kind, detail, score, max, at) VALUES (?,?,?,?,?,?,?)'
    ).bind(me.id, String(b.plate).slice(0, 60), String(b.kind).slice(0, 40),
           b.detail ? JSON.stringify(b.detail).slice(0, 8000) : null,
           b.score == null ? null : Number(b.score),
           b.max == null ? null : Number(b.max), at).run();
    return json({ ok: true });
  }

  /* --- the OSCE station the examiner is running ------------------- */
  if (path === '/api/osce/live' && req.method === 'GET') {
    const s = await env.DB.prepare(
      `SELECT id, station_no, cand, phase, note, started_at, ends_at
         FROM osce_sessions WHERE resident_id = ? AND phase <> 'closed'
         ORDER BY created_at DESC LIMIT 1`
    ).bind(me.id).first();
    if (!s) {
      /* a station closed in the last few minutes still belongs on screen,
         so the resident sees it end rather than having it vanish */
      const c = await env.DB.prepare(
        `SELECT id, station_no, cand, phase, note, started_at, ends_at FROM osce_sessions
          WHERE resident_id = ? AND closed_at > ? ORDER BY closed_at DESC LIMIT 1`
      ).bind(me.id, now() - 15 * 60000).first();
      if (!c) return json({ session: null });
      return json({ session: await withFeed(env, c) });
    }
    return json({ session: await withFeed(env, s) });
  }

  if (path === '/api/osce/task' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const own = await env.DB.prepare(
      'SELECT id FROM osce_sessions WHERE id = ? AND resident_id = ?'
    ).bind(String(b.session || ''), me.id).first();
    if (!own) return bad('That station is not yours.', 403);
    await env.DB.prepare(
      `INSERT INTO osce_tasks (session_id, idx, done, text, at) VALUES (?,?,1,?,?)
       ON CONFLICT(session_id, idx) DO UPDATE SET done = 1, text = excluded.text, at = excluded.at`
    ).bind(own.id, Number(b.idx) | 0, String(b.text || '').slice(0, 8000), now()).run();
    return json({ ok: true });
  }

  /* --- papers ------------------------------------------------------ */
  if (path === '/api/papers' && req.method === 'GET') {
    const rs = await env.DB.prepare(
      `SELECT p.id, p.title, p.minutes, p.opens_at, p.closes_at,
              a.status, a.score, a.max, a.submitted_at,
              (SELECT COUNT(*) FROM paper_items i WHERE i.paper_id = p.id) AS items
         FROM paper_assign a JOIN papers p ON p.id = a.paper_id
        WHERE a.resident_id = ? ORDER BY p.created_at DESC`
    ).bind(me.id).all();
    return json({ papers: rs.results || [] });
  }
  if (path === '/api/paper/submit' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const id = String(b.paper || '');
    const a = await env.DB.prepare(
      'SELECT status FROM paper_assign WHERE paper_id = ? AND resident_id = ?'
    ).bind(id, me.id).first();
    if (!a) return bad('That paper was not set for you.', 403);
    if (a.status === 'submitted') return bad('That paper is already in.', 409);
    const keys = await env.DB.prepare(
      'SELECT idx, key_idx, domain FROM paper_items WHERE paper_id = ?'
    ).bind(id).all();
    const K = {};
    (keys.results || []).forEach((r) => (K[r.idx] = r));
    const given = Array.isArray(b.answers) ? b.answers : [];
    let score = 0;
    const st = env.DB.prepare(
      `INSERT INTO paper_answers (paper_id, resident_id, idx, choice, correct, ms) VALUES (?,?,?,?,?,?)
       ON CONFLICT(paper_id, resident_id, idx) DO UPDATE SET choice=excluded.choice, correct=excluded.correct, ms=excluded.ms`
    );
    const rows = [];
    given.forEach((g) => {
      const k = K[g.idx];
      if (!k) return;
      const ok = Number(g.choice) === k.key_idx ? 1 : 0;
      score += ok;
      rows.push(st.bind(id, me.id, g.idx | 0, g.choice == null ? null : g.choice | 0, ok, g.ms | 0));
    });
    if (rows.length) await env.DB.batch(rows);
    const max = Object.keys(K).length;
    await env.DB.prepare(
      "UPDATE paper_assign SET status='submitted', submitted_at=?, score=?, max=? WHERE paper_id=? AND resident_id=?"
    ).bind(now(), score, max, id, me.id).run();
    await env.DB.prepare(
      'INSERT INTO events (resident_id, plate, kind, detail, score, max, at) VALUES (?,?,?,?,?,?,?)'
    ).bind(me.id, 'assess', 'paper', JSON.stringify({ paper: id }), score, max, now()).run();
    return json({ score, max });
  }
  if (path.startsWith('/api/paper/') && req.method === 'GET') {
    const id = path.slice('/api/paper/'.length);
    const a = await env.DB.prepare(
      'SELECT status FROM paper_assign WHERE paper_id = ? AND resident_id = ?'
    ).bind(id, me.id).first();
    if (!a) return bad('That paper was not set for you.', 403);
    /* the key never leaves the Worker while the paper is open */
    const rs = await env.DB.prepare(
      'SELECT idx, stem, options FROM paper_items WHERE paper_id = ? ORDER BY idx'
    ).bind(id).all();
    if (a.status === 'set') {
      await env.DB.prepare(
        "UPDATE paper_assign SET status='started', started_at=? WHERE paper_id=? AND resident_id=?"
      ).bind(now(), id, me.id).run();
    }
    return json({ items: (rs.results || []).map((x) => ({ idx: x.idx, stem: x.stem, options: JSON.parse(x.options) })) });
  }

  return bad('No such route.', 404);
}

async function withFeed(env, s) {
  const f = await env.DB.prepare(
    'SELECT item_id AS id, kind, label, body, when_txt AS whenTxt, at FROM osce_feed WHERE session_id = ? ORDER BY at'
  ).bind(s.id).all();
  const t = await env.DB.prepare(
    'SELECT idx, done, text, at FROM osce_tasks WHERE session_id = ?'
  ).bind(s.id).all();
  const tasks = {};
  (t.results || []).forEach((r) => (tasks[r.idx] = { done: !!r.done, text: r.text, at: r.at }));
  return {
    sid: s.id, no: s.station_no, cand: JSON.parse(s.cand), phase: s.phase, note: s.note,
    startedAt: s.started_at, endsAt: s.ends_at, feed: f.results || [], tasks,
  };
}

/* ------------------------------------------------------------- trainer */

async function trainerApi(req, env, path, url) {
  if (path.startsWith('/api/t/auth/')) {
    const r = await authApi(req, env, path);
    return r || bad('No such route.', 404);
  }
  const who = await trainerCtx(req, env);
  if (who.err) return who.err;
  if (who.mustChange && path !== '/api/t/me') return json({ error: 'Choose your own password first.', mustChange: true }, 403);
  const me = who.email;
  /* "r" is the residents alias in every scoped query below */
  const scope = who.admin ? { sql: '1=1', args: [] } : { sql: 'r.trainer = ?', args: [me] };

  /* --- who am I ------------------------------------------------------ */
  if (path === '/api/t/me' && req.method === 'GET') {
    return json({ email: me, name: who.name, role: who.role, mustChange: who.mustChange });
  }
  if (path === '/api/t/me' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    await env.DB.prepare('UPDATE trainers SET name = ? WHERE email = ?').bind(str(b.name, 120) || null, me).run();
    return json({ ok: true });
  }

  /* --- Guild unlock ------------------------------------------------- */
  /* The Guild file stays encrypted; its password lives in the Worker
     secret GUILD_PASSWORD and is handed only to a trainer Access has
     verified, so trainers never have to type it. */
  if (path === '/api/t/guild-pass' && req.method === 'GET') {
    if (!env.GUILD_PASSWORD) return bad('GUILD_PASSWORD secret is not set.', 404);
    return json({ password: env.GUILD_PASSWORD });
  }

  /* --- dashboard ------------------------------------------------------ */
  if (path === '/api/t/dashboard' && req.method === 'GET') {
    const rs = await env.DB.prepare(
      `SELECT r.id, r.code, r.name, r.email, r.year, r.cohort, r.institution, r.active, r.trainer,
              r.created_at, r.enrolled_at, r.last_seen, a.code AS access_code,
              s.overall, s.status AS progress, s.updated_at AS summary_at, s.data AS summary,
              (SELECT AVG(CAST(score AS REAL)/NULLIF(max,0)) FROM paper_assign pa
                 WHERE pa.resident_id = r.id AND pa.status='submitted') AS paper_pct,
              (SELECT COUNT(*) FROM paper_assign pa WHERE pa.resident_id = r.id AND pa.status='submitted') AS papers_done,
              (SELECT COUNT(*) FROM paper_assign pa WHERE pa.resident_id = r.id AND pa.status<>'submitted') AS papers_pending,
              (SELECT COUNT(*) FROM osce_sessions o WHERE o.resident_id = r.id AND o.phase='closed') AS osce_done,
              (SELECT COUNT(*) FROM osce_sessions o WHERE o.resident_id = r.id AND o.phase<>'closed') AS osce_pending,
              (SELECT AVG(CAST(score AS REAL)/NULLIF(max,0)) FROM osce_sessions o
                 WHERE o.resident_id = r.id AND o.score IS NOT NULL) AS osce_pct
         FROM residents r LEFT JOIN access_codes a ON a.id = r.access_code_id
         LEFT JOIN resident_summary s ON s.resident_id = r.id
        WHERE ${scope.sql} ORDER BY r.active DESC, r.name`
    ).bind(...scope.args).all();
    const residents = (rs.results || []).map((r) => {
      let tot = null;
      try { tot = r.summary ? (JSON.parse(r.summary).tot || null) : null } catch (e) {}
      delete r.summary;
      return { ...r, tot };
    });
    const codes = await env.DB.prepare(
      `SELECT a.id, a.code, a.trainer, a.label, a.cohort, a.year, a.max_uses, a.expires_at, a.active,
              a.created_at, a.changed_at, a.changed_by,
              (SELECT COUNT(*) FROM residents r WHERE r.access_code_id = a.id) AS uses
         FROM access_codes a ${who.admin ? '' : 'WHERE a.trainer = ?'} ORDER BY a.active DESC, a.created_at DESC`
    ).bind(...(who.admin ? [] : [me])).all();
    return json({ me: { email: me, name: who.name, role: who.role }, now: now(), residents, codes: codes.results || [] });
  }

  /* --- access codes ------------------------------------------------- */
  if (path === '/api/t/codes' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const maxUses = b.maxUses == null || b.maxUses === '' ? null : Math.max(1, Math.min(10000, Number(b.maxUses) | 0));
    let expires = b.expiresAt ? Number(b.expiresAt) : null;
    if (expires && (!isFinite(expires) || expires < now())) return bad('The expiry date must be in the future.');
    /* an admin may make a code on another trainer's behalf */
    let owner = me;
    if (b.trainer && who.admin) {
      const t = await env.DB.prepare('SELECT email FROM trainers WHERE email = ? AND active = 1').bind(str(b.trainer, 160).toLowerCase()).first();
      if (!t) return bad('No active trainer with that email.');
      owner = t.email;
    }
    for (let i = 0; i < 5; i++) {
      const code = makeCode(8);
      try {
        const r = await env.DB.prepare(
          `INSERT INTO access_codes (code, trainer, label, cohort, year, max_uses, expires_at, active, created_at)
           VALUES (?,?,?,?,?,?,?,1,?) RETURNING *`
        ).bind(code, owner, str(b.label, 80) || null, str(b.cohort, 40) || null, str(b.year, 20) || null,
               maxUses, expires, now()).first();
        await audit(env, me, who.role, 'code.create', code, { owner, label: r.label, maxUses, expires });
        return json({ code: { ...r, uses: 0 } });
      } catch (e) {
        if (!/UNIQUE/i.test(String(e && e.message))) throw e;
      }
    }
    return bad('Could not make a unique code. Try again.', 500);
  }
  if (path === '/api/t/codes/status' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const c = await env.DB.prepare('SELECT id, code, trainer, active FROM access_codes WHERE id = ?').bind(b.id | 0).first();
    if (!c || (!who.admin && c.trainer !== me)) return bad('No such access code.', 404);
    const active = b.active ? 1 : 0;
    await env.DB.prepare('UPDATE access_codes SET active = ?, changed_at = ?, changed_by = ? WHERE id = ?')
      .bind(active, now(), me, c.id).run();
    await audit(env, me, who.role, active ? 'code.reactivate' : 'code.deactivate', c.code, null);
    return json({ ok: true });
  }

  /* --- residents ---------------------------------------------------- */
  if (path === '/api/t/residents' && req.method === 'GET') {
    const rs = await env.DB.prepare(
      `SELECT r.id, r.code, r.name, r.email, r.year, r.cohort, r.active, r.trainer, r.last_seen, r.created_at,
              (SELECT COUNT(*) FROM events e WHERE e.resident_id = r.id) AS n_events,
              (SELECT COUNT(*) FROM osce_sessions s WHERE s.resident_id = r.id AND s.phase='closed') AS n_osce,
              (SELECT COUNT(*) FROM paper_assign a WHERE a.resident_id = r.id AND a.status='submitted') AS n_papers
         FROM residents r WHERE ${scope.sql} ORDER BY r.active DESC, r.name`
    ).bind(...scope.args).all();
    return json({ residents: rs.results || [] });
  }
  /* many residents at once: the browser sends the list in chunks of up to
     50, so each request stays within D1's per-request query limits */
  if (path === '/api/t/residents/bulk' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const rows = Array.isArray(b.rows) ? b.rows.slice(0, 50) : [];
    if (!rows.length) return bad('No residents in the list.');
    const cohortAll = str(b.cohort, 40) || null;
    const out = rows.map((x, i) => ({
      i, name: str(x && x.name, 120), email: str(x && x.email, 160).toLowerCase() || null,
      year: str(x && x.year, 20) || null, cohort: str(x && x.cohort, 40) || cohortAll,
    }));
    out.forEach((x) => {
      if (x.name.length < 2) x.error = 'Name missing';
      else if (x.email && !EMAIL_RE.test(x.email)) x.error = 'Email does not look right';
    });
    /* duplicates: inside this list, and already in the database */
    const seen = {};
    out.forEach((x) => { if (!x.error && x.email) { if (seen[x.email]) x.error = 'Same email twice in the list'; seen[x.email] = 1 } });
    const emails = out.filter((x) => !x.error && x.email).map((x) => x.email);
    if (emails.length) {
      const ex = await env.DB.prepare(`SELECT email FROM residents WHERE email IN (${emails.map(() => '?').join(',')})`).bind(...emails).all();
      const taken = {}; (ex.results || []).forEach((r) => (taken[r.email] = 1));
      out.forEach((x) => { if (!x.error && x.email && taken[x.email]) x.error = 'Email already enrolled' });
    }
    const good = out.filter((x) => !x.error);
    const t = now();
    for (let attempt = 0; attempt < 3 && good.some((x) => !x.code); attempt++) {
      const todo = good.filter((x) => !x.code);
      todo.forEach((x) => (x.try = makeCode()));
      /* 9 values a row: 10 rows a statement keeps under D1's 100-parameter limit */
      const stmts = [];
      for (let k = 0; k < todo.length; k += 10) {
        const part = todo.slice(k, k + 10);
        stmts.push(env.DB.prepare(
          `INSERT INTO residents (code, name, email, year, cohort, trainer, created_by, created_at, enrolled_at) VALUES ` +
          part.map(() => '(?,?,?,?,?,?,?,?,?)').join(',')
        ).bind(...part.flatMap((x) => [x.try, x.name, x.email, x.year, x.cohort, me, me, t, t])));
      }
      try {
        await env.DB.batch(stmts);
        todo.forEach((x) => (x.code = x.try));
      } catch (e) {
        if (!/UNIQUE/i.test(String(e && e.message))) throw e;
        /* a code collided (vanishingly rare) or an email was taken a moment
           ago: the whole batch rolled back, so draw new codes and try again */
        const again = todo.filter((x) => x.email).map((x) => x.email);
        if (again.length) {
          const ex = await env.DB.prepare(`SELECT email FROM residents WHERE email IN (${again.map(() => '?').join(',')})`).bind(...again).all();
          const taken = {}; (ex.results || []).forEach((r) => (taken[r.email] = 1));
          todo.forEach((x) => { if (x.email && taken[x.email]) { x.error = 'Email already enrolled'; x.code = null } });
          for (let j = good.length - 1; j >= 0; j--) if (good[j].error) good.splice(j, 1);
        }
      }
    }
    const made = good.filter((x) => x.code).length;
    if (made) await audit(env, me, who.role, 'resident.bulk_add', null, { count: made, cohort: cohortAll });
    return json({
      added: made,
      rows: out.map((x) => ({ i: x.i, name: x.name, email: x.email, year: x.year, cohort: x.cohort, code: x.code || null, error: x.error || (x.code ? null : 'Could not add') })),
    });
  }
  /* a trainer can still issue a personal code directly, without enrollment */
  if (path === '/api/t/resident' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const name = str(b.name, 120);
    if (!name) return bad('A name is required.');
    const email = str(b.email, 160).toLowerCase() || null;
    if (email && !EMAIL_RE.test(email)) return bad('That email does not look right.');
    for (let i = 0; i < 5; i++) {
      const code = makeCode();
      try {
        const r = await env.DB.prepare(
          `INSERT INTO residents (code, name, email, year, cohort, trainer, created_by, created_at, enrolled_at)
           VALUES (?,?,?,?,?,?,?,?,?) RETURNING id, code, name, email, year, cohort`
        ).bind(code, name, email, str(b.year, 20) || null, str(b.cohort, 40) || null, me, me, now(), now()).first();
        await audit(env, me, who.role, 'resident.issue_code', r.id, { name });
        return json({ resident: r });
      } catch (e) {
        const m = String(e && e.message);
        if (/residents\.email|ux_res_email/i.test(m)) return bad('A resident with that email already exists.', 409);
        if (!/UNIQUE/i.test(m)) throw e; /* collision: draw again */
      }
    }
    return bad('Could not allocate a code. Try again.', 500);
  }
  if (path === '/api/t/resident/active' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const r = await ownResident(env, who, b.id);
    if (!r) return bad('No such resident.', 404);
    await env.DB.prepare('UPDATE residents SET active = ? WHERE id = ?').bind(b.active ? 1 : 0, r.id).run();
    await audit(env, me, who.role, b.active ? 'resident.reactivate' : 'resident.deactivate', r.id, { name: r.name });
    return json({ ok: true });
  }
  if (path === '/api/t/resident/reassign' && req.method === 'POST') {
    if (!who.admin) return bad('Only an administrator can move a resident to another trainer.', 403);
    const b = await req.json().catch(() => ({}));
    const r = await ownResident(env, who, b.id);
    if (!r) return bad('No such resident.', 404);
    const t = await env.DB.prepare('SELECT email FROM trainers WHERE email = ? AND active = 1').bind(str(b.trainer, 160).toLowerCase()).first();
    if (!t) return bad('No active trainer with that email.');
    await env.DB.prepare('UPDATE residents SET trainer = ? WHERE id = ?').bind(t.email, r.id).run();
    await audit(env, me, who.role, 'resident.reassign', r.id, { from: r.trainer, to: t.email });
    return json({ ok: true });
  }
  if (path.startsWith('/api/t/resident/') && req.method === 'GET') {
    const id = Number(path.slice('/api/t/resident/'.length)) | 0;
    const r = await ownResident(env, who, id);
    if (!r) return bad('No such resident.', 404);
    return json(await residentRecord(env, id));
  }

  /* --- trainers (admin) ----------------------------------------------- */
  if (path === '/api/t/trainers' && req.method === 'GET') {
    if (!who.admin) return bad('Administrators only.', 403);
    const rs = await env.DB.prepare(
      `SELECT t.email, t.name, t.role, t.active, t.created_at, t.last_seen, t.must_change,
              (t.pw_lookup IS NOT NULL) AS has_password,
              (SELECT COUNT(*) FROM residents r WHERE r.trainer = t.email AND r.active = 1) AS residents,
              (SELECT COUNT(*) FROM access_codes a WHERE a.trainer = t.email AND a.active = 1) AS codes
         FROM trainers t ORDER BY t.active DESC, t.role, t.email`
    ).all();
    return json({ trainers: rs.results || [] });
  }
  if (path === '/api/t/trainer' && req.method === 'POST') {
    if (!who.admin) return bad('Administrators only.', 403);
    const b = await req.json().catch(() => ({}));
    /* a trainer is known by name; email is optional and only a label */
    let email = str(b.email, 160).toLowerCase();
    if (email && !EMAIL_RE.test(email) && !/^(admin|trainer-[a-z0-9]+)$/.test(email)) return bad('That email does not look right.');
    if (!email) {
      if (str(b.name, 120).length < 2) return bad('Enter the trainer’s name.');
      email = newHandle();
    }
    const role = b.role === 'admin' ? 'admin' : 'trainer';
    const active = b.active === false || b.active === 0 ? 0 : 1;
    if (email === me && (role !== 'admin' || !active)) return bad('You cannot remove your own administrator access.');
    const key = b.key == null ? null : String(b.key);
    if (key != null && !KEY_RE.test(key)) return bad('That temporary password could not be set.');
    const ex = await env.DB.prepare('SELECT email, role, active FROM trainers WHERE email = ?').bind(email).first();
    if (!ex && !key) return bad('Give the new trainer a temporary password.');
    if (ex) {
      await env.DB.prepare('UPDATE trainers SET role = ?, active = ?, name = COALESCE(NULLIF(?, \'\'), name) WHERE email = ?')
        .bind(role, active, str(b.name, 120), email).run();
    } else {
      await env.DB.prepare('INSERT INTO trainers (email, name, role, active, created_at, created_by) VALUES (?,?,?,?,?,?)')
        .bind(email, str(b.name, 120) || null, role, active, now(), me).run();
    }
    if (key) {
      const why = await setPassword(env, email, key, true);
      if (why) {
        if (!ex) await env.DB.prepare('DELETE FROM trainers WHERE email = ?').bind(email).run();
        return bad(why, 409);
      }
    }
    /* a deactivated trainer, or one whose password was just reset, is signed out everywhere */
    if (!active || key) await env.DB.prepare('DELETE FROM sessions WHERE email = ?').bind(email).run();
    await audit(env, me, who.role, ex ? (key ? 'trainer.password_reset' : 'trainer.update') : 'trainer.add', email, { role, active, before: ex || null });
    return json({ ok: true, email, note: ex ? (key ? 'Password reset. They choose a new one when they next sign in.' : null)
                                  : 'Trainer added. Give them the temporary password; they choose their own when they first sign in.' });
  }
  if (path === '/api/t/audit' && req.method === 'GET') {
    const rs = who.admin
      ? await env.DB.prepare('SELECT * FROM audit ORDER BY at DESC LIMIT 200').all()
      : await env.DB.prepare('SELECT * FROM audit WHERE actor = ? ORDER BY at DESC LIMIT 200').bind(me).all();
    return json({ audit: rs.results || [] });
  }

  /* --- activity monitor -------------------------------------------- */
  if (path === '/api/t/activity' && req.method === 'GET') {
    const since = Number(url.searchParams.get('since') || now() - 7 * 86400000);
    const rs = await env.DB.prepare(
      `SELECT e.id, e.plate, e.kind, e.detail, e.score, e.max, e.at,
              r.id AS resident_id, r.name, r.year, r.cohort
         FROM events e JOIN residents r ON r.id = e.resident_id
        WHERE e.at > ? AND ${scope.sql} ORDER BY e.at DESC LIMIT 500`
    ).bind(since, ...scope.args).all();
    return json({ events: rs.results || [] });
  }

  /* --- performance -------------------------------------------------- */
  if (path === '/api/t/performance' && req.method === 'GET') {
    const byRes = await env.DB.prepare(
      `SELECT r.id, r.name, r.year, r.cohort,
              (SELECT AVG(CAST(score AS REAL)/NULLIF(max,0)) FROM paper_assign a
                WHERE a.resident_id=r.id AND a.status='submitted') AS paper_pct,
              (SELECT AVG(CAST(score AS REAL)/NULLIF(max,0)) FROM osce_sessions s
                WHERE s.resident_id=r.id AND s.score IS NOT NULL) AS osce_pct,
              (SELECT COUNT(*) FROM events e WHERE e.resident_id=r.id) AS activity
         FROM residents r WHERE r.active=1 AND ${scope.sql} ORDER BY r.name`
    ).bind(...scope.args).all();
    const byDomain = await env.DB.prepare(
      `SELECT i.domain, COUNT(*) AS n, AVG(an.correct) AS pct
         FROM paper_answers an JOIN paper_items i ON i.paper_id = an.paper_id AND i.idx = an.idx
         JOIN residents r ON r.id = an.resident_id
        WHERE i.domain IS NOT NULL AND ${scope.sql} GROUP BY i.domain ORDER BY n DESC`
    ).bind(...scope.args).all();
    const bySub = await env.DB.prepare(
      `SELECT i.sub, COUNT(*) AS n, AVG(an.correct) AS pct
         FROM paper_answers an JOIN paper_items i ON i.paper_id = an.paper_id AND i.idx = an.idx
         JOIN residents r ON r.id = an.resident_id
        WHERE i.sub IS NOT NULL AND ${scope.sql} GROUP BY i.sub ORDER BY n DESC`
    ).bind(...scope.args).all();
    return json({
      residents: byRes.results || [],
      domains: byDomain.results || [],
      subspecialties: bySub.results || [],
    });
  }

  /* --- OSCE: assign, release, close -------------------------------- */
  if (path === '/api/t/osce/assign' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    if (!b.resident || !b.cand) return bad('resident and cand are required');
    const r = await ownResident(env, who, b.resident);
    if (!r) return bad('That resident is not assigned to you.', 403);
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO osce_sessions (id, resident_id, trainer, station_id, station_no, cand, phase, created_at)
       VALUES (?,?,?,?,?,?, 'door', ?)`
    ).bind(id, r.id, me, b.cand.id || null, String(b.cand.no || '1'),
           JSON.stringify(b.cand), now()).run();
    return json({ session: id });
  }
  if (path === '/api/t/osce/open' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const mins = Math.max(1, Number(b.minutes) || 10);
    const t = now();
    await env.DB.prepare(
      "UPDATE osce_sessions SET phase='open', started_at=?, ends_at=? WHERE id=? AND trainer=?"
    ).bind(t, t + mins * 60000, String(b.session || ''), me).run();
    return json({ ok: true, endsAt: t + mins * 60000 });
  }
  if (path === '/api/t/osce/release' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const s = await env.DB.prepare('SELECT id, phase FROM osce_sessions WHERE id=? AND trainer=?')
      .bind(String(b.session || ''), me).first();
    if (!s) return bad('No such station.', 404);
    if (s.phase === 'door') {
      const t = now();
      await env.DB.prepare("UPDATE osce_sessions SET phase='open', started_at=?, ends_at=? WHERE id=?")
        .bind(t, t + 10 * 60000, s.id).run();
    }
    try {
      await env.DB.prepare(
        'INSERT INTO osce_feed (session_id, item_id, kind, label, body, when_txt, at) VALUES (?,?,?,?,?,?,?)'
      ).bind(s.id, String(b.id || ''), String(b.kind || 'hand'), b.label || '', b.body || '',
             b.whenTxt || '', now()).run();
    } catch (e) {
      if (/UNIQUE/i.test(String(e && e.message))) return bad('Already released.', 409);
      throw e;
    }
    return json({ ok: true });
  }
  if (path === '/api/t/osce/close' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const t = now();
    const s = await env.DB.prepare('SELECT resident_id, station_no FROM osce_sessions WHERE id=? AND trainer=?')
      .bind(String(b.session || ''), me).first();
    if (!s) return bad('No such station.', 404);
    await env.DB.prepare(
      "UPDATE osce_sessions SET phase='closed', closed_at=?, note=?, score=?, max=? WHERE id=? AND trainer=?"
    ).bind(t, b.note || 'Closed by the examiner.',
           b.score == null ? null : Number(b.score),
           b.max == null ? null : Number(b.max), String(b.session || ''), me).run();
    await env.DB.prepare(
      'INSERT INTO events (resident_id, plate, kind, detail, score, max, at) VALUES (?,?,?,?,?,?,?)'
    ).bind(s.resident_id, 'assess', 'osce', JSON.stringify({ station: s.station_no }),
           b.score == null ? null : Number(b.score), b.max == null ? null : Number(b.max), t).run();
    return json({ ok: true });
  }
  if (path.startsWith('/api/t/osce/') && req.method === 'GET') {
    const id = path.slice('/api/t/osce/'.length);
    if (id === 'running') {
      const rs = await env.DB.prepare(
        `SELECT s.id, s.station_no, s.phase, s.started_at, s.ends_at, r.name, r.id AS resident_id
           FROM osce_sessions s JOIN residents r ON r.id = s.resident_id
          WHERE s.phase <> 'closed' ${who.admin ? '' : 'AND s.trainer = ?'} ORDER BY s.created_at DESC`
      ).bind(...(who.admin ? [] : [me])).all();
      return json({ sessions: rs.results || [] });
    }
    const s = await env.DB.prepare('SELECT * FROM osce_sessions WHERE id = ?').bind(id).first();
    if (!s || (!who.admin && s.trainer !== me)) return bad('No such station.', 404);
    return json({ session: await withFeed(env, s) });
  }

  /* --- papers -------------------------------------------------------- */
  if (path === '/api/t/paper' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const items = Array.isArray(b.items) ? b.items : [];
    if (!b.title || !items.length) return bad('title and items are required');
    /* a paper can only be set for residents this trainer may see */
    const asked = Array.isArray(b.residents) ? b.residents.map((x) => x | 0) : [];
    const allowed = [];
    for (const rid of asked) { if (await ownResident(env, who, rid)) allowed.push(rid); }
    if (asked.length && allowed.length !== asked.length) return bad('Some of those residents are not assigned to you.', 403);
    const id = crypto.randomUUID();
    await env.DB.prepare(
      'INSERT INTO papers (id, title, trainer, minutes, opens_at, closes_at, created_at) VALUES (?,?,?,?,?,?,?)'
    ).bind(id, String(b.title).slice(0, 200), me, b.minutes | 0 || null,
           b.opensAt || null, b.closesAt || null, now()).run();
    const st = env.DB.prepare(
      'INSERT INTO paper_items (paper_id, idx, stem, options, key_idx, rationale, domain, sub, topic) VALUES (?,?,?,?,?,?,?,?,?)'
    );
    await env.DB.batch(items.map((it, i) =>
      st.bind(id, i, String(it.stem || ''), JSON.stringify(it.options || []),
              it.key | 0, it.rationale || null, it.domain || null, it.sub || null, it.topic || null)));
    if (allowed.length) {
      const sa = env.DB.prepare('INSERT OR IGNORE INTO paper_assign (paper_id, resident_id) VALUES (?,?)');
      await env.DB.batch(allowed.map((r) => sa.bind(id, r)));
    }
    return json({ paper: id, items: items.length, assigned: allowed.length });
  }
  if (path === '/api/t/papers' && req.method === 'GET') {
    const rs = await env.DB.prepare(
      `SELECT p.id, p.title, p.created_at, p.trainer,
              (SELECT COUNT(*) FROM paper_items i WHERE i.paper_id=p.id) AS items,
              (SELECT COUNT(*) FROM paper_assign a WHERE a.paper_id=p.id) AS assigned,
              (SELECT COUNT(*) FROM paper_assign a WHERE a.paper_id=p.id AND a.status='submitted') AS submitted,
              (SELECT AVG(CAST(score AS REAL)/NULLIF(max,0)) FROM paper_assign a
                WHERE a.paper_id=p.id AND a.status='submitted') AS mean
         FROM papers p ${who.admin ? '' : 'WHERE p.trainer = ?'} ORDER BY p.created_at DESC`
    ).bind(...(who.admin ? [] : [me])).all();
    return json({ papers: rs.results || [] });
  }

  return bad('No such route.', 404);
}

/* ---------------------------------------------------------------- entry */

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (!path.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
    }
    if (req.method === 'OPTIONS') return new Response(null, { status: 204 });
    /* trainer calls ride on a cookie, so only this site may make them */
    if (req.method !== 'GET' && path.startsWith('/api/t/')) {
      const o = req.headers.get('origin');
      if (o && o !== url.origin) return bad('Cross-site request refused.', 403);
    }

    try {
      await ensureSchema(env);
      if (path === '/api/health') {
        const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM residents').first();
        const s = await env.DB.prepare("SELECT v FROM meta WHERE k = 'schema'").first();
        return json({ ok: true, residents: r ? r.n : 0, schema: s ? Number(s.v) : 0 });
      }
      return path.startsWith('/api/t/')
        ? await trainerApi(req, env, path, url)
        : await residentApi(req, env, path, url);
    } catch (e) {
      /* the message can name a column, so it stays in the log, not the body */
      console.error('api', path, e && e.stack || e);
      return json({ error: 'Something went wrong handling that.' }, 500);
    }
  },
};
