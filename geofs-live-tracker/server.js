'use strict';
/**
 * GeoFS Sky Tracker - server
 * Zero dependencies. Node 18+.
 *
 *   node server.js            start the tracker
 *   node server.js --demo     also run a few simulated flights (no GeoFS needed)
 *
 * Env: PORT (3000) HOST (0.0.0.0) TRUST_PROXY=1 (read X-Forwarded-For)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, ''); // e.g. https://radar.example.com (optional)
const DEMO = process.argv.includes('--demo') || process.env.DEMO === '1';
const CARTO_KEY = (process.env.CARTO_KEY || '').trim(); // optional free key from https://carto.com/basemaps/apikey/
const PUBLIC_DIR = path.join(__dirname, 'public');
const USERSCRIPT_FILE = path.join(__dirname, 'userscript', 'geofs-live-tracker.user.js');
const crypto = require('crypto');
const { createPhotoStore } = require('./photos');
// where photos and the photo list are kept (set DATA_DIR to move them, e.g. onto a persistent disk)
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
// PHOTO_REVIEW=off publishes uploads immediately instead of holding them for approval
const PHOTO_REVIEW = !['off', '0', 'false', 'no'].includes(String(process.env.PHOTO_REVIEW || 'on').toLowerCase());

// Airports are keyed by their 4-letter ICAO code: [name, city, country, iata, lat, lon, elevFt]
const AIRPORTS = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'airports.json'), 'utf8'));
const AIRPORT_LIST = Object.keys(AIRPORTS).map((k) => [k, AIRPORTS[k][4], AIRPORTS[k][5]]);
const IATA_TO_ICAO = {}; // only used to give a helpful hint when someone types an IATA code
for (const k of Object.keys(AIRPORTS)) { const i = AIRPORTS[k][3]; if (i && !IATA_TO_ICAO[i]) IATA_TO_ICAO[i] = k; }
function airportInfo(icao) {
  const a = AIRPORTS[icao];
  if (!a) return null;
  return { icao, iata: a[3] || '', name: a[0], city: a[1], country: a[2], lat: a[4], lon: a[5], elev: a[6] };
}
/** The airport closest to a position, if one is within maxNm. */
function nearestAirport(lat, lon, maxNm) {
  const dLat = maxNm / 60 + 0.01;
  let best = null, bestD = Infinity;
  for (const [k, la, lo] of AIRPORT_LIST) {
    if (Math.abs(la - lat) > dLat) continue;
    const d = haversineNm(lat, lon, la, lo);
    if (d < bestD) { best = k; bestD = d; }
  }
  return best && bestD <= maxNm ? { ...airportInfo(best), distanceNm: round(bestD, 1) } : null;
}

fs.mkdirSync(DATA_DIR, { recursive: true });
const remoteStore = require('./remote').createRemote(process.env);
const accounts = require('./accounts').createAccounts({ remote: remoteStore, dataDir: DATA_DIR, env: process.env });
const photos = createPhotoStore({ remote: remoteStore, dataDir: DATA_DIR, review: PHOTO_REVIEW, reportHide: 2, uploadsPerHour: Number(process.env.PHOTO_UPLOADS_PER_HOUR) || 5 });

// admin key for the photo review page: ADMIN_KEY env var, or a random key kept in data/admin-key.txt
function loadAdminKey() {
  const env = (process.env.ADMIN_KEY || '').trim();
  if (env.length >= 8) return { key: env, generated: false, file: null };
  if (env) console.warn('ADMIN_KEY is shorter than 8 characters and was ignored.');
  const file = path.join(DATA_DIR, 'admin-key.txt');
  try { const k = fs.readFileSync(file, 'utf8').trim(); if (k.length >= 16) return { key: k, generated: false, file }; } catch { /* create one */ }
  const key = crypto.randomBytes(12).toString('hex');
  try { fs.writeFileSync(file, key + '\n', { mode: 0o600 }); } catch (e) { console.error('Could not save the admin key:', e.message); }
  return { key, generated: true, file };
}
const ADMIN = loadAdminKey();
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
const adminFails = new Map(); // ip -> { n, start }
function isAdmin(req, ip) {
  const now = Date.now();
  const f = adminFails.get(ip);
  if (f && now - f.start < 10 * 60e3 && f.n >= 10) return null; // too many wrong guesses: locked for a while
  const ok = crypto.timingSafeEqual(sha(req.headers['x-admin-key'] || ''), sha(ADMIN.key));
  if (!ok) {
    if (!f || now - f.start >= 10 * 60e3) adminFails.set(ip, { n: 1, start: now }); else f.n++;
  }
  return ok;
}
// uploads and reports must come from this site itself
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}

// ---------- tunables ----------
const STALE_MS = 45 * 1000;            // no data for this long -> "offline"
const REMOVE_OFFLINE_MS = 2 * 60e3;    // no data for this long (page closed without saying goodbye) -> plane removed
const END_GRACE_MS = 3000;             // ignore a late position update that arrives just after the pilot said goodbye
const MAX_FLIGHTS = 500;
const MIN_UPDATE_MS = 400;             // per-flight update rate limit
const TRAIL_MAX = 3000;
const AIRBORNE_CONFIRM_MS = 5000;
const GROUND_CONFIRM_MS = 5000;
const IP_WINDOW_MS = 10e3;
const IP_MAX_REQ = 300;                // per IP per window
const MAX_SSE_CLIENTS = 2000;

// ---------- geo ----------
const R_NM = 3440.065;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;
function haversineNm(lat1, lon1, lat2, lon2) {
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(a)));
}
function bearingDeg(lat1, lon1, lat2, lon2) {
  const y = Math.sin(rad(lon2 - lon1)) * Math.cos(rad(lat2));
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lon2 - lon1));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}
function interpolateGC(lat1, lon1, lat2, lon2, f) {
  const p1 = rad(lat1), l1 = rad(lon1), p2 = rad(lat2), l2 = rad(lon2);
  const d = haversineNm(lat1, lon1, lat2, lon2) / R_NM;
  if (d < 1e-9) return [lat1, lon1];
  const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
  const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
  const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
  const z = A * Math.sin(p1) + B * Math.sin(p2);
  return [deg(Math.atan2(z, Math.hypot(x, y))), deg(Math.atan2(y, x))];
}

// ---------- state ----------
/** @type {Map<string, any>} flightNo -> flight */
const flights = new Map();
/** @type {Map<string, string>} pilot key -> flightNo */
const byKey = new Map();
/** @type {Map<string, number>} pilot key -> when they said goodbye (closed GeoFS or pressed Stop) */
const endedKeys = new Map();
/** @type {Map<string, {id: string, t: number}>} old flight number -> new one (pilot edited it mid-flight), so viewers can follow */
const renames = new Map();

function newFlight(u, now) {
  return {
    id: u.flightNo, key: u.key, flightNo: u.flightNo, squawk: u.squawk, dep: u.dep, arr: u.arr,
    aircraft: u.aircraft, pilot: u.pilot, demo: !!u.demo,
    createdAt: now, lastSeen: now, lastAccepted: 0,
    pos: null, airborne: false, everAirborne: false,
    airSince: null, groundSince: null, takeoffAt: null, touchdownAt: null, landedAt: null,
    status: 'scheduled', phase: 'Parked',
    trail: [], trailMinMs: 5000, lastTrailT: 0, lastTrailLat: null, lastTrailLon: null,
    flownNm: 0, remainingNm: null, totalNm: null, gsEma: null, etaMs: null,
    maxAlt: 0, maxGs: 0,
    origArr: null, diverted: false, divertedAt: null, divertPoint: null,
    acars: [], acarsSeq: 0, lastAcarsAt: 0,
    route: null, // the pilot's GeoFS flight plan: [[lat, lon, ident], ...]
    owner: null, recorded: false, vsAir: null, touchFpm: null, // signed-in pilot profile, stats recorded?, landing rate tracking
  };
}

function removeFlight(f) {
  flights.delete(f.id);
  if (byKey.get(f.key) === f.id) byKey.delete(f.key);
}

function applyUpdate(f, u, now) {
  const dep = AIRPORTS[u.dep], arr = AIRPORTS[u.arr];
  // a finished flight that gets a different route is a new leg: start clean
  if (f.status === 'landed' && (f.dep !== u.dep || f.arr !== u.arr)) {
    Object.assign(f, newFlight({ ...u, demo: f.demo }, now), { lastAccepted: f.lastAccepted });
  }
  // The pilot changed the destination after leaving the ground: that is a diversion.
  // (Changing it back to the original destination clears the warning.)
  if (u.routeSet) f.route = u.route;
  else if (f.arr !== u.arr || f.dep !== u.dep) f.route = null; // the old flight plan no longer matches
  if (f.arr !== u.arr && f.everAirborne && f.status !== 'landed') {
    if (!f.origArr) f.origArr = f.arr;
    f.diverted = u.arr !== f.origArr;
    f.divertedAt = f.diverted ? now : null;
    f.divertPoint = f.diverted ? [round(u.lat, 5), round(u.lon, 5)] : null;
  }
  f.squawk = u.squawk; f.aircraft = u.aircraft; f.pilot = u.pilot;
  f.owner = f.demo ? null : accounts.ownerOf(f.key);
  f.dep = u.dep; f.arr = u.arr;
  f.lastSeen = now;

  const prev = f.pos;
  const pos = { t: now, lat: u.lat, lon: u.lon, alt: u.alt, gs: u.gs, ias: u.ias, hdg: u.hdg, vs: u.vs, onGround: u.onGround };

  // derive ground speed / vertical speed if the client could not supply them
  if (prev && now > prev.t) {
    const dtS = (now - prev.t) / 1000;
    if (pos.gs == null) pos.gs = Math.round((haversineNm(prev.lat, prev.lon, pos.lat, pos.lon) / dtS) * 3600);
    if (pos.vs == null) pos.vs = Math.round(((pos.alt - prev.alt) / dtS) * 60);
  }
  if (pos.gs == null) pos.gs = 0;
  if (pos.vs == null) pos.vs = 0;

  // flown distance + teleport guard (GeoFS lets you relocate)
  let teleported = false;
  if (prev) {
    const d = haversineNm(prev.lat, prev.lon, pos.lat, pos.lon);
    const dtH = Math.max(now - prev.t, 1) / 3.6e6;
    if (d > 2000 * dtH + 5) teleported = true;
    else if (f.airborne) f.flownNm += d;
  }
  f.pos = pos;

  // --- takeoff / touchdown state machine (with hysteresis against ground-contact flicker) ---
  if (!pos.onGround) {
    f.groundSince = null;
    f.vsAir = pos.vs;
    if (f.airSince == null) f.airSince = now;
    if (!f.airborne && now - f.airSince >= AIRBORNE_CONFIRM_MS) {
      if (f.status === 'landed') { // took off again after landing: this is a new leg
        const t0 = f.airSince;
        Object.assign(f, newFlight({ ...u, demo: f.demo }, t0), { lastAccepted: f.lastAccepted, airSince: t0, pos, lastSeen: now });
      }
      f.airborne = true;
      if (!f.everAirborne) {
        f.everAirborne = true;
        f.takeoffAt = prev ? f.airSince : f.createdAt; // joined mid-air -> count from first sight
      }
      f.touchdownAt = null; f.touchFpm = null;
    }
  } else {
    f.airSince = null;
    if (f.groundSince == null) { f.groundSince = now; if (f.airborne && f.touchFpm == null) f.touchFpm = f.vsAir; } // the vertical speed just before the wheels touched
    if (f.airborne && now - f.groundSince >= GROUND_CONFIRM_MS) {
      f.airborne = false;
      f.touchdownAt = f.groundSince;
    }
  }

  if (f.everAirborne && !f.airborne && pos.onGround && pos.gs < 40 && f.status !== 'landed') {
    f.status = 'landed';
    f.landedAt = f.touchdownAt || now;
    if (!f.recorded) { // count this flight in the pilot's profile (once per leg)
      f.recorded = true;
      if (f.owner && !f.demo && f.takeoffAt) accounts.recordFlight(f.owner, { flightNo: f.flightNo, dep: f.dep, arr: f.arr, aircraft: f.aircraft, airMs: f.landedAt - f.takeoffAt, nm: f.flownNm, maxAlt: f.maxAlt, maxGs: f.maxGs, fpm: f.touchFpm, diverted: f.diverted, landedAt: f.landedAt });
    }
  } else if (f.everAirborne && f.status !== 'landed') {
    f.status = 'enroute';
  }

  // --- stats ---
  f.maxAlt = Math.max(f.maxAlt, pos.alt);
  f.maxGs = Math.max(f.maxGs, pos.gs);
  if (f.airborne && prev) {
    const alpha = 1 - Math.exp(-Math.max(now - prev.t, 0) / 120e3); // ~2 min smoothing
    f.gsEma = f.gsEma == null ? pos.gs : f.gsEma + alpha * (pos.gs - f.gsEma);
  } else if (f.airborne && f.gsEma == null) {
    f.gsEma = pos.gs;
  }

  if (dep && arr) {
    f.remainingNm = f.route ? routeRemainingNm(f.route, pos.lat, pos.lon) : haversineNm(pos.lat, pos.lon, arr[4], arr[5]);
    // after a diversion the straight line from the departure airport no longer describes the trip
    f.totalNm = f.diverted ? f.flownNm + f.remainingNm : (f.route ? routeLengthNm(f.route) : haversineNm(dep[4], dep[5], arr[4], arr[5]));
  }
  if (f.status === 'landed') f.etaMs = f.landedAt;
  else if (f.airborne && f.remainingNm != null && f.gsEma != null) {
    f.etaMs = now + (f.remainingNm / Math.max(f.gsEma, 120)) * 3.6e6;
  } else f.etaMs = null;

  f.phase = computePhase(f, arr);

  // --- trail ---
  const moved = f.lastTrailLat == null ? Infinity : haversineNm(f.lastTrailLat, f.lastTrailLon, pos.lat, pos.lon);
  if (teleported && f.trail.length && f.trail[f.trail.length - 1] !== null) f.trail.push(null);
  if (teleported || now - f.lastTrailT >= f.trailMinMs || moved > 2) {
    f.trail.push([now, round(pos.lat, 5), round(pos.lon, 5), Math.round(pos.alt), Math.round(pos.gs), Math.round(pos.vs)]);
    f.lastTrailT = now; f.lastTrailLat = pos.lat; f.lastTrailLon = pos.lon;
    if (f.trail.length > TRAIL_MAX) {
      f.trail = f.trail.filter((_, i) => i === f.trail.length - 1 || i % 2 === 0);
      f.trailMinMs = Math.min(f.trailMinMs * 2, 60e3);
    }
  }
}

function computePhase(f, arr) {
  const p = f.pos;
  if (f.status === 'landed') return p.onGround && p.gs >= 2 ? 'Taxiing in' : 'Arrived';
  if (!f.everAirborne) {
    if (!p.onGround) return 'Departing';
    if (p.gs < 2) return 'At gate';
    if (p.gs < 35) return 'Taxiing out';
    return 'Takeoff roll';
  }
  if (p.onGround) return p.gs >= 35 ? 'Landing roll' : 'Taxiing in';
  const agl = arr ? p.alt - arr[6] : p.alt; // arr[6] = field elevation (ft)
  if (f.remainingNm != null && f.remainingNm < 20 && agl < 5000 && p.vs <= 300) return 'Approach';
  if (p.vs > 400) return 'Climbing';
  if (p.vs < -400) return 'Descending';
  return p.alt >= 18000 ? 'Cruise' : 'Level flight';
}

function round(n, d) { const m = 10 ** d; return Math.round(n * m) / m; }

function effectiveStatus(f, now) {
  if (f.status === 'landed') return 'landed';
  if (now - f.lastSeen > STALE_MS) return 'offline';
  return f.status;
}

function summarize(f, now) {
  const p = f.pos || {};
  const dep = AIRPORTS[f.dep], arr = AIRPORTS[f.arr];
  const status = effectiveStatus(f, now);
  const idn = f.owner ? accounts.identity(f.owner) : null;
  return {
    id: f.id, flightNo: f.flightNo, squawk: f.squawk, dep: f.dep, arr: f.arr,
    depCity: dep ? dep[1] : '', arrCity: arr ? arr[1] : '', depIata: dep ? dep[3] : '', arrIata: arr ? arr[3] : '',
    aircraft: f.aircraft, pilot: idn ? idn.name : f.pilot, pilotPid: idn ? idn.pid : null, demo: f.demo,
    lat: p.lat ?? null, lon: p.lon ?? null, alt: p.alt != null ? Math.round(p.alt) : null,
    gs: p.gs != null ? Math.round(p.gs) : null, ias: p.ias != null ? Math.round(p.ias) : null,
    hdg: p.hdg != null ? Math.round(p.hdg) : null, vs: p.vs != null ? Math.round(p.vs) : null,
    onGround: !!p.onGround,
    status, phase: status === 'offline' ? 'Offline' : f.phase,
    createdAt: f.createdAt, lastSeen: f.lastSeen, takeoffAt: f.takeoffAt, landedAt: f.landedAt,
    etaMs: status === 'offline' ? null : f.etaMs,
    totalNm: f.totalNm != null ? Math.round(f.totalNm) : null,
    remainingNm: f.remainingNm != null ? Math.round(f.remainingNm) : null,
    flownNm: Math.round(f.flownNm),
    progress: f.totalNm ? Math.max(0, Math.min(1, 1 - f.remainingNm / f.totalNm)) : 0,
    maxAlt: Math.round(f.maxAlt), maxGs: Math.round(f.maxGs),
    diverted: !!f.diverted, divertedAt: f.diverted ? f.divertedAt : null,
    origArr: f.diverted ? f.origArr : null, hasRoute: !!f.route,
    origArrCity: f.diverted && f.origArr && AIRPORTS[f.origArr] ? AIRPORTS[f.origArr][1] : '',
  };
}

// ---------- input validation ----------
const RE_KEY = /^[A-Za-z0-9_-]{16,64}$/;

// ---------- remote control (website -> pilot's GeoFS panel) ----------
// A signed-in pilot can send a small, fixed set of commands to their own linked flight. The pilot must switch
// "Allow remote control" on in the GeoFS panel; the panel polls here, runs the commands and reports back.
const RC_ONLINE_MS = 8000, RC_QUEUE_MAX = 8, RC_TTL_MS = 15000, RC_ACK_MS = 20000, RC_PER_MIN = 40, RC_RESULTS_KEEP = 12;
const RC_LABEL = {
  ap_on: 'Autopilot on', ap_off: 'Autopilot off', ap_heading: 'Autopilot heading', ap_altitude: 'Autopilot altitude',
  ap_speed: 'Autopilot speed', ap_vs: 'Autopilot vertical speed', gear_toggle: 'Landing gear', flaps_up: 'Flaps up one step',
  flaps_down: 'Flaps down one step', airbrakes_toggle: 'Speed brakes', parking_brake_toggle: 'Parking brake',
};
const RC_RANGE = { ap_heading: [0, 360, '\u00b0'], ap_altitude: [0, 60000, ' ft'], ap_speed: [40, 700, ' kt'], ap_vs: [-6000, 6000, ' fpm'] };
const rcRate = new Map(); // profile id -> { start, n }

function rcState(f) { return f.rc || (f.rc = { on: false, seen: 0, state: null, queue: [], inflight: new Map(), results: [], seq: 0 }); }
function rcOnline(f, now) { return !!(f.rc && f.rc.on && now - f.rc.seen < RC_ONLINE_MS); }
function rcRecord(rc, entry) { rc.results.push(entry); if (rc.results.length > RC_RESULTS_KEEP) rc.results.splice(0, rc.results.length - RC_RESULTS_KEEP); }
function rcPrune(rc, now) {
  rc.queue = rc.queue.filter((c) => {
    if (now - c.t < RC_TTL_MS) return true;
    rcRecord(rc, { id: c.id, cmd: c.cmd, label: c.label, ok: false, msg: 'Timed out before GeoFS picked it up.', t: now });
    return false;
  });
  for (const [id, c] of rc.inflight) {
    if (now - c.t < RC_ACK_MS) continue;
    rc.inflight.delete(id);
    rcRecord(rc, { id, cmd: c.cmd, label: c.label, ok: false, msg: 'GeoFS did not answer.', t: now });
  }
}
function rcValidate(cmd, value) {
  cmd = String(cmd || '');
  if (!Object.prototype.hasOwnProperty.call(RC_LABEL, cmd)) return { error: 'Unknown command.' };
  const r = Object.prototype.hasOwnProperty.call(RC_RANGE, cmd) ? RC_RANGE[cmd] : null;
  if (!r) return { cmd, value: null, label: RC_LABEL[cmd] };
  const n = Math.round(Number(value));
  if (value === '' || value == null || !Number.isFinite(n) || n < r[0] || n > r[1]) return { error: `${RC_LABEL[cmd]} must be between ${r[0]} and ${r[1]}${r[2]}.` };
  const v = cmd === 'ap_heading' ? n % 360 : n;
  return { cmd, value: v, label: `${RC_LABEL[cmd]} ${v}${r[2]}` };
}
function cleanApState(s) {
  if (!s || typeof s !== 'object') return null;
  const o = { on: s.on === true };
  for (const [k, lo, hi] of [['heading', -720, 720], ['altitude', -2000, 100000], ['kias', 0, 2000], ['climbrate', -30000, 30000]]) {
    const n = num(s[k], lo, hi);
    o[k] = n == null || Number.isNaN(n) ? null : Math.round(n);
  }
  return o;
}
function ownFlight(pid) {
  let best = null;
  for (const f of flights.values()) {
    if (f.demo || f.owner !== pid) continue;
    if (!best || (best.status === 'landed' && f.status !== 'landed') || (f.status !== 'landed') === (best.status !== 'landed') && f.lastSeen > best.lastSeen) best = f;
  }
  return best;
}
function rcView(f, now) {
  const rc = f && f.rc;
  if (rc) rcPrune(rc, now);
  return {
    flight: f ? { id: f.id, flightNo: f.flightNo, dep: f.dep, arr: f.arr, status: effectiveStatus(f, now), onGround: !!(f.pos && f.pos.onGround) } : null,
    ready: !!(f && rcOnline(f, now)),
    state: f && rcOnline(f, now) ? rc.state : null,
    pending: rc ? rc.queue.length + rc.inflight.size : 0,
    results: rc ? rc.results.slice().reverse() : [],
  };
}

const RE_FLIGHT = /^[A-Z0-9]{2,8}$/;
const RE_SQUAWK = /^[0-7]{4}$/;
const RE_ICAO = /^[A-Z]{4}$/;
const ACARS_MAX = 220, ACARS_KEEP = 60;
const ACARS_TYPES = ['TELEX', 'OPS', 'WEATHER', 'MAINT', 'URGENT'];

function num(v, min, max) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return NaN;
  return Math.max(min, Math.min(max, n));
}
function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
}

/** A plain-language reason why this is not a usable ICAO airport code, or null when it is fine. */
function icaoProblem(code, label) {
  if (!code) return `Enter the ${label} airport as a 4-letter ICAO code, for example OMDB.`;
  if (/^[A-Z]{3}$/.test(code)) {
    const i = IATA_TO_ICAO[code];
    return `"${code}" is an IATA code. Use the 4-letter ICAO code${i ? ' ' + i : ''} instead.`;
  }
  if (!RE_ICAO.test(code)) return `"${cleanText(code, 6)}" is not an ICAO code. ICAO codes have 4 letters, for example OMDB.`;
  if (!AIRPORTS[code]) return `Unknown ${label} airport "${code}". Check the 4-letter ICAO code.`;
  return null;
}

/** The flight plan path a pilot sends: up to 120 [lat, lon, ident] points, or null (none / cleared). */
function parseRoute(r) {
  if (!Array.isArray(r)) return null;
  const out = [];
  for (const p of r.slice(0, 120)) {
    const la = Array.isArray(p) ? Number(p[0]) : NaN, lo = Array.isArray(p) ? Number(p[1]) : NaN;
    if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) continue;
    out.push([round(la, 5), round(lo, 5), cleanText(Array.isArray(p) ? p[2] : '', 8)]);
  }
  return out.length >= 2 ? out : null;
}
/** Distance still to fly along a route from a position. */
function routeRemainingNm(route, lat, lon) {
  const n = route.length;
  const leg = route.map((p, i) => (i ? haversineNm(route[i - 1][0], route[i - 1][1], p[0], p[1]) : 0));
  const tail = new Array(n).fill(0);                 // tail[i] = length from vertex i to the end
  for (let i = n - 2; i >= 0; i--) tail[i] = tail[i + 1] + leg[i + 1];
  let best = 0, bd = Infinity;
  for (let i = 0; i < n; i++) { const d = haversineNm(lat, lon, route[i][0], route[i][1]); if (d < bd) { bd = d; best = i; } }
  if (best < n - 1) {
    const toNext = haversineNm(lat, lon, route[best + 1][0], route[best + 1][1]);
    if (toNext < leg[best + 1]) return toNext + tail[best + 1];   // already past this vertex
  }
  return bd + tail[best];
}
function routeLengthNm(route) { let s = 0; for (let i = 1; i < route.length; i++) s += haversineNm(route[i - 1][0], route[i - 1][1], route[i][0], route[i][1]); return s; }

function parseUpdate(b) {
  if (!b || typeof b !== 'object') return { error: 'Body must be a JSON object' };
  const key = String(b.key || '');
  if (!RE_KEY.test(key)) return { error: 'Invalid key' };
  const flightNo = String(b.flightNo || '').toUpperCase().replace(/\s+/g, '');
  if (!RE_FLIGHT.test(flightNo)) return { error: 'Flight number must be 2-8 letters or digits, e.g. QR123' };
  const squawk = b.squawk ? String(b.squawk).trim() : '2000';
  if (!RE_SQUAWK.test(squawk)) return { error: 'Squawk must be 4 digits, each 0-7' };
  const dep = String(b.dep || '').toUpperCase().trim();
  const arr = String(b.arr || '').toUpperCase().trim();
  const depErr = icaoProblem(dep, 'departure'), arrErr = icaoProblem(arr, 'arrival');
  if (depErr) return { error: depErr };
  if (arrErr) return { error: arrErr };
  const lat = num(b.lat, -90, 90), lon = num(b.lon, -180, 180), alt = num(b.alt, -1500, 100000);
  if (lat == null || lon == null || alt == null || [lat, lon, alt].some(Number.isNaN)) return { error: 'lat, lon and alt are required numbers' };
  const gs = num(b.gs, 0, 3000), ias = num(b.ias, 0, 1500), vs = num(b.vs, -30000, 30000);
  let hdg = num(b.hdg, -720, 720);
  if (Number.isNaN(gs) || Number.isNaN(ias) || Number.isNaN(vs) || Number.isNaN(hdg)) return { error: 'gs, ias, vs and hdg must be numbers' };
  if (hdg != null) hdg = ((hdg % 360) + 360) % 360;
  return {
    key, flightNo, squawk, dep, arr, lat, lon, alt, gs, ias, vs, hdg: hdg ?? 0,
    onGround: b.onGround === true || b.onGround === 'true' || b.onGround === 1,
    aircraft: cleanText(b.aircraft, 40), pilot: cleanText(b.pilot, 24),
    routeSet: b.route !== undefined, route: parseRoute(b.route),
  };
}

function ingest(u, now, { demo = false } = {}) {
  let f = flights.get(u.flightNo);
  if (f && f.key !== u.key) {
    const active = now - f.lastSeen < STALE_MS && f.status !== 'landed';
    if (active) return { status: 409, body: { error: `Flight number ${u.flightNo} is already being tracked by another pilot` } };
    removeFlight(f); f = null;
  }
  // A pilot tracks one flight at a time. If they change the flight number while flying it is still the
  // same flight (keep its history); after landing, a new number is a new flight.
  const ownedId = byKey.get(u.key);
  const owned = ownedId && ownedId !== u.flightNo ? flights.get(ownedId) : null;
  let renamed = false;
  if (owned && !f && !demo && owned.status !== 'landed') {
    flights.delete(owned.id);
    renames.set(owned.id, { id: u.flightNo, t: now });
    owned.id = owned.flightNo = u.flightNo;
    flights.set(owned.id, owned);
    byKey.set(u.key, owned.id);
    f = owned; renamed = true;
  } else if (owned) removeFlight(owned);
  if (!f) {
    if (flights.size >= MAX_FLIGHTS) return { status: 503, body: { error: 'Server is full, try again later' } };
    f = newFlight({ ...u, demo }, now);
    flights.set(f.id, f);
    byKey.set(u.key, f.id);
  } else if (!demo && !renamed && now - f.lastAccepted < MIN_UPDATE_MS && f.dep === u.dep && f.arr === u.arr && f.squawk === u.squawk && !u.routeSet) {
    return { status: 200, body: { ok: true, skipped: true } }; // too soon after the last one (edits are never skipped)
  }
  f.lastAccepted = now;
  applyUpdate(f, u, now);
  return { status: 200, body: { ok: true, id: f.id, diverted: !!f.diverted, hasRoute: !!f.route } };
}

// ---------- housekeeping ----------
setInterval(() => {
  const now = Date.now();
  for (const f of flights.values()) {
    if (!f.demo && now - f.lastSeen > REMOVE_OFFLINE_MS) removeFlight(f);
  }
  for (const [ip, v] of ipHits) if (now - v.start > IP_WINDOW_MS) ipHits.delete(ip);
  for (const [pid, v] of rcRate) if (now - v.start > 60000) rcRate.delete(pid);
  for (const [k, t] of endedKeys) if (now - t > 10e3) endedKeys.delete(k);
  for (const [k, v] of renames) if (now - v.t > 30e3) renames.delete(k);
}, 5000).unref();

// ---------- http helpers ----------
const ipHits = new Map();
function clientIp(req) {
  if (TRUST_PROXY) {
    const xf = req.headers['x-forwarded-for'];
    if (xf) return String(xf).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}
function rateLimited(ip) {
  const now = Date.now();
  let v = ipHits.get(ip);
  if (!v || now - v.start > IP_WINDOW_MS) { v = { start: now, n: 0 }; ipHits.set(ip, v); }
  return ++v.n > IP_MAX_REQ;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};
function sendJson(res, code, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...CORS, ...(extra || {}) });
  res.end(body);
}
function collect(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, done = false; const chunks = [];
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; req.pause(); reject(Object.assign(new Error('That upload is too large.'), { status: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}
async function readBody(req, limit = 8192) {
  const buf = await collect(req, limit);
  try { return JSON.parse(buf.toString('utf8') || '{}'); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}
const readRaw = (req, limit) => collect(req, limit);

// ---------- SSE ----------
const sseClients = new Set();
function listSummaries(now) {
  const out = [];
  for (const f of flights.values()) if (f.pos) out.push(summarize(f, now));
  return out;
}
function streamPayload(now) {
  const r = {};
  for (const [k, v] of renames) if (now - v.t < 30e3) r[k] = v.id;
  return JSON.stringify({ now, flights: listSummaries(now), renames: r });
}
setInterval(() => {
  if (!sseClients.size) return;
  const payload = `event: flights\ndata: ${streamPayload(Date.now())}\n\n`;
  for (const res of sseClients) { try { res.write(payload); } catch { sseClients.delete(res); } }
}, 1000).unref();

// ---------- static ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; " +
  "img-src 'self' data: blob: https://cdn.discordapp.com https://*.basemaps.cartocdn.com https://server.arcgisonline.com https://tile.openstreetmap.org; " +
  "connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";

function serveStatic(req, res, pathname) {
  if (/^\/(flight|f)\/[A-Za-z0-9]{2,8}\/?$/.test(pathname)) pathname = '/index.html';
  if (pathname === '/photos' || pathname === '/photos/') pathname = '/photos.html';
  if (pathname === '/control' || pathname === '/control/') pathname = '/control.html';
  if (pathname === '/profile' || pathname === '/profile/' || /^\/pilot\/[a-f0-9]{12}\/?$/.test(pathname)) pathname = '/profile.html';
  if (pathname === '/admin' || pathname === '/admin/') pathname = '/admin.html';
  if (pathname === '/') pathname = '/index.html';
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { res.writeHead(400); return res.end('Bad request'); }
  if (rel.includes('\0')) { res.writeHead(400); return res.end('Bad request'); }
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    const ext = path.extname(file).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size,
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Cache-Control': rel.startsWith('/vendor/') ? 'public, max-age=604800' : 'no-cache',
    };
    if (ext === '.html') headers['Content-Security-Policy'] = CSP;
    if (rel === '/admin.html') headers['X-Robots-Tag'] = 'noindex';
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- userscript (served with this site's address baked in, so Tampermonkey offers a one-click install) ----------
function publicBase(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const first = (v) => String(v || '').split(',')[0].trim();
  const host = (TRUST_PROXY && first(req.headers['x-forwarded-host'])) || first(req.headers.host) || 'localhost:' + PORT;
  const proto = (TRUST_PROXY && first(req.headers['x-forwarded-proto'])) || (req.socket.encrypted ? 'https' : 'http');
  if (!/^[A-Za-z0-9.\-:\[\]]+$/.test(host) || !/^https?$/.test(proto)) return 'http://localhost:' + PORT;
  return proto + '://' + host;
}
function serveUserscript(req, res) {
  fs.readFile(USERSCRIPT_FILE, 'utf8', (err, tpl) => {
    if (err) { res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('Userscript missing'); }
    const base = publicBase(req);
    let hostname = 'localhost';
    try { hostname = new URL(base).hostname; } catch { /* keep default */ }
    const body = tpl.replace(/__SERVER_URL__/g, base).replace(/__SERVER_HOST__/g, hostname);
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline; filename="geofs-live-tracker.user.js"' });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
}

function serveImage(req, res, info) {
  if (!info) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
  const notFound = () => { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found'); };
  const send = (retried) => fs.stat(info.file, (err, st) => {
    if (err || !st.isFile()) { // not on this disk: try the online copy once
      if (retried) return notFound();
      return photos.restoreFile(info.file).then((ok) => (ok ? send(true) : notFound()));
    }
    res.writeHead(200, {
      'Content-Type': info.mime, 'Content-Length': st.size, 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': info.priv ? 'no-store' : 'public, max-age=86400',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(info.file).pipe(res);
  });
  send(false);
}

// ---------- router ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  try {
    let mi;
    if ((mi = pathname.match(/^\/img\/([a-f0-9]{24})\.(jpg|png|webp)$/)) && (req.method === 'GET' || req.method === 'HEAD')) {
      return serveImage(req, res, photos.publicFile(mi[1], mi[2]));
    }
    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      if (pathname === '/geofs-live-tracker.user.js') return serveUserscript(req, res);
      return serveStatic(req, res, pathname);
    }
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    const ip = clientIp(req);
    if (rateLimited(ip)) return sendJson(res, 429, { error: 'Too many requests' });
    const now = Date.now();

    if (pathname === '/api/update' && req.method === 'POST') {
      const u = parseUpdate(await readBody(req, 24576));
      if (u.error) return sendJson(res, 400, { error: u.error });
      const endedAt = endedKeys.get(u.key);
      if (endedAt && now - endedAt < END_GRACE_MS) return sendJson(res, 200, { ok: true, skipped: true });
      const r = ingest(u, now);
      return sendJson(res, r.status, r.body);
    }
    if (pathname === '/api/end' && req.method === 'POST') {
      const b = await readBody(req);
      const k = String(b.key || '');
      if (RE_KEY.test(k) && endedKeys.size < 5000) endedKeys.set(k, now);
      const id = byKey.get(k);
      const f = id && flights.get(id);
      if (f && !f.demo) removeFlight(f);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/acars' && req.method === 'POST') {
      const b = await readBody(req);
      const k = String(b.key || '');
      if (!RE_KEY.test(k)) return sendJson(res, 400, { error: 'Invalid key' });
      const f = flights.get(byKey.get(k));
      if (!f || f.key !== k) return sendJson(res, 409, { error: 'Start tracking your flight before sending ACARS messages.' });
      const text = cleanText(b.text, ACARS_MAX).replace(/\s+/g, ' ');
      if (!text) return sendJson(res, 400, { error: 'Type a message first.' });
      const type = ACARS_TYPES.includes(String(b.type)) ? String(b.type) : 'TELEX';
      if (now - f.lastAcarsAt < 1500) return sendJson(res, 429, { error: 'Sending too fast. Wait a moment.' });
      f.lastAcarsAt = now;
      const msg = { id: ++f.acarsSeq, t: now, type, text };
      f.acars.push(msg);
      if (f.acars.length > ACARS_KEEP) f.acars.splice(0, f.acars.length - ACARS_KEEP);
      return sendJson(res, 200, { ok: true, id: msg.id });
    }

    // ----- pilot accounts: Discord sign-in, profiles and stats -----
    if (pathname === '/api/auth/config' && req.method === 'GET') return sendJson(res, 200, { enabled: accounts.enabled });
    if (pathname === '/api/auth/discord' && req.method === 'GET') {
      if (!accounts.enabled) { res.writeHead(302, { Location: '/profile?error=off' }); return res.end(); }
      const a = accounts.authStart(publicBase(req));
      res.writeHead(302, { Location: a.location, 'Set-Cookie': a.cookies, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (pathname === '/api/auth/discord/callback' && req.method === 'GET') {
      if (!accounts.enabled) { res.writeHead(302, { Location: '/profile?error=off' }); return res.end(); }
      const a = await accounts.authCallback(req, url.searchParams, publicBase(req));
      res.writeHead(302, { Location: a.location, 'Set-Cookie': a.cookies, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (pathname === '/api/control/poll' && req.method === 'POST') { // from the GeoFS panel
      const b = await readBody(req, 8192);
      const k = String(b.key || '');
      if (!RE_KEY.test(k)) return sendJson(res, 400, { error: 'Invalid key' });
      const f = flights.get(byKey.get(k));
      if (!f || f.key !== k || f.demo) return sendJson(res, 200, { ok: true, tracking: false, linked: false, commands: [] });
      const rc = rcState(f);
      rc.seen = now;
      const wasOn = rc.on;
      rc.on = b.rc === true && !!f.owner;
      if (Array.isArray(b.acks)) {
        for (const a of b.acks.slice(0, 20)) {
          const id = Number(a && a.id), c = rc.inflight.get(id);
          if (!c) continue;
          rc.inflight.delete(id);
          rcRecord(rc, { id, cmd: c.cmd, label: c.label, ok: a.ok === true, msg: cleanText(a.msg, 120) || (a.ok === true ? 'Done.' : 'Failed.'), t: now });
        }
      }
      if (!rc.on) {
        if (wasOn || rc.queue.length) for (const c of rc.queue) rcRecord(rc, { id: c.id, cmd: c.cmd, label: c.label, ok: false, msg: 'Remote control was switched off.', t: now });
        for (const [id, c] of rc.inflight) rcRecord(rc, { id, cmd: c.cmd, label: c.label, ok: false, msg: 'Remote control was switched off.', t: now });
        rc.inflight.clear(); rc.queue = []; rc.state = null;
        return sendJson(res, 200, { ok: true, tracking: true, linked: !!f.owner, commands: [] });
      }
      rc.state = cleanApState(b.state);
      rcPrune(rc, now);
      const out = rc.queue.splice(0, 5);
      for (const c of out) rc.inflight.set(c.id, { ...c, t: now });
      return sendJson(res, 200, { ok: true, tracking: true, linked: true, commands: out.map((c) => ({ id: c.id, cmd: c.cmd, value: c.value })) });
    }
    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Not allowed.' });
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': accounts.logout(publicBase(req)) });
    }
    if (pathname === '/api/me' && req.method === 'GET') {
      const me = accounts.sessionProfile(req);
      return sendJson(res, 200, me ? { signedIn: true, enabled: accounts.enabled, profile: accounts.privateView(me) } : { signedIn: false, enabled: accounts.enabled });
    }
    if (pathname === '/api/me/control' && req.method === 'GET') {
      const me = accounts.sessionProfile(req);
      if (!me) return sendJson(res, 401, { error: 'Sign in first.' });
      return sendJson(res, 200, rcView(ownFlight(me.pid), now));
    }
    if (pathname.startsWith('/api/me/') && req.method === 'POST') {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Not allowed.' });
      const me = accounts.sessionProfile(req);
      if (!me) return sendJson(res, 401, { error: 'Sign in first.' });
      if (pathname === '/api/me/command') {
        const b = await readBody(req, 2048);
        const v = rcValidate(b.cmd, b.value);
        if (v.error) return sendJson(res, 400, { error: v.error });
        const f = ownFlight(me.pid);
        if (!f || f.status === 'landed' && now - f.lastSeen > 60000) return sendJson(res, 409, { error: 'Start tracking a flight in your GeoFS panel first.' });
        if (!rcOnline(f, now)) return sendJson(res, 409, { error: 'Turn on "Allow remote control" in your GeoFS panel first.' });
        const onGround = !!(f.pos && f.pos.onGround);
        if (v.cmd === 'gear_toggle' && onGround) return sendJson(res, 409, { error: 'The landing gear is locked while you are on the ground.' });
        if (v.cmd === 'parking_brake_toggle' && !onGround) return sendJson(res, 409, { error: 'The parking brake only works on the ground.' });
        let rl = rcRate.get(me.pid);
        if (!rl || now - rl.start > 60000) { rl = { start: now, n: 0 }; rcRate.set(me.pid, rl); }
        if (++rl.n > RC_PER_MIN) return sendJson(res, 429, { error: 'Too many commands. Wait a moment.' });
        const rc = rcState(f);
        rcPrune(rc, now);
        if (rc.queue.length >= RC_QUEUE_MAX) return sendJson(res, 429, { error: 'Your GeoFS is still catching up. Wait a moment.' });
        const id = ++rc.seq;
        rc.queue.push({ id, cmd: v.cmd, value: v.value, label: v.label, t: now });
        return sendJson(res, 200, { ok: true, id });
      }
      if (pathname === '/api/me/link-code') return sendJson(res, 200, accounts.newLinkCode(me));
      if (pathname === '/api/me/unlink') { accounts.unlinkAll(me); return sendJson(res, 200, { ok: true }); }
      if (pathname === '/api/me/settings') { accounts.setSettings(me, await readBody(req)); return sendJson(res, 200, { ok: true, profile: accounts.privateView(me) }); }
      if (pathname === '/api/me/delete') {
        const b = await readBody(req);
        if (b.confirm !== true) return sendJson(res, 400, { error: 'Please confirm.' });
        accounts.remove(me);
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': accounts.logout(publicBase(req)) });
      }
      return sendJson(res, 404, { error: 'Not found' });
    }
    if (pathname === '/api/link' && req.method === 'POST') { // from the GeoFS panel: connect this pilot key to a profile
      const b = await readBody(req);
      const k = String(b.key || '');
      if (!RE_KEY.test(k)) return sendJson(res, 400, { error: 'Invalid key' });
      const r = accounts.linkWithCode(k, b.code, ip);
      return sendJson(res, r.status, r.ok ? { ok: true, name: r.name } : { error: r.error });
    }
    if (pathname === '/api/link/status' && req.method === 'POST') {
      const b = await readBody(req);
      const k = String(b.key || '');
      if (!RE_KEY.test(k)) return sendJson(res, 400, { error: 'Invalid key' });
      return sendJson(res, 200, { enabled: accounts.enabled, ...accounts.linkStatus(k) });
    }
    let mpil;
    if ((mpil = pathname.match(/^\/api\/pilot\/([a-f0-9]{12})$/)) && req.method === 'GET') {
      const v = accounts.publicProfile(mpil[1]);
      return v ? sendJson(res, 200, v) : sendJson(res, 404, { error: 'This pilot profile does not exist or is private.' });
    }
    if (pathname === '/api/flights' && req.method === 'GET') {
      return sendJson(res, 200, { now, flights: listSummaries(now) });
    }
    let m;
    if ((m = pathname.match(/^\/api\/flight\/([A-Za-z0-9]{2,8})$/)) && req.method === 'GET') {
      const f = flights.get(m[1].toUpperCase());
      if (!f || !f.pos) return sendJson(res, 404, { error: 'Flight not found' });
      const since = Number(url.searchParams.get('since')) || 0;
      let trail = f.trail;
      if (since) { // a gap marker (null) is only sent together with the newer points that follow it
        trail = trail.filter((p, i) => (p === null ? !!(trail[i + 1] && trail[i + 1][0] > since) : p[0] > since));
      }
      else if (trail.length > 1500) { const step = Math.ceil(trail.length / 1500); trail = trail.filter((_, i) => i % step === 0 || i === trail.length - 1); }
      const photo = photos.findForFlight(f.flightNo, f.aircraft);
      const wantPrefix = (/^([A-Z]{3})/.exec(f.flightNo) || [])[1] || null;
      return sendJson(res, 200, {
        ...summarize(f, now), depInfo: airportInfo(f.dep), arrInfo: airportInfo(f.arr), trail,
        origArrInfo: f.diverted && f.origArr ? airportInfo(f.origArr) : null, divertPoint: f.diverted ? f.divertPoint : null,
        acars: f.acars, route: f.route,
        photo: photo ? photos.publicView(photo) : null,
        photoWanted: !photo && wantPrefix ? { prefix: wantPrefix, type: f.aircraft || '' } : null,
      });
    }
    if ((m = pathname.match(/^\/api\/airport\/([A-Za-z]{3,4})$/)) && req.method === 'GET') {
      const code = m[1].toUpperCase();
      const a = airportInfo(code);
      if (a) return sendJson(res, 200, a);
      return sendJson(res, 404, { error: code.length === 4 ? `Unknown airport "${code}". Check the 4-letter ICAO code.` : icaoProblem(code, 'this'), suggest: IATA_TO_ICAO[code] || null });
    }
    if (pathname === '/api/nearest-airport' && req.method === 'GET') {
      const lat = Number(url.searchParams.get('lat')), lon = Number(url.searchParams.get('lon'));
      const max = Math.min(Math.max(Number(url.searchParams.get('max')) || 10, 1), 50);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return sendJson(res, 400, { error: 'lat and lon are required' });
      const a = nearestAirport(lat, lon, max);
      return a ? sendJson(res, 200, a) : sendJson(res, 404, { error: 'No airport nearby' });
    }
    if (pathname === '/api/config') return sendJson(res, 200, { cartoKey: CARTO_KEY });

    // ----- aircraft photos (public) -----
    if (pathname === '/api/photos/config' && req.method === 'GET') return sendJson(res, 200, photos.config());
    if (pathname === '/api/photos' && req.method === 'GET') {
      const sp = url.searchParams;
      return sendJson(res, 200, photos.listPublic({ prefix: /^[A-Za-z]{3}$/.test(sp.get('prefix') || '') ? sp.get('prefix') : '', q: (sp.get('q') || '').slice(0, 30), limit: sp.get('limit'), offset: sp.get('offset') }));
    }
    if (pathname === '/api/photos' && req.method === 'POST') {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Photos can only be uploaded from this website.' });
      const sp = url.searchParams;
      if (sp.get('agree') !== '1') return sendJson(res, 400, { error: 'Please confirm that you have read the photo guidelines.' });
      if (Number(req.headers['content-length']) > photos.MAX_BYTES) { const e = new Error('That upload is too large.'); e.status = 413; throw e; }
      const buf = await readRaw(req, photos.MAX_BYTES);
      const r = photos.add({ buf, prefix: sp.get('prefix'), type: sp.get('type'), credit: sp.get('credit'), ipHash: photos.hashIp(ip) });
      if (r.error) return sendJson(res, r.status, { error: r.error });
      return sendJson(res, 201, { ok: true, id: r.photo.id, status: r.photo.status });
    }
    let mp;
    if ((mp = pathname.match(/^\/api\/photos\/([a-f0-9]{24})\/report$/)) && req.method === 'POST') {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Reports can only be sent from this website.' });
      const r = photos.report(mp[1], photos.hashIp(ip));
      return r.error ? sendJson(res, r.status, { error: r.error }) : sendJson(res, 200, { ok: true });
    }

    // ----- photo review (admin key required) -----
    if (pathname.startsWith('/api/admin/')) {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Not allowed.' });
      const ok = isAdmin(req, ip);
      if (ok === null) return sendJson(res, 429, { error: 'Too many wrong keys. Try again in a few minutes.' });
      if (!ok) return sendJson(res, 401, { error: 'Wrong admin key.' });
      if (pathname === '/api/admin/ping') return sendJson(res, 200, { ok: true, review: PHOTO_REVIEW });
      if (pathname === '/api/admin/photos' && req.method === 'GET') return sendJson(res, 200, photos.adminList(url.searchParams.get('status') || 'pending'));
      let ma;
      if ((ma = pathname.match(/^\/api\/admin\/photos\/([a-f0-9]{24})\/image$/)) && req.method === 'GET') {
        const f = photos.anyFile(ma[1]);
        return serveImage(req, res, f && Object.assign({ priv: true }, f));
      }
      if ((ma = pathname.match(/^\/api\/admin\/photos\/([a-f0-9]{24})\/(approve|delete)$/)) && req.method === 'POST') {
        const b = await readBody(req);
        const r = ma[2] === 'approve' ? photos.approve(ma[1]) : photos.remove(ma[1], b.block === true);
        return r.error ? sendJson(res, r.status, { error: r.error }) : sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 404, { error: 'Not found' });
    }
    if (pathname === '/api/health') return sendJson(res, 200, { ok: true, flights: flights.size, demo: DEMO });
    if (pathname === '/api/stream' && req.method === 'GET') {
      if (sseClients.size >= MAX_SSE_CLIENTS) return sendJson(res, 503, { error: 'Too many viewers' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...CORS });
      res.write(`retry: 2000\nevent: flights\ndata: ${streamPayload(now)}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    if (status === 413) { res.shouldKeepAlive = false; res.on('finish', () => req.destroy()); }
    if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Server error' : err.message });
  }
});
server.headersTimeout = 15e3;
server.requestTimeout = 60e3; // photo uploads on slow connections

// ---------- demo flights ----------
function startDemo() {
  const routes = [
    ['OMDB', 'EGLL', 'EK001', 'Airbus A380-800', 38000, 490],
    ['KJFK', 'KLAX', 'DL402', 'Boeing 737-800', 36000, 455],
    ['WSSS', 'YSSY', 'QF082', 'Boeing 787-9', 39000, 480],
    ['EDDF', 'OMDB', 'LH630', 'Airbus A350-900', 37000, 485],
    ['RJTT', 'KSFO', 'NH008', 'Boeing 777-300ER', 35000, 495, 'PANC'], // this one diverts to Anchorage half way
    ['SBGR', 'KMIA', 'LA800', 'Airbus A320', 37000, 450],
  ];
  const sims = routes.map(([dep, arr, flightNo, aircraft, cruiseAlt, cruiseGs, divertTo], i) => {
    const a = AIRPORTS[dep], b = AIRPORTS[arr];
    const totalNm = haversineNm(a[4], a[5], b[4], b[5]);
    return { dep, arr, flightNo, aircraft, cruiseAlt, cruiseGs, a, b, totalNm, divertTo, key: 'demo-key-' + flightNo.padEnd(12, 'x'),
      orig: { arr, a, b, totalNm },
      pilot: 'Demo ' + (i + 1), distNm: totalNm * (0.12 + 0.13 * i), squawk: String(2000 + i * 111).slice(0, 4).replace(/[89]/g, '1') };
  });
  function sample(s) {
    const f = Math.min(s.distNm / s.totalNm, 1);
    const [lat, lon] = interpolateGC(s.a[4], s.a[5], s.b[4], s.b[5], f);
    const climbEnd = Math.min(0.12, 120 / s.totalNm * 1.0 + 0.04), descStart = 1 - Math.min(0.15, 150 / s.totalNm + 0.05);
    let alt, gs;
    if (f < climbEnd && !s.rebased) { const k = f / climbEnd; alt = s.a[6] + (s.cruiseAlt - s.a[6]) * k; gs = 160 + (s.cruiseGs - 160) * Math.min(1, k * 1.5); }
    else if (f > descStart) { const k = (1 - f) / (1 - descStart); alt = s.b[6] + (s.cruiseAlt - s.b[6]) * k; gs = 140 + (s.cruiseGs - 140) * Math.min(1, k * 1.2); }
    else { alt = s.cruiseAlt; gs = s.cruiseGs; }
    return { lat, lon, alt, gs, f };
  }
  function step(s, now, dtS) {
    const base = { key: s.key, flightNo: s.flightNo, squawk: s.squawk, dep: s.dep, arr: s.arr, aircraft: s.aircraft, pilot: s.pilot };
    if (s.hold > 0) { // parked at the destination for a while, then fly the route again
      s.hold--;
      ingest({ ...base, lat: s.b[4], lon: s.b[5], alt: s.b[6], gs: 0, ias: 0, vs: 0, hdg: s.hdg || 0, onGround: true }, now, { demo: true });
      if (s.hold === 0) { Object.assign(s, s.orig, { distNm: 0, rebased: false, divertedDone: false }); }
      return;
    }
    if (s.divertTo && !s.divertedDone && s.distNm / s.totalNm >= 0.5 && AIRPORTS[s.divertTo]) {
      // change of plan: head for another airport from the current position
      const here = sample(s);
      s.a = ['', '', '', '', here.lat, here.lon, s.cruiseAlt]; s.b = AIRPORTS[s.divertTo]; s.arr = s.divertTo;
      s.totalNm = haversineNm(here.lat, here.lon, s.b[4], s.b[5]); s.distNm = 0; s.rebased = true; s.divertedDone = true;
    }
    const before = sample(s);
    const onGround = s.distNm === 0 && !s.rebased; // first sample of a leg is the parked aircraft
    s.distNm = Math.min(s.distNm + (before.gs * dtS) / 3600, s.totalNm);
    const cur = sample(s);
    const [nlat, nlon] = interpolateGC(s.a[4], s.a[5], s.b[4], s.b[5], Math.min(s.distNm / s.totalNm + 0.0005, 1));
    const vs = ((cur.alt - before.alt) / dtS) * 60;
    s.hdg = bearingDeg(cur.lat, cur.lon, nlat, nlon);
    ingest({ ...base, lat: onGround ? s.a[4] : cur.lat, lon: onGround ? s.a[5] : cur.lon, alt: onGround ? s.a[6] : cur.alt,
      gs: onGround ? 0 : cur.gs, ias: Math.min(cur.gs * (cur.alt > 30000 ? 0.55 : 0.9), 340), vs: onGround ? 0 : vs,
      hdg: s.hdg, onGround }, now, { demo: true });
    if (s.distNm >= s.totalNm) s.hold = 90; // ~3 minutes parked
  }
  // warm up history so trails and charts are populated right away
  const t0 = Date.now();
  for (const s of sims) {
    const startDist = s.distNm; s.distNm = 0;
    let t = 0;
    const warmS = (() => { // seconds needed to reach startDist at modelled speed
      let d = 0, secs = 0; while (d < startDist && secs < 40 * 3600) { s.distNm = d; d += (sample(s).gs * 20) / 3600; secs += 20; } s.distNm = 0; return secs; })();
    for (; t < warmS; t += 20) step(s, t0 - (warmS - t) * 1000, 20);
    if (!s.divertedDone) s.distNm = startDist;
    step(s, t0, 1);
  }
  setInterval(() => { const now = Date.now(); for (const s of sims) step(s, now, 2); }, 2000).unref();
  console.log(`Demo mode: ${sims.length} simulated flights running`);
}

// ---------- start ----------
if (require.main === module) {
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`\nPort ${PORT} is already in use. Another GeoFS Sky Tracker window is probably still running.\nClose it, or start this one on another port (for example: set PORT=3001 and run start.bat again).\n`);
    else console.error('The server could not start:', e.message);
    process.exit(1);
  });
  process.on('uncaughtException', (e) => console.error('Unexpected error (the server keeps running):', e));
  process.on('unhandledRejection', (e) => console.error('Unexpected error (the server keeps running):', e));
  Promise.all([photos.ready, accounts.ready]).then(() => server.listen(PORT, HOST, () => {
    console.log(`GeoFS Sky Tracker listening on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    if (DEMO) startDemo();
    console.log(`Aircraft photos: ${PHOTO_REVIEW ? 'new photos wait for your approval' : 'new photos are published immediately'}`);
    console.log(`Photo review page: http://localhost:${PORT}/admin`);
    if (ADMIN.generated) console.log(`Admin key (also saved in ${ADMIN.file}): ${ADMIN.key}`);
    else if (ADMIN.file) console.log(`Admin key: see ${ADMIN.file}`);
    else console.log('Admin key: the ADMIN_KEY you set');
    console.log(`Discord sign-in: ${accounts.enabled ? 'on' : 'off (set DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET to turn it on)'}`);
    console.log(`Photo storage: ${remoteStore ? remoteStore.kind : 'this computer only (set SUPABASE_URL and SUPABASE_SERVICE_KEY to keep photos online)'}`);
  }));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { photos.flush(); accounts.flush(); for (const r of sseClients) r.end(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); });
}
module.exports = { server, parseUpdate, ingest, flights, haversineNm, accounts };
