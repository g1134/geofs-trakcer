'use strict';
/**
 * Pilot accounts for GeoFS Sky Tracker: "Sign in with Discord", pilot profiles and flight stats.
 * Zero dependencies. Needs DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET to turn sign-in on.
 *
 * What is stored per pilot (nothing else): a random public id, the Discord user id, display name and avatar hash,
 * a hash of each linked GeoFS pilot key (never the key itself), settings, stats and the last 100 flights.
 * Discord login tokens are used once and thrown away. Only the "identify" permission is requested.
 *
 * Profiles are saved to data/profiles.json and, when Supabase is configured, to the same online bucket as the photos,
 * so they survive restarts on hosts without a permanent disk.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SESSION_DAYS = 30;
const CODE_TTL_MS = 10 * 60e3;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const MAX_KEYS = 5, LOG_KEEP = 100, MAX_PROFILES = 20000;
const REMOTE_FILE = 'profiles.json';

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const b64u = (b) => Buffer.from(b).toString('base64url');
const cleanName = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 32);
const round = (n, d = 0) => { const m = 10 ** d; return Math.round(n * m) / m; };

function emptyStats() {
  return { flights: 0, airMs: 0, airNm: 0, maxAlt: 0, maxGs: 0, diversions: 0, landings: 0, landingSum: 0, bestLanding: null, worstLanding: null, airports: {}, types: {} };
}

function createAccounts({ remote, dataDir, env, log = console }) {
  const clientId = String(env.DISCORD_CLIENT_ID || '').trim();
  const clientSecret = String(env.DISCORD_CLIENT_SECRET || '').trim();
  const enabled = /^\d{5,25}$/.test(clientId) && clientSecret.length >= 8;
  const API = String(env.DISCORD_API || 'https://discord.com/api').replace(/\/+$/, '');
  const secret = String(env.SESSION_SECRET || '').trim() || sha('geoskytrack-session:' + clientSecret + ':' + clientId);
  const file = path.join(dataDir, 'profiles.json');

  /** @type {Map<string, any>} public id -> profile */
  const profiles = new Map();
  const byDiscord = new Map();   // discord id -> public id
  const byKeyHash = new Map();   // sha256(pilot key) -> public id
  const codes = new Map();       // link code -> { pid, exp }
  const codeOf = new Map();      // public id -> link code
  const linkFails = new Map();   // ip -> { n, start }
  let dirty = false, timer = null, remoteOk = !remote, saving = false;

  // ---------- persistence ----------
  function reindex() {
    byDiscord.clear(); byKeyHash.clear();
    for (const [pid, p] of profiles) { byDiscord.set(p.discordId, pid); for (const h of p.keys) byKeyHash.set(h, pid); }
  }
  function adopt(json) {
    const src = json && typeof json === 'object' && json.profiles && typeof json.profiles === 'object' ? json.profiles : {};
    for (const pid of Object.keys(src)) {
      const p = src[pid];
      if (!/^[a-f0-9]{12}$/.test(pid) || !p || typeof p !== 'object' || !/^\d{5,25}$/.test(String(p.discordId))) continue;
      const mine = profiles.get(pid);
      if (mine && (mine.updated || 0) >= (p.updated || 0)) continue;
      profiles.set(pid, {
        pid, discordId: String(p.discordId), name: cleanName(p.name) || 'Pilot', avatar: /^[a-z0-9_]{1,64}$/i.test(p.avatar || '') ? p.avatar : '',
        created: Number(p.created) || Date.now(), updated: Number(p.updated) || 0,
        keys: Array.isArray(p.keys) ? p.keys.filter((h) => /^[a-f0-9]{64}$/.test(h)).slice(0, MAX_KEYS) : [],
        settings: { showOnFlights: p.settings ? p.settings.showOnFlights !== false : true, publicProfile: p.settings ? p.settings.publicProfile !== false : true },
        stats: Object.assign(emptyStats(), p.stats || {}),
        log: Array.isArray(p.log) ? p.log.slice(0, LOG_KEEP) : [],
      });
    }
    reindex();
  }
  const snapshot = () => JSON.stringify({ v: 1, profiles: Object.fromEntries(profiles) });
  function writeLocal() {
    try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, snapshot(), { mode: 0o600 }); fs.renameSync(tmp, file); } catch (e) { log.error('Could not save profiles:', e.message); }
  }
  async function loadRemote() {
    const buf = await remote.get(REMOTE_FILE);
    if (buf) { try { adopt(JSON.parse(buf.toString('utf8'))); } catch (e) { log.error('Online profile list is unreadable:', e.message); } }
    remoteOk = true;
  }
  async function pushRemote() {
    if (!remote || saving) return;
    saving = true;
    try {
      if (!remoteOk) await loadRemote();           // never overwrite the online copy before we have read it
      await remote.put(REMOTE_FILE, Buffer.from(snapshot()), 'application/json');
    } catch (e) { log.error('Could not save profiles online:', e.message); dirty = true; schedule(30000); }
    finally { saving = false; }
  }
  function schedule(ms = 2500) { if (!timer) timer = setTimeout(() => { timer = null; flushNow(); }, ms); timer.unref && timer.unref(); }
  function touch(p) { if (p) p.updated = Date.now(); dirty = true; schedule(); }
  function flushNow() { if (!dirty) return; dirty = false; writeLocal(); pushRemote(); }
  function flush() { if (timer) { clearTimeout(timer); timer = null; } if (dirty) { dirty = false; writeLocal(); } }

  const ready = (async () => {
    try { adopt(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { /* none yet */ }
    if (remote) {
      try { await Promise.race([loadRemote(), new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), 6000))]); }
      catch (e) { log.error('Could not read profiles from online storage (will retry when saving):', e.message); }
    }
  })();

  // ---------- cookies and sessions ----------
  function parseCookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return out;
  }
  const mac = (s) => crypto.createHmac('sha256', secret).update(s).digest('base64url');
  const cookie = (name, value, base, maxAgeS) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${String(base).startsWith('https') ? '; Secure' : ''}`;
  function makeSession(pid, base) {
    const body = b64u(JSON.stringify({ p: pid, exp: Date.now() + SESSION_DAYS * 864e5 }));
    return cookie('gst_session', body + '.' + mac(body), base, SESSION_DAYS * 86400);
  }
  function sessionProfile(req) {
    const tok = parseCookies(req).gst_session;
    if (!tok || tok.length > 400) return null;
    const [body, sig] = tok.split('.');
    if (!body || !sig) return null;
    const want = mac(body);
    if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
    let d; try { d = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
    if (!d || !(d.exp > Date.now())) return null;
    return profiles.get(d.p) || null;
  }

  // ---------- Discord sign-in ----------
  function authUrl(base, state) {
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, scope: 'identify', state, redirect_uri: base + '/api/auth/discord/callback', prompt: 'none' });
    return 'https://discord.com/oauth2/authorize?' + q;
  }
  function authStart(base) {
    const state = crypto.randomBytes(16).toString('hex');
    return { location: authUrl(base, state), cookies: [cookie('gst_oauth', state, base, 600)] };
  }
  const avatarUrl = (p) => {
    if (p.avatar) return `https://cdn.discordapp.com/avatars/${p.discordId}/${p.avatar}.png?size=128`;
    let n = 0; try { n = Number((BigInt(p.discordId) >> 22n) % 6n); } catch { /* default 0 */ }
    return `https://cdn.discordapp.com/embed/avatars/${n}.png`;
  };
  /** Finish the login. Returns { location, cookies } and never throws. */
  async function authCallback(req, query, base) {
    const fail = (why) => ({ location: '/profile?error=' + why, cookies: [cookie('gst_oauth', '', base, 0)] });
    if (query.get('error')) return fail('cancelled');
    const state = String(query.get('state') || ''), code = String(query.get('code') || '');
    const want = parseCookies(req).gst_oauth || '';
    if (!state || !want || state.length !== want.length || !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(want))) return fail('state');
    if (!code || code.length > 200) return fail('code');
    try {
      const tr = await fetch(API + '/oauth2/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, signal: AbortSignal.timeout(10000),
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: base + '/api/auth/discord/callback', client_id: clientId, client_secret: clientSecret }),
      });
      if (!tr.ok) { log.error('Discord token exchange failed:', tr.status); return fail('discord'); }
      const tok = await tr.json();
      if (!tok || typeof tok.access_token !== 'string') return fail('discord');
      const ur = await fetch(API + '/users/@me', { headers: { Authorization: 'Bearer ' + tok.access_token }, signal: AbortSignal.timeout(10000) });
      if (!ur.ok) { log.error('Discord user lookup failed:', ur.status); return fail('discord'); }
      const u = await ur.json();
      if (!u || !/^\d{5,25}$/.test(String(u.id))) return fail('discord');
      await ready;
      let pid = byDiscord.get(String(u.id));
      const name = cleanName(u.global_name) || cleanName(u.username) || 'Pilot';
      const avatar = /^[a-z0-9_]{1,64}$/i.test(u.avatar || '') ? u.avatar : '';
      if (!pid) {
        if (profiles.size >= MAX_PROFILES) return fail('full');
        pid = crypto.randomBytes(6).toString('hex');
        profiles.set(pid, { pid, discordId: String(u.id), name, avatar, created: Date.now(), updated: Date.now(), keys: [], settings: { showOnFlights: true, publicProfile: true }, stats: emptyStats(), log: [] });
        byDiscord.set(String(u.id), pid);
      } else { const p = profiles.get(pid); p.name = name; p.avatar = avatar; }
      touch(profiles.get(pid));
      return { location: '/profile', cookies: [makeSession(pid, base), cookie('gst_oauth', '', base, 0)] };
    } catch (e) { log.error('Discord sign-in failed:', e.message); return fail('discord'); }
  }
  const logout = (base) => [cookie('gst_session', '', base, 0)];

  // ---------- linking a GeoFS pilot to a profile ----------
  function newLinkCode(p) {
    const old = codeOf.get(p.pid); if (old) codes.delete(old);
    for (const [c, v] of codes) if (v.exp < Date.now()) { codes.delete(c); if (codeOf.get(v.pid) === c) codeOf.delete(v.pid); }
    let code;
    do { code = Array.from(crypto.randomBytes(6), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join(''); } while (codes.has(code));
    codes.set(code, { pid: p.pid, exp: Date.now() + CODE_TTL_MS }); codeOf.set(p.pid, code);
    return { code, expiresInSec: CODE_TTL_MS / 1000 };
  }
  function linkWithCode(key, code, ip) {
    const now = Date.now();
    let f = linkFails.get(ip);
    if (!f || now - f.start > CODE_TTL_MS) { f = { n: 0, start: now }; linkFails.set(ip, f); }
    if (linkFails.size > 5000) linkFails.clear();
    if (f.n >= 10) return { status: 429, error: 'Too many wrong codes. Wait a few minutes and try again.' };
    const c = codes.get(String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''));
    if (!c || c.exp < now || !profiles.has(c.pid)) { f.n++; return { status: 400, error: 'That code is wrong or has expired. Get a new one on the website.' }; }
    const p = profiles.get(c.pid), h = sha(key);
    const other = byKeyHash.get(h);
    if (other && other !== p.pid) { const o = profiles.get(other); if (o) o.keys = o.keys.filter((x) => x !== h); touch(o); }
    if (!p.keys.includes(h)) { p.keys.unshift(h); if (p.keys.length > MAX_KEYS) p.keys.length = MAX_KEYS; }
    reindex(); codes.delete(String(code).toUpperCase().replace(/[^A-Z0-9]/g, '')); codeOf.delete(p.pid); touch(p);
    return { status: 200, ok: true, name: p.name };
  }
  const ownerOf = (key) => byKeyHash.get(sha(key)) || null;
  function linkStatus(key) { const pid = ownerOf(key); return pid ? { linked: true, name: profiles.get(pid).name } : { linked: false }; }

  // ---------- what flights show ----------
  function identity(pid) {
    const p = profiles.get(pid);
    if (!p || !p.settings.showOnFlights) return null;
    return { name: p.name, pid: p.settings.publicProfile ? p.pid : null };
  }

  // ---------- stats ----------
  function recordFlight(pid, r) {
    const p = profiles.get(pid);
    if (!p || !(r.airMs >= 120e3) || !(r.nm >= 5)) return false;
    const s = p.stats;
    s.flights++; s.airMs += r.airMs; s.airNm += r.nm;
    s.maxAlt = Math.max(s.maxAlt, r.maxAlt || 0); s.maxGs = Math.max(s.maxGs, r.maxGs || 0);
    if (r.diverted) s.diversions++;
    if (Number.isFinite(r.fpm)) {
      const d = Math.abs(r.fpm);
      s.landings++; s.landingSum += d;
      s.bestLanding = s.bestLanding == null ? d : Math.min(s.bestLanding, d);
      s.worstLanding = s.worstLanding == null ? d : Math.max(s.worstLanding, d);
    }
    if (/^[A-Z]{4}$/.test(r.arr) && (s.airports[r.arr] || Object.keys(s.airports).length < 400)) s.airports[r.arr] = (s.airports[r.arr] || 0) + 1;
    const ty = cleanName(r.aircraft);
    if (ty && (s.types[ty] || Object.keys(s.types).length < 150)) s.types[ty] = (s.types[ty] || 0) + 1;
    p.log.unshift({ t: r.landedAt, flightNo: cleanName(r.flightNo), dep: r.dep, arr: r.arr, aircraft: ty, airMs: Math.round(r.airMs), nm: Math.round(r.nm), fpm: Number.isFinite(r.fpm) ? Math.round(r.fpm) : null, diverted: !!r.diverted });
    if (p.log.length > LOG_KEEP) p.log.length = LOG_KEEP;
    touch(p);
    return true;
  }
  const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n).map(([k, v]) => ({ name: k, n: v }));
  function statsView(p) {
    const s = p.stats;
    return {
      flights: s.flights, hours: round(s.airMs / 3.6e6, 1), nm: Math.round(s.airNm), maxAlt: s.maxAlt, maxGs: s.maxGs, diversions: s.diversions,
      landings: s.landings, avgLanding: s.landings ? Math.round(s.landingSum / s.landings) : null, bestLanding: s.bestLanding != null ? Math.round(s.bestLanding) : null,
      airportCount: Object.keys(s.airports).length, topAirports: top(s.airports, 5), topAircraft: top(s.types, 5),
    };
  }
  function publicView(p) {
    return { pid: p.pid, name: p.name, avatar: avatarUrl(p), since: p.created, stats: statsView(p), log: p.log.slice(0, 30) };
  }
  function privateView(p) {
    return { ...publicView(p), log: p.log.slice(0, LOG_KEEP), settings: p.settings, linkedPilots: p.keys.length };
  }
  const publicProfile = (pid) => { const p = profiles.get(String(pid)); return p && p.settings.publicProfile ? publicView(p) : null; };
  function setSettings(p, b) {
    if (typeof b.showOnFlights === 'boolean') p.settings.showOnFlights = b.showOnFlights;
    if (typeof b.publicProfile === 'boolean') p.settings.publicProfile = b.publicProfile;
    touch(p);
  }
  function unlinkAll(p) { p.keys = []; reindex(); touch(p); }
  function remove(p) {
    profiles.delete(p.pid); reindex();
    const c = codeOf.get(p.pid); if (c) codes.delete(c); codeOf.delete(p.pid);
    dirty = true; flushNow();
  }

  return {
    enabled, ready, flush, authStart, authCallback, logout, sessionProfile, newLinkCode, linkWithCode, linkStatus, ownerOf, identity,
    recordFlight, publicProfile, privateView, setSettings, unlinkAll, remove, count: () => profiles.size,
  };
}

module.exports = { createAccounts };
