/* GeoFS Sky Tracker - pilot profile page (/profile = your own, /pilot/<id> = public). All dynamic text uses textContent. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const show = (id, on) => { $(id).hidden = !on; };
  const ERRORS = {
    cancelled: 'Sign in was cancelled. You can try again whenever you like.',
    state: 'That sign in link expired or did not start on this site. Please try again.',
    code: 'Discord did not finish the sign in. Please try again.',
    discord: 'Could not reach Discord. Please try again in a minute.',
    full: 'This site cannot take any more profiles right now.',
    off: 'Sign in with Discord is not turned on for this site yet.',
  };
  const pm = location.pathname.match(/^\/pilot\/([a-f0-9]{12})\/?$/);

  let toastTimer = 0;
  function toast(msg, ms = 3200) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms); }
  async function post(path, body) {
    const r = await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    let j = {}; try { j = await r.json(); } catch { /* ignore */ }
    if (!r.ok) throw new Error(j.error || 'Something went wrong.');
    return j;
  }

  // ---------- formatting ----------
  const nf = new Intl.NumberFormat('en-US');
  const num = (n) => nf.format(Math.round(n || 0));
  function hm(ms) { const m = Math.round(ms / 60000); return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm'; }
  function when(t) { try { return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); } catch { return ''; } }

  // ---------- rendering ----------
  function tile(label, value, unit) {
    const d = el('div', 'stat');
    const v = el('div', 'stat-v', value); if (unit) v.appendChild(el('small', null, ' ' + unit));
    d.append(v, el('div', 'stat-l', label));
    return d;
  }
  function renderRank(id, list, empty) {
    const ol = $(id); ol.textContent = '';
    if (!list || !list.length) { ol.appendChild(el('li', 'muted', empty)); return; }
    const max = list[0].n;
    list.forEach((x) => {
      const li = el('li');
      const bar = el('i'); bar.style.width = Math.max(6, Math.round((x.n / max) * 100)) + '%';
      li.append(el('span', 'rk-name', x.name), el('span', 'rk-n', String(x.n)), bar);
      ol.appendChild(li);
    });
  }
  function renderLog(log) {
    const body = $('logBody'); body.textContent = '';
    const has = log && log.length;
    show('logEmpty', !has); $('logTable').hidden = !has;
    (log || []).forEach((r) => {
      const tr = el('tr');
      tr.appendChild(el('td', null, when(r.t)));
      tr.appendChild(el('td', 'mono', r.flightNo || '-'));
      const route = el('td', 'mono', (r.dep || '?') + ' \u2192 ' + (r.arr || '?'));
      if (r.diverted) route.appendChild(el('span', 'tag', 'diverted'));
      tr.appendChild(route);
      tr.appendChild(el('td', null, r.aircraft || '-'));
      tr.appendChild(el('td', 'num', hm(r.airMs)));
      tr.appendChild(el('td', 'num', num(r.nm) + ' nm'));
      tr.appendChild(el('td', 'num', r.fpm == null ? '-' : num(r.fpm) + ' fpm'));
      body.appendChild(tr);
    });
  }
  function renderProfile(p) {
    document.title = p.name + ' - GeoFS Sky Tracker';
    $('pAvatar').src = p.avatar; $('pName').textContent = p.name;
    $('pSince').textContent = 'Pilot since ' + when(p.since);
    const s = p.stats, g = $('stats'); g.textContent = '';
    g.append(
      tile('Flights', num(s.flights)), tile('Time in the air', s.hours.toFixed(1), 'h'), tile('Distance flown', num(s.nm), 'nm'),
      tile('Airports', num(s.airportCount)), tile('Highest altitude', num(s.maxAlt), 'ft'), tile('Top ground speed', num(s.maxGs), 'kt'),
      tile('Average landing', s.avgLanding == null ? '-' : num(s.avgLanding), s.avgLanding == null ? '' : 'fpm'),
      tile('Softest landing', s.bestLanding == null ? '-' : num(s.bestLanding), s.bestLanding == null ? '' : 'fpm'),
    );
    renderRank('topAirports', s.topAirports, 'No airports yet.');
    renderRank('topAircraft', s.topAircraft, 'No aircraft yet.');
    renderLog(p.log);
  }

  // ---------- owner tools ----------
  let codeTimer = 0;
  function showCode(c) {
    clearInterval(codeTimer);
    const end = Date.now() + c.expiresInSec * 1000;
    $('codeVal').textContent = c.code; show('codeBox', true);
    const tick = () => {
      const left = Math.max(0, Math.round((end - Date.now()) / 1000));
      $('codeNote').textContent = left ? 'Expires in ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') : 'Expired. Get a new code.';
      if (!left) { clearInterval(codeTimer); $('codeVal').classList.add('dead'); }
    };
    $('codeVal').classList.remove('dead'); tick(); codeTimer = setInterval(tick, 1000);
  }
  function renderOwner(p) {
    show('vOwner', true); show('pActions', true);
    $('pPublicLink').href = '/pilot/' + p.pid;
    $('pPublicLink').hidden = !p.settings.publicProfile;
    $('setShow').checked = !!p.settings.showOnFlights;
    $('setPublic').checked = !!p.settings.publicProfile;
    $('linkedNote').textContent = p.linkedPilots
      ? p.linkedPilots + ' GeoFS pilot' + (p.linkedPilots === 1 ? ' is' : 's are') + ' linked to this profile.'
      : 'No GeoFS pilot is linked yet, so no flights are counted.';
    $('btnUnlink').disabled = !p.linkedPilots;
  }
  function wireOwner() {
    $('btnCode').addEventListener('click', async () => {
      try { showCode(await post('/api/me/link-code')); } catch (e) { toast(e.message); }
    });
    $('btnUnlink').addEventListener('click', async () => {
      if (!confirm('Unlink every GeoFS pilot from this profile? New flights will stop counting until you link again.')) return;
      try { await post('/api/me/unlink'); toast('Unlinked.'); load(); } catch (e) { toast(e.message); }
    });
    const save = async () => {
      $('setNote').textContent = 'Saving...';
      try {
        const r = await post('/api/me/settings', { showOnFlights: $('setShow').checked, publicProfile: $('setPublic').checked });
        renderOwner(r.profile); $('setNote').textContent = 'Saved.';
      } catch (e) { $('setNote').textContent = e.message; }
    };
    $('setShow').addEventListener('change', save); $('setPublic').addEventListener('change', save);
    $('btnLogout').addEventListener('click', async () => { try { await post('/api/auth/logout'); } catch { /* ignore */ } location.href = '/profile'; });
    $('btnDelete').addEventListener('click', async () => {
      if (!confirm('Delete your profile, stats and flight log for good? This cannot be undone.')) return;
      try { await post('/api/me/delete', { confirm: true }); location.href = '/profile'; } catch (e) { toast(e.message); }
    });
  }

  // ---------- load ----------
  async function load() {
    show('loading', false);
    if (pm) {
      let r; try { r = await fetch('/api/pilot/' + pm[1]); } catch { r = null; }
      if (!r || !r.ok) { $('missingText').textContent = 'This pilot profile does not exist or is private.'; show('vMissing', true); return; }
      renderProfile(await r.json()); show('vProfile', true); return;
    }
    let m; try { m = await (await fetch('/api/me', { credentials: 'same-origin' })).json(); } catch { m = { signedIn: false, enabled: false }; }
    if (m.signedIn) {
      show('vSignin', false); renderProfile(m.profile); renderOwner(m.profile); show('vProfile', true); return;
    }
    show('vProfile', false); show('vSignin', true);
    $('btnDiscord').hidden = !m.enabled; show('offNote', !m.enabled);
    const e = new URLSearchParams(location.search).get('error');
    if (e) { $('errorBox').textContent = ERRORS[e] || 'Sign in did not work. Please try again.'; show('errorBox', true); }
  }
  wireOwner();
  load();
})();
