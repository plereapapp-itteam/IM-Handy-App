/* Trainer's Guild — the side that talks to D1.
 *
 * Adds a Live Exam plate: the roster, a station running against a named
 * resident, and what that resident is recording as they record it. Also
 * repoints the Activity Monitor at real events instead of placeholders.
 *
 * Trainer identity: the password typed into the Guild's lock screen is
 * also sent once to /api/t/login. If it matches the Worker's
 * TRAINER_PASSWORD secret, the Worker returns a signed 12-hour token, kept
 * for this tab only and sent as a Bearer header from then on. If the two
 * passwords differ, the Live Exam plate asks for the trainer password on
 * its own. (Cloudflare Access, if ever added, still works alongside.)
 */
(function () {
  'use strict';
  if (location.protocol === 'file:') return;   /* offline copy stays offline */

  var S = { residents: [], sid: null, station: null, poll: 0, live: null };
  var TK = 'tg.srv.v1', typed = '';
  function token() { try { return sessionStorage.getItem(TK) || '' } catch (e) { return '' } }
  function signIn(pw) {
    return fetch('/api/t/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: pw }) })
      .then(function (r) { return r.json().catch(function () { return {} }).then(function (j) {
        if (!r.ok || !j.token) throw new Error(j.error || ('HTTP ' + r.status));
        try { sessionStorage.setItem(TK, j.token) } catch (e) {}
        return j;
      }) });
  }

  function api(path, opt) {
    opt = opt || {};
    opt.credentials = 'same-origin';
    opt.headers = Object.assign({ 'content-type': 'application/json' }, opt.headers || {});
    /* only ever set in local development; in production Access supplies it */
    var dev = localStorage.getItem('tg.dev.trainer');
    if (dev) opt.headers['x-dev-trainer'] = dev;
    if (token()) opt.headers['authorization'] = 'Bearer ' + token();
    if (opt.body && typeof opt.body !== 'string') opt.body = JSON.stringify(opt.body);
    return fetch(path, opt).then(function (r) {
      return r.json().catch(function () { return {} }).then(function (j) {
        if (r.status === 401) { try { sessionStorage.removeItem(TK) } catch (e) {} }
        if (!r.ok) throw Object.assign(new Error(j.error || ('HTTP ' + r.status)), { status: r.status });
        return j;
      });
    });
  }
  function h(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }
  function ago(ms) {
    if (!ms) return 'never';
    var s = Math.round((Date.now() - ms) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  }
  function mmss(ms) { var s = Math.max(0, Math.round(ms / 1000)); return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2) }

  /* ---- the same stage derivation the examinee side uses, so the gates a
     trainer sees match the order material is meant to reach the resident ---- */
  var STOP = { the: 1, and: 1, of: 1, on: 1, in: 1, a: 1, to: 1, for: 1, with: 1, this: 1, what: 1, which: 1, say: 1, your: 1, you: 1, are: 1, that: 1, it: 1, own: 1, words: 1, matter: 1, first: 1, why: 1, how: 1, give: 1, report: 1, read: 1 };
  var KIN = { ecg: 'imaging', electrocardiogram: 'imaging', radiograph: 'imaging', xray: 'imaging', film: 'imaging', echocardiogram: 'imaging', echo: 'imaging', ultrasound: 'imaging', ct: 'imaging', scan: 'imaging', mri: 'imaging', imaging: 'imaging', image: 'imaging', laboratory: 'labs', lab: 'labs', panel: 'labs', blood: 'labs', gas: 'labs', result: 'labs', observation: 'obs', vital: 'obs', sign: 'obs' };
  function words(t) { return String(t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(function (w) { return w.length > 2 && !STOP[w] }).map(function (w) { return w.replace(/s$/, '') }) }
  function kindOf(t) { var w = words(t); for (var i = 0; i < w.length; i++) if (KIN[w[i]]) return KIN[w[i]]; return '' }
  function matchTask(label, tk) {
    var lw = words(label), lk = kindOf(label), best = -1, sc = 0;
    tk.forEach(function (t, i) { var tw = words(t), s = 0; lw.forEach(function (w) { if (tw.indexOf(w) >= 0) s += 2 }); if (lk && kindOf(t) === lk) s += 3; if (s > sc) { sc = s; best = i } });
    return sc > 0 ? best : -1;
  }
  function heldOf(st) {
    if (st.held && st.held.length) return st.held;
    var m = /HOLD THIS BACK[^\n]*:\n([\s\S]*?)(?:\n\n|$)/i.exec(String(st.examinerInstructions || ''));
    if (!m) return [];
    var b = m[1].trim(), i = b.indexOf(': ');
    return [i > 0 ? { label: b.slice(0, i).trim(), note: b.slice(i + 2).trim() } : { label: 'Further study', note: b }];
  }
  function stagesOf(st) {
    var L = [], hd = st.handed || [], pr = st.prompts || [], hl = heldOf(st), tk = st.candidateTasks || [], n = tk.length, dx = -1;
    for (var i = 0; i < n; i++) if (/diagnos/i.test(tk[i])) { dx = i; break }
    hd.forEach(function (x, i) { var m = matchTask(x.label, tk); L.push({ id: 'hand:' + i, kind: 'hand', label: x.label, body: x.note, gate: m >= 0 ? m - 1 : (i > 0 && n ? Math.min(i - 1, n - 1) : -1) }) });
    pr.forEach(function (x, i) { L.push({ id: 'prompt:' + i, kind: 'prompt', label: 'The examiner asks', body: x.wording, whenTxt: x.when, gate: dx > 0 ? dx - 1 : (n > 1 ? n - 2 : -1) }) });
    hl.forEach(function (x, i) { L.push({ id: 'held:' + i, kind: 'held', label: x.label, body: x.note, gate: dx >= 0 ? dx : (n > 1 ? n - 2 : -1) }) });
    return L;
  }
  function packetOf(st, no) {
    return { id: st.id, no: no || '1', system: st.system || '', level: st.level || '',
      setting: (st.sp && st.sp.setting) || st.roomSetup || '',
      instructions: st.candidateInstructions || '', tasks: (st.candidateTasks || []).slice(),
      duration: +st.duration || 10, readingTime: +st.readingTime || 90,
      needsSP: !!st.needsSP, total: (st.handed || []).length + (st.prompts || []).length + heldOf(st).length };
  }

  /* --------------------------------------------------------- the plate */
  function mount() {
    var nav = document.getElementById('plateNav');
    if (!nav || document.getElementById('pl-live')) return;
    var b = document.createElement('button');
    b.setAttribute('data-plate', 'live');
    b.innerHTML = '<span class="pe">📡</span>Residents & Live Exam';
    nav.appendChild(b);

    var pane = document.createElement('div');
    pane.className = 'ppane'; pane.id = 'pl-live';
    pane.innerHTML =
      '<section class="card" id="tgSignCard" hidden><h2>Trainer sign-in</h2>' +
      '<p class="lead">Enter the trainer password to issue resident codes and run stations.</p>' +
      '<form id="tgSign" class="tg-row"><input id="tgPw" type="password" placeholder="Trainer password" autocomplete="current-password" required>' +
      '<button type="submit">Sign in</button></form><div id="tgSignMsg" class="lead"></div></section>' +
      '<section class="card"><h2>Residents</h2>' +
      '<p class="lead">Each resident gets one code. They type it into I.M. Handy once and their work from then on arrives here against their name.</p>' +
      '<form id="tgAdd" class="tg-grid">' +
      '<label>Full name<input id="tgName" placeholder="Juan dela Cruz" required></label>' +
      '<label>Email address<input id="tgEmail" type="email" placeholder="name@example.com"></label>' +
      '<label>Student number<input id="tgNo" readonly tabindex="-1" value="\u2014" ' +
        'title="Issued automatically when the account is created. It cannot be typed or changed."></label>' +
      '<label>Academic year<input id="tgCoh" placeholder="2026-27"></label>' +
      '<label>Account expires<input id="tgExp" type="date"></label>' +
      '<div class="tg-sub"><button type="submit">Issue access code</button></div>' +
      '<div class="tg-sub"><button type="button" id="tgTrial" class="ghost" ' +
        'title="A full-access account that lasts 24 hours from the first time the code is used.">' +
        'Issue 24-hour trial</button></div></form>' +
      '<div id="tgNew"></div><div id="tgRoster" class="tg-wrap">Loading…</div></section>' +
      '<section class="card"><h2>Run a station</h2>' +
      '<div class="tg-row"><select id="tgWho"></select><select id="tgStn"></select>' +
      '<button id="tgAssign">Assign</button></div>' +
      '<div id="tgRun"></div></section>';
    (document.querySelector('.ppane') || document.body).parentNode.appendChild(pane);

    var css = document.createElement('style');
    css.textContent =
      '#pl-live .tg-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:10px 0}' +
      '#pl-live .tg-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px 12px;margin:12px 0;align-items:end}' +
      '#pl-live .tg-grid label{display:flex;flex-direction:column;gap:5px;font-size:.78rem;letter-spacing:.04em;text-transform:uppercase;opacity:.75;font-weight:700}' +
      '#pl-live .tg-grid input{width:100%;text-transform:none;letter-spacing:0;font-size:1rem;opacity:1}' +
      '#pl-live .tg-grid #tgNo{font-weight:800;color:var(--gold);letter-spacing:.09em;cursor:default}' +
      '#pl-live .tg-sub{display:flex;align-items:flex-end}' +
      '#pl-live .tg-sub button{width:100%}' +
      '#pl-live td.sno{font-variant-numeric:tabular-nums;font-weight:700;letter-spacing:.06em;white-space:nowrap}' +
      '#pl-live button.ghost{background:transparent;color:var(--gold);border:1px solid var(--gold)}' +
      '#pl-live .pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:.74rem;font-weight:800;letter-spacing:.04em;white-space:nowrap}' +
      '#pl-live .pill.live{background:rgba(212,175,55,.16);color:var(--gold)}' +
      '#pl-live .pill.soon{background:rgba(224,124,42,.18);color:#E8913F}' +
      '#pl-live .pill.dead{background:rgba(190,60,60,.18);color:#E06A6A}' +
      '#pl-live .pill.full{opacity:.45}' +
      '#pl-live td.act button{padding:4px 9px;font-size:.76rem;margin-right:5px}' +
      '#pl-live td.act{white-space:nowrap}' +
      '#pl-live tr.arch{opacity:.5}' +
      '#pl-live .ed{background:var(--panel2);border:1px solid var(--line);border-radius:12px;padding:14px;margin:10px 0}' +
      '#pl-live .ed h4{margin:0 0 10px;font-size:.95rem}' +
      '#pl-live .sum{background:var(--panel2);border:1px solid var(--line);border-radius:12px;padding:16px;margin:10px 0}' +
      '#pl-live .sum h4{margin:0 0 4px;font-size:1.05rem}' +
      '#pl-live .sum .meta{color:var(--ink-soft);font-size:.82rem;margin-bottom:12px}' +
      '#pl-live .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:12px 0}' +
      '#pl-live .tile{background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:10px 12px}' +
      '#pl-live .tile i{display:block;font-style:normal;font-size:.7rem;text-transform:uppercase;letter-spacing:.06em;color:var(--ink-soft)}' +
      '#pl-live .tile b{font-size:1.35rem;font-variant-numeric:tabular-nums}' +
      '#pl-live .none{color:var(--ink-soft);font-size:.86rem;font-style:italic}' +
      '#pl-live input,#pl-live select{padding:8px 11px;border-radius:9px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font:inherit}' +
      '#pl-live button{padding:8px 14px;border-radius:9px;border:0;cursor:pointer;font-weight:700;background:var(--gold);color:#0B0E14}' +
      '#pl-live button.ghost{background:transparent;border:1px solid var(--line);color:var(--ink);font-weight:600}' +
      '#pl-live table{width:100%;border-collapse:collapse;font-size:.88rem}' +
      '#pl-live th,#pl-live td{text-align:left;padding:7px 9px;border-bottom:1px solid var(--line)}' +
      '#pl-live th{font-size:.72rem;text-transform:uppercase;letter-spacing:.07em;color:var(--ink-soft)}' +
      '#pl-live .code{font-family:ui-monospace,Menlo,monospace;font-weight:800;letter-spacing:.1em;color:var(--gold)}' +
      '#pl-live .big-code{margin:10px 0;padding:14px;border:1px dashed var(--gold-dim);border-radius:12px;text-align:center}' +
      '#pl-live .big-code b{display:block;font-size:1.7rem;font-family:ui-monospace,Menlo,monospace;letter-spacing:.18em;color:var(--gold)}' +
      '#pl-live .stg{display:flex;flex-direction:column;gap:6px;margin-top:10px}' +
      '#pl-live .stg div{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:.87rem}' +
      '#pl-live .stg b{flex:1;min-width:0;font-weight:600}' +
      '#pl-live .gate{flex:none;font-size:.7rem;padding:2px 8px;border-radius:99px;border:1px solid var(--line);color:var(--ink-soft)}' +
      '#pl-live .gate.open{border-color:var(--accent);color:#4FBF9F}' +
      '#pl-live .said{margin:6px 0;padding:9px 11px;border-radius:10px;background:var(--panel2);white-space:pre-wrap;font-size:.88rem}' +
      '#pl-live .clock{font-variant-numeric:tabular-nums;font-weight:800;font-size:1.3rem}';
    document.head.appendChild(css);

    function enrol(trialHours, go) {
      var form = document.getElementById('tgAdd');
      if (!form.reportValidity()) return;
      if (go.disabled) return;                      /* a second click must not enrol twice */
      var label = go.textContent;
      go.disabled = true; go.textContent = 'Issuing\u2026';
      var exp = document.getElementById('tgExp').value;
      api('/api/t/resident', { method: 'POST', body: {
        name: document.getElementById('tgName').value.trim(),
        email: document.getElementById('tgEmail').value.trim() || null,
        cohort: document.getElementById('tgCoh').value.trim() || null,
        trial_hours: trialHours,
        expires_at: exp ? Date.parse(exp + 'T23:59:59+08:00') : null } })
        .then(function (j) {
          var r = j.resident;
          document.getElementById('tgNew').innerHTML =
            '<div class="big-code">Give this to ' + h(r.name) +
            ' \u00b7 student no. ' + h(r.student_no_text) + '<b>' + h(r.code) + '</b>' +
            '<small>' + (trialHours
              ? 'A ' + trialHours + '-hour trial with full access. The clock starts the first time they enter the code, not now, so it is not wasted if they open it tomorrow.'
              : 'They enter it once in I.M. Handy. The student number is theirs permanently and is not a sign-in.') +
            '</small><button type="button" id="tgCopy">Copy access code</button></div>';
          document.getElementById('tgCopy').addEventListener('click', function () {
            var b = this;
            navigator.clipboard.writeText(r.code).then(function () { b.textContent = 'Copied'; },
              function () { b.textContent = 'Copy failed \u2014 ' + r.code; });
          });
          form.reset();
          showNextNo(j.next_student_no);
          roster();
        }).catch(function (e) { alert(e.message) })
        .then(function () { go.disabled = false; go.textContent = label; });
    }

    document.getElementById('tgAdd').addEventListener('submit', function (e) {
      e.preventDefault();
      enrol(null, document.getElementById('tgAdd').querySelector('button[type=submit]'));
    });
    document.getElementById('tgTrial').addEventListener('click', function () {
      enrol(24, this);
    });
    document.getElementById('tgAssign').addEventListener('click', assign);
    document.getElementById('tgSign').addEventListener('submit', function (e) {
      e.preventDefault();
      var m = document.getElementById('tgSignMsg');
      m.textContent = 'Signing in\u2026';
      signIn(document.getElementById('tgPw').value).then(function () {
        document.getElementById('tgSign').reset(); m.textContent = '';
        document.getElementById('tgSignCard').hidden = true; roster(); stationList();
      }).catch(function (err) { m.textContent = err.message });
    });
    roster(); stationList();
  }
  /* The next number, shown greyed in the form. Peeked from the server so
     two trainers with the form open both see the truth, and never taken
     here: the number is allocated by the insert, not by this field. */
  /* Reads the server's numbers; never recomputes an expiry from the
     browser clock, which can be wrong or deliberately set back. */
  function trialPill(r) {
    if (!r.is_trial) return '<span class="pill full">Full</span>';
    if (r.expired) return '<span class="pill dead">Trial ended</span>';
    if (!r.started) return '<span class="pill live">Trial \u00b7 unused</span>';
    var h = r.ms_left / 3600000;
    var txt = h >= 1 ? Math.floor(h) + 'h left' : Math.max(1, Math.round(r.ms_left / 60000)) + 'm left';
    return '<span class="pill ' + (h < 3 ? 'soon' : 'live') + '">Trial \u00b7 ' + txt + '</span>';
  }

  function showNextNo(n) {
    var el = document.getElementById('tgNo');
    if (!el) return;
    if (n == null) { el.value = '\u2014'; return }
    el.value = String(n).length < 4 ? ('000' + n).slice(-4) : String(n);
  }

  function needSignIn(show) { var c = document.getElementById('tgSignCard'); if (c) c.hidden = !show }

  function roster() {
    api('/api/t/residents').then(function (j) {
      S.residents = j.residents || [];
      showNextNo(j.next_student_no);
      var el = document.getElementById('tgRoster');
      if (!S.residents.length) { el.innerHTML = '<p class="lead">No residents yet. Issue the first code above.</p>'; return }
      el.innerHTML = '<table><thead><tr><th>Student no.</th><th>Name</th><th>Code</th><th>Access</th>' +
        '<th>Last active</th><th>OSCE</th><th>Papers</th><th></th></tr></thead><tbody>' +
        S.residents.map(function (r) {
          return '<tr' + (r.archived_at ? ' class="arch"' : '') + '><td class="sno">' + h(r.student_no_text || '\u2014') + '</td><td>' + h(r.name) +
            '</td><td class="code">' + h(r.code) +
            '</td><td>' + trialPill(r) +
            '</td><td>' + ago(r.last_seen) + '</td><td>' + r.n_osce + '</td><td>' + r.n_papers +
            '</td><td class="act">' + (r.is_trial
              ? '<button type="button" data-conv="' + r.id + '">Make full</button>' +
                '<button type="button" class="ghost" data-ext="' + r.id + '">+24h</button>'
              : '') +
            '<button type="button" class="ghost" data-sum="' + r.id + '">Summary</button>' +
            '<button type="button" class="ghost" data-edit="' + r.id + '">Edit</button>' +
            (r.archived_at
              ? '<button type="button" class="ghost" data-rest="' + r.id + '">Restore</button>'
              : '<button type="button" class="ghost" data-del="' + r.id + '">Delete</button>') +
            '</td></tr>';
        }).join('') + '</tbody></table>';
      el.querySelectorAll('[data-conv]').forEach(function (b) {
        b.addEventListener('click', function () {
          var r = S.residents.filter(function (x) { return x.id == b.dataset.conv })[0];
          if (!confirm('Make ' + (r ? r.name : 'this account') + ' a full account?\n\n' +
                       'The access code, the student number and all their work stay as they are. ' +
                       'Only the expiry is removed.')) return;
          b.disabled = true;
          api('/api/t/resident/convert', { method: 'POST', body: { id: b.dataset.conv } })
            .then(roster).catch(function (e) { b.disabled = false; alert(e.message) });
        });
      });
      el.querySelectorAll('[data-sum]').forEach(function (b) {
        b.addEventListener('click', function () { summary(b.dataset.sum) });
      });
      el.querySelectorAll('[data-edit]').forEach(function (b) {
        b.addEventListener('click', function () { editForm(b.dataset.edit) });
      });
      el.querySelectorAll('[data-rest]').forEach(function (b) {
        b.addEventListener('click', function () {
          b.disabled = true;
          api('/api/t/resident/restore', { method: 'POST', body: { id: b.dataset.rest } })
            .then(roster).catch(function (e) { b.disabled = false; alert(e.message) });
        });
      });
      el.querySelectorAll('[data-del]').forEach(function (b) {
        b.addEventListener('click', function () { del(b.dataset.del) });
      });
      el.querySelectorAll('[data-ext]').forEach(function (b) {
        b.addEventListener('click', function () {
          b.disabled = true;
          api('/api/t/resident/extend', { method: 'POST', body: { id: b.dataset.ext, hours: 24 } })
            .then(roster).catch(function (e) { b.disabled = false; alert(e.message) });
        });
      });
      var sel = document.getElementById('tgWho');
      sel.innerHTML = S.residents.filter(function (r) { return r.active })
        .map(function (r) { return '<option value="' + r.id + '">' + h(r.name) + (r.student_no_text ? ' \u00b7 ' + h(r.student_no_text) : '') + '</option>' }).join('');
      needSignIn(false);
    }).catch(function (e) {
      if (e.status === 401) {
        needSignIn(true);
        document.getElementById('tgRoster').innerHTML = '<p class="lead">Sign in above to see and enrol residents.</p>';
        return;
      }
      document.getElementById('tgRoster').innerHTML = '<p class="lead">Could not reach the server: ' + h(e.message) + '</p>';
    });
  }

  function who(id) {
    return S.residents.filter(function (r) { return String(r.id) === String(id) })[0] || {};
  }
  function box() {
    var b = document.getElementById('tgPanel');
    if (!b) { b = document.createElement('div'); b.id = 'tgPanel';
      var host = document.getElementById('tgRoster');
      host.parentNode.insertBefore(b, host); }
    b.scrollIntoView({ block: 'nearest' });
    return b;
  }
  function dateVal(ms) {
    if (!ms) return '';
    var d = new Date(Number(ms) + 8 * 3600000);        /* shown in PST */
    return d.toISOString().slice(0, 10);
  }
  function when(ms) { return ms ? new Date(Number(ms)).toLocaleString() : '—' }

  /* Edit. The access code and the student number are shown but cannot be
     typed into: they are not the trainer's to change. */
  function editForm(id) {
    var r = who(id), b = box();
    b.innerHTML =
      '<div class="ed"><h4>Edit ' + h(r.name) + ' · ' + h(r.student_no_text || '') + '</h4>' +
      '<form id="tgEd" class="tg-grid">' +
      '<label>Full name<input name="name" value="' + h(r.name || '') + '" required></label>' +
      '<label>Email address<input name="email" type="email" value="' + h(r.email || '') + '"></label>' +
      '<label>Academic year<input name="cohort" value="' + h(r.cohort || '') + '"></label>' +
      '<label>Institution<input name="institution" value="' + h(r.institution || '') + '"></label>' +
      '<label>Account expires<input name="expires" type="date" value="' + dateVal(r.expires_at) + '"></label>' +
      '<label>Remarks<input name="remarks" value="' + h(r.remarks || '') + '"></label>' +
      '<div class="tg-sub"><button type="submit">Save</button></div>' +
      '<div class="tg-sub"><button type="button" class="ghost" id="tgEdX">Cancel</button></div>' +
      '</form>' +
      '<p class="lead" style="margin:8px 0 0">Access code <span class="code">' + h(r.code) +
      '</span> and student number ' + h(r.student_no_text || '') + ' cannot be changed.</p></div>';
    document.getElementById('tgEdX').addEventListener('click', function () { b.innerHTML = '' });
    document.getElementById('tgEd').addEventListener('submit', function (e) {
      e.preventDefault();
      var f = e.target, go = f.querySelector('button[type=submit]');
      if (go.disabled) return;
      go.disabled = true; go.textContent = 'Saving…';
      var exp = f.expires.value;
      api('/api/t/resident/update', { method: 'POST', body: {
        id: id,
        name: f.name.value.trim(),
        email: f.email.value.trim(),
        cohort: f.cohort.value.trim(),
        institution: f.institution.value.trim(),
        remarks: f.remarks.value.trim(),
        expires_at: exp ? Date.parse(exp + 'T23:59:59+08:00') : null } })
        .then(function () { b.innerHTML = ''; roster() })
        .catch(function (err) { go.disabled = false; go.textContent = 'Save'; alert(err.message) });
    });
  }

  /* Delete. Archiving is offered first and is what most people mean; the
     student number is never handed to anyone else either way. */
  function del(id) {
    var r = who(id);
    if (!confirm('Archive ' + r.name + '?\n\nThey come off the roster and their code stops working, ' +
                 'but their work is kept and you can restore them.\n\n' +
                 'Student number ' + (r.student_no_text || '') + ' stays theirs and is never reissued.')) return;
    api('/api/t/resident/delete', { method: 'POST', body: { id: id } })
      .then(roster).catch(function (e) { alert(e.message) });
  }

  /* One student's record, counted from what is actually stored. */
  function summary(id) {
    var b = box();
    b.innerHTML = '<div class="sum">Loading…</div>';
    api('/api/t/resident/summary?id=' + encodeURIComponent(id)).then(function (j) {
      var r = j.resident, ev = j.events, os = j.osce, pa = j.papers;
      var tile = function (label, val, note) {
        return '<div class="tile"><i>' + label + '</i><b>' + val + '</b>' +
          (note ? '<i>' + note + '</i>' : '') + '</div>';
      };
      var nothing = !ev.n && !os.assigned && !pa.assigned && !j.progress_keys;
      b.innerHTML = '<div class="sum">' +
        '<h4>' + h(r.name) + ' · ' + h(r.student_no_text || '') + '</h4>' +
        '<div class="meta">' +
          (r.email ? h(r.email) + ' · ' : '') +
          (r.cohort ? h(r.cohort) + ' · ' : '') +
          (r.institution ? h(r.institution) + ' · ' : '') +
          'code <span class="code">' + h(r.code) + '</span> · ' +
          (r.archived_at ? 'archived' : r.is_trial ? (r.expired ? 'trial ended' : 'on trial') : 'full account') +
          ' · enrolled ' + when(r.created_at) +
        '</div>' +
        '<div class="tiles">' +
          tile('Last active', r.last_seen ? ago(r.last_seen) : 'never') +
          tile('Activity events', ev.n) +
          tile('OSCE sittings', os.closed + ' / ' + os.assigned, os.pct == null ? 'no marks yet' : os.pct + '% overall') +
          tile('Papers', pa.submitted + ' / ' + pa.assigned, pa.pct == null ? 'no marks yet' : pa.pct + '% overall') +
          tile('Saved progress', j.progress_keys, j.progress_last ? 'last ' + ago(j.progress_last) : 'nothing saved') +
        '</div>' +
        (nothing
          ? '<p class="none">Nothing recorded for this student yet. Figures appear here as they work — none of it is estimated.</p>'
          : (j.by_plate.length
              ? '<h3 class="hd3" style="font-size:.78rem;text-transform:uppercase;letter-spacing:.08em;color:var(--ink-soft);margin:14px 0 6px">Where the time went</h3>' +
                '<table><tbody>' + j.by_plate.map(function (p) {
                  return '<tr><td>' + h(p.plate) + '</td><td style="text-align:right">' + p.n +
                    '</td><td style="text-align:right;color:var(--ink-soft)">' + ago(p.last) + '</td></tr>';
                }).join('') + '</tbody></table>' : '') +
            (j.recent.length
              ? '<h3 class="hd3" style="font-size:.78rem;text-transform:uppercase;letter-spacing:.08em;color:var(--ink-soft);margin:14px 0 6px">Recent activity</h3>' +
                '<table><tbody>' + j.recent.slice(0, 10).map(function (e) {
                  return '<tr><td>' + h(e.plate) + '</td><td>' + h(e.kind) + '</td><td style="text-align:right">' +
                    (e.score == null ? '' : e.score + (e.max ? ' / ' + e.max : '')) +
                    '</td><td style="text-align:right;color:var(--ink-soft)">' + ago(e.at) + '</td></tr>';
                }).join('') + '</tbody></table>' : '')) +
        '<div class="tg-row"><button type="button" class="ghost" id="tgSumX">Close</button></div></div>';
      document.getElementById('tgSumX').addEventListener('click', function () { b.innerHTML = '' });
    }).catch(function (e) {
      b.innerHTML = '<div class="sum">Could not load that record: ' + h(e.message) + '</div>';
    });
  }

  function stationList() {
    var sel = document.getElementById('tgStn');
    function fill(L) {
      sel.innerHTML = (L || []).map(function (s, i) {
        return '<option value="' + i + '">' + h((s.no ? s.no + ' · ' : '') + (s.title || s.id)) + '</option>';
      }).join('');
      S.lib = L;
    }
    /* The library only decrypts once the trainer password is in, and asking
       early is not harmless: the loader caches its in-flight promise. */
    if (typeof loadLib !== 'function') { sel.innerHTML = '<option>No station library in this file</option>'; return }
    if (window.TG && TG.locked()) {
      sel.innerHTML = '<option>Unlock the file to load stations</option>';
      document.addEventListener('tg-unlocked', function () { loadLib().then(fill).catch(function () {}) }, { once: true });
      return;
    }
    loadLib().then(fill).catch(function () { sel.innerHTML = '<option>Could not read the station library</option>' });
  }

  function assign() {
    var rid = +document.getElementById('tgWho').value;
    var st = (S.lib || [])[+document.getElementById('tgStn').value];
    if (!rid || !st) { alert('Pick a resident and a station.'); return }
    var no = prompt('Station number for the candidate?', st.no || '1');
    if (no === null) return;
    api('/api/t/osce/assign', { method: 'POST', body: { resident: rid, cand: packetOf(st, no) } })
      .then(function (j) { S.sid = j.session; S.station = st; tick(); clearInterval(S.poll); S.poll = setInterval(tick, 4000) })
      .catch(function (e) { alert(e.message) });
  }

  function tick() {
    if (!S.sid) return;
    api('/api/t/osce/' + S.sid).then(function (j) { S.live = j.session; drawRun() }).catch(function () {});
  }

  function drawRun() {
    var el = document.getElementById('tgRun'), L = stagesOf(S.station), s = S.live;
    if (!s) { el.innerHTML = ''; return }
    var done = {}; Object.keys(s.tasks || {}).forEach(function (k) { if (s.tasks[k].done) done[k] = s.tasks[k] });
    var rel = {}; (s.feed || []).forEach(function (f) { rel[f.id] = 1 });
    var left = s.endsAt ? s.endsAt - Date.now() : 0;
    el.innerHTML =
      '<div class="tg-row"><b>Station ' + h(s.no) + '</b>' +
      '<span class="gate' + (s.phase === 'open' ? ' open' : '') + '">' + h(s.phase) + '</span>' +
      (s.phase === 'open' ? '<span class="clock">' + mmss(left) + '</span>' : '') +
      (s.phase === 'door' ? '<button id="tgOpen">Open the station</button>' : '') +
      (s.phase === 'open' ? '<button id="tgClose" class="ghost">Close</button>' : '') + '</div>' +
      '<div class="stg">' + L.map(function (x) {
        var ok = x.gate < 0 || !!done[x.gate];
        return '<div><b>' + h(x.label) + '</b>' +
          '<span class="gate' + (ok ? ' open' : '') + '">' + (x.gate < 0 ? 'no gate' : (ok ? 'after task ' + (x.gate + 1) + ' ✓' : 'waits for task ' + (x.gate + 1))) + '</span>' +
          (rel[x.id] ? '<span class="gate open">released</span>' : '<button class="ghost" data-rel="' + h(x.id) + '">Release</button>') + '</div>';
      }).join('') + '</div>' +
      '<h3 style="margin-top:14px;font-size:.78rem;text-transform:uppercase;letter-spacing:.08em;color:var(--ink-soft)">What the resident has recorded</h3>' +
      ((s.cand.tasks || []).map(function (t, i) {
        var r = done[i];
        return '<div style="margin-top:8px"><b style="font-size:.88rem">' + (i + 1) + '. ' + h(t) + '</b>' +
          (r ? '<div class="said">' + h(r.text) + '</div>' : '<div class="said" style="color:var(--ink-soft)">nothing yet</div>') + '</div>';
      }).join('') || '<p class="lead">No tasks.</p>');

    var o = el.querySelector('#tgOpen');
    if (o) o.onclick = function () { api('/api/t/osce/open', { method: 'POST', body: { session: S.sid, minutes: S.station.duration || 10 } }).then(tick) };
    var c = el.querySelector('#tgClose');
    if (c) c.onclick = function () {
      var sc = prompt('Mark out of ' + (S.station.totalMarks || 26) + '? Leave blank to close without a mark.', '');
      api('/api/t/osce/close', { method: 'POST', body: { session: S.sid, score: sc === '' || sc === null ? null : +sc, max: S.station.totalMarks || 26 } })
        .then(function () { clearInterval(S.poll); tick() });
    };
    [].forEach.call(el.querySelectorAll('[data-rel]'), function (btn) {
      btn.onclick = function () {
        var id = btn.getAttribute('data-rel'), x = null;
        L.forEach(function (y) { if (y.id === id) x = y });
        if (!x) return;
        api('/api/t/osce/release', { method: 'POST', body: { session: S.sid, id: x.id, kind: x.kind, label: x.label, body: x.body, whenTxt: x.whenTxt || '' } })
          .then(tick).catch(function (e) { alert(e.message) });
      };
    });
  }

  /* -------------------------------- the monitor, on real events now ---- */
  function monitorFromD1() {
    var host = document.getElementById('pl-mon');
    if (!host) return;
    Promise.all([api('/api/t/activity'), api('/api/t/performance')]).then(function (r) {
      var ev = r[0].events || [], pf = r[1];
      var box = document.getElementById('tgMonLive');
      if (!box) {
        box = document.createElement('section'); box.className = 'card'; box.id = 'tgMonLive';
        host.insertBefore(box, host.firstChild);
      }
      box.innerHTML = '<h2>Live from the cohort</h2>' +
        '<p class="lead">' + ev.length + ' event' + (ev.length === 1 ? '' : 's') + ' in the last seven days, across ' +
        (pf.residents || []).length + ' resident' + ((pf.residents || []).length === 1 ? '' : 's') + '.</p>' +
        '<table><thead><tr><th>Resident</th><th>Papers</th><th>OSCE</th><th>Events</th></tr></thead><tbody>' +
        (pf.residents || []).map(function (x) {
          return '<tr><td>' + h(x.name) + '</td><td>' + (x.paper_pct == null ? '—' : Math.round(x.paper_pct * 100) + '%') +
            '</td><td>' + (x.osce_pct == null ? '—' : Math.round(x.osce_pct * 100) + '%') + '</td><td>' + x.activity + '</td></tr>';
        }).join('') + '</tbody></table>' +
        (pf.domains && pf.domains.length ?
          '<h3 style="margin-top:14px;font-size:.78rem;text-transform:uppercase;letter-spacing:.08em;color:var(--ink-soft)">By cognitive domain</h3>' +
          '<table><tbody>' + pf.domains.map(function (d) {
            return '<tr><td>' + h(d.domain) + '</td><td>' + d.n + ' item' + (d.n === 1 ? '' : 's') + '</td><td>' + Math.round((d.pct || 0) * 100) + '%</td></tr>';
          }).join('') + '</tbody></table>' : '') +
        '<div class="tg-row"><small style="color:var(--ink-soft)">' +
        (ev.length ? 'Most recent: ' + h(ev[0].name) + ' · ' + h(ev[0].kind) + ' · ' + ago(ev[0].at) : 'Nothing recorded yet.') +
        '</small></div>';
    }).catch(function () {});
  }

  function boot() {
    mount();
    var nav = document.getElementById('plateNav');
    if (nav) nav.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-plate]'); if (!b) return;
      if (b.dataset.plate === 'live') { roster(); stationList() }
      if (b.dataset.plate === 'mon') setTimeout(monitorFromD1, 60);
    });
    /* The lock screen's password doubles as the server sign-in: read it as
       it is submitted, and use it once the file has actually unlocked. */
    document.addEventListener('submit', function (e) {
      if (e.target && e.target.id === 'tglF') { var p = document.getElementById('tglP'); typed = p ? p.value : '' }
    }, true);
    document.addEventListener('tg-unlocked', function () {
      var pw = typed; typed = '';
      stationList();
      if (!pw || token()) { roster(); return }
      signIn(pw).then(function () { roster(); stationList() }, function () { roster() });
    });
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', boot); else boot();
})();
