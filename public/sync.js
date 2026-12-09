/* PLE REAP Medicine — client sync
 *
 * Both apps already keep everything in localStorage under one prefix. This
 * mirrors that to D1 instead of rewriting twenty-five plates to each speak
 * their own API: it wraps setItem, batches what changed, and pushes it.
 *
 * It is deliberately inert when there is no server — opened from a USB
 * stick over file://, the apps behave exactly as they did before.
 */
(function () {
  'use strict';
  if (location.protocol === 'file:') return;          /* offline copy: leave it alone */

  var PREFIX = 'imlbuild26.';
  var K_CODE = 'ple.sync.code', K_WHO = 'ple.sync.who', K_SINCE = 'ple.sync.since';
  /* Lesson highlights are written by the sheet inside its own frame, one key
     per topic under HL, outside the synced prefix and past this file's
     setItem hook. They reach the record as one bundle under HL_SAVE. */
  var HL = 'ple27hl:', HL_SAVE = PREFIX + 'ple27hlsave';
  var RAW = Storage.prototype.setItem;                 /* unwrapped, for our own writes */
  var mine = false, dirty = {}, timer = 0, me = null, poll = 0;

  function lsGet(k) { try { return localStorage.getItem(k) } catch (e) { return null } }
  function lsSet(k, v) { try { mine = true; RAW.call(localStorage, k, v) } finally { mine = false } }
  function lsDel(k) { try { mine = true; localStorage.removeItem(k) } catch (e) {} finally { mine = false } }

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
  function queue(k, v) {
    if (mine || k.indexOf(PREFIX) !== 0) return;
    dirty[k] = v;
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
  /* The same push, but one that can be waited on: logging out must not
     leave the last few answers behind on a device the next person uses. */
  function flushNow() {
    clearTimeout(timer); timer = 0;
    var keys = Object.keys(dirty);
    if (!keys.length || !me) return Promise.resolve();
    var batch = keys.map(function (k) { return [k, dirty[k]] });
    return api('/api/state', { method: 'POST', body: { entries: batch } }).then(function () {
      batch.forEach(function (e) { if (dirty[e[0]] === e[1]) delete dirty[e[0]] });
    });
  }
  Storage.prototype.setItem = function (k, v) {
    RAW.call(this, k, v);
    if (this === localStorage) { try { queue(String(k), String(v)) } catch (e) {} }
  };
  /* a tab being closed mid-plate should not lose the last two seconds */
  addEventListener('pagehide', function () {
    var keys = Object.keys(dirty);
    if (!keys.length || !me || !navigator.sendBeacon) return;
    var body = JSON.stringify({ entries: keys.map(function (k) { return [k, dirty[k]] }), code: code() });
    try { navigator.sendBeacon('/api/state?beacon=1', new Blob([body], { type: 'application/json' })) } catch (e) {}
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
      unpackHighlights();
      return j.entries ? j.entries.length : 0;
    });
  }

  /* ------------------------------------------------ highlights + Save */
  function hlKeys() {
    var out = [];
    try { for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf(HL) === 0) out.push(k) } } catch (e) {}
    return out;
  }
  /* Bundle this device's highlights into the synced key. Goes through the
     hooked setItem, so the bundle is queued for the server like any write. */
  function packHighlights() {
    var o = {};
    hlKeys().sort().forEach(function (k) { o[k] = lsGet(k) });
    var v = JSON.stringify(o);
    if (v !== lsGet(HL_SAVE)) localStorage.setItem(HL_SAVE, v);
  }
  /* Bring saved highlights back onto a device that does not have them (a new
     phone, or after logging out). Topics this device already has are left
     alone: what is on screen here is the newer copy until it is saved. */
  function unpackHighlights() {
    var o = null; try { o = JSON.parse(lsGet(HL_SAVE) || 'null') } catch (e) {}
    if (!o) return;
    Object.keys(o).forEach(function (k) { if (k.indexOf(HL) === 0 && lsGet(k) === null && o[k]) lsSet(k, o[k]) });
  }
  /* The Save buttons: everything to the record now. Resolves with the time
     it reached the server; rejects when it could not (offline), in which
     case the queue keeps it and sends it once the connection is back. */
  function saveNow() {
    if (!me) return Promise.reject(new Error('not signed in'));
    packHighlights();
    return flushNow().then(function () { return Date.now() });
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

  /* --------------------------------------------------------- the gate */
  /* The app runs only with a resident code. There is no way past this
   * screen without one the server accepts: no skip, no close, and it covers
   * the welcome card too. `manual` is the only exception: a resident who is
   * already linked and taps the menu box to switch codes can say "Not now"
   * and go back to the record they already have. */
  function askForCode(manual) {
    if (document.getElementById('pleEnrol')) return;
    var ov = document.createElement('div');
    ov.id = 'pleEnrol';
    ov.setAttribute('role', 'dialog');
    ov.setAttribute('aria-modal', 'true');
    ov.setAttribute('aria-label', 'Enter your resident code');
    ov.innerHTML = '<div class="pe-card"><div class="pe-k">PLE REAP Medicine</div>' +
      '<h2>Enter your resident code</h2>' +
      '<p>I.M. Handy opens with the code your trainer issued. It links your work ' +
      'to your record, so your progress follows you to another phone or computer.</p>' +
      '<form id="peF" autocomplete="off"><input id="peC" placeholder="XXXX-XXXX" spellcheck="false" ' +
      'autocapitalize="characters" aria-label="Resident code"><button type="submit" id="peB">Continue</button></form>' +
      '<div class="pe-m" id="peM" aria-live="polite"></div>' +
      (manual
        ? '<button type="button" class="pe-skip" id="peS">Not now</button>'
        : '<div class="pe-n">No code yet? Ask your trainer for one.</div>') +
      '</div>';
    var st = document.createElement('style');
    st.textContent = 'html.ple-enrolling .drm-wel{display:none!important}' +
      'html.ple-enrolling,html.ple-enrolling body{overflow:hidden!important}' +
      '#pleEnrol{position:fixed;inset:0;z-index:100001;background:#0B0E14;display:grid;place-items:center;padding:24px}' +
      '#pleEnrol .pe-card{width:min(430px,calc(100vw - 48px));box-sizing:border-box;text-align:center;background:#141924;border:1px solid #2A3242;border-radius:18px;padding:30px 26px;color:#E8ECF4;font-family:system-ui,sans-serif}' +
      '#pleEnrol .pe-k{font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#F2C14E}' +
      '#pleEnrol h2{margin:6px 0 10px;font-size:1.4rem}' +
      '#pleEnrol p{margin:0 0 18px;font-size:.88rem;line-height:1.6;color:#9AA6BC}' +
      '#pleEnrol form{display:flex;gap:8px}' +
      '#pleEnrol input{flex:1;min-width:0;padding:11px 13px;border-radius:11px;border:1px solid #2A3242;background:#0B0E14;color:#E8ECF4;font:inherit;letter-spacing:.12em;text-align:center;text-transform:uppercase}' +
      '#pleEnrol button[type=submit]{padding:11px 18px;border-radius:11px;border:0;cursor:pointer;font-weight:700;background:#F2C14E;color:#0B0E14}' +
      '#pleEnrol button[type=submit][disabled]{opacity:.6;cursor:wait}' +
      '#pleEnrol .pe-m{min-height:20px;margin-top:12px;font-size:.84rem;color:#B04A42}' +
      '#pleEnrol .pe-n{margin-top:14px;font-size:.8rem;color:#6E7A90}' +
      '#pleEnrol .pe-skip{margin-top:16px;background:none;border:0;color:#9AA6BC;font-size:.8rem;text-decoration:underline;cursor:pointer}';
    document.head.appendChild(st); document.body.appendChild(ov);
    document.documentElement.classList.add('ple-enrolling');
    function shut() { ov.remove(); st.remove(); document.documentElement.classList.remove('ple-enrolling') }
    var f = ov.querySelector('#peF'), c = ov.querySelector('#peC'), m = ov.querySelector('#peM'),
        b = ov.querySelector('#peB');
    c.focus();
    f.addEventListener('submit', function (e) {
      e.preventDefault();
      var v = c.value.trim().toUpperCase();
      if (!v) { m.style.color = '#B04A42'; m.textContent = 'Enter the code.'; return }
      m.style.color = '#9AA6BC'; m.textContent = 'Checking…'; b.disabled = true;
      api('/api/enrol', { method: 'POST', body: { code: v } }).then(function (j) {
        var switched = code() && code() !== v;
        lsSet(K_CODE, v); lsSet(K_WHO, JSON.stringify(j.resident));
        if (switched) lsSet(K_SINCE, '0');               /* a new record: pull all of it */
        me = j.resident; shut(); paintLink(); start();
      }).catch(function (err) {
        b.disabled = false; m.style.color = '#B04A42';
        m.textContent = err.status ? err.message : 'Could not reach the server. Check your connection and try again.';
      });
    });
    var skip = ov.querySelector('#peS');
    if (skip) skip.addEventListener('click', shut);
  }

  /* The menu box: who this device is linked to, and the way out. */
  function paintLink() {
    var rail = document.getElementById('rail');
    if (!rail) return;
    var row = document.getElementById('pleLink');
    if (!row) {
      row = document.createElement('div');
      row.id = 'pleLink';
      var st = document.createElement('style');
      st.textContent =
        '#pleLink{display:flex;align-items:center;gap:10px;width:calc(100% - 28px);box-sizing:border-box;' +
        'margin:10px 14px 18px;padding:10px 12px;border-radius:11px;border:1px solid #2A3242;' +
        'background:#141924;color:#E8ECF4;font-size:12.5px;line-height:1.45}' +
        '#pleLink .pl-who{flex:1;min-width:0}' +
        '#pleLink b{display:block;font-size:12.5px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
        '#pleLink span{color:#9AA6BC;font-size:11.5px}' +
        '#pleLink.on{border-color:#2F6B45}' +
        '#pleLink.on b{color:#8FE0AC}' +
        '#pleLink button{flex:none;padding:7px 11px;border-radius:9px;border:1px solid #3C4760;' +
        'background:transparent;color:#E8ECF4;font:inherit;font-size:12px;font-weight:700;cursor:pointer}' +
        '#pleLink button:hover{border-color:#B04A42;color:#F2B8B2}' +
        '#pleLink button[disabled]{opacity:.6;cursor:wait}' +
        /* the floating Navigator sits over the bottom of the phone menu */
        '@media (max-width:900px){#pleLink{margin-bottom:88px}}';
      document.head.appendChild(st);
      rail.appendChild(row);
    }
    if (me && me.name) {
      row.className = 'on';
      row.innerHTML = '<div class="pl-who"><b>' + String(me.name).replace(/[<&]/g, '') + '</b>' +
        '<span>Signed in · progress saved to your record</span></div>' +
        '<button type="button" id="pleOut">Log out</button>';
      row.querySelector('#pleOut').addEventListener('click', function () { logout(this) });
    } else {
      row.className = '';
      row.innerHTML = '<div class="pl-who"><b>Not signed in</b><span>Enter your resident code to continue.</span></div>';
    }
  }

  /* Log out: save what has not reached the server yet, then take this
   * resident's work off the device. Everything under the app's prefix is a
   * mirror of their record, so it comes back in full when they sign in
   * again, here or anywhere. Device settings outside the prefix stay. */
  function logout(btn) {
    if (!window.confirm('Log out of I.M. Handy?\n\nYour progress is saved to your record and comes back when you sign in again.')) return;
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…' }
    try { packHighlights() } catch (e) {}
    flushNow().then(finish, function () {
      if (window.confirm('Your latest changes could not be saved (no connection).\n\nLog out anyway? Anything not yet saved on this device will be lost.')) finish();
      else if (btn) { btn.disabled = false; btn.textContent = 'Log out' }
    });
    function finish() {
      clearTimeout(poll); me = null; dirty = {};
      var gone = [];
      try { for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf(PREFIX) === 0) gone.push(k) } } catch (e) {}
      gone.forEach(lsDel); hlKeys().forEach(lsDel);
      lsDel(K_CODE); lsDel(K_WHO); lsDel(K_SINCE);
      try { sessionStorage.clear() } catch (e) {}
      location.replace(location.pathname + location.search);   /* a clean start, at the sign-in screen */
    }
  }

  /* How often to ask the server anything.
   *
   * The Workers free plan allows 100,000 requests a day for the whole
   * account. A flat four-second poll is 7,200 requests per resident per
   * eight-hour day, so fourteen residents with the app open would exhaust
   * it and every query would start failing. Poll fast only while a station
   * is actually running and the resident is looking at it; otherwise drift
   * out to a minute, and stop altogether when the tab is hidden.
   *
   * 50 residents idling all day is then about 24,000 requests, and a
   * ten-minute station costs 150.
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
  function start() {
    pull().catch(function () {});
    clearTimeout(poll);
    beat();
    addEventListener('visibilitychange', function () {
      clearTimeout(poll);
      if (!document.hidden) { pull().catch(function () {}); beat() }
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
    forget: function () {
      lsDel(K_CODE); lsSet(K_WHO, ''); lsSet(K_SINCE, '0');
      me = null; clearTimeout(poll); paintLink(); askForCode(false);
    },
    logout: function () { logout(null) },
    save: saveNow,
    api: api
  };

  function boot() {
    paintLink();
    /* No code, or the blank one older builds stored when someone chose
       "use this device without a code": the app does not open without one. */
    if (!code()) { lsDel(K_CODE); askForCode(false); return }
    api('/api/enrol', { method: 'POST', body: { code: code() } }).then(function (j) {
      me = j.resident; lsSet(K_WHO, JSON.stringify(j.resident)); paintLink(); start();
    }).catch(function (e) {
      if (e.status === 404) {                    /* code removed or deactivated */
        lsDel(K_CODE); lsSet(K_WHO, ''); me = null; paintLink(); askForCode(false);
        return;
      }
      /* The server could not be reached. A device that was already let in
         keeps working on what it has, and syncs when the connection is
         back; a resident is not locked out of their notes by a bad signal. */
      var who = null; try { who = JSON.parse(lsGet(K_WHO) || 'null') } catch (x) {}
      if (who && who.name) { me = who; paintLink(); start() }
      else askForCode(false);
    });
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', boot); else boot();
})();
