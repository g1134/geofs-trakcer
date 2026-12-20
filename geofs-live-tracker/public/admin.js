/* GeoFS Sky Tracker - photo review page. The admin key is kept in this tab only (sessionStorage). */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  let key = '', tab = 'pending', list = [], shown = 0, review = true;
  const PAGE = 24;
  const urls = [];

  let toastTimer = 0;
  function toast(msg) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 3500); }
  async function api(method, path, body) {
    const res = await fetch(path, { method, headers: { 'X-Admin-Key': key, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(j.error || 'Request failed'), { status: res.status });
    return j;
  }

  async function login(k) {
    key = k;
    try {
      const j = await api('GET', '/api/admin/ping');
      review = j.review;
      try { sessionStorage.setItem('adminKey', k); } catch { /* ignore */ }
      $('login').hidden = true; $('panel').hidden = false;
      $('mode').textContent = review
        ? 'New photos wait here until you approve them. Photos that two different visitors report also come back here.'
        : 'Photos are published as soon as they are uploaded. Use this page to remove anything that breaks the guidelines.';
      if (!review) { tab = 'approved'; setTabButtons(); }
      await load();
    } catch (e) {
      key = ''; $('login').hidden = false; $('panel').hidden = true;
      $('loginMsg').textContent = e.message;
    }
  }
  $('loginForm').addEventListener('submit', (e) => { e.preventDefault(); login($('key').value.trim()); });
  $('signout').addEventListener('click', () => { try { sessionStorage.removeItem('adminKey'); } catch { /* ignore */ } location.reload(); });
  function setTabButtons() { document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tab === tab))); }
  document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => { tab = b.dataset.tab; setTabButtons(); load(); }));

  async function load() {
    const j = await api('GET', '/api/admin/photos?status=' + tab).catch((e) => { toast(e.message); return null; });
    if (!j) return;
    $('nPending').textContent = j.counts.pending; $('nApproved').textContent = j.counts.approved;
    list = j.photos; shown = 0;
    for (const u of urls.splice(0)) URL.revokeObjectURL(u);
    $('agrid').textContent = '';
    renderMore();
  }
  function renderMore() {
    for (const p of list.slice(shown, shown + PAGE)) $('agrid').appendChild(item(p));
    shown = Math.min(list.length, shown + PAGE);
    $('amore').hidden = shown >= list.length;
    const empty = list.length === 0;
    $('aempty').hidden = !empty;
    $('aempty').textContent = tab === 'pending' ? 'Nothing is waiting for review.' : 'No photos are live yet.';
  }
  $('amore').addEventListener('click', renderMore);

  function item(p) {
    const box = el('article', 'a-item' + (p.flagged ? ' flagged' : ''));
    const img = el('img'); img.alt = p.prefix + ' ' + p.type + ' (not loaded yet)'; img.width = 300; img.height = 200;
    // photos in the queue are private, so fetch them with the key and show them from memory
    fetch('/api/admin/photos/' + p.id + '/image', { headers: { 'X-Admin-Key': key } }).then((r) => r.blob()).then((b) => { const u = URL.createObjectURL(b); urls.push(u); img.src = u; img.alt = p.prefix + ' ' + p.type + ' aircraft'; }).catch(() => {});
    const meta = el('div', 'a-meta');
    const line = el('div', 'strip-line'); line.append(el('span', 'cs', p.prefix), el('span', null, p.type));
    meta.append(line);
    meta.append(el('div', 'muted small', (p.credit ? 'Credit: ' + p.credit + '. ' : 'No credit given. ') + p.width + ' x ' + p.height + ', ' + (p.bytes / 1048576).toFixed(1) + ' MB'));
    meta.append(el('div', 'muted small', 'Uploaded ' + new Date(p.createdAt).toLocaleString() + ' by visitor ' + p.uploader + (p.banned ? ' (blocked)' : '')));
    if (p.flagged) meta.append(el('div', 'warn', 'Reported by ' + p.reports + ' visitors'));
    const acts = el('div', 'a-actions');
    if (p.status !== 'approved' || p.flagged) acts.append(button(p.flagged ? 'Keep it live' : 'Approve', 'primary', () => act(p, 'approve')));
    acts.append(button('Remove', 'danger', () => { if (confirm('Remove this photo permanently?')) act(p, 'delete'); }));
    acts.append(button('Remove and block uploader', 'danger', () => { if (confirm('Remove this photo and block this visitor from uploading again?')) act(p, 'delete', { block: true }); }));
    box.append(img, meta, acts);
    return box;
  }
  function button(text, cls, fn) { const b = el('button', 'btn ' + cls, text); b.type = 'button'; b.addEventListener('click', fn); return b; }
  async function act(p, what, body) {
    try { await api('POST', '/api/admin/photos/' + p.id + '/' + what, body || {}); toast(what === 'approve' ? 'Approved' : 'Removed'); await load(); }
    catch (e) { toast(e.message); }
  }

  let saved = ''; try { saved = sessionStorage.getItem('adminKey') || ''; } catch { /* ignore */ }
  if (saved) login(saved);
})();
