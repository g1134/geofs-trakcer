'use strict';
/**
 * Aircraft photo library: storage, image validation, flight matching and the moderation queue.
 * Zero dependencies. Photos live on disk in <dataDir>/photos, their details in <dataDir>/photos.json.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 6 * 1024 * 1024;
const MIN_W = 800, MIN_H = 400, MAX_SIDE = 12000;
const MAX_PENDING = 300;
const MAX_PHOTOS = 5000;
const MAX_PER_AIRCRAFT = 40;

// ---------- image sniffing (we never trust the file name or the browser's content type) ----------
function sniff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) return null;
  // JPEG: walk the markers until the frame header, which holds the size
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let pos = 2;
    while (pos + 9 < buf.length) {
      if (buf[pos] !== 0xff) return null;
      const marker = buf[pos + 1];
      if (marker === 0xff) { pos++; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; }
      if (marker === 0xd9 || marker === 0xda) return null;
      const len = buf.readUInt16BE(pos + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { ext: 'jpg', mime: 'image/jpeg', width: buf.readUInt16BE(pos + 7), height: buf.readUInt16BE(pos + 5) };
      }
      pos += 2 + len;
    }
    return null;
  }
  // PNG
  if (buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a && buf.toString('latin1', 12, 16) === 'IHDR') {
    return { ext: 'png', mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // WebP
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    const kind = buf.toString('latin1', 12, 16);
    if (kind === 'VP8 ' && buf.length > 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return { ext: 'webp', mime: 'image/webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (kind === 'VP8L' && buf.length > 25 && buf[20] === 0x2f) {
      return { ext: 'webp', mime: 'image/webp', width: 1 + (((buf[22] & 0x3f) << 8) | buf[21]), height: 1 + (((buf[24] & 0x0f) << 10) | (buf[23] << 2) | ((buf[22] & 0xc0) >> 6)) };
    }
    if (kind === 'VP8X' && buf.length > 30) {
      return { ext: 'webp', mime: 'image/webp', width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    }
  }
  return null;
}

// ---------- text helpers + aircraft type matching ----------
const alnum = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');
const numbers = (s) => String(s == null ? '' : s).toLowerCase().match(/\d{3,4}/g) || [];
function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
/**
 * How well does a photo's aircraft type (what the uploader typed, e.g. "A350") describe the aircraft a
 * flight reports (e.g. "Airbus A350-900")? 0 = no match, higher = more specific.
 */
function typeScore(photoType, aircraftName) {
  const pk = alnum(photoType), ak = alnum(aircraftName);
  if (pk.length < 3 || !ak) return 0;
  if (ak.includes(pk) || (ak.length >= 4 && pk.includes(ak))) return 10 + pk.length;
  const pn = numbers(photoType), an = new Set(numbers(aircraftName));
  if (pn.length && pn.every((n) => an.has(n))) return 5 + pn.length; // "B777" matches "Boeing 777-300ER"
  return 0;
}
/** The airline callsign prefix of a flight number: UAE223 -> UAE. Null when it does not start with 3 letters. */
function callsignPrefix(flightNo) {
  const m = /^([A-Z]{3})/.exec(String(flightNo || '').toUpperCase());
  return m ? m[1] : null;
}

function createPhotoStore(opts) {
  const review = opts.review !== false;                 // true: every photo waits for approval
  const reportHide = opts.reportHide || 2;               // this many different reports pull a photo back to the queue
  const uploadsPerHour = opts.uploadsPerHour || 5;
  const remote = opts.remote || null;                    // optional online copy (see remote.js)
  const photoDir = path.join(opts.dataDir, 'photos');
  const metaFile = path.join(opts.dataDir, 'photos.json');
  fs.mkdirSync(photoDir, { recursive: true });

  let data = { salt: crypto.randomBytes(16).toString('hex'), banned: [], photos: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (raw && Array.isArray(raw.photos)) data = Object.assign(data, raw);
  } catch (e) {
    if (e.code !== 'ENOENT') {
      try { fs.copyFileSync(metaFile, metaFile + '.broken-' + Date.now()); } catch (e2) { /* ignore */ }
      console.error('photos.json could not be read; starting with an empty library (a copy was kept).');
    }
  }
  const byId = new Map(data.photos.map((p) => [p.id, p]));

  let timer = null;
  function writeNow() {
    const tmp = metaFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, metaFile);
    pushMeta();
  }
  // ----- online copy: photos.json is saved to remote storage, image files are saved there too and fetched back on demand -----
  let remoteOk = !remote;          // false until the online copy has been read once (never overwrite it blindly)
  let pushing = false, pushAgain = false;
  async function pushMeta() {
    if (!remote || !remoteOk) return;
    if (pushing) { pushAgain = true; return; }
    pushing = true;
    try {
      do { pushAgain = false; await remote.put('photos.json', Buffer.from(JSON.stringify(data)), 'application/json'); } while (pushAgain);
    } catch (e) { console.error('Could not save the photo list online (will retry):', e.message); setTimeout(pushMeta, 30000).unref(); }
    finally { pushing = false; }
  }
  /** Use the online list, keeping anything that exists only here. */
  function adopt(raw) {
    const mine = data.photos, ids = new Set(raw.photos.map((p) => p.id));
    data = Object.assign({ salt: data.salt, banned: [], photos: [] }, raw);
    for (const p of mine) if (!ids.has(p.id)) data.photos.push(p);
    for (const b of (raw.banned || [])) if (!data.banned.includes(b)) data.banned.push(b);
    byId.clear(); for (const p of data.photos) byId.set(p.id, p);
  }
  async function loadRemote() {
    try {
      const b = await remote.get('photos.json');
      if (b) { const raw = JSON.parse(b.toString('utf8')); if (raw && Array.isArray(raw.photos)) adopt(raw); }
      remoteOk = true;
      const tmp = metaFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(data)); fs.renameSync(tmp, metaFile);
      pushMeta();
      return true;
    } catch (e) {
      console.error('Could not read the online photo storage yet:', e.message);
      return false;
    }
  }
  function save() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; try { writeNow(); } catch (e) { console.error('Could not save photos.json:', e.message); } }, 300);
    timer.unref();
  }
  function flush() { if (timer) { clearTimeout(timer); timer = null; } try { writeNow(); } catch (e) { /* ignore */ } }
  if (!fs.existsSync(metaFile)) { try { writeNow(); } catch (e) { /* ignore */ } }

  // the site starts after at most 6 s even when the online storage is slow or down; it keeps trying in the background
  const ready = !remote ? Promise.resolve() : Promise.race([
    loadRemote().then((ok) => {
      if (!ok) { const t = setInterval(async () => { if (await loadRemote()) clearInterval(t); }, 30000); t.unref(); }
    }),
    new Promise((r) => setTimeout(r, 6000).unref()),
  ]);
  if (remote) setInterval(() => { remote.get('photos.json').catch(() => {}); }, 12 * 3600e3).unref();   // keeps a free storage project from being paused for inactivity

  const hashIp = (ip) => crypto.createHash('sha256').update(data.salt + String(ip)).digest('hex').slice(0, 32);
  const fail = (error, status) => ({ error, status: status || 400 });
  const url = (p) => '/img/' + p.id + '.' + p.ext;
  const publicView = (p) => ({ id: p.id, prefix: p.prefix, type: p.type, credit: p.credit, createdAt: p.createdAt, width: p.width, height: p.height, url: url(p) });
  const adminView = (p) => Object.assign(publicView(p), {
    status: p.status, flagged: !!p.flagged, reports: (p.reports || []).length, bytes: p.bytes,
    uploader: p.uploader.slice(0, 8), banned: data.banned.includes(p.uploader), approvedAt: p.approvedAt || null,
  });
  const approved = () => data.photos.filter((p) => p.status === 'approved');

  return {
    MAX_BYTES, MIN_W, MIN_H,
    hashIp,
    config: () => ({ review, maxBytes: MAX_BYTES, minWidth: MIN_W, minHeight: MIN_H, uploadsPerHour, reportHide }),
    flush,

    add({ buf, prefix, type, credit, ipHash }) {
      prefix = String(prefix || '').trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(prefix)) return fail('Enter the first 3 letters of the airline callsign, for example UAE.');
      type = cleanText(type, 24);
      if (alnum(type).length < 3 || !/^[A-Za-z0-9 .\-\/+]+$/.test(type)) return fail('Enter the aircraft type using letters and numbers, for example A350 or 777-300ER.');
      credit = cleanText(credit, 40);
      if (data.banned.includes(ipHash)) return fail('Uploads from this connection are blocked.', 403);
      const info = sniff(buf);
      if (!info) return fail('That file is not a valid JPG, PNG or WebP image.');
      if (info.width < MIN_W || info.height < MIN_H) return fail('The photo is too small. It needs to be at least ' + MIN_W + ' x ' + MIN_H + ' pixels.');
      if (info.width > MAX_SIDE || info.height > MAX_SIDE) return fail('The photo has too many pixels. Keep the longest side under ' + MAX_SIDE + ' px.');
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      if (data.photos.some((p) => p.sha === sha)) return fail('This photo has already been uploaded.', 409);
      const hourAgo = Date.now() - 3600e3;
      if (data.photos.filter((p) => p.uploader === ipHash && p.createdAt > hourAgo).length >= uploadsPerHour) return fail('You can upload ' + uploadsPerHour + ' photos per hour. Please try again later.', 429);
      if (data.photos.filter((p) => p.status === 'pending').length >= MAX_PENDING) return fail('The review queue is full. Please try again later.', 503);
      if (data.photos.length >= MAX_PHOTOS) return fail('The photo library is full.', 503);
      const key = alnum(type);
      if (data.photos.filter((p) => p.prefix === prefix && alnum(p.type) === key).length >= MAX_PER_AIRCRAFT) return fail('There are already plenty of photos for ' + prefix + ' ' + type + '.');

      const id = crypto.randomBytes(12).toString('hex');
      fs.writeFileSync(path.join(photoDir, id + '.' + info.ext), buf, { flag: 'wx' });
      if (remote) remote.put('photos/' + id + '.' + info.ext, buf, info.mime).catch((e) => console.error('Could not save a photo online:', e.message));
      const photo = {
        id, prefix, type, credit, ext: info.ext, mime: info.mime, width: info.width, height: info.height, bytes: buf.length,
        sha, uploader: ipHash, createdAt: Date.now(), status: review ? 'pending' : 'approved', flagged: false, reports: [],
        approvedAt: review ? null : Date.now(),
      };
      data.photos.push(photo); byId.set(id, photo); save();
      return { photo };
    },

    /** Approved photos only, newest first. */
    listPublic({ prefix, q, limit, offset }) {
      let list = approved();
      if (prefix) list = list.filter((p) => p.prefix === String(prefix).toUpperCase());
      const qk = alnum(q);
      if (qk) list = list.filter((p) => alnum(p.type).includes(qk) || alnum(p.credit).includes(qk) || p.prefix.toLowerCase().includes(qk));
      list.sort((a, b) => b.createdAt - a.createdAt);
      const total = list.length;
      const start = Math.max(0, Number(offset) || 0), n = Math.min(Math.max(Number(limit) || 24, 1), 60);
      return { total, photos: list.slice(start, start + n).map(publicView) };
    },

    /** The best approved photo for a flight, or null. */
    findForFlight(flightNo, aircraft) {
      const prefix = callsignPrefix(flightNo);
      if (!prefix) return null;
      const cands = approved().filter((p) => p.prefix === prefix);
      if (!cands.length) return null;
      if (!alnum(aircraft)) return cands.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
      let best = null, bestScore = 0;
      for (const p of cands) {
        const s = typeScore(p.type, aircraft);
        if (s > 0 && (s > bestScore || (s === bestScore && p.createdAt > best.createdAt))) { best = p; bestScore = s; }
      }
      return best;
    },
    publicView,
    ready,
    /** Fetch a missing image file back from the online copy. Resolves true when it is on disk again. */
    async restoreFile(file) {
      if (!remote) return false;
      const name = path.basename(String(file));
      if (!/^[a-f0-9]{24}\.(jpg|png|webp)$/.test(name) || !byId.has(name.slice(0, 24))) return false;
      try { const b = await remote.get('photos/' + name); if (!b) return false; fs.writeFileSync(path.join(photoDir, name), b); return true; } catch (e) { return false; }
    },

    /** File details for a photo that is visible to the public. */
    publicFile(id, ext) {
      const p = byId.get(id);
      if (!p || p.status !== 'approved' || p.ext !== ext) return null;
      return { file: path.join(photoDir, p.id + '.' + p.ext), mime: p.mime };
    },
    anyFile(id) {
      const p = byId.get(id);
      return p ? { file: path.join(photoDir, p.id + '.' + p.ext), mime: p.mime } : null;
    },

    report(id, ipHash) {
      const p = byId.get(id);
      if (!p || p.status !== 'approved') return fail('Photo not found.', 404);
      if (p.reports.includes(ipHash)) return { ok: true, already: true };
      p.reports.push(ipHash);
      if (p.reports.length >= reportHide) { p.status = 'pending'; p.flagged = true; }
      save();
      return { ok: true };
    },

    // ----- admin -----
    adminList(status) {
      let list = data.photos;
      if (status === 'pending') list = list.filter((p) => p.status === 'pending');
      else if (status === 'approved') list = list.filter((p) => p.status === 'approved');
      list = list.slice().sort((a, b) => (b.flagged - a.flagged) || (b.createdAt - a.createdAt));
      return {
        counts: { pending: data.photos.filter((p) => p.status === 'pending').length, approved: approved().length, banned: data.banned.length },
        photos: list.slice(0, 300).map(adminView),
      };
    },
    approve(id) {
      const p = byId.get(id);
      if (!p) return fail('Photo not found.', 404);
      p.status = 'approved'; p.flagged = false; p.reports = []; p.approvedAt = Date.now(); save();
      return { ok: true };
    },
    remove(id, block) {
      const p = byId.get(id);
      if (!p) return fail('Photo not found.', 404);
      data.photos = data.photos.filter((x) => x.id !== id); byId.delete(id);
      if (block && !data.banned.includes(p.uploader)) data.banned.push(p.uploader);
      fs.unlink(path.join(photoDir, p.id + '.' + p.ext), () => {});
      if (remote) remote.del('photos/' + p.id + '.' + p.ext).catch((e) => console.error('Could not delete a photo online:', e.message));
      save();
      return { ok: true };
    },
  };
}

module.exports = { createPhotoStore, sniff, typeScore, callsignPrefix, MAX_BYTES };
