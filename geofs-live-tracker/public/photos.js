/* GeoFS Sky Tracker - aircraft photos page. All dynamic text uses textContent. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  let cfg = { review: true, minWidth: 800, minHeight: 400, maxBytes: 6 * 1024 * 1024 };
  let prepared = null;       // { blob, width, height } ready to upload
  let previewUrl = '';
  let preparing = false;
  let uploading = false;

  // ---------- toast ----------
  let toastTimer = 0;
  function toast(msg, ms = 3500) {
    const t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  // ---------- config ----------
  fetch('/api/photos/config').then((r) => r.json()).then((c) => {
    cfg = Object.assign(cfg, c);
    $('reviewNote').textContent = cfg.review
      ? 'New photos are checked by the site owner before they appear, so yours may take a little while. By uploading, you allow this website to show your photo to visitors. Photos that break these rules are removed and repeat offenders are blocked.'
      : 'Photos appear straight away and anyone can report a photo that breaks these rules. By uploading, you allow this website to show your photo to visitors. Photos that break these rules are removed and repeat offenders are blocked.';
  }).catch(() => {});

  // ---------- choosing and preparing the photo ----------
  // The browser re-draws the picture onto a canvas and saves it as a JPEG of at most 2000 px.
  // That shrinks the upload and drops any location data hidden in the original file.
  async function prepare(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('Use a JPG, PNG or WebP photo.');
    if (file.size > 40 * 1024 * 1024) throw new Error('That file is very large. Pick a photo under 40 MB.');
    const src = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = src;
      try { await img.decode(); } catch { throw new Error('Your browser could not open that image. Try a JPG or PNG.'); }
      const w = img.naturalWidth, h = img.naturalHeight;
      if (w < cfg.minWidth || h < cfg.minHeight) throw new Error('The photo is too small (' + w + ' x ' + h + '). It needs to be at least ' + cfg.minWidth + ' x ' + cfg.minHeight + ' pixels.');
      let scale = Math.min(1, 2000 / Math.max(w, h));
      for (const quality of [0.88, 0.8, 0.7, 0.6]) {
        const cw = Math.round(w * scale), ch = Math.round(h * scale);
        if (cw < cfg.minWidth || ch < cfg.minHeight) throw new Error('The photo has unusual proportions. Use a normal landscape or portrait photo.');
        const c = document.createElement('canvas'); c.width = cw; c.height = ch;
        const g = c.getContext('2d');
        g.fillStyle = '#ffffff'; g.fillRect(0, 0, cw, ch); g.drawImage(img, 0, 0, cw, ch);
        const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', quality));
        if (!blob) throw new Error('Could not prepare that photo.');
        if (blob.size <= cfg.maxBytes) return { blob, width: cw, height: ch, from: w + ' x ' + h };
        scale *= 0.85;
      }
      throw new Error('The photo is still too large after resizing. Try a smaller one.');
    } finally { URL.revokeObjectURL(src); }
  }

  function setFileNote(text, bad) { const n = $('fileNote'); n.textContent = text; n.className = 'small ' + (bad ? 'bad' : 'muted'); }
  function clearPhoto() {
    prepared = null;
    if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = ''; }
    $('preview').hidden = true; $('preview').removeAttribute('src');
    $('dropEmpty').hidden = false; $('drop').classList.remove('has-photo');
  }
  $('file').addEventListener('change', async () => {
    const file = $('file').files[0];
    clearPhoto(); setFileNote('');
    if (!file) { refresh(); return; }
    preparing = true; setFileNote('Preparing your photo...'); refresh();
    try {
      prepared = await prepare(file);
      previewUrl = URL.createObjectURL(prepared.blob);
      $('preview').src = previewUrl; $('preview').hidden = false;
      $('dropEmpty').hidden = true; $('drop').classList.add('has-photo');
      setFileNote('Ready: ' + prepared.width + ' x ' + prepared.height + ' pixels, ' + (prepared.blob.size / 1048576).toFixed(1) + ' MB. Click the photo to choose a different one.');
    } catch (e) {
      $('file').value = '';
      setFileNote(e.message, true);
    }
    preparing = false; refresh();
  });

  // ---------- form state ----------
  const prefixEl = $('prefix'), typeEl = $('type');
  prefixEl.addEventListener('input', () => { prefixEl.value = prefixEl.value.toUpperCase().replace(/[^A-Z]/g, ''); refresh(); });
  typeEl.addEventListener('input', refresh);
  $('agree').addEventListener('change', refresh);
  const typeOk = () => typeEl.value.replace(/[^a-z0-9]/gi, '').length >= 3 && /^[A-Za-z0-9 .\-\/+]+$/.test(typeEl.value.trim());
  function missing() {
    if (preparing) return 'Preparing your photo...';
    if (!prepared) return 'Choose a photo to continue.';
    if (prefixEl.value.length !== 3) return 'Enter the 3 letters of the airline callsign.';
    if (!typeOk()) return 'Enter the aircraft type, for example A350.';
    if (!$('agree').checked) return 'Tick the box to confirm you have read the guidelines.';
    return '';
  }
  function refresh() {
    const m = missing();
    $('submit').disabled = !!m || uploading;
    $('hint').textContent = uploading ? 'Uploading...' : m;
  }

  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (missing() || uploading) return;
    uploading = true; refresh();
    const r = $('result'); r.hidden = true;
    const prefix = prefixEl.value, type = typeEl.value.trim().replace(/\s+/g, ' ');
    try {
      const q = new URLSearchParams({ prefix, type, credit: $('credit').value.trim(), agree: '1' });
      const res = await fetch('/api/photos?' + q, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: prepared.blob });
      const j = await res.json().catch(() => ({}));
      if (res.status === 201) {
        r.className = 'result ok';
        r.textContent = j.status === 'approved'
          ? 'Your photo is live. Open the map and select a ' + prefix + ' ' + type + ' flight to see it.'
          : 'Thank you. Your photo is waiting for approval. Once it is approved it will show on ' + prefix + ' ' + type + ' flights for everyone.';
        r.hidden = false;
        clearPhoto(); $('file').value = ''; setFileNote(''); $('agree').checked = false; $('credit').value = '';
        if (j.status === 'approved') loadGallery(true);
      } else {
        r.className = 'result bad';
        r.textContent = j.error || (res.status === 413 ? 'That photo is too large.' : 'The upload did not work. Please try again.');
        r.hidden = false;
      }
    } catch {
      r.className = 'result bad'; r.textContent = 'Could not reach the server. Check your connection and try again.'; r.hidden = false;
    }
    uploading = false; refresh();
  });

  // ---------- gallery ----------
  let state = { prefix: '', q: '', offset: 0, total: 0, shown: 0, token: 0 };
  async function loadGallery(reset) {
    if (reset) { state.offset = 0; state.shown = 0; $('grid').textContent = ''; }
    const token = ++state.token;
    const p = new URLSearchParams({ limit: '24', offset: String(state.offset) });
    if (state.prefix.length === 3) p.set('prefix', state.prefix);
    if (state.q) p.set('q', state.q);
    let j;
    try { j = await (await fetch('/api/photos?' + p)).json(); } catch { $('count').textContent = 'Could not load photos.'; return; }
    if (token !== state.token) return;
    state.total = j.total;
    for (const photo of j.photos) $('grid').appendChild(tile(photo));
    state.offset += j.photos.length; state.shown += j.photos.length;
    $('empty').hidden = state.total > 0;
    $('more').hidden = state.shown >= state.total;
    $('count').textContent = state.total ? 'Showing ' + state.shown + ' of ' + state.total + ' photo' + (state.total === 1 ? '' : 's') : '';
  }
  function tile(p) {
    const fig = el('figure', 'tile');
    const btn = el('button', 'tile-img'); btn.type = 'button';
    btn.setAttribute('aria-label', 'View photo of ' + p.prefix + ' ' + p.type);
    const img = el('img'); img.src = p.url; img.alt = p.prefix + ' ' + p.type + ' aircraft'; img.loading = 'lazy'; img.width = 300; img.height = 200;
    btn.appendChild(img);
    btn.addEventListener('click', () => openViewer(p));
    const cap = el('figcaption');
    const line = el('div', 'strip-line');
    line.append(el('span', 'cs', p.prefix), el('span', null, p.type));
    cap.append(line, el('div', 'muted', p.credit ? 'Photo: ' + p.credit : ''));
    fig.append(btn, cap);
    return fig;
  }
  let debounce = 0;
  function filtersChanged() {
    state.prefix = $('fPrefix').value.toUpperCase().replace(/[^A-Z]/g, ''); $('fPrefix').value = state.prefix;
    state.q = $('fQ').value.trim();
    clearTimeout(debounce); debounce = setTimeout(() => loadGallery(true), 250);
  }
  $('fPrefix').addEventListener('input', filtersChanged);
  $('fQ').addEventListener('input', filtersChanged);
  $('more').addEventListener('click', () => loadGallery(false));

  // ---------- viewer + reporting ----------
  let viewing = null;
  function openViewer(p) {
    viewing = p;
    $('viewerImg').src = p.url; $('viewerImg').alt = p.prefix + ' ' + p.type + ' aircraft';
    $('viewerCs').textContent = p.prefix; $('viewerType').textContent = p.type;
    $('viewerCredit').textContent = p.credit ? 'Photo: ' + p.credit : '';
    $('viewer').showModal();
  }
  $('viewerClose').addEventListener('click', () => $('viewer').close());
  $('viewer').addEventListener('click', (e) => { if (e.target === $('viewer')) $('viewer').close(); });
  $('viewerReport').addEventListener('click', async () => {
    if (!viewing || !window.confirm('Report this photo as breaking the guidelines?')) return;
    try {
      const res = await fetch('/api/photos/' + viewing.id + '/report', { method: 'POST' });
      toast(res.ok ? 'Thank you. Your report was sent.' : 'The report could not be sent.');
    } catch { toast('The report could not be sent.'); }
    $('viewer').close();
  });

  // ---------- start ----------
  const qs = new URLSearchParams(location.search);
  const pre = (qs.get('prefix') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
  if (pre) { prefixEl.value = pre; $('fPrefix').value = pre; state.prefix = pre; }
  if (qs.get('type')) typeEl.value = qs.get('type').replace(/[^A-Za-z0-9 .\-\/+]/g, '').slice(0, 24);
  refresh();
  loadGallery(true);
  if (location.hash === '#upload' && pre) setTimeout(() => $('upload').scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
})();
