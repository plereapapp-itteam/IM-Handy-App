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

/* --------------------------------------------------------- trials ----
 * A trial is an ordinary account with an expiry, not a second kind of
 * account. trial_hours set means "a trial of this length"; expires_at
 * stays null until the resident actually uses the code, so a code handed
 * out on a Friday is not spent by Monday.
 *
 * Everything is decided here, on the server. A trial enforced in the
 * browser would reset itself the moment someone cleared their storage.
 */
function trialState(r) {
  if (!r) return { trial: false, expired: false, left: null };
  const trial = r.trial_hours != null;
  const exp = r.expires_at == null ? null : Number(r.expires_at);
  if (exp == null) return { trial, expired: false, left: trial ? r.trial_hours * 3600000 : null, started: false };
  return { trial, expired: now() > exp, left: Math.max(0, exp - now()), started: true };
}

/* Starts the clock the first time a code is used. Conditional in SQL, so
   two devices opening the app together cannot start two different clocks:
   whichever UPDATE lands first wins and the second matches no rows. */
async function startTrialIfNeeded(env, r) {
  if (!r || r.trial_hours == null || r.expires_at != null) return r;
  const until = now() + Number(r.trial_hours) * 3600000;
  await env.DB.prepare(
    'UPDATE residents SET expires_at = ? WHERE id = ? AND expires_at IS NULL AND trial_hours IS NOT NULL'
  ).bind(until, r.id).run();
  const fresh = await env.DB.prepare('SELECT expires_at FROM residents WHERE id = ?').bind(r.id).first();
  r.expires_at = fresh ? fresh.expires_at : until;
  return r;
}

function expiredMessage(r) {
  return r && r.trial_hours != null
    ? 'Your ' + r.trial_hours + '-hour trial has ended. Ask your trainer to extend it or to issue a full account \u2014 your work is kept either way.'
    : 'This account has reached its expiry date. Ask your trainer to extend it.';
}

async function residentOf(req, env) {
  const code = (req.headers.get('x-resident-code') || '').trim().toUpperCase();
  if (!code) return null;
  const r = await env.DB.prepare(
    `SELECT id, code, student_no, name, year, cohort, trial_hours, expires_at
       FROM residents WHERE code = ? AND active = 1`
  ).bind(code).first();
  if (r && !trialState(r).expired) {
    /* last_seen is what the Activity Monitor calls "last active"; writing it
       on every request is one cheap UPDATE and saves a heartbeat endpoint.
       An expired account is not "active", so it is left alone. */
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
      'SELECT id, trial_hours, expires_at FROM residents WHERE code = ? AND active = 1').bind(code).first();
    if (!r || trialState(r).expired) return json({ saved: 0 });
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
      `SELECT id, code, student_no, name, year, cohort, trial_hours, expires_at
         FROM residents WHERE code = ? AND active = 1`
    ).bind(code).first();
    if (!r) return bad('That code does not match anyone. Check it with your trainer.', 404);
    if (trialState(r).expired) return bad(expiredMessage(r), 403);
    /* first use of a trial code starts its clock */
    await startTrialIfNeeded(env, r);
    await env.DB.prepare('UPDATE residents SET last_seen = ? WHERE id = ?').bind(now(), r.id).run();
    const t = trialState(r);
    return json({ resident: r, trial: t.trial ? { hours: r.trial_hours, ends_at: r.expires_at, ms_left: t.left } : null });
  }

  const me = await residentOf(req, env);
  if (!me) return bad('Enter the code your trainer gave you.', 401);
  if (trialState(me).expired) return bad(expiredMessage(me), 403);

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

/* ------------------------------------------------- student numbers ----
 * One statement, so two enrolments landing together cannot read the same
 * value: SQLite applies the UPSERT atomically and RETURNING hands back
 * the row as it stands after the write. Taking n at once works the same
 * way and returns the top of the block.
 *
 * A number is burned if the insert that follows fails. That is the
 * intended behaviour, not a leak: the rule is "never reuse", so a gap is
 * correct and a retry must not hand the number out twice.
 */
async function takeStudentNos(env, n) {
  const k = Math.max(1, n | 0);
  const r = await env.DB.prepare(
    `INSERT INTO counters (name, value) VALUES ('student_no', ?)
       ON CONFLICT(name) DO UPDATE SET value = counters.value + ?
     RETURNING value`
  ).bind(k, k).first();
  const top = r ? Number(r.value) : 0;
  const out = [];
  for (let i = top - k + 1; i <= top; i++) out.push(i);
  return out;
}

/* What the enrolment form shows before anything is saved. Reads the
 * counter without moving it, so opening the form does not consume a
 * number. */
async function peekStudentNo(env) {
  const r = await env.DB.prepare(
    `SELECT COALESCE((SELECT value FROM counters WHERE name = 'student_no'),
                     (SELECT COALESCE(MAX(student_no), 0) FROM residents)) AS v`
  ).first();
  return (r ? Number(r.v) : 0) + 1;
}

/* Four digits up to 9999, then as many as it takes. */
function studentNoText(n) {
  return n == null ? null : String(n).padStart(4, '0');
}

/* ------------------------------------------------------- feedback ----
 * The Code Room beta panel posts here. The note is stored first and the
 * email attempted second, on purpose: mail on the free plan can be
 * refused for reasons the sender cannot fix, and a suggestion must not
 * be lost because of it. The reply says which of the two happened so
 * the panel can tell the truth rather than a cheerful lie.
 */
async function feedback(req, env) {
  const b = await req.json().catch(() => ({}));
  const body = String(b.body || '').trim();
  if (!body) return bad('Nothing to send.');
  if (body.length > 8000) return bad('That is too long for one note.');
  const area = String(b.area || 'Code Room').slice(0, 80);
  const sender = String(b.sender || '').trim().slice(0, 160) || null;

  let stored = false;
  try {
    await env.DB.prepare(
      'INSERT INTO feedback (created_at, area, sender, body, agent, ip) VALUES (?,?,?,?,?,?)'
    ).bind(now(), area, sender, body,
           (req.headers.get('user-agent') || '').slice(0, 300),
           req.headers.get('cf-connecting-ip') || null).run();
    stored = true;
  } catch (e) { /* fall through: try the mail anyway */ }

  let emailed = false, note = '';
  if (env.SEND_EMAIL) {
    try {
      const to = env.FEEDBACK_TO || 'contactus@ple-reap.site';
      const from = env.FEEDBACK_FROM || 'noreply@ple-reap.site';
      const lines = [
        'From: I.M. Handy <' + from + '>',
        'To: <' + to + '>',
        'Subject: ' + area + ' feedback',
        'Content-Type: text/plain; charset=utf-8',
        'MIME-Version: 1.0',
        '',
        body,
        '',
        '--',
        'Sent from: ' + area + (sender ? '\nReply to: ' + sender : ''),
      ].join('\r\n');
      const { EmailMessage } = await import('cloudflare:email');
      await env.SEND_EMAIL.send(new EmailMessage(from, to, lines));
      emailed = true;
    } catch (e) {
      note = String((e && e.message) || e);
    }
  } else {
    note = 'No SEND_EMAIL binding on this Worker.';
  }
  return json({ ok: stored || emailed, stored, emailed, note });
}

async function trainerApi(req, env, path, url) {
  const who = await trainerOf(req, env);
  if (!who) return bad('Trainer sign-in needed. Enter the trainer password.', 401);

  /* --- roster ------------------------------------------------------ */
  if (path === '/api/t/residents' && req.method === 'GET') {
    /* archived_at arrives with migrate_archive.sql. If the database has
       not had it yet, the roster must still load rather than taking the
       whole tab down, so the same query runs without that column and
       every row simply reports itself as not archived. */
    const cols = `r.id, r.code, r.student_no, r.name, r.email, r.cohort, r.institution,
              r.expires_at, r.trial_hours, r.remarks, r.active, r.last_seen, r.created_at,
              (SELECT COUNT(*) FROM events e WHERE e.resident_id = r.id) AS n_events,
              (SELECT COUNT(*) FROM osce_sessions s WHERE s.resident_id = r.id AND s.phase='closed') AS n_osce,
              (SELECT COUNT(*) FROM paper_assign a WHERE a.resident_id = r.id AND a.status='submitted') AS n_papers`;
    const wantArchived = url.searchParams.get('archived') === '1' ? 1 : 0;
    let rs, archiving = true;
    try {
      rs = await env.DB.prepare(
        'SELECT ' + cols + ', r.archived_at FROM residents r' +
        ' WHERE (' + wantArchived + ' = 1 OR r.archived_at IS NULL)' +
        ' ORDER BY r.student_no IS NULL, r.student_no').all();
    } catch (e) {
      if (!/no such column/i.test(String(e && e.message))) throw e;
      archiving = false;
      rs = await env.DB.prepare(
        'SELECT ' + cols + ' FROM residents r ORDER BY r.student_no IS NULL, r.student_no').all();
    }
    const residents = (rs.results || []).map(function (r) {
      r.student_no_text = studentNoText(r.student_no);
      if (!archiving) r.archived_at = null;
      const t = trialState(r);
      r.is_trial = t.trial; r.expired = t.expired;
      r.ms_left = t.left; r.started = t.started === true;
      return r;
    });
    return json({ residents, next_student_no: await peekStudentNo(env), archiving });
  }
  /* The next number the form will show. Peeked, not taken. */
  if (path === '/api/t/next-student-no' && req.method === 'GET') {
    const n = await peekStudentNo(env);
    return json({ student_no: n, student_no_text: studentNoText(n) });
  }

  /* Enrol one. The access code is drawn first and the student number
     taken only once a code is in hand, so a run of code collisions
     cannot burn a number for nothing. */
  if (path === '/api/t/resident' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const name = String(b.name || '').trim();
    if (!name) return bad('A name is required.');
    const email = String(b.email || '').trim() || null;
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
      return bad('That email address does not look right.');
    /* A trial carries its length, not its end: the clock starts at first
       use. 1 hour to 30 days; anything else is a full account. */
    let trialHours = b.trial_hours == null ? null : Math.round(Number(b.trial_hours));
    if (trialHours != null && (!isFinite(trialHours) || trialHours < 1 || trialHours > 720))
      return bad('A trial must be between 1 and 720 hours.');
    if (email) {
      const dup = await env.DB.prepare(
        'SELECT id, name FROM residents WHERE email = ? COLLATE NOCASE'
      ).bind(email).first();
      if (dup) return bad('That email is already enrolled, under ' + dup.name + '.', 409);
    }
    for (let i = 0; i < 5; i++) {
      const code = makeCode();
      const taken = await env.DB.prepare('SELECT 1 FROM residents WHERE code = ?').bind(code).first();
      if (taken) continue;
      const no = (await takeStudentNos(env, 1))[0];
      try {
        const r = await env.DB.prepare(
          `INSERT INTO residents (code, student_no, name, email, cohort, institution,
                                  expires_at, remarks, created_by, created_at, trial_hours)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)
           RETURNING id, code, student_no, name, email, cohort, institution,
                     expires_at, remarks, trial_hours`
        ).bind(code, no, name, email, b.cohort || null, b.institution || null,
               trialHours ? null : (b.expires_at || null), b.remarks || null, who, now(),
               trialHours).first();
        r.student_no_text = studentNoText(r.student_no);
        return json({ resident: r, next_student_no: await peekStudentNo(env) });
      } catch (e) {
        if (!/UNIQUE/i.test(String(e && e.message))) throw e; /* code clash: draw again */
      }
    }
    return bad('Could not allocate a code. Try again.', 500);
  }

  /* Enrol many. One block of numbers is taken up front, so the run is
     sequential and no other request can interleave into the middle of
     it. Rows that fail validation never reach the allocator. */
  if (path === '/api/t/residents/bulk' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const rows = Array.isArray(b.rows) ? b.rows.slice(0, 500) : [];
    if (!rows.length) return bad('No rows to enrol.');

    const seen = {}, ok = [], bad_ = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || {};
      const name = String(row.name || '').trim();
      const email = String(row.email || '').trim();
      if (!name) { bad_.push({ row: i + 1, name: row.name || '', why: 'No name' }); continue; }
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        bad_.push({ row: i + 1, name, why: 'Email looks wrong' }); continue;
      }
      if (email && seen[email.toLowerCase()]) {
        bad_.push({ row: i + 1, name, why: 'Repeated in this upload' }); continue;
      }
      if (email) seen[email.toLowerCase()] = 1;
      ok.push({ i, name, email: email || null, row });
    }
    /* existing accounts, checked before any number is taken */
    const fresh = [];
    for (const r of ok) {
      if (r.email) {
        const dup = await env.DB.prepare(
          'SELECT name FROM residents WHERE email = ? COLLATE NOCASE'
        ).bind(r.email).first();
        if (dup) { bad_.push({ row: r.i + 1, name: r.name, why: 'Already enrolled' }); continue; }
      }
      fresh.push(r);
    }
    if (!fresh.length) return json({ enrolled: [], rejected: bad_, next_student_no: await peekStudentNo(env) });

    const nos = await takeStudentNos(env, fresh.length);
    const made = [];
    for (let k = 0; k < fresh.length; k++) {
      const r = fresh[k];
      let placed = false;
      for (let a = 0; a < 5 && !placed; a++) {
        const code = makeCode();
        try {
          const rec = await env.DB.prepare(
            `INSERT INTO residents (code, student_no, name, email, cohort, institution,
                                    expires_at, remarks, created_by, created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)
             RETURNING id, code, student_no, name, email, cohort`
          ).bind(code, nos[k], r.name, r.email, r.row.cohort || b.cohort || null,
                 r.row.institution || b.institution || null,
                 r.row.expires_at || b.expires_at || null,
                 r.row.remarks || null, who, now()).first();
          rec.student_no_text = studentNoText(rec.student_no);
          made.push(rec); placed = true;
        } catch (e) {
          if (!/UNIQUE/i.test(String(e && e.message))) throw e;
        }
      }
      if (!placed) bad_.push({ row: r.i + 1, name: r.name, why: 'Could not allocate a code' });
    }
    return json({ enrolled: made, rejected: bad_, next_student_no: await peekStudentNo(env) });
  }
  /* Turn a trial into a full account. The code, the student number and
     every row of progress stay exactly where they are: only the expiry
     and the trial flag are cleared. */
  if (path === '/api/t/resident/convert' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    await env.DB.prepare(
      'UPDATE residents SET trial_hours = NULL, expires_at = NULL WHERE id = ?'
    ).bind(b.id | 0).run();
    return json({ ok: true });
  }

  /* Give a trial more time. Extends from now when it has already lapsed,
     otherwise from its current end, so extending early is not a penalty. */
  if (path === '/api/t/resident/extend' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const hours = Math.round(Number(b.hours || 24));
    if (!isFinite(hours) || hours < 1 || hours > 720) return bad('Between 1 and 720 hours.');
    const r = await env.DB.prepare(
      'SELECT id, trial_hours, expires_at FROM residents WHERE id = ?').bind(b.id | 0).first();
    if (!r) return bad('No such account.', 404);
    const from = (r.expires_at && Number(r.expires_at) > now()) ? Number(r.expires_at) : now();
    const until = from + hours * 3600000;
    await env.DB.prepare('UPDATE residents SET expires_at = ? WHERE id = ?').bind(until, r.id).run();
    return json({ ok: true, expires_at: until });
  }

  /* Edit. Only the fields a trainer may change: never the access code,
     never the student number, never created_at. A blank string clears a
     field; a field not sent is left alone. */
  if (path === '/api/t/resident/update' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const id = b.id | 0;
    const cur = await env.DB.prepare('SELECT id, email FROM residents WHERE id = ?').bind(id).first();
    if (!cur) return bad('No such account.', 404);

    const sets = [], vals = [];
    const text = (k, col) => {
      if (!(k in b)) return;
      const v = b[k] == null ? null : String(b[k]).trim();
      sets.push(col + ' = ?'); vals.push(v === '' ? null : v);
    };
    if ('name' in b) {
      const nm = String(b.name || '').trim();
      if (!nm) return bad('A name is required.');
      sets.push('name = ?'); vals.push(nm);
    }
    if ('email' in b) {
      const em = String(b.email || '').trim();
      if (em && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return bad('That email address does not look right.');
      if (em) {
        const dup = await env.DB.prepare(
          'SELECT name FROM residents WHERE email = ? COLLATE NOCASE AND id <> ?'
        ).bind(em, id).first();
        if (dup) return bad('That email is already used by ' + dup.name + '.', 409);
      }
      sets.push('email = ?'); vals.push(em || null);
    }
    text('cohort', 'cohort'); text('institution', 'institution'); text('remarks', 'remarks');
    if ('expires_at' in b) { sets.push('expires_at = ?'); vals.push(b.expires_at || null); }
    if (!sets.length) return json({ ok: true, unchanged: true });
    vals.push(id);
    await env.DB.prepare('UPDATE residents SET ' + sets.join(', ') + ' WHERE id = ?').bind(...vals).run();
    const r = await env.DB.prepare(
      `SELECT id, code, student_no, name, email, cohort, institution, expires_at, remarks,
              trial_hours, active, archived_at FROM residents WHERE id = ?`).bind(id).first();
    if (r) r.student_no_text = studentNoText(r.student_no);
    return json({ resident: r });
  }

  /* Delete. Archiving is the default and is what the button does: the row
     stays, with its work, and can be restored. The student number is not
     released either way — the counter never moves backwards. Erasing for
     real needs hard:true, and takes the resident's progress, events, OSCE
     sittings and paper answers with it. */
  if (path === '/api/t/resident/delete' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const id = b.id | 0;
    const r = await env.DB.prepare('SELECT id, name FROM residents WHERE id = ?').bind(id).first();
    if (!r) return bad('No such account.', 404);
    if (b.hard) {
      await env.DB.prepare('DELETE FROM residents WHERE id = ?').bind(id).run();
      return json({ ok: true, erased: true, name: r.name });
    }
    await env.DB.prepare(
      'UPDATE residents SET archived_at = ?, active = 0 WHERE id = ?').bind(now(), id).run();
    return json({ ok: true, archived: true, name: r.name });
  }

  if (path === '/api/t/resident/restore' && req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    await env.DB.prepare(
      'UPDATE residents SET archived_at = NULL, active = 1 WHERE id = ?').bind(b.id | 0).run();
    return json({ ok: true });
  }

  /* One student's record. Everything here is counted from what is stored;
     nothing is estimated, and a student who has done nothing comes back
     with zeros rather than invented activity. */
  if (path === '/api/t/resident/summary' && req.method === 'GET') {
    const id = Number(url.searchParams.get('id') || 0) | 0;
    const r = await env.DB.prepare(
      `SELECT id, code, student_no, name, email, cohort, institution, remarks,
              trial_hours, expires_at, active, archived_at, created_at, last_seen
         FROM residents WHERE id = ?`).bind(id).first();
    if (!r) return bad('No such account.', 404);
    r.student_no_text = studentNoText(r.student_no);
    const t = trialState(r);
    r.is_trial = t.trial; r.expired = t.expired; r.ms_left = t.left; r.started = t.started === true;

    const one = async (sql, ...p) => (await env.DB.prepare(sql).bind(...p).first()) || {};
    const many = async (sql, ...p) => ((await env.DB.prepare(sql).bind(...p).all()).results || []);

    const prog = await one('SELECT COUNT(*) AS n, MAX(updated_at) AS last FROM progress WHERE resident_id = ?', id);
    const ev = await one('SELECT COUNT(*) AS n, MIN(at) AS first, MAX(at) AS last FROM events WHERE resident_id = ?', id);
    const osce = await one(
      `SELECT COUNT(*) AS n,
              SUM(CASE WHEN phase = 'closed' THEN 1 ELSE 0 END) AS closed,
              SUM(score) AS score, SUM(max) AS max
         FROM osce_sessions WHERE resident_id = ?`, id);
    const papers = await one(
      `SELECT COUNT(*) AS n,
              SUM(CASE WHEN status = 'submitted' THEN 1 ELSE 0 END) AS submitted,
              SUM(score) AS score, SUM(max) AS max
         FROM paper_assign WHERE resident_id = ?`, id);
    const byPlate = await many(
      `SELECT plate, COUNT(*) AS n, MAX(at) AS last FROM events
        WHERE resident_id = ? GROUP BY plate ORDER BY n DESC LIMIT 12`, id);
    const recent = await many(
      `SELECT plate, kind, score, max, at FROM events
        WHERE resident_id = ? ORDER BY at DESC LIMIT 20`, id);

    const pct = (s, m) => (m ? Math.round((Number(s) / Number(m)) * 100) : null);
    return json({
      resident: r,
      progress_keys: prog.n || 0,
      progress_last: prog.last || null,
      events: { n: ev.n || 0, first: ev.first || null, last: ev.last || null },
      osce: { assigned: osce.n || 0, closed: osce.closed || 0, pct: pct(osce.score, osce.max) },
      papers: { assigned: papers.n || 0, submitted: papers.submitted || 0, pct: pct(papers.score, papers.max) },
      by_plate: byPlate,
      recent
    });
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
      /* Open on purpose: a resident in the Code Room is not signed in as
         a trainer, and the beta panel has to reach this. */
      if (path === '/api/feedback' && req.method === 'POST') return await feedback(req, env);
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
