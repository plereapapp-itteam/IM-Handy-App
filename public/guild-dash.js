/* Trainer's Guild — Trainer Dashboard
 *
 * One plate for running a cohort: summary cards, enrollment access codes,
 * the residents enrolled with them, and each resident's full record.
 * Administrators also get the trainers list and the audit log.
 *
 * Everything shown comes from the Worker, which decides what this trainer
 * may see. Nothing here filters by role for safety: the server already
 * returned only what this person is allowed to have.
 */
(function () {
  'use strict';
  if (location.protocol === 'file:') return;   /* offline copy stays offline */

  var D = { me: null, residents: [], codes: [], trainers: [], loaded: false, err: null, timer: 0, open: null };
  var F = { q: '', status: 'active', prog: '', trainer: '' };

  function api(path, opt) {
    opt = opt || {};
    opt.credentials = 'same-origin';
    opt.headers = Object.assign({ 'content-type': 'application/json' }, opt.headers || {});
    var dev = null; try { dev = localStorage.getItem('tg.dev.trainer') } catch (e) {}
    if (dev) opt.headers['x-dev-trainer'] = dev;   /* local development only */
    if (opt.body && typeof opt.body !== 'string') opt.body = JSON.stringify(opt.body);
    return fetch(path, opt).then(function (r) {
      return r.json().catch(function () { return {} }).then(function (j) {
        if (!r.ok) throw Object.assign(new Error(j.error || ('HTTP ' + r.status)), { status: r.status });
        return j;
      });
    });
  }
  function h(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }
  function $(id) { return document.getElementById(id) }
  function ago(ms) {
    if (!ms) return 'never';
    var s = Math.round((Date.now() - ms) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  }
  function ymd(t) { if (!t) return '—'; return new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) }
  function pct(v) { return v == null ? '—' : Math.round(v) + '%' }
  function frac(v) { return v == null ? '—' : Math.round(v * 100) + '%' }
  /* trainers are shown by name; the internal id is only a fallback */
  function tname(id) {
    var t = (D.trainers || []).filter(function (x) { return x.email === id })[0];
    if (t && t.name) return t.name;
    if (D.me && id === D.me.email) return D.me.name || 'me';
    return /@/.test(id) ? id : 'Trainer';
  }
  function pill(s) {
    var c = { 'Mastered': 'm', 'On track': 'o', 'In progress': 'p' }[s] || 'n';
    return '<span class="db-pill ' + c + '">' + h(s || 'Not started') + '</span>';
  }
  function toast(t, bad) {
    var el = $('dbToast'); if (!el) return;
    el.textContent = t; el.className = 'db-toast on' + (bad ? ' bad' : '');
    clearTimeout(el._t); el._t = setTimeout(function () { el.className = 'db-toast' }, 3200);
  }
  function copy(t) {
    (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(
      function () { toast('Copied ' + t) }, function () { prompt('Copy this:', t) });
  }

  /* --------------------------------------------------------- the plate */
  var CSS =
    '#pl-dash .db-head{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin:0 0 14px}' +
    '#pl-dash .db-head h2{margin:0;font-size:1.35rem}' +
    '#pl-dash .db-who{font-size:.82rem;color:var(--ink-soft)}' +
    '#pl-dash .db-role{display:inline-block;margin-left:6px;padding:2px 9px;border-radius:99px;font-size:.68rem;font-weight:800;letter-spacing:.06em;text-transform:uppercase;background:var(--panel2);border:1px solid var(--line);color:var(--gold)}' +
    '#pl-dash .db-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:0 0 16px}' +
    '#pl-dash .db-cards div{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px}' +
    '#pl-dash .db-cards b{display:block;font-size:1.6rem;line-height:1.1}' +
    '#pl-dash .db-cards span{font-size:.74rem;color:var(--ink-soft)}' +
    '#pl-dash .db-cards small{display:block;margin-top:4px;font-size:.7rem;color:var(--ink-soft)}' +
    '#pl-dash .card h3{margin:0 0 4px;font-size:1.05rem}' +
    '#pl-dash .db-lead{margin:0 0 12px;font-size:.84rem;color:var(--ink-soft)}' +
    '#pl-dash .db-row{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin:8px 0 12px}' +
    '#pl-dash .db-row label{display:flex;flex-direction:column;gap:4px;font-size:.72rem;font-weight:700;color:var(--ink-soft)}' +
    '#pl-dash input,#pl-dash select{padding:8px 11px;border-radius:9px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font:inherit;font-size:.88rem;min-width:0}' +
    '#pl-dash input:focus,#pl-dash select:focus{outline:2px solid var(--gold);outline-offset:1px}' +
    '#pl-dash .db-btn{padding:8px 14px;border-radius:9px;border:0;cursor:pointer;font:inherit;font-size:.84rem;font-weight:800;background:var(--gold);color:#0B0E14;white-space:nowrap}' +
    '#pl-dash .db-btn.ghost{background:transparent;border:1px solid var(--line);color:var(--ink);font-weight:700}' +
    '#pl-dash .db-btn.warn{background:transparent;border:1px solid #7A2E2A;color:#F28B82;font-weight:700}' +
    '#pl-dash .db-btn.sm{padding:5px 10px;font-size:.76rem}' +
    '#pl-dash .db-btn[disabled]{opacity:.55;cursor:default}' +
    '#pl-dash .db-wrap{overflow-x:auto}' +
    '#pl-dash table{width:100%;border-collapse:collapse;font-size:.86rem}' +
    '#pl-dash th,#pl-dash td{text-align:left;padding:8px 8px;border-bottom:1px solid var(--line);vertical-align:middle}' +
    '#pl-dash th{font-size:.68rem;text-transform:uppercase;letter-spacing:.07em;color:var(--ink-soft);white-space:nowrap}' +
    '#pl-dash tr.dim td{opacity:.5}' +
    '#pl-dash tbody tr.click{cursor:pointer}#pl-dash tbody tr.click:hover td{background:var(--panel2)}' +
    '#pl-dash .code{font-family:ui-monospace,Menlo,Consolas,monospace;font-weight:800;letter-spacing:.1em;color:var(--gold);white-space:nowrap}' +
    '#pl-dash .sub{display:block;font-size:.74rem;color:var(--ink-soft)}' +
    '#pl-dash .db-pill{display:inline-block;padding:2px 9px;border-radius:99px;font-size:.7rem;font-weight:700;border:1px solid var(--line);color:var(--ink-soft);white-space:nowrap}' +
    '#pl-dash .db-pill.m{border-color:#2F7D66;color:#4FBF9F}#pl-dash .db-pill.o{border-color:#3B5E9A;color:#8AB4F8}' +
    '#pl-dash .db-pill.p{border-color:#8A6A1E;color:#F2C14E}#pl-dash .db-pill.off{border-color:#7A2E2A;color:#F28B82}' +
    '#pl-dash .db-bar{height:6px;border-radius:99px;background:var(--panel2);overflow:hidden;min-width:70px}' +
    '#pl-dash .db-bar i{display:block;height:100%;background:linear-gradient(90deg,#2E6F5E,#4FBF9F)}' +
    '#pl-dash .db-empty{padding:18px;border:1px dashed var(--line);border-radius:12px;text-align:center;color:var(--ink-soft);font-size:.86rem}' +
    '#pl-dash .db-err{padding:14px;border:1px solid #7A2E2A;border-radius:12px;color:#F28B82;font-size:.86rem}' +
    '#pl-dash .db-skel{height:14px;border-radius:6px;background:linear-gradient(90deg,var(--panel2),var(--line),var(--panel2));background-size:200% 100%;animation:dbsk 1.2s infinite;margin:10px 0}' +
    '@keyframes dbsk{0%{background-position:200% 0}100%{background-position:-200% 0}}' +
    '#pl-dash .db-new{margin:6px 0 12px;padding:14px;border:1px dashed var(--gold-dim);border-radius:12px;text-align:center}' +
    '#pl-dash .db-new b{display:block;margin:4px 0;font:800 1.7rem ui-monospace,Menlo,Consolas,monospace;letter-spacing:.16em;color:var(--gold)}' +
    '#pl-dash textarea{display:block;width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font:13px/1.5 ui-monospace,Menlo,Consolas,monospace;resize:vertical}' +
    '#pl-dash textarea:focus{outline:2px solid var(--gold);outline-offset:1px}' +
    '#pl-dash .db-file{color:var(--gold);text-decoration:underline;cursor:pointer;font-weight:700}' +
    '#pl-dash .db-bad{color:#F28B82;font-size:.78rem}' +
    '#pl-dash .db-ok{color:#4FBF9F;font-size:.78rem}' +
    '#pl-dash .db-prog{height:8px;border-radius:99px;background:var(--panel2);overflow:hidden;margin:10px 0}' +
    '#pl-dash .db-prog i{display:block;height:100%;width:0;background:var(--gold);transition:width .2s}' +
    '.db-toast{position:fixed;right:16px;bottom:16px;z-index:100000;padding:10px 14px;border-radius:10px;background:#173A31;border:1px solid #2F7D66;color:#CFEFE4;font-size:.84rem;opacity:0;transform:translateY(8px);transition:.2s;pointer-events:none}' +
    '.db-toast.on{opacity:1;transform:none}.db-toast.bad{background:#3A1A18;border-color:#7A2E2A;color:#F6C6C1}' +
    /* the resident drawer */
    '#dbDrawer{position:fixed;inset:0;z-index:99990;display:none;background:rgba(5,7,11,.62)}' +
    '#dbDrawer.on{display:block}' +
    '#dbDrawer .dr{position:absolute;top:0;right:0;bottom:0;width:min(760px,100%);overflow:auto;background:var(--bg);border-left:1px solid var(--line);padding:20px 22px;color:var(--ink);box-shadow:-20px 0 60px rgba(0,0,0,.5)}' +
    '#dbDrawer .dr-x{float:right;background:none;border:0;color:var(--ink-soft);font-size:26px;cursor:pointer;line-height:1}' +
    '#dbDrawer h2{margin:0 0 2px;font-size:1.35rem}' +
    '#dbDrawer h4{margin:18px 0 8px;font-size:.72rem;text-transform:uppercase;letter-spacing:.09em;color:var(--ink-soft)}' +
    '#dbDrawer .kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px 16px;font-size:.84rem;margin-top:10px}' +
    '#dbDrawer .kv span{display:block;font-size:.68rem;text-transform:uppercase;letter-spacing:.07em;color:var(--ink-soft)}' +
    '#dbDrawer table{width:100%;border-collapse:collapse;font-size:.84rem}' +
    '#dbDrawer th,#dbDrawer td{text-align:left;padding:7px 6px;border-bottom:1px solid var(--line)}' +
    '#dbDrawer th{font-size:.66rem;text-transform:uppercase;letter-spacing:.07em;color:var(--ink-soft)}' +
    '#dbDrawer .db-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px}' +
    '#dbDrawer .db-cards div{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:10px;text-align:center}' +
    '#dbDrawer .db-cards b{display:block;font-size:1.25rem}#dbDrawer .db-cards span{font-size:.7rem;color:var(--ink-soft)}' +
    '#dbDrawer .db-empty{padding:12px;border:1px dashed var(--line);border-radius:10px;text-align:center;color:var(--ink-soft);font-size:.84rem}' +
    '#dbDrawer .db-btn{padding:8px 14px;border-radius:9px;border:0;cursor:pointer;font:inherit;font-size:.84rem;font-weight:800;background:var(--gold);color:#0B0E14}' +
    '#dbDrawer .db-btn.ghost{background:transparent;border:1px solid var(--line);color:var(--ink);font-weight:700}' +
    '#dbDrawer .db-btn.warn{background:transparent;border:1px solid #7A2E2A;color:#F28B82;font-weight:700}' +
    '#dbDrawer select{padding:8px 11px;border-radius:9px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font:inherit}' +
    '#dbDrawer .db-pill{display:inline-block;padding:2px 9px;border-radius:99px;font-size:.7rem;font-weight:700;border:1px solid var(--line);color:var(--ink-soft)}' +
    '#dbDrawer .db-pill.m{border-color:#2F7D66;color:#4FBF9F}#dbDrawer .db-pill.o{border-color:#3B5E9A;color:#8AB4F8}#dbDrawer .db-pill.p{border-color:#8A6A1E;color:#F2C14E}#dbDrawer .db-pill.off{border-color:#7A2E2A;color:#F28B82}' +
    '#dbDrawer .code{font-family:ui-monospace,Menlo,Consolas,monospace;font-weight:800;letter-spacing:.1em;color:var(--gold)}' +
    '@media (max-width:640px){#pl-dash .hide-sm,#dbDrawer .hide-sm{display:none}#pl-dash .db-row label{flex:1 1 140px}}';

  function mount() {
    var nav = $('plateNav');
    if (!nav || $('pl-dash')) return false;
    var b = document.createElement('button');
    b.setAttribute('data-plate', 'dash');
    b.innerHTML = '<span class="pe">🎓</span>Dashboard';
    nav.insertBefore(b, nav.firstChild);

    var pane = document.createElement('div');
    pane.className = 'ppane'; pane.id = 'pl-dash';
    pane.innerHTML =
      '<div class="db-head"><div><h2>Trainer Dashboard</h2><div class="db-who" id="dbWho">Signing in…</div></div>' +
      '<button class="db-btn ghost" id="dbRefresh" title="Reload from the server">↻ Refresh</button></div>' +
      '<div class="db-cards" id="dbCards"><div><div class="db-skel"></div></div><div><div class="db-skel"></div></div><div><div class="db-skel"></div></div><div><div class="db-skel"></div></div></div>' +

      '<section class="card"><h3>Add a resident</h3>' +
      '<p class="db-lead">Makes one resident their own access code. They type only that code into I.M. Handy, nothing else.</p>' +
      '<form class="db-row" id="dbAddF">' +
      '<label style="flex:2 1 200px">Full name<input id="dbaName" placeholder="Juan M. Dela Cruz"></label>' +
      '<label style="flex:2 1 200px">Email <span style="font-weight:400">(optional)</span><input id="dbaEmail" type="email" placeholder="resident@example.com"></label>' +
      '<label style="flex:1 1 90px">Year level<select id="dbaYear"><option value="">—</option><option>Clerk</option><option>Intern</option><option>R1</option><option>R2</option><option>R3</option><option>R4</option><option>Fellow</option></select></label>' +
      '<label style="flex:1 1 110px">Cohort<input id="dbaCohort" placeholder="2026-27"></label>' +
      '<button class="db-btn" type="submit" id="dbaGo">Make access code</button></form>' +
      '<div id="dbAddNew"></div>' +
      '<button class="db-btn ghost" type="button" id="dbBulkT">＋ Add many at once</button>' +
      '<div id="dbBulk" style="display:none;margin-top:12px">' +
      '<p class="db-lead">Paste one resident per line, straight from Excel or Google Sheets (columns <b>Name, Email, Year</b>), or type <i>Name, email, year</i>. ' +
      'Email and year are optional. A first row of column titles is fine. Or <label class="db-file">upload a CSV file<input type="file" id="dbBulkF" accept=".csv,.txt,text/csv" hidden></label>.</p>' +
      '<textarea id="dbBulkX" rows="8" spellcheck="false" placeholder="Juan M. Dela Cruz, juan@example.com, R1&#10;Maria Clara Santos, , R2&#10;Jose Rizal Mercado"></textarea>' +
      '<div class="db-row"><label style="flex:1 1 160px">Cohort for everyone <span style="font-weight:400">(optional)</span><input id="dbBulkC" placeholder="2026-27"></label>' +
      '<span class="db-lead" id="dbBulkN" style="flex:2 1 200px;margin:0 0 9px">No residents yet.</span>' +
      '<button class="db-btn" type="button" id="dbBulkGo" disabled>Make access codes</button></div>' +
      '<div class="db-wrap" id="dbBulkP"></div><div id="dbBulkOut"></div></div></section>' +

      '<section class="card"><h3>Group access codes</h3>' +
      '<p class="db-lead">One code for a whole batch. A resident who types it is asked their name and email once, then gets their own access code. Everyone who joins is assigned to the trainer who made the group code.</p>' +
      '<form class="db-row" id="dbCodeF">' +
      '<label style="flex:2 1 160px">Label<input id="dbcLabel" placeholder="e.g. IM Residents Batch 2026"></label>' +
      '<label style="flex:1 1 110px">Cohort<input id="dbcCohort" placeholder="2026-27"></label>' +
      '<label style="flex:1 1 90px">Year level<select id="dbcYear"><option value="">Any</option><option>Clerk</option><option>Intern</option><option>R1</option><option>R2</option><option>R3</option><option>R4</option><option>Fellow</option></select></label>' +
      '<label style="flex:1 1 90px">Max uses<input id="dbcMax" type="number" min="1" placeholder="No limit"></label>' +
      '<label style="flex:1 1 140px">Expires<input id="dbcExp" type="date"></label>' +
      '<label id="dbcOwnerL" style="flex:1 1 160px;display:none">For trainer<select id="dbcOwner"></select></label>' +
      '<button class="db-btn" type="submit" id="dbcGo">Make group code</button></form>' +
      '<div id="dbNewCode"></div><div class="db-wrap" id="dbCodes"></div></section>' +

      '<section class="card"><h3>Residents</h3>' +
      '<p class="db-lead">Everyone with one of your access codes. Click a resident for their full record.</p>' +
      '<div class="db-row">' +
      '<label style="flex:2 1 200px">Search<input id="dbQ" type="search" placeholder="Name or email"></label>' +
      '<label style="flex:1 1 130px">Enrollment<select id="dbSt"><option value="active">Active</option><option value="inactive">Removed</option><option value="">All</option></select></label>' +
      '<label style="flex:1 1 140px">Progress<select id="dbPr"><option value="">Any progress</option><option>Not started</option><option>In progress</option><option>On track</option><option>Mastered</option></select></label>' +
      '<label id="dbTrL" style="flex:1 1 160px;display:none">Trainer<select id="dbTr"><option value="">All trainers</option></select></label>' +
      '</div><div class="db-wrap" id="dbRes"></div></section>' +

      '<section class="card" id="dbAdmin" style="display:none"><h3>Trainers <span class="db-role">admin</span></h3>' +
      '<p class="db-lead">Who may open the Guild, and as what. Trainers sign in with a password only, so each one needs a different password. Give a new trainer a temporary password; they choose their own the first time they sign in.</p>' +
      '<form class="db-row" id="dbTrF"><label style="flex:2 1 180px">Name<input id="dbtName" placeholder="Dr. Juan Santos" autocomplete="off"></label>' +
      '<label style="flex:2 1 180px">Email <span style="font-weight:400">(optional)</span><input id="dbtEmail" type="email" placeholder="for your records" autocomplete="off"></label>' +
      '<label style="flex:1 1 110px">Role<select id="dbtRole"><option value="trainer">Trainer</option><option value="admin">Administrator</option></select></label>' +
      '<label style="flex:1 1 150px">Temporary password<input id="dbtPw" type="text" placeholder="At least 8 characters" autocomplete="off"></label>' +
      '<button class="db-btn" type="submit" id="dbtGo">Add trainer</button></form>' +
      '<div class="db-wrap" id="dbTrainers"></div>' +
      '<h3 style="margin-top:18px">Audit log</h3><p class="db-lead">Enrollments and every change to codes, residents and trainers.</p>' +
      '<div class="db-wrap" id="dbAudit"></div></section>' +

      '<section class="card"><h3>My account</h3><p class="db-lead" id="dbAcct"></p>' +
      '<form class="db-row" id="dbNmF"><label style="flex:2 1 220px">Your name <span style="font-weight:400">(residents see this)</span><input id="dbmN" placeholder="Dr. Juan Santos" autocomplete="off"></label>' +
      '<button class="db-btn ghost" type="submit">Save name</button></form>' +
      '<form class="db-row" id="dbPwF"><label style="flex:1 1 170px">Current password<input id="dbpC" type="password" autocomplete="current-password"></label>' +
      '<label style="flex:1 1 170px">New password<input id="dbpN" type="password" placeholder="At least 8 characters" autocomplete="new-password"></label>' +
      '<label style="flex:1 1 170px">Type it again<input id="dbpQ" type="password" autocomplete="new-password"></label>' +
      '<button class="db-btn ghost" type="submit" id="dbpGo">Change password</button></form></section>' +
      '<section class="card" id="dbMyLog" style="display:none"><h3>My recent actions</h3><div class="db-wrap" id="dbAuditMine"></div></section>';
    (document.querySelector('.ppane') || document.body).parentNode.appendChild(pane);

    var css = document.createElement('style'); css.textContent = CSS; document.head.appendChild(css);
    var dr = document.createElement('div'); dr.id = 'dbDrawer'; dr.innerHTML = '<div class="dr" role="dialog" aria-modal="true"></div>';
    document.body.appendChild(dr);
    dr.addEventListener('click', function (e) { if (e.target === dr) closeDrawer() });
    addEventListener('keydown', function (e) { if (e.key === 'Escape' && dr.classList.contains('on')) closeDrawer() });
    var t = document.createElement('div'); t.id = 'dbToast'; t.className = 'db-toast'; document.body.appendChild(t);

    $('dbRefresh').onclick = function () { load(true) };
    $('dbCodeF').addEventListener('submit', makeCode);
    $('dbAddF').addEventListener('submit', addResident);
    wireBulk();
    $('dbTrF').addEventListener('submit', addTrainer);
    $('dbPwF').addEventListener('submit', changePw);
    $('dbNmF').addEventListener('submit', function (e) {
      e.preventDefault();
      var n = $('dbmN').value.trim();
      if (n.length < 2) { toast('Enter your name.', true); return }
      api('/api/t/me', { method: 'POST', body: { name: n } }).then(function () { toast('Name saved'); return load() }, function (x) { toast(x.message, true) });
    });
    $('dbQ').addEventListener('input', function () { F.q = this.value.trim().toLowerCase(); drawResidents() });
    $('dbSt').addEventListener('change', function () { F.status = this.value; drawResidents() });
    $('dbPr').addEventListener('change', function () { F.prog = this.value; drawResidents() });
    $('dbTr').addEventListener('change', function () { F.trainer = this.value; drawResidents() });
    return true;
  }

  /* --------------------------------------------------------- loading */
  function visible() { var p = $('pl-dash'); return p && p.classList.contains('on') && !document.hidden }
  function load(manual) {
    if (manual) { var b = $('dbRefresh'); b.disabled = true; b.textContent = 'Refreshing…' }
    return api('/api/t/dashboard').then(function (j) {
      D.me = j.me; D.residents = j.residents || []; D.codes = j.codes || []; D.loaded = true; D.err = null;
      var tasks = [];
      if (D.me.role === 'admin') {
        tasks.push(api('/api/t/trainers').then(function (x) { D.trainers = x.trainers || [] }));
        tasks.push(api('/api/t/audit').then(function (x) { D.audit = x.audit || [] }));
      } else {
        tasks.push(api('/api/t/audit').then(function (x) { D.audit = x.audit || [] }).catch(function () {}));
      }
      return Promise.all(tasks);
    }).then(draw, function (e) {
      D.err = e; draw();
    }).then(function () {
      if (manual) { var b = $('dbRefresh'); b.disabled = false; b.textContent = '↻ Refresh' }
    });
  }
  /* keep it current while someone is looking at it */
  function schedule() {
    clearTimeout(D.timer);
    D.timer = setTimeout(function () {
      if (visible()) load().then(function () { if (D.open) refreshDrawer() });
      schedule();
    }, 30000);
  }

  /* --------------------------------------------------------- drawing */
  function draw() {
    if (D.err) {
      var msg = D.err.status === 401 ? 'You are signed out. Reload the page to sign in again.'
        : D.err.status === 403 ? D.err.message
        : 'Could not reach the server: ' + D.err.message;
      $('dbWho').textContent = '';
      $('dbCards').innerHTML = '';
      $('dbRes').innerHTML = '<div class="db-err">' + h(msg) + '</div>';
      $('dbCodes').innerHTML = '';
      return;
    }
    var admin = D.me.role === 'admin';
    $('dbWho').innerHTML = 'Signed in as <b>' + h(D.me.name || D.me.email) + '</b>' +
      '<span class="db-role">' + (admin ? 'Administrator' : 'Trainer') + '</span>' +
      (admin ? ' <span style="font-size:.74rem">· you see every trainer’s residents</span>' : '');
    $('dbAdmin').style.display = admin ? '' : 'none';
    if (document.activeElement !== $('dbmN')) $('dbmN').value = D.me.name || '';
    $('dbAcct').textContent = 'Signed in as ' + (D.me.name || 'trainer') + '. Your password is also how the Guild knows it is you, so keep it to yourself. Changing it signs you out on your other devices.';
    $('dbMyLog').style.display = admin ? 'none' : '';
    $('dbTrL').style.display = admin ? '' : 'none';
    $('dbcOwnerL').style.display = admin ? '' : 'none';
    if (admin) {
      var act = D.trainers.filter(function (t) { return t.active });
      var keepOwner = $('dbcOwner').value || D.me.email;
      $('dbcOwner').innerHTML = act.map(function (t) {
        return '<option value="' + h(t.email) + '"' + (t.email === keepOwner ? ' selected' : '') + '>' + h(t.name || t.email) + (t.email === D.me.email ? ' (me)' : '') + '</option>' }).join('');
      var keepTr = F.trainer;
      $('dbTr').innerHTML = '<option value="">All trainers</option>' + D.trainers.map(function (t) {
        return '<option value="' + h(t.email) + '"' + (t.email === keepTr ? ' selected' : '') + '>' + h(t.name || t.email) + '</option>' }).join('');
    }
    drawCards(); drawCodes(); drawResidents();
    if (admin) { drawTrainers(); drawAudit('dbAudit') } else drawAudit('dbAuditMine');
  }

  function drawCards() {
    var act = D.residents.filter(function (r) { return r.active });
    var week = Date.now() - 7 * 86400000;
    var active7 = act.filter(function (r) { return r.last_seen && r.last_seen > week }).length;
    var withRead = act.filter(function (r) { return r.overall != null });
    var avgRead = withRead.length ? withRead.reduce(function (a, r) { return a + r.overall }, 0) / withRead.length : null;
    var scores = act.map(function (r) { return r.tot && r.tot.testAvg != null ? r.tot.testAvg : null }).filter(function (x) { return x != null });
    var avgTest = scores.length ? scores.reduce(function (a, b) { return a + b }, 0) / scores.length : null;
    var pending = act.reduce(function (a, r) { return a + (r.papers_pending || 0) + (r.osce_pending || 0) }, 0);
    var done = act.reduce(function (a, r) { return a + (r.papers_done || 0) + (r.osce_done || 0) }, 0);
    var codes = D.codes.filter(function (c) { return c.active && !(c.expires_at && c.expires_at < Date.now()) }).length;
    var mastered = act.filter(function (r) { return r.progress === 'Mastered' }).length;
    $('dbCards').innerHTML =
      '<div><b>' + act.length + '</b><span>enrolled residents</span><small>' + (D.residents.length - act.length) + ' removed</small></div>' +
      '<div><b>' + active7 + '</b><span>active in the last 7 days</span><small>' + (act.length - active7) + ' quiet</small></div>' +
      '<div><b>' + pct(avgRead) + '</b><span>average chapters read</span><small>' + mastered + ' at Mastered</small></div>' +
      '<div><b>' + pct(avgTest) + '</b><span>average MCQ test score</span><small>from ' + scores.length + ' resident' + (scores.length === 1 ? '' : 's') + '</small></div>' +
      '<div><b>' + done + '<span style="font-size:1rem;color:var(--ink-soft)"> / ' + pending + '</span></b><span>assessments done / pending</span><small>papers and OSCE stations</small></div>' +
      '<div><b>' + codes + '</b><span>active group codes</span><small>' + (D.codes.length - codes) + ' inactive or expired</small></div>';
  }

  function codeState(c) {
    if (!c.active) return ['Deactivated', 'off'];
    if (c.expires_at && c.expires_at < Date.now()) return ['Expired', 'off'];
    if (c.max_uses && c.uses >= c.max_uses) return ['Full', 'p'];
    return ['Active', 'm'];
  }
  function drawCodes() {
    var admin = D.me.role === 'admin';
    if (!D.codes.length) { $('dbCodes').innerHTML = '<div class="db-empty">No group codes yet. Make one above to enroll a whole batch with a single code.</div>'; return }
    $('dbCodes').innerHTML = '<table><thead><tr><th>Code</th><th>Label</th>' + (admin ? '<th class="hide-sm">Trainer</th>' : '') +
      '<th>Enrolled</th><th class="hide-sm">Expires</th><th>Status</th><th></th></tr></thead><tbody>' +
      D.codes.map(function (c) {
        var st = codeState(c);
        return '<tr class="' + (st[1] === 'off' ? 'dim' : '') + '"><td><span class="code">' + h(c.code) + '</span></td>' +
          '<td>' + h(c.label || '—') + '<span class="sub">' + h([c.cohort, c.year].filter(Boolean).join(' · ')) + '</span></td>' +
          (admin ? '<td class="hide-sm">' + h(tname(c.trainer)) + '</td>' : '') +
          '<td>' + c.uses + (c.max_uses ? ' / ' + c.max_uses : '') + '</td>' +
          '<td class="hide-sm">' + (c.expires_at ? ymd(c.expires_at) : 'Never') + '</td>' +
          '<td><span class="db-pill ' + st[1] + '">' + st[0] + '</span></td>' +
          '<td style="white-space:nowrap"><button class="db-btn ghost sm" data-copy="' + h(c.code) + '">Copy</button> ' +
          (c.active ? '<button class="db-btn warn sm" data-off="' + c.id + '">Deactivate</button>'
                    : '<button class="db-btn ghost sm" data-on="' + c.id + '">Reactivate</button>') + '</td></tr>';
      }).join('') + '</tbody></table>';
    [].forEach.call($('dbCodes').querySelectorAll('[data-copy]'), function (b) { b.onclick = function () { copy(b.getAttribute('data-copy')) } });
    [].forEach.call($('dbCodes').querySelectorAll('[data-off],[data-on]'), function (b) {
      b.onclick = function () {
        var id = +(b.getAttribute('data-off') || b.getAttribute('data-on')), on = b.hasAttribute('data-on');
        var c = D.codes.filter(function (x) { return x.id === id })[0];
        if (!on && !confirm('Deactivate access code ' + c.code + '?\n\nNobody new can enroll with it. Residents who already enrolled keep their access.')) return;
        b.disabled = true;
        api('/api/t/codes/status', { method: 'POST', body: { id: id, active: on ? 1 : 0 } })
          .then(function () { toast(on ? 'Code reactivated' : 'Code deactivated'); return load() })
          .catch(function (e) { b.disabled = false; toast(e.message, true) });
      };
    });
  }

  function makeCode(e) {
    e.preventDefault();
    var exp = $('dbcExp').value, b = $('dbcGo');
    var body = { label: $('dbcLabel').value.trim(), cohort: $('dbcCohort').value.trim(), year: $('dbcYear').value,
                 maxUses: $('dbcMax').value ? +$('dbcMax').value : null,
                 expiresAt: exp ? new Date(exp + 'T23:59:59').getTime() : null };
    if (D.me && D.me.role === 'admin') body.trainer = $('dbcOwner').value;
    b.disabled = true; b.textContent = 'Making…';
    api('/api/t/codes', { method: 'POST', body: body }).then(function (j) {
      $('dbNewCode').innerHTML = '<div class="db-new">New access code' + (j.code.label ? ' · ' + h(j.code.label) : '') +
        '<b>' + h(j.code.code) + '</b><button class="db-btn ghost sm" id="dbNewCopy">Copy</button>' +
        '<div class="sub" style="margin-top:6px">Residents open I.M. Handy and type this code, then their name and email.</div></div>';
      $('dbNewCopy').onclick = function () { copy(j.code.code) };
      $('dbCodeF').reset();
      return load();
    }).catch(function (err) { toast(err.message, true) }).then(function () { b.disabled = false; b.textContent = 'Make group code' });
  }

  function addResident(e) {
    e.preventDefault();
    var name = $('dbaName').value.trim(), b = $('dbaGo');
    if (name.length < 3) { toast('Enter the resident’s full name.', true); return }
    b.disabled = true; b.textContent = 'Making…';
    api('/api/t/resident', { method: 'POST', body: { name: name, email: $('dbaEmail').value.trim(),
        year: $('dbaYear').value, cohort: $('dbaCohort').value.trim() } }).then(function (j) {
      $('dbAddNew').innerHTML = '<div class="db-new">Access code for ' + h(j.resident.name) + '<b>' + h(j.resident.code) + '</b>' +
        '<button class="db-btn ghost sm" id="dbAddCopy">Copy</button>' +
        '<div class="sub" style="margin-top:6px">Give this to ' + h(j.resident.name.split(' ')[0]) + '. They open I.M. Handy and type it. That is all.</div></div>';
      $('dbAddCopy').onclick = function () { copy(j.resident.code) };
      $('dbAddF').reset();
      return load();
    }).catch(function (err) { toast(err.message, true) }).then(function () { b.disabled = false; b.textContent = 'Make access code' });
  }

  /* ------------------------------------------------- many residents at once */
  var YEAR_RE = /^(clerk|intern|r ?[1-5]|pgy ?-?\d|fellow|resident|other|1st|2nd|3rd|4th)( year)?$/i;
  function splitLine(line, sep) {
    var out = [], cur = '', q = false;
    for (var i = 0; i < line.length; i++) {
      var c = line[i];
      if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++ } else q = false } else cur += c }
      else if (c === '"') q = true;
      else if (c === sep) { out.push(cur); cur = '' }
      else cur += c;
    }
    out.push(cur);
    return out.map(function (x) { return x.trim() });
  }
  /* reads what a person is likely to paste: Excel/Sheets rows (tabs), CSV,
     or "Name, email, year" typed by hand; a title row maps the columns */
  function parseList(text) {
    var lines = String(text || '').replace(/\r/g, '').split('\n').filter(function (l) { return l.trim() });
    if (!lines.length) return [];
    var sep = lines.some(function (l) { return l.indexOf('\t') >= 0 }) ? '\t' : (lines.some(function (l) { return l.indexOf(';') >= 0 && l.indexOf(',') < 0 }) ? ';' : ',');
    var head = splitLine(lines[0], sep).map(function (x) { return x.toLowerCase() });
    var map = null;
    if (head.some(function (x) { return /name/.test(x) }) && !head.some(function (x) { return /@/.test(x) })) {
      map = {};
      head.forEach(function (x, i) {
        if (/first/.test(x)) map.first = i;
        else if (/last|surname|family/.test(x)) map.last = i;
        else if (/middle/.test(x)) map.mid = i;
        else if (/name/.test(x) && map.name == null) map.name = i;
        else if (/mail/.test(x)) map.email = i;
        else if (/year|level/.test(x)) map.year = i;
        else if (/cohort|batch|group|section/.test(x)) map.cohort = i;
      });
      lines = lines.slice(1);
    }
    return lines.map(function (l) {
      var f = splitLine(l, sep), r = {};
      if (map) {
        r.name = map.name != null ? f[map.name] : [f[map.first], f[map.mid], f[map.last]].filter(Boolean).join(' ');
        r.email = map.email != null ? f[map.email] : '';
        r.year = map.year != null ? f[map.year] : '';
        r.cohort = map.cohort != null ? f[map.cohort] : '';
      } else {
        var rest = [];
        f.forEach(function (x) {
          if (!x) return;
          if (!r.email && /@/.test(x)) r.email = x;
          else if (!r.year && YEAR_RE.test(x)) r.year = x.toUpperCase().replace(/\s+/g, '').replace(/^CLERK$/, 'Clerk').replace(/^INTERN$/, 'Intern').replace(/^FELLOW$/, 'Fellow');
          else rest.push(x);
        });
        r.name = rest.shift() || '';
      }
      r.name = String(r.name || '').replace(/\s+/g, ' ').trim();
      r.email = String(r.email || '').trim();
      r.year = String(r.year || '').trim();
      r.cohort = String(r.cohort || '').trim();
      return r;
    }).filter(function (r) { return r.name || r.email });
  }
  var BULK = { rows: [], results: null };
  function wireBulk() {
    $('dbBulkT').onclick = function () {
      var open = $('dbBulk').style.display === 'none';
      $('dbBulk').style.display = open ? '' : 'none';
      this.textContent = open ? '− Hide the list' : '＋ Add many at once';
      if (open) $('dbBulkX').focus();
    };
    $('dbBulkX').addEventListener('input', previewBulk);
    $('dbBulkF').addEventListener('change', function () {
      var f = this.files && this.files[0]; if (!f) return;
      var rd = new FileReader();
      rd.onload = function () { $('dbBulkX').value = String(rd.result || ''); previewBulk(); };
      rd.readAsText(f);
      this.value = '';
    });
    $('dbBulkGo').onclick = runBulk;
  }
  function previewBulk() {
    var L = BULK.rows = parseList($('dbBulkX').value);
    var bad = L.filter(function (r) { return !r.name || r.name.length < 2 || (r.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(r.email)) }).length;
    $('dbBulkN').innerHTML = L.length ? '<b>' + L.length + '</b> resident' + (L.length === 1 ? '' : 's') + ' found' + (bad ? ' · <span class="db-bad">' + bad + ' need fixing</span>' : '') : 'No residents yet.';
    $('dbBulkGo').disabled = !L.length;
    $('dbBulkGo').textContent = L.length ? 'Make ' + L.length + ' access code' + (L.length === 1 ? '' : 's') : 'Make access codes';
    if (!L.length) { $('dbBulkP').innerHTML = ''; return }
    $('dbBulkP').innerHTML = '<div class="db-lead" style="margin:4px 0">How the list was read' + (L.length > 8 ? ' (first 8)' : '') + ':</div>' +
      '<table><thead><tr><th>#</th><th>Name</th><th>Email</th><th>Year</th><th class="hide-sm">Cohort</th></tr></thead><tbody>' +
      L.slice(0, 8).map(function (r, i) {
        var nameBad = !r.name || r.name.length < 2, emBad = r.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(r.email);
        return '<tr><td>' + (i + 1) + '</td><td>' + (nameBad ? '<span class="db-bad">name missing</span>' : h(r.name)) + '</td><td>' +
          (emBad ? '<span class="db-bad">' + h(r.email) + ' ✗</span>' : h(r.email || '—')) + '</td><td>' + h(r.year || '—') + '</td><td class="hide-sm">' + h(r.cohort || $('dbBulkC').value || '—') + '</td></tr>';
      }).join('') + '</tbody></table>';
  }
  function runBulk() {
    var L = BULK.rows.slice(); if (!L.length) return;
    if (!confirm('Make access codes for ' + L.length + ' resident' + (L.length === 1 ? '' : 's') + '?\n\nEach one is assigned to you.')) return;
    var b = $('dbBulkGo'), cohort = $('dbBulkC').value.trim(), all = [], done = 0;
    b.disabled = true;
    $('dbBulkOut').innerHTML = '<div class="db-prog"><i id="dbBulkBar"></i></div><div class="db-lead" id="dbBulkS">Starting…</div>';
    var chunks = []; for (var i = 0; i < L.length; i += 50) chunks.push(L.slice(i, i + 50));
    var step = function (k) {
      if (k >= chunks.length) return Promise.resolve();
      $('dbBulkS').textContent = 'Adding ' + Math.min(done + chunks[k].length, L.length) + ' of ' + L.length + '…';
      return api('/api/t/residents/bulk', { method: 'POST', body: { rows: chunks[k], cohort: cohort } }).then(function (j) {
        all = all.concat(j.rows); done += chunks[k].length;
        $('dbBulkBar').style.width = Math.round(done * 100 / L.length) + '%';
        return step(k + 1);
      });
    };
    step(0).then(function () { showBulk(all) }, function (e) {
      showBulk(all);
      toast('Stopped after ' + done + ' of ' + L.length + ': ' + e.message, true);
    }).then(function () { b.disabled = false; load() });
  }
  function showBulk(rows) {
    BULK.results = rows;
    var ok = rows.filter(function (r) { return r.code }), bad = rows.filter(function (r) { return !r.code });
    $('dbBulkOut').innerHTML =
      '<div class="db-new" style="text-align:left"><b style="font:800 1.1rem system-ui;letter-spacing:0;color:var(--gold)">' + ok.length + ' access code' + (ok.length === 1 ? '' : 's') + ' made</b>' +
      (bad.length ? '<div class="db-bad" style="margin-top:4px">' + bad.length + ' not added. See the reasons below; fix those lines and add them again.</div>' : '') +
      '<div class="db-row" style="margin-bottom:0">' +
      '<button class="db-btn ghost sm" id="dbBulkCopy">Copy list</button>' +
      '<button class="db-btn ghost sm" id="dbBulkCsv">Download CSV</button>' +
      '<button class="db-btn ghost sm" id="dbBulkPrint">Print slips</button></div></div>' +
      '<table><thead><tr><th>Name</th><th class="hide-sm">Email</th><th class="hide-sm">Year</th><th>Access code</th></tr></thead><tbody>' +
      rows.map(function (r) {
        return '<tr><td>' + h(r.name || '—') + '</td><td class="hide-sm">' + h(r.email || '—') + '</td><td class="hide-sm">' + h(r.year || '—') + '</td><td>' +
          (r.code ? '<span class="code">' + h(r.code) + '</span>' : '<span class="db-bad">' + h(r.error) + '</span>') + '</td></tr>';
      }).join('') + '</tbody></table>';
    $('dbBulkCopy').onclick = function () {
      copy(ok.map(function (r) { return r.name + '\t' + r.code }).join('\n'));
    };
    $('dbBulkCsv').onclick = function () {
      var q = function (v) { v = String(v == null ? '' : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v };
      var csv = 'Name,Email,Year,Cohort,Access code\n' + ok.map(function (r) { return [r.name, r.email, r.year, r.cohort, r.code].map(q).join(',') }).join('\n');
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
      a.download = 'IM Handy access codes ' + new Date().toISOString().slice(0, 10) + '.csv';
      document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove() }, 500);
    };
    $('dbBulkPrint').onclick = function () { printSlips(ok) };
    $('dbBulkX').value = ''; previewBulk();
  }
  /* one slip per resident, cut-out size, for handing out in class */
  function printSlips(rows) {
    var url = location.origin + '/';
    var w = window.open('', '_blank');
    if (!w) { toast('Allow pop-ups to print the slips.', true); return }
    w.document.write('<!doctype html><html><head><meta charset="utf-8"><title>I.M. Handy access codes</title><style>' +
      'body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:12mm;color:#111}' +
      '.g{display:grid;grid-template-columns:1fr 1fr;gap:6mm}' +
      '.s{border:1px dashed #888;border-radius:3mm;padding:5mm 6mm;break-inside:avoid}' +
      '.k{font-size:8pt;letter-spacing:.14em;text-transform:uppercase;color:#8a6a1e}' +
      '.n{font-size:12pt;font-weight:700;margin:2mm 0}' +
      '.c{font:800 20pt ui-monospace,Menlo,Consolas,monospace;letter-spacing:.14em;margin:2mm 0}' +
      '.i{font-size:8.5pt;color:#444;line-height:1.45}' +
      '@media print{body{margin:8mm}}</style></head><body><div class="g">' +
      rows.map(function (r) {
        return '<div class="s"><div class="k">PLE REAP Medicine · I.M. Handy</div><div class="n">' + h(r.name) + '</div>' +
          '<div class="c">' + h(r.code) + '</div><div class="i">Open <b>' + h(url) + '</b> and type this access code. ' +
          'Keep it private: it is your sign-in.</div></div>';
      }).join('') + '</div><script>window.onload=function(){window.print()}<\/script></body></html>');
    w.document.close();
  }

  function filtered() {
    return D.residents.filter(function (r) {
      if (F.status === 'active' && !r.active) return false;
      if (F.status === 'inactive' && r.active) return false;
      if (F.prog && (r.progress || 'Not started') !== F.prog) return false;
      if (F.trainer && r.trainer !== F.trainer) return false;
      if (F.q && (String(r.name) + ' ' + String(r.email || '')).toLowerCase().indexOf(F.q) < 0) return false;
      return true;
    });
  }
  function drawResidents() {
    if (!D.loaded) { $('dbRes').innerHTML = '<div class="db-skel"></div><div class="db-skel"></div><div class="db-skel"></div>'; return }
    var admin = D.me.role === 'admin', L = filtered();
    if (!D.residents.length) {
      $('dbRes').innerHTML = '<div class="db-empty">No residents yet. Add a resident or make a group code above. Residents appear here the moment they sign in.</div>';
      return;
    }
    if (!L.length) { $('dbRes').innerHTML = '<div class="db-empty">No resident matches these filters.</div>'; return }
    $('dbRes').innerHTML = '<div class="db-lead" style="margin:0 0 6px">' + L.length + ' of ' + D.residents.length + ' shown</div>' +
      '<table><thead><tr><th>Resident</th><th class="hide-sm">Year</th>' + (admin ? '<th class="hide-sm">Trainer</th>' : '') +
      '<th>Chapters read</th><th>Avg test</th><th class="hide-sm">Assessments</th><th>Progress</th><th class="hide-sm">Last active</th></tr></thead><tbody>' +
      L.map(function (r) {
        var t = r.tot || {};
        return '<tr class="click' + (r.active ? '' : ' dim') + '" data-id="' + r.id + '"><td><b>' + h(r.name) + '</b>' +
          '<span class="sub">' + h(r.email || 'no email') + (r.active ? '' : ' · removed') + '</span></td>' +
          '<td class="hide-sm">' + h(r.year || '—') + '</td>' +
          (admin ? '<td class="hide-sm">' + h(r.trainer ? tname(r.trainer) : '—') + '</td>' : '') +
          '<td>' + (r.overall == null ? '<span class="sub">not synced yet</span>' : '<div class="db-bar"><i style="width:' + Math.max(0, Math.min(100, r.overall)) + '%"></i></div><span class="sub">' + Math.round(r.overall) + '% · ' + (t.chR || 0) + '/' + (t.chT || 0) + '</span>') + '</td>' +
          '<td>' + pct(t.testAvg) + '<span class="sub">' + (t.tests || 0) + ' test' + (t.tests === 1 ? '' : 's') + '</span></td>' +
          '<td class="hide-sm">' + (r.papers_done + r.osce_done) + ' done<span class="sub">' + (r.papers_pending + r.osce_pending) + ' pending</span></td>' +
          '<td>' + pill(r.progress) + '</td><td class="hide-sm">' + ago(r.last_seen) + '</td></tr>';
      }).join('') + '</tbody></table>';
    [].forEach.call($('dbRes').querySelectorAll('tr[data-id]'), function (tr) { tr.onclick = function () { openDrawer(+tr.getAttribute('data-id')) } });
  }

  function drawTrainers() {
    if (!D.trainers.length) { $('dbTrainers').innerHTML = '<div class="db-empty">No trainers yet.</div>'; return }
    $('dbTrainers').innerHTML = '<table><thead><tr><th>Trainer</th><th>Role</th><th>Residents</th><th class="hide-sm">Active codes</th><th class="hide-sm">Last seen</th><th></th></tr></thead><tbody>' +
      D.trainers.map(function (t) {
        var me = t.email === D.me.email;
        return '<tr class="' + (t.active ? '' : 'dim') + '"><td><b>' + h(t.name || t.email) + '</b><span class="sub">' + h(/@/.test(t.email) ? t.email : '') + (me ? (/@/.test(t.email) ? ' · ' : '') + 'you' : '') + '</span></td>' +
          '<td><span class="db-pill ' + (t.role === 'admin' ? 'o' : '') + '">' + (t.role === 'admin' ? 'Administrator' : 'Trainer') + '</span>' + (t.active ? '' : ' <span class="db-pill off">Deactivated</span>') +
          (!t.has_password ? ' <span class="db-pill p">No password yet</span>' : (t.must_change ? ' <span class="db-pill p">Temporary password</span>' : '')) + '</td>' +
          '<td>' + t.residents + '</td><td class="hide-sm">' + t.codes + '</td><td class="hide-sm">' + ago(t.last_seen) + '</td>' +
          '<td style="white-space:nowrap">' + (me ? '' :
            '<button class="db-btn ghost sm" data-role="' + h(t.email) + '">' + (t.role === 'admin' ? 'Make trainer' : 'Make admin') + '</button> ' +
            '<button class="db-btn ghost sm" data-reset="' + h(t.email) + '">Reset password</button> ' +
            (t.active ? '<button class="db-btn warn sm" data-tact="' + h(t.email) + '">Deactivate</button>' : '<button class="db-btn ghost sm" data-tact="' + h(t.email) + '">Reactivate</button>')) + '</td></tr>';
      }).join('') + '</tbody></table>';
    var by = {}; D.trainers.forEach(function (t) { by[t.email] = t });
    [].forEach.call($('dbTrainers').querySelectorAll('[data-role]'), function (b) {
      b.onclick = function () {
        var t = by[b.getAttribute('data-role')], role = t.role === 'admin' ? 'trainer' : 'admin';
        if (!confirm((role === 'admin' ? 'Make ' : 'Remove administrator rights from ') + (t.name || t.email) + (role === 'admin' ? ' an administrator? They will see every trainer’s residents.' : '?'))) return;
        saveTrainer({ email: t.email, role: role, active: !!t.active });
      };
    });
    [].forEach.call($('dbTrainers').querySelectorAll('[data-reset]'), function (b) {
      b.onclick = function () {
        var t = by[b.getAttribute('data-reset')];
        var pw = prompt('New temporary password for ' + (t.name || t.email) + ' (at least 8 characters).\n\nThey will be signed out everywhere and asked to choose their own password at next sign-in.', '');
        if (pw === null) return;
        if (pw.length < 8) { toast('Use at least 8 characters.', true); return }
        TGAuth.derive(pw).then(function (k) { return saveTrainer({ email: t.email, role: t.role, active: !!t.active, key: k }) });
      };
    });
    [].forEach.call($('dbTrainers').querySelectorAll('[data-tact]'), function (b) {
      b.onclick = function () {
        var t = by[b.getAttribute('data-tact')];
        if (t.active && !confirm('Deactivate ' + (t.name || t.email) + '?\n\nThey can no longer use the Guild, and their access codes stop accepting new residents. Their residents stay enrolled; you can move them to another trainer.')) return;
        saveTrainer({ email: t.email, role: t.role, active: !t.active });
      };
    });
  }
  function saveTrainer(body) {
    return api('/api/t/trainer', { method: 'POST', body: body })
      .then(function (j) { toast(j.note || 'Saved'); return load() })
      .catch(function (e) { toast(e.message, true) });
  }
  function addTrainer(e) {
    e.preventDefault();
    var email = $('dbtEmail').value.trim().toLowerCase(), name = $('dbtName').value.trim(), pw = $('dbtPw').value, b = $('dbtGo');
    if (name.length < 2) { toast('Enter the trainer’s name.', true); return }
    if (pw.length < 8) { toast('Give them a temporary password of at least 8 characters.', true); return }
    b.disabled = true;
    TGAuth.derive(pw).then(function (k) {
      return saveTrainer({ email: email, name: $('dbtName').value.trim(), role: $('dbtRole').value, active: true, key: k });
    }).then(function () { $('dbTrF').reset() }).then(function () { b.disabled = false }, function () { b.disabled = false });
  }
  function changePw(e) {
    e.preventDefault();
    var c = $('dbpC').value, n = $('dbpN').value, b = $('dbpGo');
    if (!c) { toast('Enter your current password.', true); return }
    if (n.length < 8) { toast('Use at least 8 characters for the new password.', true); return }
    if (n !== $('dbpQ').value) { toast('The two new passwords do not match.', true); return }
    b.disabled = true; b.textContent = 'Saving…';
    Promise.all([TGAuth.derive(c), TGAuth.derive(n)]).then(function (k) {
      return api('/api/t/auth/password', { method: 'POST', body: { current: k[0], next: k[1] } });
    }).then(function () { toast('Password changed'); $('dbPwF').reset() }, function (x) { toast(x.message, true) })
      .then(function () { b.disabled = false; b.textContent = 'Change password' });
  }

  var ACT = {
    'code.create': 'made access code', 'code.deactivate': 'deactivated code', 'code.reactivate': 'reactivated code',
    'resident.enroll': 'enrolled', 'resident.issue_code': 'issued a resident code to', 'resident.deactivate': 'removed resident',
    'resident.reactivate': 'restored resident', 'resident.reassign': 'moved resident', 'resident.profile_update': 'updated own profile',
    'trainer.add': 'added trainer', 'trainer.update': 'changed trainer', 'trainer.first_sign_in': 'first sign-in',
    'trainer.setup_admin': 'set up the Guild as administrator', 'trainer.sign_in': 'signed in', 'trainer.password_change': 'changed own password',
    'trainer.password_reset': 'reset the password of', 'resident.bulk_add': 'added residents in bulk'
  };
  function drawAudit(id) {
    var L = D.audit || [];
    if (!L.length) { $(id).innerHTML = '<div class="db-empty">Nothing logged yet.</div>'; return }
    var names = {}; D.residents.forEach(function (r) { names[r.id] = r.name });
    $(id).innerHTML = '<table><thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead><tbody>' +
      L.slice(0, 80).map(function (a) {
        var tgt = /^resident\./.test(a.action) && names[a.target] ? names[a.target] : a.target;
        var det = ''; try { var d = JSON.parse(a.detail || 'null'); if (d && d.to) det = ' → ' + d.to; if (d && d.accessCode) det = ' with ' + d.accessCode; if (d && d.count) det = ' (' + d.count + ')' } catch (e) {}
        return '<tr><td style="white-space:nowrap">' + ago(a.at) + '<span class="sub">' + new Date(a.at).toLocaleString() + '</span></td>' +
          '<td>' + h(String(a.actor).replace(/^resident:/, '')) + '<span class="sub">' + h(a.role || '') + '</span></td>' +
          '<td>' + h(ACT[a.action] || a.action) + ' <b>' + h(tgt || '') + '</b>' + h(det) + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  /* --------------------------------------------------- resident drawer */
  function closeDrawer() { $('dbDrawer').classList.remove('on'); D.open = null }
  function openDrawer(id) {
    D.open = id;
    var dr = $('dbDrawer'); dr.classList.add('on');
    dr.querySelector('.dr').innerHTML = '<button class="dr-x" title="Close">×</button><div class="db-skel"></div><div class="db-skel"></div><div class="db-skel"></div>';
    dr.querySelector('.dr-x').onclick = closeDrawer;
    refreshDrawer();
  }
  function refreshDrawer() {
    var id = D.open; if (!id) return;
    api('/api/t/resident/' + id).then(function (j) { if (D.open === id) drawDrawer(j) })
      .catch(function (e) {
        $('dbDrawer').querySelector('.dr').innerHTML = '<button class="dr-x">×</button><div class="db-empty">' + h(e.message) + '</div>';
        $('dbDrawer').querySelector('.dr-x').onclick = closeDrawer;
      });
  }
  function drawDrawer(j) {
    var p = j.profile, s = j.summary || {}, t = s.tot || {}, admin = D.me.role === 'admin';
    var subj = (s.subj || []).filter(function (x) { return x.status !== 'Not started' });
    var notStarted = (s.subj || []).filter(function (x) { return x.status === 'Not started' }).length;
    var papersDone = j.papers.filter(function (x) { return x.status === 'submitted' }), papersOpen = j.papers.filter(function (x) { return x.status !== 'submitted' });
    var osceDone = j.osce.filter(function (x) { return x.phase === 'closed' }), osceOpen = j.osce.filter(function (x) { return x.phase !== 'closed' });
    var EV = { test: 'MCQ test', boss_won: 'Beat a Topic Boss', paper: 'Paper submitted', osce: 'OSCE station closed' };
    var html = '<button class="dr-x" title="Close">×</button>' +
      '<h2>' + h(p.name) + '</h2>' +
      '<div style="font-size:.86rem;color:var(--ink-soft)">' + h(p.email || 'no email') + ' · ' + pill(s.status) + (p.active ? '' : ' <span class="db-pill off">Removed</span>') + '</div>' +
      '<div class="kv">' +
      '<div><span>Year level</span>' + h(p.year || '—') + '</div>' +
      '<div><span>Institution</span>' + h(p.institution || '—') + '</div>' +
      '<div><span>Mobile</span>' + h(p.mobile || '—') + '</div>' +
      '<div><span>Cohort</span>' + h(p.cohort || '—') + '</div>' +
      '<div><span>Trainer</span>' + h(p.trainer_name || p.trainer || '—') + '</div>' +
      '<div><span>Enrolled</span>' + ymd(p.enrolled_at || p.created_at) + (p.access_code ? ' with group code <span class="code">' + h(p.access_code) + '</span>' : ' (added by trainer)') + '</div>' +
      '<div><span>Access code</span><span class="code" style="font-size:1rem;letter-spacing:.12em;display:inline;text-transform:none;color:var(--gold)">' + h(p.code) + '</span></div>' +
      '<div><span>Last active</span>' + ago(p.last_seen) + '</div>' +
      '<div><span>Progress last synced</span>' + (s.updatedAt ? ago(s.updatedAt) : 'not yet') + '</div>' +
      '</div>' +

      '<h4>Summary</h4><div class="db-cards">' +
      '<div><b>' + (t.readPct != null ? t.readPct + '%' : '—') + '</b><span>chapters read (' + (t.chR || 0) + '/' + (t.chT || 0) + ')</span></div>' +
      '<div><b>' + pct(t.testAvg) + '</b><span>avg MCQ test · ' + (t.tests || 0) + ' taken</span></div>' +
      '<div><b>' + pct(t.testBest) + '</b><span>best MCQ test</span></div>' +
      '<div><b>' + (t.bossW || 0) + '/' + (t.bossT || 0) + '</b><span>Topic Bosses won / tried</span></div>' +
      '<div><b>' + (t.planD || 0) + '/' + (t.planT || 0) + '</b><span>study-plan tasks done</span></div>' +
      '<div><b>' + (t.mins != null ? Math.round(t.mins / 60 * 10) / 10 + ' h' : '—') + '</b><span>reading time</span></div>' +
      '</div>' +

      '<h4>Progress by subject</h4>' +
      (subj.length
        ? '<table><thead><tr><th>Subject</th><th>Read</th><th>Best test</th><th class="hide-sm">Bosses</th><th class="hide-sm">Plan</th><th>Status</th></tr></thead><tbody>' +
          subj.map(function (x) {
            return '<tr><td>' + h(x.e || '') + ' ' + h(x.n) + '</td><td>' + x.chR + '/' + x.chT + '</td><td>' + pct(x.testBest) +
              (x.tests ? '<span class="sub" style="display:block;font-size:.7rem;color:var(--ink-soft)">' + x.tests + ' test' + (x.tests === 1 ? '' : 's') + '</span>' : '') +
              '</td><td class="hide-sm">' + x.bossW + '/' + x.bossT + '</td><td class="hide-sm">' + x.planD + '/' + x.planT + '</td><td>' + pill(x.status) + '</td></tr>' }).join('') +
          '</tbody></table>' + (notStarted ? '<div style="font-size:.76rem;color:var(--ink-soft);margin-top:6px">' + notStarted + ' subject' + (notStarted === 1 ? '' : 's') + ' not started yet.</div>' : '')
        : '<div class="db-empty">' + (s.updatedAt ? 'No subject started yet.' : 'This resident’s app has not sent progress yet. It does once they open I.M. Handy after enrolling.') + '</div>') +

      '<h4>Activities from trainers · ' + (papersDone.length + osceDone.length) + ' completed, ' + (papersOpen.length + osceOpen.length) + ' pending</h4>' +
      (j.papers.length || j.osce.length
        ? '<table><thead><tr><th>Activity</th><th>Status</th><th>Score</th></tr></thead><tbody>' +
          j.papers.map(function (x) {
            return '<tr><td>📝 ' + h(x.title) + '</td><td>' + (x.status === 'submitted' ? 'Completed ' + ymd(x.submitted_at) : (x.status === 'started' ? 'Started, not submitted' : 'Pending')) +
              '</td><td>' + (x.status === 'submitted' ? x.score + '/' + x.max + ' (' + Math.round(x.score * 100 / (x.max || 1)) + '%)' : '—') + '</td></tr>' }).join('') +
          j.osce.map(function (x) {
            return '<tr><td>🩺 OSCE station ' + h(x.station_no || '') + '</td><td>' + (x.phase === 'closed' ? 'Completed ' + ymd(x.closed_at) : 'In progress (' + h(x.phase) + ')') +
              '</td><td>' + (x.score != null ? x.score + '/' + x.max : '—') + '</td></tr>' }).join('') +
          '</tbody></table>'
        : '<div class="db-empty">No papers or OSCE stations set yet.</div>') +

      '<h4>Recent MCQ tests</h4>' +
      ((s.recent || []).length
        ? '<table><tbody>' + s.recent.slice(0, 10).map(function (x) {
            return '<tr><td>' + h(x.s) + '</td><td>' + x.c + '/' + x.n + ' (' + Math.round(x.c * 100 / (x.n || 1)) + '%)</td><td class="hide-sm">' + ymd(x.d) + '</td></tr>' }).join('') + '</tbody></table>'
        : '<div class="db-empty">No tests yet.</div>') +

      '<h4>Activity feed</h4>' +
      (j.events.length
        ? '<table><tbody>' + j.events.slice(0, 20).map(function (e) {
            var d = {}; try { d = JSON.parse(e.detail || '{}') || {} } catch (x) {}
            return '<tr><td>' + h(EV[e.kind] || (e.plate + ' · ' + e.kind)) + (d.subject ? ' · ' + h(d.subject) : '') + '</td><td>' +
              (e.score != null ? e.score + (e.max ? '/' + e.max : '') : '') + '</td><td class="hide-sm">' + ago(e.at) + '</td></tr>' }).join('') + '</tbody></table>'
        : '<div class="db-empty">Nothing yet.</div>') +

      '<h4>Manage</h4><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
      (p.active ? '<button class="db-btn warn" id="drOff">Remove enrollment</button>' : '<button class="db-btn ghost" id="drOn">Restore enrollment</button>') +
      (admin ? '<select id="drTr">' + D.trainers.filter(function (x) { return x.active }).map(function (x) {
          return '<option value="' + h(x.email) + '"' + (x.email === p.trainer ? ' selected' : '') + '>' + h(x.name || x.email) + '</option>' }).join('') + '</select>' +
          '<button class="db-btn ghost" id="drMove">Move to this trainer</button>' : '') +
      '</div><div style="font-size:.74rem;color:var(--ink-soft);margin-top:8px">Synced storage keys: ' + (j.sync ? j.sync.keys : 0) + (j.sync && j.sync.at ? ' · last ' + ago(j.sync.at) : '') + '</div>';
    var box = $('dbDrawer').querySelector('.dr');
    box.innerHTML = html;
    box.querySelector('.dr-x').onclick = closeDrawer;
    var off = $('drOff'), on = $('drOn'), mv = $('drMove');
    if (off) off.onclick = function () {
      if (!confirm('Remove ' + p.name + '’s enrollment?\n\nTheir resident code stops working on every device. Their record and scores are kept, and you can restore them later.')) return;
      setActive(p.id, 0);
    };
    if (on) on.onclick = function () { setActive(p.id, 1) };
    if (mv) mv.onclick = function () {
      var to = $('drTr').value;
      if (to === p.trainer) { toast('Already with that trainer.'); return }
      if (!confirm('Move ' + p.name + ' to ' + to + '?\n\nThey will appear in that trainer’s dashboard instead.')) return;
      api('/api/t/resident/reassign', { method: 'POST', body: { id: p.id, trainer: to } })
        .then(function () { toast('Resident moved'); return load().then(refreshDrawer) })
        .catch(function (e) { toast(e.message, true) });
    };
  }
  function setActive(id, active) {
    api('/api/t/resident/active', { method: 'POST', body: { id: id, active: active } })
      .then(function () { toast(active ? 'Enrollment restored' : 'Enrollment removed'); return load().then(refreshDrawer) })
      .catch(function (e) { toast(e.message, true) });
  }

  /* ------------------------------------------------------------ boot */
  function boot() {
    if (!mount()) return;
    var nav = $('plateNav');
    nav.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-plate]'); if (!b) return;
      if (b.dataset.plate === 'dash') load();
    });
    /* online, the dashboard is where a trainer starts */
    var btn = nav.querySelector('button[data-plate="dash"]');
    setTimeout(function () { if (btn) btn.click() }, 0);
    drawResidents();
    load();
    schedule();
    /* the first load may run before sign-in finishes; load again once in */
    document.addEventListener('tg-unlocked', function () { load() });
    document.addEventListener('visibilitychange', function () { if (visible()) load() });
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', boot); else boot();
})();
