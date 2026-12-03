/* PLE REAP Medicine — client sync (resident side of I.M. Handy)
 *
 * Both apps already keep everything in localStorage under one prefix. This
 * mirrors that to D1 instead of rewriting twenty-five plates to each speak
 * their own API: it wraps setItem, batches what changed, and pushes it.
 *
 * It also:
 *   - shows the entry screen: Enroll as Resident (with a trainer's access
 *     code) or sign in with a personal resident code;
 *   - works out the same progress figures as the My Progress plate and sends
 *     a summary, so the trainer's dashboard shows what the resident sees;
 *   - reports each finished MCQ test and Topic Boss win as an event;
 *   - adds a "My record" panel: profile, trainer, scores, sign out.
 *
 * It is deliberately inert when there is no server — opened from a USB
 * stick over file://, the apps behave exactly as they did before.
 */
(function () {
  'use strict';
  if (location.protocol === 'file:') return;          /* offline copy: leave it alone */

  var PREFIX = 'imlbuild26.';
  var K_CODE = 'ple.sync.code', K_WHO = 'ple.sync.who', K_SINCE = 'ple.sync.since', K_SEEN = 'ple.sync.seen.';
  var RAW = Storage.prototype.setItem;                 /* unwrapped, for our own writes */
  var mine = false, dirty = {}, timer = 0, me = null, poll = 0;

  function lsGet(k) { try { return localStorage.getItem(k) } catch (e) { return null } }
  function lsSet(k, v) { try { mine = true; RAW.call(localStorage, k, v) } finally { mine = false } }
  function jget(k, d) { try { return JSON.parse(lsGet(k) || 'null') || d } catch (e) { return d } }
  function h(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }

  function code() { return (lsGet(K_CODE) || '').trim().toUpperCase() }

  function api(path, opt) {
    opt = opt || {};
    opt.headers = Object.assign({ 'content-type': 'application/json' },
      code() ? { 'x-resident-code': code() } : {}, opt.headers || {});
    if (opt.body && typeof opt.body !== 'string') opt.body = JSON.stringify(opt.body);
    return fetch(path, opt).then(function (r) {
      return r.json().catch(function () { return {} }).then(function (j) {
        if (!r.ok) throw Object.assign(new Error(j.error || ('HTTP ' + r.status)), { status: r.status });
        return j;
      });
    });
  }

  /* ---------------------------------------------------- pushing state */
  /* keys whose change moves the progress summary */
  var WATCH = /^imlbuild26\.(ple27read|ple27mcm|ple27mcd|ple27mcq|ple27mcqv2|ple27sim|ple27cboss|ple27guide)$/;
  function queue(k, v) {
    if (mine || k.indexOf(PREFIX) !== 0) return;
    dirty[k] = v;
    if (WATCH.test(k)) summarySoon();
    if (timer) return;
    /* a plate can write a dozen keys as one action; let it finish first */
    timer = setTimeout(flush, 2500);
  }
  function flush() {
    timer = 0;
    var keys = Object.keys(dirty);
    if (!keys.length || !me) return;
    var batch = keys.map(function (k) { return [k, dirty[k]] });
    dirty = {};
    api('/api/state', { method: 'POST', body: { entries: batch } })
      .catch(function () { batch.forEach(function (e) { if (!(e[0] in dirty)) dirty[e[0]] = e[1] }) });
  }
  Storage.prototype.setItem = function (k, v) {
    RAW.call(this, k, v);
    if (this === localStorage) { try { queue(String(k), String(v)) } catch (e) {} }
  };
  /* a tab being closed mid-plate should not lose the last two seconds */
  addEventListener('pagehide', function () {
    if (!me || !navigator.sendBeacon) return;
    var keys = Object.keys(dirty);
    try {
      if (keys.length) navigator.sendBeacon('/api/state?beacon=1', new Blob([JSON.stringify({ entries: keys.map(function (k) { return [k, dirty[k]] }), code: code() })], { type: 'application/json' }));
      if (sumDirty) { var s = summarize(); navigator.sendBeacon('/api/summary?beacon=1', new Blob([JSON.stringify({ code: code(), data: s, overall: s.tot.readPct, status: s.status })], { type: 'application/json' })) }
    } catch (e) {}
  });

  /* ---------------------------------------------------- pulling state */
  function pull() {
    var since = Number(lsGet(K_SINCE) || 0);
    return api('/api/state?since=' + since).then(function (j) {
      (j.entries || []).forEach(function (e) {
        /* the server is authoritative for anything we have not touched since
           the last pull; our own newer writes are already queued above */
        if (!(e.k in dirty)) lsSet(e.k, e.v);
      });
      lsSet(K_SINCE, String(j.now || Date.now()));
      return j.entries ? j.entries.length : 0;
    });
  }

  /* ------------------------------------------- progress, as My Progress sees it */
  /* The same reading of the same keys the My Progress plate uses: a chapter
     counts as read after a minute on it; a test's score is correct / items. */
  var MIN = 60;
  function pc(a, b) { return b ? Math.round(a * 100 / b) : 0 }
  function summarize() {
    var CAT = window.PLE27CAT || window.PLE27SUB || [];
    var P = PREFIX;
    var R = jget(P + 'ple27read', {}), M = jget(P + 'ple27mcm', {}), DR = jget(P + 'ple27mcd', {}),
        SIM = jget(P + 'ple27sim', {}), CB = jget(P + 'ple27cboss', {}), G = jget(P + 'ple27guide', {});
    if (G.v !== 2) G = { subs: {} };
    var HX = [].concat(jget(P + 'ple27mcq', {}).hx || [], jget(P + 'ple27mcqv2', {}).hx || []);
    var tot = { chT: 0, chR: 0, mins: 0, tests: 0, testAvg: null, testBest: null, bossT: 0, bossW: 0, planT: 0, planD: 0, started: 0, mastered: 0, readPct: 0 };
    var allPct = [];
    var subj = CAT.map(function (c) {
      var bp = c.bp || [], ms = c.ms || [], rb = R[c.k] || {}, rm = (c.mc ? R[c.mc] : null) || {};
      var o = { k: c.k, n: c.n, e: c.e };
      o.chT = bp.length;
      o.chR = bp.filter(function (s) { return (rb[s] || 0) >= MIN }).length;
      o.chO = bp.filter(function (s) { return (rb[s] || 0) > 0 }).length;
      o.mcT = ms.length; o.mcR = ms.filter(function (s) { return (rm[s] || 0) >= MIN }).length;
      var secs = bp.reduce(function (a, s) { return a + (rb[s] || 0) }, 0) + ms.reduce(function (a, s) { return a + (rm[s] || 0) }, 0);
      var hx = HX.filter(function (x) { return x && x.k === c.k });
      o.tests = hx.length;
      o.testBest = hx.length ? hx.reduce(function (a, x) { return Math.max(a, pc(x.c, x.n)) }, 0) : null;
      o.testLast = hx.length ? pc(hx[hx.length - 1].c, hx[hx.length - 1].n) : null;
      hx.forEach(function (x) { allPct.push(pc(x.c, x.n)) });
      var st = (SIM[c.k] && SIM[c.k].tr) || [];
      o.sim = st.length; o.simBest = st.length ? st.reduce(function (a, x) { return Math.max(a, x.c || 0) }, 0) : null;
      var dl = (c.mc && DR[c.mc]) || [];
      o.drills = dl.length; o.drillBest = dl.length ? dl.reduce(function (a, x) { return Math.max(a, pc(x.g, x.n)) }, 0) : null;
      o.bossT = 0; o.bossW = 0;
      Object.keys(CB).forEach(function (key) { if (key.split('|')[0] === c.k) { o.bossT++; if (CB[key] && CB[key].w) o.bossW++ } });
      var SP = (G.subs || {})[c.k]; o.planT = 0; o.planD = 0;
      if (SP && SP.on) (SP.tasks || []).forEach(function (t) { o.planT++; if (t.done) o.planD++ });
      /* the status rule My Progress uses */
      var r = o.chT ? o.chR / o.chT : 0, m = o.mcT ? o.mcR / o.mcT : 0,
          a = Math.max(o.testBest || 0, o.simBest || 0, o.drillBest || 0);
      if (!o.chO && !o.mcR && !o.tests && !o.drills && !o.planT && !o.bossT) o.status = 'Not started';
      else if (r >= 0.9 && m >= 0.6 && a >= 75) o.status = 'Mastered';
      else if (r >= 0.5 || a >= 60) o.status = 'On track';
      else o.status = 'In progress';
      tot.chT += o.chT; tot.chR += o.chR; tot.mins += secs / 60; tot.tests += o.tests;
      tot.bossT += o.bossT; tot.bossW += o.bossW; tot.planT += o.planT; tot.planD += o.planD;
      if (o.status !== 'Not started') tot.started++;
      if (o.status === 'Mastered') tot.mastered++;
      return o;
    });
    tot.mins = Math.round(tot.mins);
    tot.readPct = pc(tot.chR, tot.chT);
    if (allPct.length) {
      tot.testAvg = Math.round(allPct.reduce(function (a, b) { return a + b }, 0) / allPct.length);
      tot.testBest = Math.max.apply(null, allPct);
    }
    var name = {}; CAT.forEach(function (c) { name[c.k] = c.n });
    var recent = HX.filter(Boolean).slice().sort(function (a, b) { return (b.d || 0) - (a.d || 0) }).slice(0, 15)
      .map(function (x) { return { k: x.k, s: name[x.k] || x.k, c: x.c, n: x.n, d: x.d } });
    var status = 'Not started';
    if (tot.started) {
      if (tot.readPct >= 90 && (tot.testAvg || 0) >= 75) status = 'Mastered';
      else if (tot.readPct >= 50 || (tot.testAvg || 0) >= 60) status = 'On track';
      else status = 'In progress';
    }
    return { v: 1, at: Date.now(), tot: tot, status: status, subj: subj, recent: recent };
  }

  /* Finished tests and Topic Boss wins go to the trainer's activity feed.
     The first time a device syncs we only note what is already there, so a
     resident's history is not replayed as a burst of "just now" events. */
  function reportNew() {
    if (!me) return;
    var P = PREFIX, key = K_SEEN + me.id, seen = jget(key, null);
    var HX = [].concat(jget(P + 'ple27mcq', {}).hx || [], jget(P + 'ple27mcqv2', {}).hx || []).filter(Boolean);
    var CB = jget(P + 'ple27cboss', {});
    var lastT = HX.reduce(function (a, x) { return Math.max(a, x.d || 0) }, 0);
    var lastB = Object.keys(CB).reduce(function (a, k) { return Math.max(a, (CB[k] && CB[k].at) || 0) }, 0);
    if (!seen) { lsSet(key, JSON.stringify({ t: lastT, b: lastB })); return }
    var CAT = window.PLE27CAT || window.PLE27SUB || [], name = {};
    CAT.forEach(function (c) { name[c.k] = c.n });
    HX.filter(function (x) { return (x.d || 0) > seen.t }).forEach(function (x) {
      api('/api/event', { method: 'POST', body: { plate: 'mcq', kind: 'test', score: x.c, max: x.n, at: x.d, detail: { subject: name[x.k] || x.k } } }).catch(function () {});
    });
    Object.keys(CB).forEach(function (k) {
      var s = CB[k];
      if (s && s.at && s.at > seen.b) {
        var p = k.split('|');
        api('/api/event', { method: 'POST', body: { plate: 'boss', kind: 'boss_won', score: s.b || null, max: 10, at: s.at, detail: { subject: name[p[0]] || p[0], chapter: p[1] } } }).catch(function () {});
      }
    });
    lsSet(key, JSON.stringify({ t: Math.max(seen.t, lastT), b: Math.max(seen.b, lastB) }));
  }

  var sumTimer = 0, sumLast = 0, sumDirty = true;
  function summarySoon() {
    sumDirty = true;
    if (sumTimer || !me) return;
    /* at most one summary a minute: the free plan counts every request */
    var wait = Math.max(15000, 60000 - (Date.now() - sumLast));
    sumTimer = setTimeout(sendSummary, wait);
  }
  function sendSummary() {
    sumTimer = 0;
    if (!me) return;
    reportNew();
    if (!sumDirty) return;
    var s;
    try { s = summarize() } catch (e) { return }
    sumDirty = false; sumLast = Date.now();
    api('/api/summary', { method: 'POST', body: { data: s, overall: s.tot.readPct, status: s.status } })
      .catch(function () { sumDirty = true });
  }

  /* ------------------------------------------------ the OSCE live link */
  /* The examinee interface already reads imlbuild26.osce.live and reacts to
     storage events, so the station does not need rewiring: put what D1 says
     into that key and the existing screen does the rest. */
  function osceTick() {
    if (!me) return;
    api('/api/osce/live').then(function (j) {
      var s = j.session;
      if (!s) return;
      var o = {
        v: 1, sid: s.sid, phase: s.phase, cand: s.cand, note: s.note || '',
        startedAt: s.startedAt || 0, endsAt: s.endsAt || 0,
        feed: (s.feed || []).map(function (f) {
          return { id: f.id, kind: f.kind, label: f.label, body: f.body, when: f.whenTxt, at: f.at };
        })
      };
      var cur = lsGet(PREFIX + 'osce.live');
      var next = JSON.stringify(o);
      if (cur === next) return;
      lsSet(PREFIX + 'osce.live', next);
      try { new BroadcastChannel('ple27-osce').postMessage({ t: 'live', d: o }) } catch (e) {}
    }).catch(function () {});
  }
  /* the resident's own record goes back the other way */
  var lastResp = '';
  function respTick() {
    if (!me) return;
    var raw = lsGet(PREFIX + 'osce.resp'); if (!raw || raw === lastResp) return;
    var live = null, r = null;
    try { r = JSON.parse(raw); live = JSON.parse(lsGet(PREFIX + 'osce.live') || 'null') } catch (e) { return }
    if (!r || !live || !live.sid) return;
    lastResp = raw;
    Object.keys(r.tasks || {}).forEach(function (i) {
      var t = r.tasks[i];
      if (t && t.done && t.text) {
        api('/api/osce/task', { method: 'POST', body: { session: live.sid, idx: +i, text: t.text } })
          .catch(function () {});
      }
    });
  }

  /* ------------------------------------------------------ shared styling */
  var CSS =
    '.pe-ov{position:fixed;inset:0;z-index:2147483647;background:rgba(7,9,14,.94);display:flex;justify-content:center;align-items:flex-start;overflow:auto;padding:28px 14px;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}' +
    '.pe-ov.solid{background:#0B0E14}' +
    '.pe-card{width:min(470px,100%);margin:auto 0;background:#141924;border:1px solid #2A3242;border-radius:18px;padding:26px 22px;color:#E8ECF4;box-shadow:0 20px 60px rgba(0,0,0,.45)}' +
    '.pe-card.wide{width:min(760px,100%)}' +
    '.pe-k{font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#F2C14E;text-align:center}' +
    '.pe-card h2{margin:6px 0 8px;font-size:1.35rem;text-align:center}' +
    '.pe-card h3{margin:18px 0 8px;font-size:.78rem;letter-spacing:.1em;text-transform:uppercase;color:#9AA6BC}' +
    '.pe-card p{margin:0 0 14px;font-size:.88rem;line-height:1.55;color:#9AA6BC;text-align:center}' +
    '.pe-tabs{display:flex;gap:6px;background:#0B0E14;border:1px solid #2A3242;border-radius:12px;padding:4px;margin:12px 0 16px}' +
    '.pe-tabs button{flex:1;padding:9px 8px;border:0;border-radius:9px;background:transparent;color:#9AA6BC;font:inherit;font-size:.86rem;font-weight:700;cursor:pointer}' +
    '.pe-tabs button.on{background:#F2C14E;color:#0B0E14}' +
    '.pe-f label{display:block;margin:0 0 10px;font-size:.78rem;font-weight:700;color:#C4CCDA}' +
    '.pe-f label span{font-weight:500;color:#6B7690}' +
    '.pe-f input,.pe-f select{display:block;width:100%;box-sizing:border-box;margin-top:5px;padding:11px 12px;border-radius:10px;border:1px solid #2A3242;background:#0B0E14;color:#E8ECF4;font:inherit;font-size:.95rem}' +
    '.pe-f input:focus,.pe-f select:focus{outline:2px solid #F2C14E;outline-offset:1px}' +
    '.pe-f input.code{letter-spacing:.14em;text-transform:uppercase;text-align:center;font-weight:700}' +
    '.pe-row{display:grid;grid-template-columns:1fr 1fr;gap:10px}' +
    '.pe-btn{display:block;width:100%;margin-top:6px;padding:12px 16px;border-radius:11px;border:0;cursor:pointer;font:inherit;font-weight:800;background:#F2C14E;color:#0B0E14}' +
    '.pe-btn[disabled]{opacity:.6;cursor:default}' +
    '.pe-btn.ghost{background:transparent;border:1px solid #2A3242;color:#E8ECF4;font-weight:700}' +
    '.pe-btn.danger{background:transparent;border:1px solid #7A2E2A;color:#F28B82}' +
    '.pe-m{min-height:20px;margin-top:10px;font-size:.84rem;color:#F28B82;text-align:center}' +
    '.pe-m.work{color:#9AA6BC}.pe-m.ok{color:#4FBF9F}' +
    '.pe-note{margin-top:12px;font-size:.8rem;color:#6B7690;text-align:center}' +
    '.pe-big{margin:14px 0;padding:16px;border:1px dashed #B98F2B;border-radius:14px;text-align:center}' +
    '.pe-big b{display:block;margin-top:6px;font:800 1.8rem ui-monospace,Menlo,Consolas,monospace;letter-spacing:.16em;color:#F2C14E}' +
    '.pe-big small{display:block;margin-top:6px;color:#9AA6BC;font-size:.78rem;line-height:1.5}' +
    '.pe-ok{width:54px;height:54px;margin:0 auto 6px;border-radius:50%;display:grid;place-items:center;background:#173A31;color:#4FBF9F;font-size:28px}' +
    '.pe-cards{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}' +
    '.pe-cards div{background:#0F141E;border:1px solid #232B3A;border-radius:12px;padding:10px;text-align:center}' +
    '.pe-cards b{display:block;font-size:1.25rem}.pe-cards span{font-size:.7rem;color:#9AA6BC}' +
    /* I.M. Handy styles every table in the page; ours must not inherit that */
    '.pe-ov .pe-tw{overflow-x:auto;-webkit-overflow-scrolling:touch}' +
    '.pe-ov table.pe-t{display:table!important;width:100%!important;min-width:0!important;max-width:100%!important;table-layout:auto!important;border-collapse:collapse!important;border:0!important;margin:0!important;background:none!important;font-size:.84rem!important;box-shadow:none!important}' +
    '.pe-ov .pe-t thead,.pe-ov .pe-t tbody,.pe-ov .pe-t tr{background:none!important;border:0!important}' +
    '.pe-ov .pe-t th,.pe-ov .pe-t td{background:none!important;color:#E8ECF4!important;text-align:left!important;padding:7px 6px!important;border:0!important;border-bottom:1px solid #232B3A!important;white-space:normal!important;font-weight:400!important;font-size:.84rem!important;position:static!important;min-width:0!important}' +
    '.pe-ov .pe-t th{font-size:.66rem!important;letter-spacing:.07em;text-transform:uppercase;color:#6B7690!important;font-weight:700!important}' +
    '.pe-pill{display:inline-block;padding:2px 8px;border-radius:99px;font-size:.7rem;font-weight:700;border:1px solid #2A3242;color:#9AA6BC}' +
    '.pe-pill.s3{border-color:#2F7D66;color:#4FBF9F}.pe-pill.s2{border-color:#3B5E9A;color:#8AB4F8}.pe-pill.s1{border-color:#8A6A1E;color:#F2C14E}' +
    '.pe-x{float:right;background:none;border:0;color:#9AA6BC;font-size:22px;cursor:pointer;line-height:1}' +
    '.pe-empty{padding:12px;border:1px dashed #2A3242;border-radius:10px;color:#6B7690;font-size:.84rem;text-align:center}' +
    '#peMine{position:fixed;left:12px;bottom:12px;z-index:2147483000;padding:8px 13px;border-radius:99px;border:1px solid #2A3242;background:#141924;color:#E8ECF4;font:700 .8rem system-ui,sans-serif;cursor:pointer;box-shadow:0 6px 18px rgba(0,0,0,.35);opacity:.92}' +
    '#peMine:hover{opacity:1;border-color:#F2C14E}' +
    '@media (max-width:520px){.pe-row{grid-template-columns:1fr}.pe-cards{grid-template-columns:repeat(2,1fr)}.pe-hide-sm{display:none}}';
  function style() {
    if (document.getElementById('peStyle')) return;
    var st = document.createElement('style'); st.id = 'peStyle'; st.textContent = CSS;
    document.head.appendChild(st);
  }
  /* The app opens its own pop-ups (welcome, tours) at the top z-index too.
     While one of ours is open, keep it the last thing in the page. */
  function overlay(html, solid) {
    style();
    var ov = document.createElement('div');
    ov.className = 'pe-ov' + (solid ? ' solid' : '');
    ov.innerHTML = html;
    document.body.appendChild(ov);
    var keep = new MutationObserver(function () {
      if (ov.parentNode && document.body.lastElementChild !== ov) document.body.appendChild(ov);
    });
    keep.observe(document.body, { childList: true });
    ov.close = function () { keep.disconnect(); ov.remove() };
    return ov;
  }
  var YEARS = ['Clerk', 'Intern', 'R1', 'R2', 'R3', 'R4', 'Fellow', 'Other'];
  function yearOpts(sel) {
    return '<option value="">Choose…</option>' + YEARS.map(function (y) {
      return '<option' + (y === sel ? ' selected' : '') + '>' + y + '</option>' }).join('');
  }

  /* --------------------------------------------------------- the gate */
  function askForCode(tab) {
    var ov = overlay(
      '<div class="pe-card"><div class="pe-k">PLE REAP Medicine · I.M. Handy</div>' +
      '<h2>Welcome, Doctor</h2>' +
      '<p>I.M. Handy is for enrolled residents. New here? Enroll with the access code your trainer gave you.</p>' +
      '<div class="pe-tabs"><button type="button" data-t="enroll">Enroll as Resident</button>' +
      '<button type="button" data-t="signin">I have my resident code</button></div>' +

      '<form class="pe-f" id="peEn" autocomplete="on" novalidate>' +
      '<label>Access code<input id="peAc" class="code" placeholder="XXXX-XXXX" autocomplete="off" spellcheck="false" autocapitalize="characters" required></label>' +
      '<label>Full name<input id="peNm" autocomplete="name" placeholder="Juan M. Dela Cruz" required></label>' +
      '<label>Email<input id="peEm" type="email" autocomplete="email" inputmode="email" placeholder="you@example.com" required></label>' +
      '<div class="pe-row"><label>Year level<select id="peYr">' + yearOpts('') + '</select></label>' +
      '<label>Mobile <span>(optional)</span><input id="peMo" type="tel" autocomplete="tel" inputmode="tel" placeholder="09xx xxx xxxx"></label></div>' +
      '<label>Institution / hospital<input id="peIn" autocomplete="organization" placeholder="e.g. Tarlac Provincial Hospital"></label>' +
      '<button type="submit" class="pe-btn" id="peEnB">Enroll</button>' +
      '<div class="pe-m" id="peEnM"></div></form>' +

      '<form class="pe-f" id="peSi" autocomplete="off" novalidate>' +
      '<label>Your personal resident code<input id="peC" class="code" placeholder="XXXX-XXXX" spellcheck="false" autocapitalize="characters"></label>' +
      '<button type="submit" class="pe-btn" id="peSiB">Continue</button>' +
      '<div class="pe-m" id="peSiM"></div>' +
      '<div class="pe-note">This is the code shown when you enrolled. Lost it? Your trainer can see it.</div></form>' +
      '</div>', true);

    function show(t) {
      ov.querySelectorAll('.pe-tabs button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-t') === t) });
      ov.querySelector('#peEn').style.display = t === 'enroll' ? '' : 'none';
      ov.querySelector('#peSi').style.display = t === 'signin' ? '' : 'none';
      setTimeout(function () { var f = ov.querySelector(t === 'enroll' ? '#peAc' : '#peC'); if (f) f.focus() }, 30);
    }
    ov.querySelectorAll('.pe-tabs button').forEach(function (b) { b.onclick = function () { show(b.getAttribute('data-t')) } });
    show(tab || 'enroll');

    function msg(id, t, cls) { var m = ov.querySelector(id); m.className = 'pe-m' + (cls ? ' ' + cls : ''); m.textContent = t }
    function busy(id, on, label) { var b = ov.querySelector(id); b.disabled = on; b.textContent = label }

    ov.querySelector('#peEn').addEventListener('submit', function (e) {
      e.preventDefault();
      var v = function (id) { return ov.querySelector(id).value.trim() };
      var body = { accessCode: v('#peAc').toUpperCase(), name: v('#peNm'), email: v('#peEm'), year: v('#peYr'), mobile: v('#peMo'), institution: v('#peIn') };
      if (!body.accessCode) return msg('#peEnM', 'Enter the access code from your trainer.');
      if (body.name.length < 3) return msg('#peEnM', 'Enter your full name.');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(body.email)) return msg('#peEnM', 'Enter a valid email address.');
      busy('#peEnB', true, 'Enrolling…'); msg('#peEnM', 'Checking your access code…', 'work');
      api('/api/enroll', { method: 'POST', body: body }).then(function (j) {
        var r = j.resident;
        lsSet(K_CODE, r.code); lsSet(K_WHO, JSON.stringify(r));
        ov.close();
        enrolled(r);
      }).catch(function (err) {
        busy('#peEnB', false, 'Enroll');
        msg('#peEnM', err.status ? err.message : 'Could not reach the server. Check your connection and try again.');
      });
    });
    ov.querySelector('#peSi').addEventListener('submit', function (e) {
      e.preventDefault();
      var v = ov.querySelector('#peC').value.trim().toUpperCase();
      if (!v) return msg('#peSiM', 'Enter your code.');
      busy('#peSiB', true, 'Checking…'); msg('#peSiM', '', 'work');
      api('/api/enrol', { method: 'POST', body: { code: v } }).then(function (j) {
        lsSet(K_CODE, v); lsSet(K_WHO, JSON.stringify(j.resident));
        me = j.resident; ov.close();
        start();
      }).catch(function (err) {
        busy('#peSiB', false, 'Continue');
        msg('#peSiM', err.status ? err.message : 'Could not reach the server. Check your connection and try again.');
      });
    });
  }

  /* the confirmation, with the one thing they must not lose */
  function enrolled(r) {
    var ov = overlay(
      '<div class="pe-card"><div class="pe-ok">✓</div><div class="pe-k">Enrollment complete</div>' +
      '<h2>You’re enrolled, ' + h(r.name.split(' ')[0]) + '</h2>' +
      '<p>Your work in I.M. Handy now goes to your trainer' +
      (r.trainer_name || r.trainer ? ', <b style="color:#E8ECF4">' + h(r.trainer_name || r.trainer) + '</b>' : '') + '.</p>' +
      '<div class="pe-big">Your personal resident code<b>' + h(r.code) + '</b>' +
      '<small>Write it down or take a screenshot. You need it to sign in on another phone or computer. ' +
      'You can see it again under “My record”.</small></div>' +
      '<button class="pe-btn" id="peGo">Start using I.M. Handy</button></div>', true);
    ov.querySelector('#peGo').onclick = function () { ov.close(); me = r; start() };
  }

  /* ------------------------------------------------------------ My record */
  function pctTxt(v) { return v == null ? '—' : Math.round(v) + '%' }
  function pill(s) {
    var c = { 'Mastered': 's3', 'On track': 's2', 'In progress': 's1' }[s] || '';
    return '<span class="pe-pill ' + c + '">' + h(s || 'Not started') + '</span>';
  }
  function ymd(t) { if (!t) return '—'; var d = new Date(t); return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) }
  function mineButton() {
    if (document.getElementById('peMine') || !me) return;
    style();
    var b = document.createElement('button');
    b.id = 'peMine'; b.type = 'button'; b.textContent = '👤 My record';
    b.onclick = openRecord;
    document.body.appendChild(b);
  }
  function openRecord() {
    /* bring the summary up to date first so the panel shows the latest */
    sumDirty = true; clearTimeout(sumTimer); sumTimer = 0;
    var s = null; try { s = summarize() } catch (e) {}
    var ov = overlay('<div class="pe-card wide"><button class="pe-x" title="Close">×</button>' +
      '<div class="pe-k" style="text-align:left">My record</div><div id="peRec"><p>Loading your record…</p></div></div>');
    ov.querySelector('.pe-x').onclick = function () { ov.close() };
    ov.addEventListener('click', function (e) { if (e.target === ov) ov.close() });
    sendSummary();
    api('/api/me').then(function (j) { draw(ov, j, s) }).catch(function (err) {
      ov.querySelector('#peRec').innerHTML = '<p>' + h(err.status === 401 ? 'This device is no longer enrolled. Sign out and enroll again.' : 'Could not load your record. Check your connection.') + '</p>' +
        '<button class="pe-btn danger" id="peOut">Sign out of this device</button>';
      ov.querySelector('#peOut').onclick = signOut;
    });
  }
  function draw(ov, j, s) {
    var p = j.profile, sm = s || j.summary || { tot: {}, subj: [] }, t = sm.tot || {};
    var papersDone = j.papers.filter(function (x) { return x.status === 'submitted' }),
        papersOpen = j.papers.filter(function (x) { return x.status !== 'submitted' }),
        osceDone = j.osce.filter(function (x) { return x.phase === 'closed' });
    var html =
      '<h2 style="text-align:left;margin-top:4px">' + h(p.name) + '</h2>' +
      '<p style="text-align:left;margin-bottom:6px">' + h(p.email || '') + (p.year ? ' · ' + h(p.year) : '') +
      (p.institution ? ' · ' + h(p.institution) : '') + '</p>' +
      '<p style="text-align:left">Trainer: <b style="color:#E8ECF4">' + h(p.trainer_name || p.trainer || '—') + '</b>' +
      ' · Enrolled ' + ymd(p.enrolled_at || p.created_at) + ' · Resident code <b style="color:#F2C14E;letter-spacing:.1em">' + h(p.code) + '</b></p>' +
      '<div class="pe-cards">' +
      '<div><b>' + (t.readPct || 0) + '%</b><span>chapters read</span></div>' +
      '<div><b>' + pctTxt(t.testAvg) + '</b><span>average test score</span></div>' +
      '<div><b>' + (t.bossW || 0) + '</b><span>Topic Bosses beaten</span></div>' +
      '<div><b>' + (t.planD || 0) + '/' + (t.planT || 0) + '</b><span>study-plan tasks</span></div></div>' +

      '<h3>Subjects</h3>' +
      ((sm.subj || []).filter(function (x) { return x.status !== 'Not started' }).length
        ? '<div class="pe-tw"><table class="pe-t"><thead><tr><th>Subject</th><th>Read</th><th class="pe-hide-sm">Best test</th><th>Status</th></tr></thead><tbody>' +
          sm.subj.filter(function (x) { return x.status !== 'Not started' }).map(function (x) {
            return '<tr><td>' + h(x.e || '') + ' ' + h(x.n) + '</td><td>' + x.chR + '/' + x.chT + '</td><td class="pe-hide-sm">' + pctTxt(x.testBest) + '</td><td>' + pill(x.status) + '</td></tr>' }).join('') +
          '</tbody></table></div>'
        : '<div class="pe-empty">Nothing yet. Open a chapter in Let’s Build to start.</div>') +

      '<h3>Assessments from your trainer</h3>' +
      (j.papers.length || j.osce.length
        ? '<div class="pe-tw"><table class="pe-t"><thead><tr><th>Assessment</th><th>Status</th><th>Score</th></tr></thead><tbody>' +
          j.papers.map(function (x) {
            return '<tr><td>📝 ' + h(x.title) + '</td><td>' + (x.status === 'submitted' ? 'Completed ' + ymd(x.submitted_at) : 'Pending') +
              '</td><td>' + (x.status === 'submitted' ? x.score + '/' + x.max : '—') + '</td></tr>' }).join('') +
          j.osce.map(function (x) {
            return '<tr><td>🩺 OSCE station ' + h(x.station_no || '') + '</td><td>' + (x.phase === 'closed' ? 'Completed ' + ymd(x.closed_at) : 'In progress') +
              '</td><td>' + (x.score != null ? x.score + '/' + x.max : '—') + '</td></tr>' }).join('') +
          '</tbody></table></div>'
        : '<div class="pe-empty">No papers or OSCE stations yet.</div>') +
      '<p style="text-align:left;margin-top:8px;font-size:.78rem">' + papersDone.length + ' completed · ' + (papersOpen.length) + ' pending papers · ' + osceDone.length + ' OSCE stations done</p>' +

      '<h3>Recent MCQ tests</h3>' +
      ((sm.recent || []).length
        ? '<div class="pe-tw"><table class="pe-t"><tbody>' + sm.recent.slice(0, 8).map(function (x) {
            return '<tr><td>' + h(x.s) + '</td><td>' + x.c + '/' + x.n + ' (' + pc(x.c, x.n) + '%)</td><td class="pe-hide-sm">' + ymd(x.d) + '</td></tr>' }).join('') + '</tbody></table></div>'
        : '<div class="pe-empty">No tests taken yet.</div>') +

      '<h3>My profile</h3>' +
      '<form class="pe-f" id="pePf"><label>Full name<input id="pfNm" value="' + h(p.name) + '"></label>' +
      '<div class="pe-row"><label>Year level<select id="pfYr">' + yearOpts(p.year) + '</select></label>' +
      '<label>Mobile<input id="pfMo" type="tel" value="' + h(p.mobile || '') + '"></label></div>' +
      '<label>Institution / hospital<input id="pfIn" value="' + h(p.institution || '') + '"></label>' +
      '<button class="pe-btn" type="submit" id="pfB">Save profile</button><div class="pe-m" id="pfM"></div></form>' +
      '<p style="font-size:.76rem;margin-top:8px">Your email and trainer can only be changed by your trainer or an administrator.</p>' +
      '<button class="pe-btn danger" id="peOut">Sign out of this device</button>';
    ov.querySelector('#peRec').innerHTML = html;
    ov.querySelector('#peOut').onclick = signOut;
    ov.querySelector('#pePf').addEventListener('submit', function (e) {
      e.preventDefault();
      var b = ov.querySelector('#pfB'), m = ov.querySelector('#pfM');
      var nm = ov.querySelector('#pfNm').value.trim();
      if (nm.length < 3) { m.className = 'pe-m'; m.textContent = 'Enter your full name.'; return }
      b.disabled = true; m.className = 'pe-m work'; m.textContent = 'Saving…';
      api('/api/me', { method: 'POST', body: { name: nm, year: ov.querySelector('#pfYr').value, mobile: ov.querySelector('#pfMo').value, institution: ov.querySelector('#pfIn').value } })
        .then(function () { b.disabled = false; m.className = 'pe-m ok'; m.textContent = 'Saved. Your trainer sees the update.' })
        .catch(function (err) { b.disabled = false; m.className = 'pe-m'; m.textContent = err.message });
    });
  }
  function signOut() {
    if (!confirm('Sign out of I.M. Handy on this device?\n\nYour progress is saved to your record. You will need your resident code to sign in again.')) return;
    flush(); sendSummary();
    lsSet(K_CODE, ''); lsSet(K_WHO, ''); lsSet(K_SINCE, '0');
    setTimeout(function () { location.reload() }, 400);
  }

  /* How often to ask the server anything.
   *
   * The Workers free plan allows 100,000 requests a day for the whole
   * account. A flat four-second poll is 7,200 requests per resident per
   * eight-hour day, so fourteen residents with the app open would exhaust
   * it and every query would start failing. Poll fast only while a station
   * is actually running and the resident is looking at it; otherwise drift
   * out to a minute, and stop altogether when the tab is hidden.
   */
  function interval() {
    if (document.hidden) return 0;                       /* nothing at all */
    var s = null;
    try { s = JSON.parse(lsGet(PREFIX + 'osce.live') || 'null') } catch (e) {}
    var running = s && s.phase === 'open';
    var looking = !!document.querySelector('#oxRoot .ox-grid, #oxRoot .ox-door');
    if (running && looking) return 4000;
    if (running) return 15000;
    if (s && s.phase === 'door') return 10000;
    return 60000;
  }
  function beat() {
    osceTick(); respTick();
    var ms = interval();
    clearTimeout(poll);
    if (ms) poll = setTimeout(beat, ms);
  }
  var started = false;
  function start() {
    mineButton();
    /* note what this device already holds now, so only what happens from
       here on is reported as new activity */
    reportNew();
    pull().catch(function () {}).then(function () { summarySoon() });
    clearTimeout(poll);
    beat();
    if (started) return;
    started = true;
    addEventListener('visibilitychange', function () {
      clearTimeout(poll);
      if (!document.hidden) { pull().catch(function () {}); beat() }
      else { flush(); if (sumDirty) { clearTimeout(sumTimer); sendSummary() } }
    });
    /* opening the OSCE tab should not wait out a minute-long sleep */
    document.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('[data-tabs="asx"], [data-plate], #nav, #lsnNav')) {
        clearTimeout(poll); setTimeout(beat, 200);
      }
    }, true);
  }

  window.PLE = {
    me: function () { return me },
    event: function (plate, kind, detail, score, max) {
      if (!me) return Promise.resolve();
      return api('/api/event', { method: 'POST', body: { plate: plate, kind: kind, detail: detail, score: score, max: max } })
        .catch(function () {});
    },
    flush: flush,
    summary: summarize,
    record: openRecord,
    forget: function () { lsSet(K_CODE, ''); lsSet(K_WHO, ''); lsSet(K_SINCE, '0'); me = null; clearTimeout(poll); },
    api: api
  };

  function boot() {
    /* a code is required: no code, no app */
    if (!code()) { askForCode('enroll'); return }
    api('/api/enrol', { method: 'POST', body: { code: code() } }).then(function (j) {
      me = j.resident; lsSet(K_WHO, JSON.stringify(j.resident)); start();
    }).catch(function (e) {
      if (e.status === 404) { lsSet(K_CODE, ''); askForCode('signin') }   /* removed, or roster changed */
      else {
        /* offline: let them keep working; sync resumes when the server answers */
        try { me = JSON.parse(lsGet(K_WHO) || 'null') } catch (x) { me = null }
        if (me) start();
      }
    });
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', boot); else boot();
})();
