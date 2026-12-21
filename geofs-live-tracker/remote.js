'use strict';
/**
 * Optional online storage for the photo library, so photos survive restarts on hosts with no permanent disk
 * (Render's free plan, for example). Uses Supabase Storage over plain HTTPS, no packages needed.
 * Turn it on with SUPABASE_URL and SUPABASE_SERVICE_KEY (and SUPABASE_BUCKET, default "geoskytrack").
 */
function createRemote(env) {
  const url = String(env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = String(env.SUPABASE_SERVICE_KEY || '').trim();
  const bucket = String(env.SUPABASE_BUCKET || 'geoskytrack').trim();
  if (!/^https?:\/\/[^\s/]+/i.test(url) || !key) return null;
  const base = `${url}/storage/v1/object/${encodeURIComponent(bucket)}/`;
  const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
  // old-style keys are JWTs and go in both headers; the newer "sb_secret_..." keys are not JWTs and go in apikey only
  const hdr = (extra) => Object.assign(key.startsWith('sb_') ? { apikey: key } : { Authorization: 'Bearer ' + key, apikey: key }, extra);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function retry(fn, tries = 3) {
    let err;
    for (let i = 0; i < tries; i++) {
      try { return await fn(); } catch (e) { err = e; if (e.noRetry) break; if (i < tries - 1) await sleep(600 * (i + 1)); }
    }
    throw err;
  }
  const fail = async (what, r) => { let t = ''; try { t = (await r.text()).slice(0, 160); } catch (e) { /* ignore */ } const e = new Error(`${what} failed (${r.status}) ${t}`); e.noRetry = r.status === 401 || r.status === 403; return e; };
  return {
    kind: 'Supabase Storage (bucket "' + bucket + '")',
    /** The file's bytes, or null when it does not exist. Throws when the storage cannot be reached. */
    async get(p) {
      return retry(async () => {
        const r = await fetch(base + enc(p), { headers: hdr(), signal: AbortSignal.timeout(15000) });
        if (r.status === 200) return Buffer.from(await r.arrayBuffer());
        if (r.status === 404 || r.status === 400) return null;       // Supabase answers a missing file with 400 or 404
        throw await fail('Reading ' + p, r);
      });
    },
    async put(p, buf, mime) {
      return retry(async () => {
        const r = await fetch(base + enc(p), { method: 'POST', headers: hdr({ 'Content-Type': mime || 'application/octet-stream', 'x-upsert': 'true' }), body: buf, signal: AbortSignal.timeout(30000) });
        if (!r.ok) throw await fail('Saving ' + p, r);
      });
    },
    async del(p) {
      return retry(async () => {
        const r = await fetch(base + enc(p), { method: 'DELETE', headers: hdr(), signal: AbortSignal.timeout(15000) });
        if (!r.ok && r.status !== 404 && r.status !== 400) throw await fail('Deleting ' + p, r);
      });
    },
  };
}
module.exports = { createRemote };
