/* PLE REAP Medicine — Worker
 *
 * Serves both apps as static assets and answers /api/* from D1.
 *
 * Two kinds of caller, told apart by route, not by anything they send:
 *   /api/t/*   the trainer. Signed in with the trainer password (the
 *              TRAINER_PASSWORD secret) through /api/t/login, which hands
 *              back a signed session token sent as a Bearer header. If
 *              Cloudflare Access is ever put in front of these routes, the
 *              email Access adds is accepted as well.
 *   /api/*     the resident, identified by the code their trainer issued,
 *              sent as X-Resident-Code.
 *
 * The resident can never read a station's examiner material: the only OSCE
 * rows they can fetch are their own session's candidate packet and the feed
 * the examiner has already released.
 */

const JSON_H = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

const json = (o, status = 200, extra) =>
  new Response(JSON.stringify(o), { status, headers: { ...JSON_H, ...(extra || {}) } });
const bad = (msg, status = 400) => json({ error: msg }, status);
const now = () => Date.now();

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

/* ---------------------------------------------------- trainer sign-in */
/* One password for the Guild, kept as the TRAINER_PASSWORD secret in
 * Cloudflare (never in this file). A correct password buys a token signed
 * with that same secret, good for 12 hours; changing the secret signs every
 * trainer out. Comparing HMACs rather than the strings keeps the check from
 * leaking how much of a guess was right. */
const TOKEN_HOURS = 12;
const enc = new TextEncoder();
const b64u = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
async function hmac(secret, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode('ple-reap-trainer:' + secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
async function makeToken(env, name) {
  const body = b64u(enc.encode(JSON.stringify({ n: name, e: now() + TOKEN_HOURS * 3600e3 })));
  return body + '.' + b64u(await hmac(env.TRAINER_PASSWORD, body));
}
async function tokenName(env, tok) {
  if (!tok || !env.TRAINER_PASSWORD) return null;
  const i = tok.indexOf('.'); if (i < 1) return null;
  const body = tok.slice(0, i);
  let sig; try { sig = unb64u(tok.slice(i + 1)) } catch (e) { return null }
  if (!same(sig, await hmac(env.TRAINER_PASSWORD, body))) return null;
  let o; try { o = JSON.parse(new TextDecoder().decode(unb64u(body))) } catch (e) { return null }
  return o && o.e > now() ? (o.n || 'trainer') : null;
}
async function trainerLogin(req, env) {
  if (req.method !== 'POST') return bad('POST only.', 405);
  if (!env.TRAINER_PASSWORD) {
    return bad('Trainer sign-in is not set up yet: add a TRAINER_PASSWORD secret to this Worker.', 503);
  }
  const b = await req.json().catch(() => ({}));
  const pw = String(b.password || '');
  const ok = same(await hmac(env.TRAINER_PASSWORD, 'check:' + pw),
                  await hmac(env.TRAINER_PASSWORD, 'check:' + env.TRAINER_PASSWORD));
  if (!ok) {
    await new Promise((r) => setTimeout(r, 700));   /* slows guessing */
    return bad('That is not the trainer password.', 401);
  }
  const name = String(b.name || '').trim().slice(0, 80) || 'Trainer';
  return json({ token: await makeToken(env, name), name, hours: TOKEN_HOURS });
}

async function trainerOf(req, env) {
  const auth = req.headers.get('authorization') || '';
  if (auth.startsWith('Bearer ')) {
    const n = await tokenName(env, auth.slice(7).trim());
    if (n) return n;
  }
  const email =
    req.headers.get('cf-access-authenticated-user-email') ||
    (env.DEV_TRAINER ? req.headers.get('x-dev-trainer') : null);
  return email || null;
}

async function residentOf(req, env) {
  const code = (req.headers.get('x-resident-code') || '').trim().toUpperCase();
  if (!code) return null;
  const r = await env.DB.prepare(
    'SELECT id, code, name, year, cohort FROM residents WHERE code = ? AND active = 1'
  ).bind(code).first();
  if (r) {
    /* last_seen is what the Activity Monitor calls "last active"; writing it
       on every request is one cheap UPDATE and saves a heartbeat endpoint. */
    await env.DB.prepare('UPDATE residents SET last_seen = ? WHERE id = ?').bind(now(), r.id).run();
  }
  return r || null;
}

/* ------------------------------------------------------------ resident */

async function residentApi(req, env, path, url) {
  /* sendBeacon cannot set headers, so a page being closed sends its code in
     the body instead. Same lookup, different envelope. */
  if (path === '/api/state' && url.searchParams.get('beacon') === '1' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const code = String(b.code || '').trim().toUpperCase();
    const r = code && await env.DB.prepare(
      'SELECT id FROM residents WHERE code = ? AND active = 1').bind(code).first();
    if (!r) return json({ saved: 0 });
    const list = Array.isArray(b.entries) ? b.entries.slice(0, 400) : [];
    if (!list.length) return json({ saved: 0 });
    const t = now();
    const st = env.DB.prepare(
      `INSERT INTO progress (resident_id, k, v, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(resident_id, k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`);
    await env.DB.batch(list
      .filter((e) => e && typeof e[0] === 'string' && typeof e[1] === 'string')
      .map((e) => st.bind(r.id, e[0], e[1], t)));
    return json({ saved: list.length });
  }

  /* enrol: the one route that takes the code in the body, because the
     resident has not stored it yet */
  if (path === '/api/enrol' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const code = String(b.code || '').trim().toUpperCase();
    if (!code) return bad('No code given.');
    const r = await env.DB.prepare(
      'SELECT id, code, name, year, cohort FROM residents WHERE code = ? AND active = 1'
    ).bind(code).first();
    if (!r) return bad('That code does not match anyone. Check it with your trainer.', 404);
    await env.DB.prepare('UPDATE residents SET last_seen = ? WHERE id = ?').bind(now(), r.id).run();
    return json({ resident: r });
  }

  const me = await residentOf(req, env);
  if (!me) return bad('Enter the code your trainer gave you.', 401);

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
    await env.DB.prepare(
      'INSERT INTO events (resident_id, plate, kind, detail, score, max, at) VALUES (?,?,?,?,?,?,?)'
    ).bind(me.id, String(b.plate).slice(0, 60), String(b.kind).slice(0, 40),
           b.detail ? JSON.stringify(b.detail).slice(0, 8000) : null,
           b.score == null ? null : Number(b.score),
           b.max == null ? null : Number(b.max), now()).run();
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
  const who = await trainerOf(req, env);
  if (!who) return bad('Trainer sign-in needed. Enter the trainer password.', 401);

  /* --- roster ------------------------------------------------------ */
  if (path === '/api/t/residents' && req.method === 'GET') {
    const rs = await env.DB.prepare(
      `SELECT r.id, r.code, r.name, r.year, r.cohort, r.active, r.last_seen, r.created_at,
              (SELECT COUNT(*) FROM events e WHERE e.resident_id = r.id) AS n_events,
              (SELECT COUNT(*) FROM osce_sessions s WHERE s.resident_id = r.id AND s.phase='closed') AS n_osce,
              (SELECT COUNT(*) FROM paper_assign a WHERE a.resident_id = r.id AND a.status='submitted') AS n_papers
         FROM residents r ORDER BY r.active DESC, r.name`
    ).all();
    return json({ residents: rs.results || [] });
  }
  if (path === '/api/t/resident' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const name = String(b.name || '').trim();
    if (!name) return bad('A name is required.');
    for (let i = 0; i < 5; i++) {
      const code = makeCode();
      try {
        const r = await env.DB.prepare(
          'INSERT INTO residents (code, name, year, cohort, created_by, created_at) VALUES (?,?,?,?,?,?) RETURNING id, code, name, year, cohort'
        ).bind(code, name, b.year || null, b.cohort || null, who, now()).first();
        return json({ resident: r });
      } catch (e) {
        if (!/UNIQUE/i.test(String(e && e.message))) throw e; /* collision: draw again */
      }
    }
    return bad('Could not allocate a code. Try again.', 500);
  }
  if (path === '/api/t/resident/active' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    await env.DB.prepare('UPDATE residents SET active = ? WHERE id = ?')
      .bind(b.active ? 1 : 0, b.id | 0).run();
    return json({ ok: true });
  }

  /* --- activity monitor -------------------------------------------- */
  if (path === '/api/t/activity' && req.method === 'GET') {
    const since = Number(url.searchParams.get('since') || now() - 7 * 86400000);
    const rs = await env.DB.prepare(
      `SELECT e.id, e.plate, e.kind, e.detail, e.score, e.max, e.at,
              r.id AS resident_id, r.name, r.year, r.cohort
         FROM events e JOIN residents r ON r.id = e.resident_id
        WHERE e.at > ? ORDER BY e.at DESC LIMIT 500`
    ).bind(since).all();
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
         FROM residents r WHERE r.active=1 ORDER BY r.name`
    ).all();
    const byDomain = await env.DB.prepare(
      `SELECT i.domain, COUNT(*) AS n, AVG(an.correct) AS pct
         FROM paper_answers an JOIN paper_items i
           ON i.paper_id = an.paper_id AND i.idx = an.idx
        WHERE i.domain IS NOT NULL GROUP BY i.domain ORDER BY n DESC`
    ).all();
    const bySub = await env.DB.prepare(
      `SELECT i.sub, COUNT(*) AS n, AVG(an.correct) AS pct
         FROM paper_answers an JOIN paper_items i
           ON i.paper_id = an.paper_id AND i.idx = an.idx
        WHERE i.sub IS NOT NULL GROUP BY i.sub ORDER BY n DESC`
    ).all();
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
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO osce_sessions (id, resident_id, trainer, station_id, station_no, cand, phase, created_at)
       VALUES (?,?,?,?,?,?, 'door', ?)`
    ).bind(id, b.resident | 0, who, b.cand.id || null, String(b.cand.no || '1'),
           JSON.stringify(b.cand), now()).run();
    return json({ session: id });
  }
  if (path === '/api/t/osce/open' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const mins = Math.max(1, Number(b.minutes) || 10);
    const t = now();
    await env.DB.prepare(
      "UPDATE osce_sessions SET phase='open', started_at=?, ends_at=? WHERE id=? AND trainer=?"
    ).bind(t, t + mins * 60000, String(b.session || ''), who).run();
    return json({ ok: true, endsAt: t + mins * 60000 });
  }
  if (path === '/api/t/osce/release' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const s = await env.DB.prepare('SELECT id, phase FROM osce_sessions WHERE id=? AND trainer=?')
      .bind(String(b.session || ''), who).first();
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
    await env.DB.prepare(
      "UPDATE osce_sessions SET phase='closed', closed_at=?, note=?, score=?, max=? WHERE id=? AND trainer=?"
    ).bind(t, b.note || 'Closed by the examiner.',
           b.score == null ? null : Number(b.score),
           b.max == null ? null : Number(b.max), String(b.session || ''), who).run();
    const s = await env.DB.prepare('SELECT resident_id, station_no FROM osce_sessions WHERE id=?')
      .bind(String(b.session || '')).first();
    if (s) {
      await env.DB.prepare(
        'INSERT INTO events (resident_id, plate, kind, detail, score, max, at) VALUES (?,?,?,?,?,?,?)'
      ).bind(s.resident_id, 'assess', 'osce', JSON.stringify({ station: s.station_no }),
             b.score == null ? null : Number(b.score), b.max == null ? null : Number(b.max), t).run();
    }
    return json({ ok: true });
  }
  if (path.startsWith('/api/t/osce/') && req.method === 'GET') {
    const id = path.slice('/api/t/osce/'.length);
    if (id === 'running') {
      const rs = await env.DB.prepare(
        `SELECT s.id, s.station_no, s.phase, s.started_at, s.ends_at, r.name, r.id AS resident_id
           FROM osce_sessions s JOIN residents r ON r.id = s.resident_id
          WHERE s.phase <> 'closed' ORDER BY s.created_at DESC`
      ).all();
      return json({ sessions: rs.results || [] });
    }
    const s = await env.DB.prepare('SELECT * FROM osce_sessions WHERE id = ?').bind(id).first();
    if (!s) return bad('No such station.', 404);
    return json({ session: await withFeed(env, s) });
  }

  /* --- papers -------------------------------------------------------- */
  if (path === '/api/t/paper' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const items = Array.isArray(b.items) ? b.items : [];
    if (!b.title || !items.length) return bad('title and items are required');
    const id = crypto.randomUUID();
    await env.DB.prepare(
      'INSERT INTO papers (id, title, trainer, minutes, opens_at, closes_at, created_at) VALUES (?,?,?,?,?,?,?)'
    ).bind(id, String(b.title).slice(0, 200), who, b.minutes | 0 || null,
           b.opensAt || null, b.closesAt || null, now()).run();
    const st = env.DB.prepare(
      'INSERT INTO paper_items (paper_id, idx, stem, options, key_idx, rationale, domain, sub, topic) VALUES (?,?,?,?,?,?,?,?,?)'
    );
    await env.DB.batch(items.map((it, i) =>
      st.bind(id, i, String(it.stem || ''), JSON.stringify(it.options || []),
              it.key | 0, it.rationale || null, it.domain || null, it.sub || null, it.topic || null)));
    const who_ = Array.isArray(b.residents) ? b.residents : [];
    if (who_.length) {
      const sa = env.DB.prepare('INSERT OR IGNORE INTO paper_assign (paper_id, resident_id) VALUES (?,?)');
      await env.DB.batch(who_.map((r) => sa.bind(id, r | 0)));
    }
    return json({ paper: id, items: items.length, assigned: who_.length });
  }
  if (path === '/api/t/papers' && req.method === 'GET') {
    const rs = await env.DB.prepare(
      `SELECT p.id, p.title, p.created_at,
              (SELECT COUNT(*) FROM paper_items i WHERE i.paper_id=p.id) AS items,
              (SELECT COUNT(*) FROM paper_assign a WHERE a.paper_id=p.id) AS assigned,
              (SELECT COUNT(*) FROM paper_assign a WHERE a.paper_id=p.id AND a.status='submitted') AS submitted,
              (SELECT AVG(CAST(score AS REAL)/NULLIF(max,0)) FROM paper_assign a
                WHERE a.paper_id=p.id AND a.status='submitted') AS mean
         FROM papers p ORDER BY p.created_at DESC`
    ).all();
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

    try {
      if (path === '/api/health') {
        const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM residents').first();
        return json({ ok: true, residents: r ? r.n : 0 });
      }
      if (path === '/api/t/login') return await trainerLogin(req, env);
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
