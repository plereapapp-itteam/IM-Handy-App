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
  var RAW = Storage.prototype.setItem;                 /* unwrapped, for our own writes */
  var mine = false, dirty = {}, timer = 0, me = null, poll = 0;

  function lsGet(k) { try { return localStorage.getItem(k) } catch (e) { return null } }
  function lsSet(k, v) { try { mine = true; RAW.call(localStorage, k, v) } finally { mine = false } }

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
      return j.entries ? j.entries.length : 0;
    });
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
  function askForCode() {
    var ov = document.createElement('div');
    ov.id = 'pleEnrol';
    ov.innerHTML = '<div class="pe-card"><div class="pe-k">PLE REAP Medicine</div>' +
      '<h2>Enter your resident code</h2>' +
      '<p>I.M. Handy is for enrolled residents. Enter the code your trainer gave you; ' +
      'you only do this once on each device, and your progress follows you.</p>' +
      '<form id="peF" autocomplete="off"><input id="peC" placeholder="XXXX-XXXX" spellcheck="false" ' +
      'autocapitalize="characters"><button type="submit" id="peB">Continue</button></form>' +
      '<div class="pe-m" id="peM"></div>' +
      '<div class="pe-note">No code yet? Ask your trainer for one.</div></div>';
    var st = document.createElement('style');
    st.textContent = '#pleEnrol{position:fixed;inset:0;z-index:2147483647;background:#0B0E14;display:grid;place-items:center;padding:24px}' +
      '#pleEnrol .pe-card{width:min(430px,100%);text-align:center;background:#141924;border:1px solid #2A3242;border-radius:18px;padding:30px 26px;color:#E8ECF4;font-family:system-ui,sans-serif}' +
      '#pleEnrol .pe-k{font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#F2C14E}' +
      '#pleEnrol h2{margin:6px 0 10px;font-size:1.4rem}' +
      '#pleEnrol p{margin:0 0 18px;font-size:.88rem;line-height:1.6;color:#9AA6BC}' +
      '#pleEnrol form{display:flex;gap:8px}' +
      '#pleEnrol input{flex:1;min-width:0;padding:11px 13px;border-radius:11px;border:1px solid #2A3242;background:#0B0E14;color:#E8ECF4;font:inherit;letter-spacing:.12em;text-align:center;text-transform:uppercase}' +
      '#pleEnrol button[type=submit]{padding:11px 18px;border-radius:11px;border:0;cursor:pointer;font-weight:700;background:#F2C14E;color:#0B0E14}' +
      '#pleEnrol .pe-m{min-height:20px;margin-top:12px;font-size:.84rem;color:#B04A42}' +
      '#pleEnrol .pe-note{margin-top:14px;font-size:.8rem;color:#6B7690}';
    document.head.appendChild(st); document.body.appendChild(ov);
    /* The app opens its own pop-ups (welcome, tours) at the top z-index too.
       Until the resident is enrolled, keep this screen the last thing in the
       page so it always sits above them. */
    var keepTop = new MutationObserver(function () {
      if (ov.parentNode && document.body.lastElementChild !== ov) document.body.appendChild(ov);
    });
    keepTop.observe(document.body, { childList: true });
    var close = function () { keepTop.disconnect(); ov.remove(); st.remove() };
    var f = ov.querySelector('#peF'), c = ov.querySelector('#peC'), m = ov.querySelector('#peM');
    c.focus();
    f.addEventListener('submit', function (e) {
      e.preventDefault();
      var v = c.value.trim().toUpperCase();
      if (!v) { m.textContent = 'Enter the code.'; return }
      m.style.color = '#9AA6BC'; m.textContent = 'Checking…';
      api('/api/enrol', { method: 'POST', body: { code: v } }).then(function (j) {
        lsSet(K_CODE, v); lsSet(K_WHO, JSON.stringify(j.resident));
        me = j.resident; close();
        start();
      }).catch(function (err) { m.style.color = '#B04A42'; m.textContent = err.message });
    });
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
    forget: function () { lsSet(K_CODE, ''); lsSet(K_WHO, ''); lsSet(K_SINCE, '0'); me = null; clearInterval(poll); },
    api: api
  };

  function boot() {
    /* a code is required: no code, no app */
    if (!code()) { askForCode(); return }
    api('/api/enrol', { method: 'POST', body: { code: code() } }).then(function (j) {
      me = j.resident; lsSet(K_WHO, JSON.stringify(j.resident)); start();
    }).catch(function (e) {
      if (e.status === 404) { lsSet(K_CODE, ''); askForCode() }   /* roster changed */
    });
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', boot); else boot();
})();
