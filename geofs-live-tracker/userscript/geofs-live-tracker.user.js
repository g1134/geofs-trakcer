// ==UserScript==
// @name         GeoFS Sky Tracker
// @namespace    https://geofs-sky-tracker.local/
// @version      1.6.0
// @description  Track your GeoFS flight live on a FlightRadar-style website. Your GeoFS flight plan as the route, ACARS messages, mid-flight edits, ICAO airports, flight-plan auto-fill.
// @author       GeoFS Sky Tracker
// @match        https://*/geofs.php*
// @match        https://www.geo-fs.com/geofs.php*
// @inject-into  content
// @run-at       document-idle
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      __SERVER_HOST__
// @connect      localhost
// @connect      *
// @downloadURL  __SERVER_URL__/geofs-live-tracker.user.js
// @updateURL    __SERVER_URL__/geofs-live-tracker.user.js
// ==/UserScript==

(function () {
  'use strict';


  // ---------- remote control: the only GeoFS functions this script ever calls ----------
  // Runs a command that the pilot's own signed-in radar profile sent. Fixed list, every value range checked.
  // ES5 on purpose: on the iPad this function's source is copied into the page itself.
  function execCmd(g, c, cmd, val, onGround) {
    var NO = function (m) { return { ok: false, msg: m }; };
    var OK = function (m) { return { ok: true, msg: m }; };
    var ap = g && g.autopilot, st = c && c.setters, n = Math.round(Number(val));
    function apCall(name, lo, hi, text, fix) {
      if (!ap || typeof ap[name] !== 'function') return NO('The autopilot is not available right now.');
      if (val === '' || val == null || !isFinite(n) || n < lo || n > hi) return NO(text + ' must be ' + lo + ' to ' + hi + '.');
      ap[name](fix ? fix(n) : n);
      return OK(text + ' set to ' + (fix ? fix(n) : n) + '.');
    }
    function press(name, label) {
      var s = st && st[name];
      if (!s || typeof s.set !== 'function') return NO(label + ' is not available on this aircraft.');
      s.set();
      return OK(label + '.');
    }
    try {
      switch (cmd) {
        case 'ap_on': if (!ap || typeof ap.turnOn !== 'function') return NO('The autopilot is not available right now.'); if (!ap.on) ap.turnOn(); return OK('Autopilot on.');
        case 'ap_off': if (!ap || typeof ap.turnOff !== 'function') return NO('The autopilot is not available right now.'); if (ap.on) ap.turnOff(); return OK('Autopilot off.');
        case 'ap_heading': return apCall('setHeading', 0, 360, 'Heading', function (x) { return x % 360; });
        case 'ap_altitude': return apCall('setAltitude', 0, 60000, 'Altitude');
        case 'ap_speed': return apCall('setKias', 40, 700, 'Speed');
        case 'ap_vs': return apCall('setClimbrate', -6000, 6000, 'Vertical speed');
        case 'gear_toggle': if (onGround) return NO('The landing gear is locked while you are on the ground.'); return press('setGear', 'Landing gear toggled');
        case 'flaps_up': return press('setFlapsUp', 'Flaps up one step');
        case 'flaps_down': return press('setFlapsDown', 'Flaps down one step');
        case 'airbrakes_toggle': return press('setAirbrakes', 'Speed brakes toggled');
        case 'parking_brake_toggle': if (!onGround) return NO('The parking brake only works on the ground.'); return press('toggleParkingBrake', 'Parking brake toggled');
        default: return NO('Unknown command.');
      }
    } catch (e) { return NO('GeoFS refused it: ' + (e && e.message ? e.message : 'error')); }
  }

  // ---------- compatibility layer ----------
  // Desktop Tampermonkey/Violentmonkey provide unsafeWindow, GM_getValue, GM_setValue and GM_xmlhttpRequest.
  // The iPad "Userscripts" app provides only the promise based GM.* calls, and its scripts live in an isolated
  // world that cannot see GeoFS's own variables. This layer fills those gaps so the same script runs in both.
  const HAS_UW = typeof unsafeWindow !== 'undefined';
  const gmCache = {};
  const gmGet = (k) => (typeof GM_getValue === 'function' ? GM_getValue(k) : gmCache[k]);
  const gmSet = (k, v) => {
    if (typeof GM_setValue === 'function') return GM_setValue(k, v);
    gmCache[k] = v;
    try { if (typeof GM !== 'undefined' && GM.setValue) GM.setValue(k, v); } catch (e) { /* ignore */ }
  };
  function gmXhr(d) {
    if (typeof GM_xmlhttpRequest === 'function') return GM_xmlhttpRequest(d);
    if (typeof GM !== 'undefined' && GM.xmlHttpRequest) {
      try { return GM.xmlHttpRequest(d); } catch (e) { /* fall through to fetch */ }
    }
    // last resort: the server allows cross-origin requests
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = d.timeout ? setTimeout(() => { if (ctl) ctl.abort(); if (d.ontimeout) d.ontimeout(); }, d.timeout) : null;
    fetch(d.url, { method: d.method || 'GET', headers: d.headers, body: d.data, signal: ctl ? ctl.signal : undefined, keepalive: true })
      .then((r) => r.text().then((t) => { clearTimeout(timer); if (d.onload) d.onload({ status: r.status, responseText: t }); }))
      .catch(() => { clearTimeout(timer); if (d.onerror) d.onerror(); });
  }

  // Page bridge: a small script placed in the page itself copies the numbers we need out of `geofs` and posts them
  // to this script. The only thing sent back is a remote-control command from the pilot's own radar profile, which
  // the bridge checks against the fixed list in execCmd above.
  function makePageMirror() {
    const TAG = '__geofsSkyBridge';
    let snap;
    let lastAt = 0;
    const waiting = {};
    let cmdSeq = 0;
    window.addEventListener('message', (e) => {
      if (e.source !== window || !e.data) return;
      if (e.data.tag === TAG + 'res') { const w = waiting[e.data.id]; if (w) { delete waiting[e.data.id]; w(e.data.res); } return; }
      if (e.data.tag !== TAG) return;
      snap = e.data.geofs; lastAt = Date.now();
    });
    const exec = (cmd, val, onGround) => new Promise((resolve) => {
      const id = ++cmdSeq;
      const t = setTimeout(() => { delete waiting[id]; resolve({ ok: false, msg: 'GeoFS did not answer.' }); }, 4000);
      waiting[id] = (r) => { clearTimeout(t); resolve(r || { ok: false, msg: 'No answer.' }); };
      window.postMessage({ tag: TAG + 'cmd', id, cmd, value: val, onGround: !!onGround }, window.location.origin);
    });
    const bridge = '(function(){var execCmd=' + execCmd.toString() + ';(' + function (TAG) {
      window.addEventListener('message', function (e) {
        if (e.source !== window || !e.data || e.data.tag !== TAG + 'cmd') return;
        var d = e.data, r;
        try { r = execCmd(window.geofs, window.controls, String(d.cmd), d.value, d.onGround === true); } catch (x) { r = { ok: false, msg: 'GeoFS refused it.' }; }
        window.postMessage({ tag: TAG + 'res', id: d.id, res: r }, window.location.origin);
      });
      var clone = function (v, depth) {
        if (v == null || typeof v === 'function') return undefined;
        if (typeof v !== 'object') return v;
        if (v.nodeType || depth > 4) return undefined;
        var out, i, n = 0, k, c;
        if (Array.isArray(v)) { out = []; for (i = 0; i < v.length && i < 3000; i++) { c = clone(v[i], depth + 1); if (c !== undefined) out.push(c); } return out; }
        out = {};
        try { for (k in v) { if (++n > 25) break; try { c = clone(v[k], depth + 1); } catch (e) { continue; } if (c !== undefined) out[k] = c; } } catch (e) { /* ignore */ }
        return out;
      };
      setInterval(function () {
        try {
          var g = window.geofs;
          if (!g) return;
          var inst = g.aircraft && g.aircraft.instance;
          var o = {};
          if (inst && inst.llaLocation) {
            o.aircraft = { instance: {
              llaLocation: [inst.llaLocation[0], inst.llaLocation[1], inst.llaLocation[2]],
              groundContact: typeof inst.groundContact === 'boolean' ? inst.groundContact : undefined,
              aircraftRecord: { name: (inst.aircraftRecord && inst.aircraftRecord.name) || '' } } };
          }
          var v = g.animation && g.animation.values;
          if (v) { o.animation = { values: {}, }; ['altitude', 'kias', 'groundSpeedKnt', 'verticalSpeed', 'heading360', 'groundContact', 'haglFeet'].forEach(function (k) { if (typeof v[k] !== 'undefined') o.animation.values[k] = v[k]; }); }
          var ap = g.autopilot;
          if (ap) o.autopilot = { on: !!ap.on, heading: ap.heading, altitude: ap.altitude, kias: ap.kias, climbrate: ap.climbrate };
          if (g.userRecord) o.userRecord = { callsign: g.userRecord.callsign, name: g.userRecord.name };
          var fp = g.flightPlan;
          if (!fp) { for (var k in g) { if (/flight.?plan|route/i.test(k) && g[k] && typeof g[k] === 'object') { fp = g[k]; break; } } }
          if (fp) o.flightPlan = clone(fp, 0);
          window.postMessage({ tag: TAG, geofs: o }, window.location.origin);
        } catch (e) { /* ignore */ }
      }, 500);
    }.toString() + ')(' + JSON.stringify(TAG) + ');})();';
    try {
      const el = document.createElement('script');
      el.textContent = bridge;
      (document.head || document.documentElement).appendChild(el);
      el.remove();
    } catch (e) { /* page refused the script; the panel will say GeoFS is not ready */ }
    return {
      get geofs() { return Date.now() - lastAt < 5000 ? snap : undefined; },
      get __geofsRadarLoaded() { return window.__geofsRadarLoaded; },
      set __geofsRadarLoaded(v) { window.__geofsRadarLoaded = v; },
      exec,
      addEventListener: (...a) => window.addEventListener(...a),
      localStorage: window.localStorage,
    };
  }

  async function boot() {
    if (typeof GM_getValue !== 'function' && typeof GM !== 'undefined' && GM.getValue) {
      try { const names = GM.listValues ? await GM.listValues() : ['key', 'serverOverride']; for (const k of names) gmCache[k] = await GM.getValue(k); } catch (e) { /* start fresh */ }
    }
    main();
  }

  function main() {

  const DEFAULT_SERVER = '__SERVER_URL__';
  const LOG = '[GeoFS Sky Tracker]';
  const W = HAS_UW ? unsafeWindow : makePageMirror();   // the real GeoFS page (has `geofs`)
  if (W.__geofsRadarLoaded) return;
  W.__geofsRadarLoaded = true;

  // ---------- storage ----------
  const get = (k, d) => { try { const v = gmGet(k); return v === undefined ? d : v; } catch (e) { return d; } };
  const set = (k, v) => { try { gmSet(k, v); } catch (e) { /* ignore */ } };

  function randomKey() {
    const a = new Uint8Array(24);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  let key = get('key', '');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) { key = randomKey(); set('key', key); }   // identifies this pilot; never shown

  const cleanUrl = (u) => String(u || '').trim().replace(/\/+$/, '');
  const validUrl = (u) => /^https?:\/\/[^\s/]+/i.test(u) && !u.includes('__');
  let server = cleanUrl(get('serverOverride', '')) || cleanUrl(DEFAULT_SERVER);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- GeoFS telemetry ----------
  const R_NM = 3440.065;
  const rad = (d) => (d * Math.PI) / 180;
  const deg = (r) => (r * 180) / Math.PI;
  function distNm(la1, lo1, la2, lo2) {
    const a = Math.sin(rad(la2 - la1) / 2) ** 2 + Math.cos(rad(la1)) * Math.cos(rad(la2)) * Math.sin(rad(lo2 - lo1) / 2) ** 2;
    return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  function bearing(la1, lo1, la2, lo2) {
    const y = Math.sin(rad(lo2 - lo1)) * Math.cos(rad(la2));
    const x = Math.cos(rad(la1)) * Math.sin(rad(la2)) - Math.sin(rad(la1)) * Math.cos(rad(la2)) * Math.cos(rad(lo2 - lo1));
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }
  const num = (x) => (typeof x === 'number' && isFinite(x) ? x : null);
  const numish = (x) => (typeof x === 'string' && x.trim() !== '' ? num(Number(x)) : num(x));
  // trust the game's own number unless it disagrees wildly with what the position history says (unit mix-ups)
  function reconcile(api, derived, absTol, relTol) {
    if (api == null) return derived;
    if (derived == null) return api;
    return Math.abs(api - derived) > Math.max(absTol, relTol * Math.abs(derived)) ? derived : api;
  }

  let prev = null; // { t, lat, lon, alt }
  function geofsReady() {
    const g = W.geofs;
    return !!(g && g.aircraft && g.aircraft.instance && g.aircraft.instance.llaLocation && isFinite(g.aircraft.instance.llaLocation[0]));
  }
  function groundFlag(inst, v) {
    if (typeof inst.groundContact === 'boolean') return inst.groundContact;
    const gc = v.groundContact;
    return gc != null ? !!gc : (num(v.haglFeet) != null ? v.haglFeet < 3 : false);
  }
  /** Where the aircraft is right now, without touching the speed history. */
  function peek() {
    if (!geofsReady()) return null;
    const g = W.geofs, inst = g.aircraft.instance, v = (g.animation && g.animation.values) || {};
    return { lat: inst.llaLocation[0], lon: inst.llaLocation[1], onGround: groundFlag(inst, v) };
  }
  function readTelemetry(includePilot) {
    if (!geofsReady()) return null;
    const g = W.geofs, inst = g.aircraft.instance;
    const v = (g.animation && g.animation.values) || {};
    const lla = inst.llaLocation;
    const t = Date.now();
    const lat = lla[0], lon = lla[1];
    let alt = num(v.altitude);                       // feet MSL
    if (alt == null) alt = lla[2] * 3.28084;

    let dGs = null, dVs = null, dHdg = null;
    if (prev && t - prev.t >= 800) {
      const dtH = (t - prev.t) / 3.6e6;
      const d = distNm(prev.lat, prev.lon, lat, lon);
      dGs = d / dtH;
      dVs = (alt - prev.alt) / ((t - prev.t) / 60000);
      if (d > 0.005) dHdg = bearing(prev.lat, prev.lon, lat, lon);
    }
    if (!prev || t - prev.t >= 800) prev = { t, lat, lon, alt };

    const gs = reconcile(num(v.groundSpeedKnt), dGs, 30, 0.25);
    const vs = reconcile(num(v.verticalSpeed), dVs, 600, 0.6);
    let hdg = num(v.heading360);
    if (hdg == null) hdg = dHdg;

    let pilot = '';
    if (includePilot) { try { pilot = (g.userRecord && (g.userRecord.callsign || g.userRecord.name)) || ''; } catch (e) { /* ignore */ } }
    return {
      lat: +lat.toFixed(5), lon: +lon.toFixed(5), alt: Math.round(alt),
      gs: gs == null ? null : Math.round(gs), ias: num(v.kias) == null ? null : Math.round(v.kias),
      vs: vs == null ? null : Math.round(vs), hdg: hdg == null ? null : Math.round(hdg),
      onGround: !!groundFlag(inst, v), aircraft: (inst.aircraftRecord && inst.aircraftRecord.name) || '', pilot,
    };
  }

  // ---------- GeoFS flight plan (read only: this never calls any GeoFS function) ----------
  // GeoFS flight plans are lists of waypoints: { ident, type, lat, lon, alt ... }.
  // The first one has type "DPT" and the last "DST", and their ident is the airport ICAO code.
  function safe(o, k) { try { return o[k]; } catch (e) { return undefined; } }
  function normWp(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
    let lat = numish(o.lat !== undefined ? o.lat : o.latitude);
    let lon = numish(o.lon !== undefined ? o.lon : (o.lng !== undefined ? o.lng : o.longitude));
    if (lat == null || lon == null) {
      const c = o.coords || o.coordinates || o.location || o.lla || o.position;
      if (Array.isArray(c) && c.length >= 2) { lat = numish(c[0]); lon = numish(c[1]); }
      else if (c && typeof c === 'object') { lat = numish(c.lat !== undefined ? c.lat : c.latitude); lon = numish(c.lon !== undefined ? c.lon : (c.lng !== undefined ? c.lng : c.longitude)); }
    }
    if (lat == null || lon == null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    const ident = String(o.ident != null ? o.ident : (o.id != null ? o.id : (o.name != null ? o.name : (o.icao != null ? o.icao : '')))).toUpperCase().trim();
    const type = String(o.type != null ? o.type : (o.kind != null ? o.kind : '')).toUpperCase().trim();
    return { ident, type, lat, lon };
  }
  const PRIMARY_KEYS = ['waypointArray', 'waypoints', 'route', 'plan', 'points'];
  function findList(v, depth) {
    if (v == null || depth > 3) return null;
    if (typeof v === 'string') {
      if (v.length > 2e6 || !/^\s*[\[{]/.test(v)) return null;
      try { return findList(JSON.parse(v), depth + 1); } catch (e) { return null; }
    }
    if (Array.isArray(v)) {
      const list = [];
      for (const x of v.slice(0, 3000)) { const w = normWp(x); if (w) list.push(w); }
      return list.length >= 2 ? list : null;
    }
    if (typeof v !== 'object' || v.nodeType) return null;
    for (const k of PRIMARY_KEYS) { if (k in v) { const l = findList(safe(v, k), depth + 1); if (l) return l; } }
    let n = 0;
    for (const k of Object.keys(v)) {
      if (PRIMARY_KEYS.includes(k)) continue;
      if (++n > 20) break;
      const x = safe(v, k);
      if (x && typeof x === 'object') { const l = findList(x, depth + 1); if (l) return l; }
    }
    return null;
  }
  let planDebugged = false;
  /** The waypoints of the flight plan loaded in GeoFS, or null when there is none (or it cannot be read). */
  function readFlightPlan() {
    const g = W.geofs;
    if (!g) return null;
    const sources = [];
    if (g.flightPlan) sources.push(g.flightPlan);
    else { try { for (const k of Object.keys(g)) if (/flight.?plan|route/i.test(k) && g[k] && typeof g[k] === 'object') sources.push(g[k]); } catch (e) { /* ignore */ } }
    for (const s of sources) { const l = findList(s, 0); if (l) return l; }
    if (!sources.length) {                      // last resort: a plan GeoFS keeps in the browser's storage
      try {
        const ls = W.localStorage;
        for (let i = 0; i < ls.length; i++) { const k = ls.key(i); if (/flight.?plan/i.test(k)) { const l = findList(ls.getItem(k), 0); if (l) return l; } }
      } catch (e) { /* ignore */ }
    }
    if (!planDebugged && g.flightPlan) {        // help diagnose: what does this GeoFS version call its parts?
      planDebugged = true;
      try { console.info(LOG, 'GeoFS flight plan object found but no waypoint list was recognised. Keys:', Object.keys(g.flightPlan)); } catch (e) { /* ignore */ }
    }
    return null;
  }

  // ---------- server calls ----------
  function api(method, path, body) {
    return new Promise((resolve) => {
      gmXhr({
        method, url: server + path, timeout: 8000,
        headers: { 'Content-Type': 'application/json' },
        data: body ? JSON.stringify(body) : undefined,
        onload: (r) => { let j = null; try { j = JSON.parse(r.responseText); } catch (e) { /* not json */ } resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, json: j }); },
        onerror: () => resolve({ ok: false, status: 0, json: null }),
        ontimeout: () => resolve({ ok: false, status: 0, json: null }),
      });
    });
  }
  // airport lookups: info object, null = no such airport, undefined = could not ask
  const aptCache = new Map();
  async function airportInfo(code) {
    if (aptCache.has(code)) return aptCache.get(code) || null;
    const r = await api('GET', '/api/airport/' + encodeURIComponent(code));
    if (r.ok && r.json) { aptCache.set(code, r.json); return r.json; }
    if (r.status === 404) { aptCache.set(code, false); return null; }
    return undefined;
  }
  const nearCache = new Map();
  async function nearestAirport(lat, lon, maxNm) {
    const k = lat.toFixed(2) + ',' + lon.toFixed(2) + ',' + maxNm;
    if (nearCache.has(k)) return nearCache.get(k);
    const r = await api('GET', '/api/nearest-airport?lat=' + lat.toFixed(5) + '&lon=' + lon.toFixed(5) + '&max=' + maxNm);
    if (r.ok && r.json) { nearCache.set(k, r.json); return r.json; }
    if (r.status === 404) { nearCache.set(k, null); return null; }
    return undefined;
  }

  // ---------- UI ----------
  const CSS = `
  #gfr-root{position:fixed;z-index:2147483000;font:13px/1.45 Inter,-apple-system,"SF Pro Text","Segoe UI",system-ui,Roboto,sans-serif;color:#fff;-webkit-font-smoothing:antialiased}
  #gfr-root *{box-sizing:border-box}
  #gfr-root [hidden]{display:none!important}
  #gfr-pill{display:flex;align-items:center;gap:8px;height:38px;padding:0 16px 0 14px;border-radius:999px;border:1px solid rgba(255,255,255,.14);background:rgba(22,36,78,.72);-webkit-backdrop-filter:blur(16px) saturate(1.15);backdrop-filter:blur(16px) saturate(1.15);color:#fff;cursor:pointer;font:inherit;font-weight:600}
  #gfr-pill:hover{background:rgba(44,64,120,.8)}
  #gfr-dot{width:9px;height:9px;border-radius:50%;background:#94a7cc}
  #gfr-root[data-state=live] #gfr-dot{background:#8be3b8}
  #gfr-root[data-state=error] #gfr-dot{background:#ff7b6e}
  #gfr-root[data-state=wait] #gfr-dot{background:#ffc989}
  #gfr-panel{max-height:calc(100vh - 16px);overflow-y:auto;width:312px;max-width:calc(100vw - 16px);padding:16px;border-radius:26px;border:1px solid rgba(255,255,255,.12);background:linear-gradient(180deg,rgba(14,24,56,.88),rgba(26,48,104,.82));-webkit-backdrop-filter:blur(20px) saturate(1.15);backdrop-filter:blur(20px) saturate(1.15);scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.25) transparent}
  #gfr-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;cursor:grab;user-select:none}
  #gfr-head b{font-size:15px;font-weight:700;letter-spacing:-.01em}
  #gfr-x{width:30px;height:30px;border:1px solid rgba(255,255,255,.12);border-radius:50%;background:rgba(255,255,255,.08);color:#cfdaf2;cursor:pointer;font-size:17px;line-height:1}
  #gfr-x:hover{background:rgba(255,255,255,.18);color:#fff}
  .gfr-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
  .gfr-f{display:grid;gap:4px;min-width:0}
  .gfr-f span{color:#94a7cc;font-size:12px}
  .gfr-f input{width:100%;height:36px;padding:0 12px;border-radius:14px;border:1px solid rgba(255,255,255,.18);background:rgba(6,11,26,.45);color:#fff;font:600 14px "JetBrains Mono",ui-monospace,Menlo,Consolas,monospace;text-transform:uppercase;outline:0}
  .gfr-f input::placeholder{color:#6f82aa}
  .gfr-f input:focus{border-color:#fff}
  .gfr-f input.dirty{border-color:#a9c1ff;background:rgba(120,150,230,.22)}
  .gfr-f input.bad{border-color:#ff7b6e}
  .gfr-f small{min-height:16px;color:#94a7cc;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .gfr-f small.bad{color:#ff9a8f}
  .gfr-opt{display:flex;align-items:center;gap:8px;margin:10px 0 0;color:#cfdaf2;cursor:pointer}
  .gfr-opt input{accent-color:#fff}
  #gfr-plan{display:block;min-height:16px;margin:1px 0 0 24px;color:#94a7cc;font-size:11px}
  #gfr-adv{margin-top:8px;color:#94a7cc}
  #gfr-adv summary{cursor:pointer}
  #gfr-adv .gfr-f{margin-top:6px}
  #gfr-adv input{text-transform:none;font-weight:400;font-size:12px}
  #gfr-adv #gfr-linkcode{text-transform:uppercase;font-family:ui-monospace,Consolas,monospace;font-weight:700;letter-spacing:.14em}
  #gfr-linkrow{display:grid;grid-template-columns:1fr auto;gap:6px;align-items:center}
  #gfr-linkbtn{height:36px;padding:0 14px;border:1px solid rgba(255,255,255,.22);border-radius:999px;background:rgba(255,255,255,.1);color:#fff;font:600 12px inherit;font-family:inherit;cursor:pointer}
  #gfr-linkbtn:hover:not(:disabled){background:rgba(255,255,255,.2)}
  #gfr-linkbtn:disabled{opacity:.5;cursor:default}
  #gfr-linkst{display:block;margin-top:4px;min-height:15px;font-size:11px;line-height:1.35;color:#94a7cc;white-space:normal;overflow:visible;text-overflow:clip}
  #gfr-rchint{display:block;margin:4px 0 0 24px;font-size:11px;line-height:1.35;color:#94a7cc;white-space:normal}
  #gfr-rchint.ok{color:#8be3b8}#gfr-rchint.bad{color:#ffb3aa}
  #gfr-linkst.ok{color:#8be3b8}#gfr-linkst.bad{color:#ffb3aa}
  #gfr-dirty{margin-top:8px;color:#a9c1ff;font-size:11px}
  .gfr-btns{display:grid;gap:8px;margin-top:12px}
  #gfr-go{width:100%;height:42px;border:0;border-radius:999px;background:#fff;color:#0a1226;font-weight:700;font-size:14px;font-family:inherit;cursor:pointer}
  #gfr-go:hover{background:#e6edff}
  #gfr-go:disabled{background:rgba(255,255,255,.14);color:#94a7cc;cursor:default}
  #gfr-stop{width:100%;height:36px;border:1px solid rgba(255,255,255,.18);border-radius:999px;background:rgba(255,255,255,.07);color:#e3ebf8;font:inherit;font-weight:500;cursor:pointer}
  #gfr-stop:hover{background:rgba(255,255,255,.16);color:#fff}
  #gfr-status{margin-top:10px;min-height:36px;color:#cfdaf2}
  #gfr-status.bad{color:#ff9a8f}
  #gfr-notice{margin-top:6px;padding:9px 12px;border-radius:14px;background:rgba(255,255,255,.1);color:#fff;font-size:12px}
  #gfr-notice.bad{background:rgba(255,123,110,.2);color:#ffd0ca}
  #gfr-acars{margin-top:12px;padding-top:12px;border-top:1px solid rgba(255,255,255,.12)}
  #gfr-acars b{font-size:12px;color:#94a7cc;font-weight:600}
  .gfr-ar{display:grid;grid-template-columns:90px 1fr;gap:6px;margin-top:6px}
  .gfr-ar select,.gfr-ar input{height:36px;border-radius:14px;border:1px solid rgba(255,255,255,.18);background:rgba(6,11,26,.45);color:#fff;padding:0 10px;font:inherit;min-width:0}
  .gfr-ar select option{background:#14224a;color:#fff}
  .gfr-ar input:focus,.gfr-ar select:focus{outline:0;border-color:#fff}
  #gfr-asend{width:100%;height:36px;margin-top:6px;border:1px solid rgba(255,255,255,.22);border-radius:999px;background:rgba(86,120,190,.42);color:#fff;font:inherit;font-weight:600;cursor:pointer}
  #gfr-asend:hover:not(:disabled){background:rgba(110,144,214,.55)}
  #gfr-asend:disabled,.gfr-ar input:disabled,.gfr-ar select:disabled{opacity:.5;cursor:default}
  #gfr-link{display:inline-block;margin-top:4px;color:#a9c1ff;word-break:break-all}
  `;
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const k in attrs || {}) { if (k === 'text') e.textContent = attrs[k]; else e.setAttribute(k, attrs[k]); }
    for (const c of kids) if (c) e.appendChild(c);
    return e;
  }
  const field = (label, id, attrs) => { const i = h('input', Object.assign({ id, autocomplete: 'off', spellcheck: 'false' }, attrs)); const s = h('small', { id: id + '-note' }); return { wrap: h('label', { class: 'gfr-f' }, h('span', { text: label }), i, s), input: i, note: s }; };

  const style = h('style', { text: CSS });
  const root = h('div', { id: 'gfr-root', 'data-state': 'idle' });
  const pill = h('button', { id: 'gfr-pill', type: 'button', 'aria-expanded': 'false' }, h('i', { id: 'gfr-dot' }), h('span', { id: 'gfr-pilltext', text: 'Radar' }));
  const fFlight = field('Flight number', 'gfr-flight', { maxlength: '8', placeholder: 'UAE223' });
  const fSquawk = field('Squawk', 'gfr-squawk', { maxlength: '4', inputmode: 'numeric', placeholder: '2000' });
  const fDep = field('From (ICAO)', 'gfr-dep', { maxlength: '4', placeholder: 'OMDB' });
  const fArr = field('To (ICAO)', 'gfr-arr', { maxlength: '4', placeholder: 'EGLL' });
  const optName = h('input', { type: 'checkbox', id: 'gfr-showname' });
  const optRc = h('input', { type: 'checkbox', id: 'gfr-rc' });
  const rcHint = h('small', { id: 'gfr-rchint' });
  const optPlan = h('input', { type: 'checkbox', id: 'gfr-useplan' });
  const planHintEl = h('small', { id: 'gfr-plan', 'aria-live': 'polite' });
  const fServer = field('Radar website', 'gfr-server', { placeholder: 'https://...' });
  const fCode = h('input', { id: 'gfr-linkcode', maxlength: '6', placeholder: 'ABC234', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Discord link code' });
  const linkBtn = h('button', { id: 'gfr-linkbtn', type: 'button', text: 'Link' });
  const linkSt = h('small', { id: 'gfr-linkst', role: 'status', 'aria-live': 'polite' });
  const linkBox = h('div', { class: 'gfr-f', id: 'gfr-linkbox' }, h('span', { text: 'Link to your Discord profile' }), h('div', { id: 'gfr-linkrow' }, fCode, linkBtn), linkSt);
  const fRate = h('select', { id: 'gfr-rate' }, h('option', { value: '1000', text: 'Every second' }), h('option', { value: '2000', text: 'Every 2 seconds' }), h('option', { value: '5000', text: 'Every 5 seconds' }));
  fRate.style.cssText = 'height:36px;border-radius:14px;border:1px solid rgba(255,255,255,.18);background:rgba(6,11,26,.45);color:#fff;padding:0 10px';
  const go = h('button', { id: 'gfr-go', type: 'submit', text: 'Start tracking' });
  const stopBtn = h('button', { id: 'gfr-stop', type: 'button', text: 'Stop tracking', hidden: '' });
  const dirtyEl = h('div', { id: 'gfr-dirty', text: 'Changes not sent yet. Press Update details.', hidden: '' });
  const status = h('div', { id: 'gfr-status' });
  const noticeEl = h('div', { id: 'gfr-notice', role: 'status', 'aria-live': 'polite', hidden: '' });
  const link = h('a', { id: 'gfr-link', target: '_blank', rel: 'noopener', hidden: '' });
  const closeBtn = h('button', { id: 'gfr-x', type: 'button', 'aria-label': 'Minimise', text: '\u00d7' });
  const head = h('div', { id: 'gfr-head' }, h('b', { text: 'GeoFS Sky Tracker' }), closeBtn);
  const advEl = h('details', { id: 'gfr-adv' }, h('summary', { text: 'Settings' }), fServer.wrap, h('label', { class: 'gfr-f' }, h('span', { text: 'Send updates' }), fRate), linkBox,
    h('label', { class: 'gfr-opt' }, optRc, h('span', { text: 'Allow remote control from my radar profile' })), rcHint);
  const form = h('form', { novalidate: '' },
    h('div', { class: 'gfr-grid' }, fFlight.wrap, fSquawk.wrap, fDep.wrap, fArr.wrap),
    h('label', { class: 'gfr-opt' }, optPlan, h('span', { text: 'Fill airports from my GeoFS flight plan' })),
    planHintEl,
    h('label', { class: 'gfr-opt' }, optName, h('span', { text: 'Show my GeoFS name on the map' })),
    advEl,
    dirtyEl,
    h('div', { class: 'gfr-btns' }, go, stopBtn));
  const aType = h('select', { id: 'gfr-atype', 'aria-label': 'ACARS message type' }, ...['TELEX', 'OPS', 'WEATHER', 'MAINT', 'URGENT'].map((t) => h('option', { value: t, text: t })));
  const aText = h('input', { id: 'gfr-atext', maxlength: '220', placeholder: 'Message to the website', autocomplete: 'off', 'aria-label': 'ACARS message' });
  const aSend = h('button', { id: 'gfr-asend', type: 'submit', text: 'Send ACARS' });
  const aForm = h('form', { id: 'gfr-acars', novalidate: '' }, h('b', { text: 'ACARS message' }), h('div', { class: 'gfr-ar' }, aType, aText), aSend);
  const panel = h('div', { id: 'gfr-panel', hidden: '' }, head, form, status, noticeEl, aForm, link);
  root.append(style, pill, panel);

  // GeoFS listens for keys globally: keep typing in our fields from flying the plane
  for (const ev of ['keydown', 'keyup', 'keypress']) root.addEventListener(ev, (e) => e.stopPropagation());

  // position (draggable, remembered)
  function place(x, y) {
    const maxX = Math.max(0, window.innerWidth - Math.min(root.offsetWidth || 60, 120)), maxY = Math.max(0, window.innerHeight - Math.max(root.offsetHeight || 40, 40) - 8);
    root.style.left = Math.min(Math.max(0, x), maxX) + 'px';
    root.style.top = Math.min(Math.max(0, y), maxY) + 'px';
  }
  const pos = get('pos', null);
  place(pos ? pos.x : 8, pos ? pos.y : Math.round(window.innerHeight * 0.42));
  function makeDraggable(handle) {
    let sx, sy, ox, oy, moved = false, down = false;
    handle.addEventListener('pointerdown', (e) => { if (e.target.closest('#gfr-x')) return; down = true; moved = false; sx = e.clientX; sy = e.clientY; ox = root.offsetLeft; oy = root.offsetTop; handle.setPointerCapture(e.pointerId); });
    handle.addEventListener('pointermove', (e) => { if (!down) return; if (Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) > 4) moved = true; if (moved) place(ox + e.clientX - sx, oy + e.clientY - sy); });
    handle.addEventListener('pointerup', () => { if (down && moved) set('pos', { x: root.offsetLeft, y: root.offsetTop }); down = false; });
    handle.addEventListener('click', (e) => { if (moved) { e.stopImmediatePropagation(); e.preventDefault(); moved = false; } }, true);
  }
  makeDraggable(pill); makeDraggable(head);

  function togglePanel(open) {
    panel.hidden = !open; pill.hidden = open;
    pill.setAttribute('aria-expanded', String(open));
    set('open', open);
  }
  pill.addEventListener('click', () => togglePanel(true));
  closeBtn.addEventListener('click', () => togglePanel(false));

  // restore saved form values
  fFlight.input.value = get('flightNo', '');
  fSquawk.input.value = get('squawk', '');
  fDep.input.value = /^[A-Z]{4}$/.test(get('dep', '')) ? get('dep', '') : '';   // older versions saved 3-letter IATA codes
  fArr.input.value = /^[A-Z]{4}$/.test(get('arr', '')) ? get('arr', '') : '';
  optName.checked = !!get('showName', false);
  optRc.checked = get('rc', false) === true;
  optPlan.checked = get('usePlan', true) !== false;
  fServer.input.value = server;
  fRate.value = String(get('rate', 2000));

  // keep the whole panel on screen when it grows (messages, notices) or the window shrinks
  try { new ResizeObserver(() => place(root.offsetLeft, root.offsetTop)).observe(root); } catch (e) { /* old browser */ }
  window.addEventListener('resize', () => place(root.offsetLeft, root.offsetTop));

  // ---------- state ----------
  let timer = 0, busy = false, tracking = false, paused = false, editing = false, starting = false;
  let lastOk = 0, current = null, unloading = false;
  const touched = { dep: false, arr: false };   // the pilot typed in this box themselves
  const lastPlan = { dep: null, arr: null };    // the airports the flight plan gave us last time

  function setState(state, pillText) { root.dataset.state = state; document.getElementById('gfr-pilltext').textContent = pillText; }
  function say(text, bad) { status.textContent = text; status.className = bad ? 'bad' : ''; }
  let noticeTimer = 0;
  function notice(text, bad, ms) {
    clearTimeout(noticeTimer);
    noticeEl.textContent = text || ''; noticeEl.className = bad ? 'bad' : ''; noticeEl.hidden = !text;
    if (text) noticeTimer = setTimeout(() => { noticeEl.hidden = true; noticeEl.textContent = ''; }, ms || (bad ? 14000 : 9000));
  }
  const sq = (n) => Math.round(n).toLocaleString('en-US');
  const sanitize = (s, re) => s.toUpperCase().replace(re, '');

  function formValues() {
    return {
      flightNo: fFlight.input.value.trim().toUpperCase(),
      squawk: fSquawk.input.value.trim() || '2000',
      dep: fDep.input.value.trim().toUpperCase(),
      arr: fArr.input.value.trim().toUpperCase(),
    };
  }
  function icaoError(code, label) {
    if (/^[A-Z]{3}$/.test(code)) return '"' + code + '" is an IATA code. Enter the ' + label + ' airport as a 4-letter ICAO code, for example OMDB.';
    return 'Enter the ' + label + ' airport as a 4-letter ICAO code, for example OMDB.';
  }
  /** A plain-language reason these details cannot be used, or '' when they are fine. */
  function validate(v) {
    if (!/^[A-Z0-9]{2,8}$/.test(v.flightNo)) return 'Enter a flight number with 2 to 8 letters or digits, for example UAE223.';
    if (!/^[0-7]{4}$/.test(v.squawk)) return 'A squawk code has 4 digits, each from 0 to 7.';
    if (!/^[A-Z]{4}$/.test(v.dep)) return icaoError(v.dep, 'departure');
    if (!/^[A-Z]{4}$/.test(v.arr)) return icaoError(v.arr, 'arrival');
    if (v.dep === v.arr) return 'Departure and arrival must be different airports.';
    return '';
  }
  function saveForm(v) {
    set('flightNo', v.flightNo); set('squawk', v.squawk === '2000' && !fSquawk.input.value.trim() ? '' : v.squawk);
    set('dep', v.dep); set('arr', v.arr); set('showName', optName.checked); set('rate', Number(fRate.value));
  }

  /** While tracking: mark the boxes that differ from what the radar has, and enable Update details. */
  function refreshDirty() {
    const f = formValues();
    const d = tracking && current ? {
      flightNo: f.flightNo !== current.flightNo, squawk: f.squawk !== current.squawk, dep: f.dep !== current.dep, arr: f.arr !== current.arr,
    } : { flightNo: false, squawk: false, dep: false, arr: false };
    fFlight.input.classList.toggle('dirty', d.flightNo);
    fSquawk.input.classList.toggle('dirty', d.squawk);
    fDep.input.classList.toggle('dirty', d.dep);
    fArr.input.classList.toggle('dirty', d.arr);
    const any = d.flightNo || d.squawk || d.dep || d.arr;
    if (tracking) go.disabled = editing || !(any || paused);
    else go.disabled = starting;
    dirtyEl.hidden = !(tracking && any && !editing);
    if (typeof refreshAcars === 'function') refreshAcars();
    return any;
  }

  // typing: tidy up, remember the pilot edited it, and check the airport
  fFlight.input.addEventListener('input', () => { fFlight.input.value = sanitize(fFlight.input.value, /[^A-Z0-9]/gi); refreshDirty(); });
  fSquawk.input.addEventListener('input', () => { fSquawk.input.value = fSquawk.input.value.replace(/[^0-7]/g, ''); refreshDirty(); });
  const airportBoxes = [['dep', fDep], ['arr', fArr]];
  const aptTimers = new Map();
  /** Show the airport's city under the box (at 4 letters), or a hint when it is an IATA code or unknown. */
  function lookupAirport(f, final) {
    const code = f.input.value;
    clearTimeout(aptTimers.get(f));
    f.note.className = ''; f.note.textContent = ''; f.note.title = ''; f.input.classList.remove('bad');
    if (!code || !validUrl(server)) return;
    if (code.length < 3 || (code.length === 3 && !final)) { if (final) { f.note.className = 'bad'; f.note.textContent = 'ICAO codes have 4 letters'; } return; }
    aptTimers.set(f, setTimeout(async () => {
      const r = await api('GET', '/api/airport/' + encodeURIComponent(code));
      if (f.input.value !== code) return;
      if (r.ok && r.json) { f.note.textContent = r.json.city + (r.json.iata ? ' (' + r.json.iata + ')' : ''); f.note.title = r.json.name; aptCache.set(code, r.json); }
      else if (r.status === 404) {
        f.note.className = 'bad'; f.input.classList.add('bad');
        f.note.textContent = code.length === 3 ? (r.json && r.json.suggest ? 'IATA code. Use ' + r.json.suggest : 'Use a 4-letter ICAO code') : 'Unknown ICAO code';
      }
    }, final ? 0 : 300));
  }
  for (const [k, f] of airportBoxes) {
    f.input.addEventListener('input', () => {
      f.input.value = sanitize(f.input.value, /[^A-Z]/gi);
      touched[k] = true;
      lookupAirport(f, false); refreshDirty();
    });
    f.input.addEventListener('change', () => lookupAirport(f, true));
  }

  // ---------- flight plan auto-fill ----------
  function planHint(text) { const t = text || ''; if (planHintEl.textContent !== t) planHintEl.textContent = t; }
  /** The airport (ICAO) a flight-plan end point stands for: its own ident, else the airport nearest to it. */
  async function resolveEnd(wp) {
    if (/^[A-Z]{4}$/.test(wp.ident)) {
      const a = await airportInfo(wp.ident);
      if (a === undefined) return undefined;
      if (a) return a.icao;
    }
    const n = await nearestAirport(wp.lat, wp.lon, 15);
    if (n === undefined) return undefined;
    return n ? n.icao : null;
  }
  function setBox(k, code) {
    const f = k === 'dep' ? fDep : fArr;
    f.input.value = code; touched[k] = false;
    lookupAirport(f, false);
  }
  /** Put the plan's airports into the boxes. Only a changed plan overwrites a box, so the pilot's own typing is respected. */
  function applyPlan(plan) {
    const filled = [];
    for (const k of ['dep', 'arr']) {
      const p = plan[k];
      if (!p) continue;
      const first = lastPlan[k] === null, changed = p !== lastPlan[k];
      lastPlan[k] = p;
      if (!changed) continue;
      if (first && touched[k]) continue;             // the pilot typed before we read the plan: keep theirs
      const box = k === 'dep' ? fDep : fArr;
      if (box.input.value !== p) { setBox(k, p); filled.push(k); }
      else touched[k] = false;
    }
    refreshDirty();
    if (!filled.length) return;
    const what = 'Filled from your GeoFS flight plan: ' + (filled.includes('dep') ? 'from ' + plan.dep : '') + (filled.length === 2 ? ', ' : '') + (filled.includes('arr') ? 'to ' + plan.arr : '') + '.';
    if (tracking) applyEdit({ only: filled, auto: true });
    else notice(what);
  }
  // the flight plan path we may send to the website (only when it matches the airports in the boxes)
  let planRoute = null, routeSentSig = '';
  function buildRoute(list) {
    const keep = list.filter((w, i) => i === 0 || i === list.length - 1 || !/^(RNW|ILS)$/.test(w.type));
    let pts = keep;
    if (pts.length > 100) { const step = (pts.length - 1) / 99; pts = Array.from({ length: 100 }, (_, i) => keep[Math.round(i * step)]); }
    return pts.map((w) => [+w.lat.toFixed(5), +w.lon.toFixed(5), (w.ident || '').slice(0, 8)]);
  }
  /** The route to send with these details, if the flight plan matches them and the website does not have it yet. */
  function routeFor(v) {
    if (!planRoute || planRoute.dep !== v.dep || planRoute.arr !== v.arr) return null;
    const sig = planRoute.sig + '|' + v.dep + '|' + v.arr;
    return sig === routeSentSig ? null : { route: planRoute.pts, sig };
  }
  function routeApplies(v) { return !!planRoute && planRoute.dep === v.dep && planRoute.arr === v.arr; }
  let planSig = '', planBusy = false, parkedNote = '';
  async function planTick() {
    if (planBusy || unloading || !optPlan.checked || !validUrl(server) || !geofsReady()) return;
    planBusy = true;
    try {
      const list = readFlightPlan();
      if (list) {
        const d = list.find((w) => w.type === 'DPT') || list[0];
        const a = [...list].reverse().find((w) => w.type === 'DST') || list[list.length - 1];
        const sig = [d.ident, d.lat.toFixed(3), d.lon.toFixed(3), a.ident, a.lat.toFixed(3), a.lon.toFixed(3)].join('|');
        const rsig = list.map((w) => w.ident + w.lat.toFixed(3) + w.lon.toFixed(3)).join(',');
        if (sig === planSig && planRoute && planRoute.sig !== rsig) planRoute = Object.assign({}, planRoute, { pts: buildRoute(list), sig: rsig }); // a waypoint in the middle changed
        if (sig !== planSig) {
          const [dep, arr] = await Promise.all([resolveEnd(d), resolveEnd(a)]);
          if (dep === undefined || arr === undefined) { planHint('Could not reach the radar website to look up your flight plan.'); return; }
          planSig = sig; parkedNote = '';
          planRoute = dep && arr ? { dep, arr, pts: buildRoute(list), sig: rsig } : null;
          console.info(LOG, 'flight plan read:', d.ident + ' -> ' + a.ident, '| airports:', dep, arr);
          planHint(dep && arr ? 'Flight plan: ' + dep + ' to ' + arr : 'Your flight plan has an airport I do not know. Type it in.');
          applyPlan({ dep, arr });
        }
        return;
      }
      planSig = ''; planRoute = null;
      // no plan: while parked, the airport you are standing at is the best guess for "From"
      if (!tracking && !touched.dep) {
        const p = peek();
        if (p && p.onGround) {
          const n = await nearestAirport(p.lat, p.lon, 5);
          if (n && !tracking && !touched.dep && fDep.input.value !== n.icao) { setBox('dep', n.icao); refreshDirty(); parkedNote = 'No flight plan found. "From" set to ' + n.icao + ', where you are parked.'; }
        }
      }
      if (touched.dep || tracking) parkedNote = '';
      planHint(parkedNote || 'No GeoFS flight plan found. Set one in GeoFS or type your airports.');
    } catch (e) {
      console.warn(LOG, 'flight plan check failed', e);
    } finally { planBusy = false; }
  }
  optPlan.addEventListener('change', () => {
    set('usePlan', optPlan.checked);
    planSig = ''; lastPlan.dep = null; lastPlan.arr = null; touched.dep = false; touched.arr = false;
    if (optPlan.checked) { planHint('Looking for your flight plan...'); planTick(); } else planHint('');
  });

  // ---------- tracking ----------
  function showTracking(on) {
    go.textContent = on ? 'Update details' : 'Start tracking';
    stopBtn.hidden = !on;
    link.hidden = !on;
    if (on) { link.href = server + '/flight/' + encodeURIComponent(current.flightNo); link.textContent = 'Open your flight page'; }
    refreshDirty(); refreshAcars();
  }
  function schedule() { clearInterval(timer); timer = setInterval(() => tick(false), Number(fRate.value) || 2000); }

  async function tick(first) {
    if (!tracking || busy || editing || unloading) return;
    if (paused && !first) return;                   // the radar rejected our details: wait for the pilot to fix them
    const t = readTelemetry(optName.checked);
    if (!t) { say('Waiting for GeoFS to load an aircraft...'); setState('wait', 'Radar'); return; }
    busy = true;
    const rf = routeFor(current);
    const r = await api('POST', '/api/update', Object.assign({ key }, current, t, rf ? { route: rf.route } : {}));
    busy = false;
    if (!tracking || editing) return;
    if (r.ok) {
      lastOk = Date.now();
      if (rf) routeSentSig = rf.sig;
      else if (r.json && r.json.hasRoute === false && routeApplies(current)) routeSentSig = ''; // the website lost it: send again
      setState('live', current.flightNo);
      say('Tracking ' + current.flightNo + ' from ' + current.dep + ' to ' + current.arr + '. ' + sq(t.alt) + ' ft, ' + (t.gs == null ? '-' : sq(t.gs)) + ' kt' + (t.onGround ? ', on the ground.' : '.'));
    } else if (r.status === 400 || r.status === 409) {
      const msg = (r.json && r.json.error) || 'The radar rejected this flight.';
      if (first) { stop(false); notice(msg, true); say('Not tracking. Fix the details and press Start tracking.', true); }
      else { paused = true; say('Not sending. ' + msg + ' Fix the details and press Update details.', true); setState('error', 'Radar'); refreshDirty(); }
    } else {
      const secs = lastOk ? Math.round((Date.now() - lastOk) / 1000) : null;
      say(r.status === 429 ? 'Sending too fast, slowing down...' : (r.status === 503 && r.json && r.json.error ? r.json.error + ' Still trying.' : 'Cannot reach the radar website' + (secs != null ? ' (last update ' + secs + ' s ago)' : '') + '. Still trying.'), true);
      setState('error', 'Radar');
    }
  }

  function refreshAcars() {
    const on = tracking && !paused;
    aText.disabled = !on; aType.disabled = !on; aSend.disabled = !on || sendingAcars;
    aText.placeholder = tracking ? 'Message to the website' : 'Start tracking to send ACARS';
  }
  let sendingAcars = false;
  aForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = aText.value.trim();
    if (!tracking || sendingAcars) return;
    if (!text) { notice('Type an ACARS message first.', true); return; }
    sendingAcars = true; refreshAcars();
    const r = await api('POST', '/api/acars', { key, text, type: aType.value });
    sendingAcars = false; refreshAcars();
    if (r.ok) { aText.value = ''; notice('ACARS sent. It shows on your flight page.'); }
    else notice(r.status === 429 ? 'Sending too fast. Wait a moment.' : (r.json && r.json.error) || 'Could not reach the radar website. Message not sent.', true);
  });
  async function start() {
    if (tracking || starting) return;
    const v = formValues(), err = validate(v);
    if (err) { notice(err, true); return; }
    if (!validUrl(server)) { notice('Set the radar website address under Settings first.', true); document.getElementById('gfr-adv').open = true; return; }
    if (!geofsReady()) { notice('GeoFS is still loading. Try again in a moment.', true); return; }
    starting = true;
    saveForm(v);
    current = v; tracking = true; paused = false; lastOk = 0; prev = null;
    notice('');
    showTracking(true);
    say('Connecting...'); setState('wait', v.flightNo);
    schedule();
    await tick(true);
    starting = false; refreshDirty();
  }
  function stop(notify) {
    const wasTracking = tracking;
    tracking = false; paused = false; clearInterval(timer); busy = false; editing = false; starting = false;
    showTracking(false);
    setState('idle', 'Radar');
    aText.value = '';
    if (wasTracking && notify !== false) { api('POST', '/api/end', { key }); say('Stopped. Your flight was removed from the map.'); notice(''); }
  }

  function describeChange(old, v, diverted, arrCity) {
    const parts = [];
    if (old.flightNo !== v.flightNo) parts.push('Flight number is now ' + v.flightNo);
    if (old.dep !== v.dep) parts.push('Departure is now ' + v.dep);
    if (old.arr !== v.arr) parts.push('Destination is now ' + v.arr + (arrCity ? ' (' + arrCity + ')' : ''));
    if (old.squawk !== v.squawk) parts.push('Squawk is now ' + v.squawk);
    let s = parts.join('. ') + '.';
    if (old.arr !== v.arr && diverted) s += ' The website now shows DIVERTED.';
    return s;
  }
  /** Send changed details right now, without stopping. opts.only limits it to some boxes (used by flight-plan changes). */
  async function applyEdit(opts) {
    if (!tracking || editing) return;
    const f = formValues();
    const v = opts && opts.only ? Object.assign({}, current, ...opts.only.map((k) => ({ [k]: f[k] }))) : f;
    const err = validate(v);
    if (err) { notice(err, true); return; }
    if (!paused && v.flightNo === current.flightNo && v.squawk === current.squawk && v.dep === current.dep && v.arr === current.arr) { refreshDirty(); return; }
    editing = true; refreshDirty();
    for (let i = 0; i < 60 && busy; i++) await sleep(100);   // let a request that is already on its way finish first
    const t = readTelemetry(optName.checked);
    if (!t) { editing = false; refreshDirty(); notice('GeoFS has no aircraft right now. Try again in a moment.', true); return; }
    busy = true;
    const rf = routeFor(v);
    const r = await api('POST', '/api/update', Object.assign({ key }, v, t, rf ? { route: rf.route } : {}));
    busy = false; editing = false;
    if (!tracking) return;
    if (r.ok) {
      const old = current;
      current = v; paused = false; lastOk = Date.now();
      if (rf) routeSentSig = rf.sig; else if (!routeApplies(v)) routeSentSig = '';
      saveForm(Object.assign({}, formValues(), v));
      showTracking(true);
      setState('live', current.flightNo);
      say('Tracking ' + current.flightNo + ' from ' + current.dep + ' to ' + current.arr + '.');
      const ap = old.arr !== v.arr ? await airportInfo(v.arr) : null;
      notice((opts && opts.auto ? 'Your GeoFS flight plan changed. ' : 'Updated. ') + describeChange(old, v, r.json && r.json.diverted, ap && ap.city));
    } else if (r.status === 400 || r.status === 409) {
      notice('Not updated. ' + ((r.json && r.json.error) || 'The radar rejected these details.') + ' You are still tracking as ' + current.flightNo + ' from ' + current.dep + ' to ' + current.arr + '.', true);
      refreshDirty();
    } else {
      notice(r.status === 429 ? 'Sending too fast. Try again in a moment.' : 'Could not reach the radar website, so your changes were not sent. Try again.', true);
      refreshDirty();
    }
  }

  form.addEventListener('submit', (e) => { e.preventDefault(); if (tracking) applyEdit(); else start(); });
  stopBtn.addEventListener('click', () => stop(true));
  // ---------- remote control from the website ----------
  // Off by default. When on, and only while tracking, this asks the radar website every 1.5 s whether the pilot's own
  // signed-in profile sent a command, runs it, and reports back. Autopilot state is sent so the website can show it.
  let rcBusy = false, rcSentOn = false, rcAcks = [];
  function rcState() {
    const g = W.geofs, ap = g && g.autopilot;
    return ap ? { on: !!ap.on, heading: ap.heading, altitude: ap.altitude, kias: ap.kias, climbrate: ap.climbrate } : null;
  }
  const runCmd = (cmd, val, og) => (HAS_UW ? Promise.resolve(execCmd(W.geofs, W.controls, cmd, val, og)) : W.exec(cmd, val, og));
  function rcSay(text, cls) { rcHint.textContent = text; rcHint.className = cls || ''; }
  async function rcPoll() {
    if (rcBusy || !tracking || unloading || !validUrl(server)) return;
    const on = optRc.checked;
    if (!on && !rcSentOn) return;
    rcBusy = true;
    const acks = rcAcks.splice(0, 20);
    try {
      const body = { key, rc: on, acks };
      if (on) body.state = rcState();
      const r = await api('POST', '/api/control/poll', body);
      if (!r.ok || !r.json) { rcAcks = acks.concat(rcAcks); return; }
      rcSentOn = on;
      if (!on) return;
      if (r.json.linked === false) { rcSay('Link your Discord profile first (Settings above). Remote control only works for a linked pilot.', 'bad'); return; }
      rcSay('Remote control is on. Only your signed in radar profile can send commands.', 'ok');
      for (const c of (r.json.commands || []).slice(0, 5)) {
        if (!optRc.checked) break;
        const p = peek();
        const res = await runCmd(String(c.cmd), c.value, !!(p && p.onGround));
        rcAcks.push({ id: c.id, ok: !!res.ok, msg: String(res.msg || '').slice(0, 120) });
        notice('Radar: ' + (res.msg || (res.ok ? 'done' : 'failed')), !res.ok, 4000);
      }
    } catch (e) { /* try again next time */ } finally { rcBusy = false; }
  }
  optRc.addEventListener('change', () => {
    set('rc', optRc.checked);
    if (optRc.checked) rcSay(tracking ? 'Remote control is on. Only your signed in radar profile can send commands.' : 'Remote control will start when you start tracking.', 'ok');
    else { rcSay(''); rcPoll(); }
  });
  if (optRc.checked) rcSay('Remote control is on. It works while you are tracking a flight.', 'ok');
  setInterval(rcPoll, 1500);

  // ---------- link this pilot to a Discord profile on the website ----------
  function setLinkStatus(text, cls) { linkSt.textContent = text; linkSt.className = cls || ''; }
  async function refreshLink() {
    if (!validUrl(server)) { setLinkStatus(''); return; }
    const r = await api('POST', '/api/link/status', { key });
    if (!r.ok || !r.json) { setLinkStatus(''); return; }
    if (!r.json.enabled) { setLinkStatus('Discord profiles are not turned on for this website.'); linkBox.hidden = false; return; }
    if (r.json.linked) setLinkStatus('Linked to ' + r.json.name + '. Your landed flights count on your profile.', 'ok');
    else setLinkStatus('Not linked. Get a code at ' + server.replace(/^https?:\/\//, '') + '/profile');
  }
  fCode.addEventListener('input', () => { fCode.value = fCode.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6); });
  linkBtn.addEventListener('click', async () => {
    const code = fCode.value.trim();
    if (code.length !== 6) { setLinkStatus('Enter the 6 character code from your profile page.', 'bad'); return; }
    if (!validUrl(server)) { setLinkStatus('Set the radar website address first.', 'bad'); return; }
    linkBtn.disabled = true; setLinkStatus('Linking...');
    const r = await api('POST', '/api/link', { key, code });
    linkBtn.disabled = false;
    if (r.ok && r.json && r.json.ok) { fCode.value = ''; setLinkStatus('Linked to ' + r.json.name + '. Your landed flights count on your profile.', 'ok'); }
    else if (r.status === 0) setLinkStatus('Could not reach the website. Try again.', 'bad');
    else setLinkStatus((r.json && r.json.error) || 'That code did not work.', 'bad');
  });
  advEl.addEventListener('toggle', () => { if (advEl.open) refreshLink(); });

  fServer.input.addEventListener('change', () => {
    const v = cleanUrl(fServer.input.value);
    if (!validUrl(v)) { notice('That address does not look right. It should start with http:// or https://', true); return; }
    server = v; set('serverOverride', v === cleanUrl(DEFAULT_SERVER) ? '' : v); notice('Radar website saved.');
    aptCache.clear(); nearCache.clear();
    lookupAirport(fDep, false); lookupAirport(fArr, false);
    if (tracking) showTracking(true);
  });
  fRate.addEventListener('change', () => { set('rate', Number(fRate.value)); if (tracking) schedule(); });

  // ---------- leaving GeoFS ----------
  // Closing the GeoFS tab or window takes your plane off the radar straight away.
  // 'pagehide' only fires when the page is really going away (not when a "leave site?" prompt is cancelled).
  function sendEnd() {
    if (!validUrl(server)) return;
    const body = JSON.stringify({ key });
    // 1) a beacon from the page itself: made for the moment a tab closes
    try { navigator.sendBeacon(server + '/api/end', new Blob([body], { type: 'text/plain;charset=UTF-8' })); } catch (e) { /* ignore */ }
    // 2) a keep-alive request: the same idea, handled by a different part of the browser
    try { fetch(server + '/api/end', { method: 'POST', body, keepalive: true, mode: 'no-cors', credentials: 'omit', headers: { 'Content-Type': 'text/plain' } }).catch(() => {}); } catch (e) { /* ignore */ }
    // 3) the same message through Tampermonkey, which also reaches servers the page may not talk to directly (like localhost)
    try { gmXhr({ method: 'POST', url: server + '/api/end', headers: { 'Content-Type': 'application/json' }, data: body, timeout: 4000 }); } catch (e) { /* ignore */ }
  }
  W.addEventListener('pagehide', () => { if (!tracking) return; unloading = true; sendEnd(); });
  W.addEventListener('pageshow', (e) => { if (e.persisted) unloading = false; }); // page restored from the back/forward cache

  // ---------- boot ----------
  document.body.appendChild(root);
  togglePanel(!!get('open', true));
  const idleText = () => (validUrl(server) ? (geofsReady() ? 'Fill in your flight and press Start tracking.' : 'Waiting for GeoFS to finish loading...') : 'Set the radar website address under Settings to begin.');
  say(idleText());
  const readyTimer = setInterval(() => { if (geofsReady()) { clearInterval(readyTimer); if (!tracking && validUrl(server)) say(idleText()); planTick(); } }, 1000);
  setInterval(planTick, 2000);
  lookupAirport(fDep, false); lookupAirport(fArr, false);
  refreshDirty(); refreshAcars();
  }

  boot();
})();
