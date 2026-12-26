/* GeoFS Sky Tracker - front end. Vanilla JS + Leaflet. All dynamic text is set with textContent (no HTML injection). */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const PLANE = 'M12 2c.9 0 1.5.9 1.5 2v5.2l8 4.6V16l-8-2.2v4.4l2.2 1.7v1.6L12 20.6l-3.7 1V20l2.2-1.7v-4.4L2.5 16v-2.2l8-4.6V4c0-1.1.6-2 1.5-2z';
  const SVGNS = 'http://www.w3.org/2000/svg';

  // ---------- helpers ----------
  const rad = (d) => (d * Math.PI) / 180;
  const deg = (r) => (r * 180) / Math.PI;
  const int = (n) => (n == null || Number.isNaN(n) ? '-' : Math.round(n).toLocaleString('en-US'));
  const signed = (n) => (n == null ? '-' : (n > 0 ? '+' : '') + Math.round(n).toLocaleString('en-US'));
  const pad2 = (n) => String(n).padStart(2, '0');
  let skew = 0; // serverNow - clientNow
  const nowMs = () => Date.now() + skew;

  function utc(ms) { const d = new Date(ms); return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + 'Z'; }
  function dayShift(ms) {
    const diff = Math.floor(ms / 864e5) - Math.floor(nowMs() / 864e5);
    return diff === 0 ? '' : diff > 0 ? ' +' + diff + 'd' : ' ' + diff + 'd';
  }
  function localTime(ms) { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' local'; }
  function dur(ms) {
    if (ms < 60e3) return '<1m';
    let m = Math.round(ms / 60e3); const h = Math.floor(m / 60); m -= h * 60;
    return h ? h + 'h ' + pad2(m) + 'm' : m + 'm';
  }
  function ago(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 3) return 'just now';
    if (s < 90) return s + ' s ago';
    return dur(ms) + ' ago';
  }
  const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const compass = (h) => COMPASS[Math.round((((h % 360) + 360) % 360) / 22.5) % 16];
  const SQUAWK_NOTES = { '7700': 'Emergency', '7600': 'Radio failure', '7500': 'Unlawful interference', '1200': 'VFR in North America', '7000': 'VFR in Europe' };
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  };

  // ---------- map ----------
  const map = L.map('map', {
    zoomControl: false, attributionControl: false, minZoom: 2, maxZoom: 15, zoomSnap: 0.5,
    maxBounds: [[-85, -180], [85, 180]], maxBoundsViscosity: 0.9, worldCopyJump: false,
  }).setView([28, 20], 2.5);
  L.control.attribution({ position: 'bottomleft', prefix: false }).addTo(map);
  L.control.zoom({ position: 'bottomleft' }).addTo(map);

  // Map tiles. Defaults need no key: OpenStreetMap (dark = the same tiles recoloured) and Esri imagery.
  // If the server has a CARTO_KEY, CARTO's dark/light basemaps are used instead (CARTO now requires a free key).
  let cartoKey = '';
  const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
  function tileConfig(name) {
    if (name === 'sat') return { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', opt: { attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics' } };
    if (cartoKey) {
      const style = name === 'light' ? 'light_all' : 'dark_all';
      return { url: 'https://{s}.basemaps.cartocdn.com/' + style + '/{z}/{x}/{y}{r}.png?key=' + encodeURIComponent(cartoKey), opt: { subdomains: 'abcd', attribution: OSM_ATTR + ' &copy; <a href="https://carto.com/attributions">CARTO</a>' } };
    }
    return { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', opt: { className: name === 'dark' ? 'tiles-dark' : '', attribution: OSM_ATTR } };
  }
  let tileLayer = null, tileErrors = 0, tileWarned = false;
  function setStyle(name) {
    if (!['dark', 'light', 'sat'].includes(name)) name = 'dark';
    if (tileLayer) map.removeLayer(tileLayer);
    const c = tileConfig(name);
    tileErrors = 0; tileWarned = false;
    tileLayer = L.tileLayer(c.url, { maxZoom: 15, referrerPolicy: 'strict-origin-when-cross-origin', ...c.opt }).addTo(map);
    tileLayer.on('tileload', () => { tileErrors = 0; });
    tileLayer.on('tileerror', () => {
      if (++tileErrors >= 8 && !tileWarned) { tileWarned = true; toast('The map background is not loading. Check your internet connection, or try another map style.', 7000); }
    });
    document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.style === name)));
    store.set('geofsradar.style', name);
  }
  document.querySelector('.seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setStyle(b.dataset.style); });
  // the server may hand us an optional CARTO key; the map still starts straight away without it
  fetch('/api/config', { cache: 'no-store' }).then((r) => r.json()).then((c) => { cartoKey = (c && c.cartoKey) || ''; }).catch(() => {}).finally(() => setStyle(store.get('geofsradar.style') || 'dark'));

  const mapEl = map.getContainer();
  const updateZoomClass = () => mapEl.classList.toggle('zoom-low', map.getZoom() < 4);
  map.on('zoomend', updateZoomClass); updateZoomClass();

  // ---------- state ----------
  const flights = new Map();   // id -> summary
  const markers = new Map();   // id -> { marker, el, svg, lbl }
  const rowEls = new Map();    // id -> <li>
  let selectedId = null;
  let pendingId = null;        // flight we are waiting to appear (shared link / search)
  let detail = null;           // detail for selected flight: { depInfo, arrInfo, trail }
  let follow = false;
  let didInitialFit = false;
  let userMoved = false;
  let query = '';
  let metric = 'alt';
  const routeLayer = L.layerGroup().addTo(map);
  const trailLayer = L.layerGroup().addTo(map);

  map.on('dragstart zoomstart', () => { userMoved = true; });
  map.on('dragstart', () => setFollow(false));

  // ---------- geometry ----------
  function greatCircle(lat1, lon1, lat2, lon2, n) {
    const p1 = rad(lat1), l1 = rad(lon1), p2 = rad(lat2), l2 = rad(lon2);
    const d = 2 * Math.asin(Math.sqrt(Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((l2 - l1) / 2) ** 2));
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const f = i / n;
      if (d < 1e-9) { pts.push([lat1, lon1]); continue; }
      const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
      const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
      const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
      const z = A * Math.sin(p1) + B * Math.sin(p2);
      pts.push([deg(Math.atan2(z, Math.hypot(x, y))), deg(Math.atan2(y, x))]);
    }
    return pts;
  }
  // split a [lat, lon] path where it crosses the antimeridian so the line does not streak across the map
  function splitDateline(pts) {
    const out = []; let cur = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const [la0, lo0] = pts[i - 1], [la1, lo1] = pts[i];
      if (Math.abs(lo1 - lo0) > 180) {
        const east = lo0 > 0;
        const lo1u = east ? lo1 + 360 : lo1 - 360;
        const edge = east ? 180 : -180;
        const t = (edge - lo0) / (lo1u - lo0);
        const latX = la0 + (la1 - la0) * t;
        cur.push([latX, edge]); out.push(cur); cur = [[latX, -edge]];
      }
      cur.push(pts[i]);
    }
    out.push(cur);
    return out;
  }
  // sequential single-hue ramp: low = dim teal, high = bright
  const ALT_STEPS = [1000, 5000, 10000, 20000, 30000];
  const ALT_COLORS = ['#3a7d8c', '#3f95a3', '#45aeb8', '#4ec7c9', '#7addd6', '#b4f0ea'];
  function altBucket(alt) { let i = 0; while (i < ALT_STEPS.length && alt >= ALT_STEPS[i]) i++; return i; }

  // ---------- markers ----------
  function makeMarker(f) {
    const el = document.createElement('div');
    el.className = 'ac';
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS(SVGNS, 'path');
    path.setAttribute('d', PLANE);
    svg.appendChild(path);
    const lbl = document.createElement('span');
    lbl.className = 'lbl';
    el.append(svg, lbl);
    const icon = L.divIcon({ className: 'ac-wrap', html: el, iconSize: [0, 0] });
    const marker = L.marker([f.lat, f.lon], { icon, keyboard: false, riseOnHover: true });
    marker.on('click', () => select(f.id, { pan: true }));
    marker.addTo(map);
    return { marker, el, svg, lbl };
  }
  function upsertMarker(f) {
    if (f.lat == null) return;
    let m = markers.get(f.id);
    if (!m) { m = makeMarker(f); markers.set(f.id, m); }
    m.lbl.textContent = f.flightNo + (f.diverted ? ' DIVERTED' : '');
    m.el.dataset.diverted = String(!!f.diverted);
    m.svg.style.transform = 'rotate(' + (f.hdg || 0) + 'deg)';
    m.el.dataset.status = f.status;
    m.el.dataset.ground = String(!!f.onGround);
    m.el.classList.toggle('sel', f.id === selectedId);
    m.marker.setZIndexOffset(f.id === selectedId ? 1000 : 0);
  }
  function predicted(f) {
    if (f.onGround || f.status !== 'enroute' || !(f.gs > 30) || f.hdg == null) return [f.lat, f.lon];
    const dt = Math.min(Math.max(nowMs() - f.lastSeen, 0), 5000);
    const nm = (f.gs * dt) / 3.6e6;
    const lat = f.lat + (nm * Math.cos(rad(f.hdg))) / 60;
    let lon = f.lon + (nm * Math.sin(rad(f.hdg))) / (60 * Math.max(Math.cos(rad(f.lat)), 0.05));
    if (lon > 180) lon -= 360; else if (lon < -180) lon += 360;
    return [Math.max(-89.9, Math.min(89.9, lat)), lon];
  }
  setInterval(() => {
    const bounds = map.getBounds().pad(0.2);
    for (const [id, m] of markers) {
      const f = flights.get(id);
      if (!f) continue;
      const p = predicted(f);
      if (id === selectedId || bounds.contains(p)) m.marker.setLatLng(p);
    }
    if (follow && selectedId && markers.has(selectedId)) map.setView(markers.get(selectedId).marker.getLatLng(), map.getZoom(), { animate: false });
  }, 150);

  // ---------- list ----------
  function matches(f, q) {
    if (!q) return true;
    const hay = [f.flightNo, f.dep, f.arr, f.depIata, f.arrIata, f.depCity, f.arrCity, f.aircraft, f.pilot, f.squawk].join(' ').toLowerCase();
    return q.split(/\s+/).every((t) => hay.includes(t));
  }
  function buildRow(f) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'row';
    b.innerHTML = '<span class="r-no"><i class="dot"></i><span class="n"></span><span class="tag" hidden>DIVERTED</span></span><span class="r-route"></span><span class="r-sub"><span class="ph"></span><span class="nums"></span></span>';
    b.addEventListener('click', () => { select(f.id, { pan: true, zoom: true }); if (window.matchMedia('(max-width: 860px)').matches) document.body.classList.remove('list-open'); });
    li.appendChild(b);
    return li;
  }
  function renderList() {
    const all = [...flights.values()].sort((a, b) => a.flightNo.localeCompare(b.flightNo));
    const shown = all.filter((f) => matches(f, query));
    $('listCount').textContent = query ? shown.length + ' of ' + all.length : String(all.length);
    $('emptyList').hidden = all.length > 0;
    const ul = $('rows');
    const keep = new Set();
    let prev = null;
    for (const f of shown) {
      let li = rowEls.get(f.id);
      if (!li) { li = buildRow(f); rowEls.set(f.id, li); }
      keep.add(f.id);
      const b = li.firstChild;
      b.dataset.status = f.status; b.dataset.ground = String(!!f.onGround);
      b.querySelector('.n').textContent = f.flightNo;
      b.querySelector('.tag').hidden = !f.diverted;
      b.querySelector('.r-route').textContent = f.dep + '\u2013' + f.arr;
      b.querySelector('.ph').textContent = f.phase;
      b.querySelector('.nums').textContent = f.status === 'landed' || f.alt == null ? '' : int(f.alt) + ' ft   ' + int(f.gs) + ' kt';
      b.setAttribute('aria-current', String(f.id === selectedId));
      const want = prev ? prev.nextSibling : ul.firstChild;
      if (want !== li) ul.insertBefore(li, want);
      prev = li;
    }
    for (const [id, li] of rowEls) {
      if (!keep.has(id)) { li.remove(); if (!flights.has(id)) rowEls.delete(id); }
    }
    let nm = ul.parentNode.querySelector('.nomatch');
    if (!shown.length && all.length) {
      if (!nm) { nm = document.createElement('p'); nm.className = 'nomatch'; ul.after(nm); }
      nm.textContent = /^[a-z0-9]{2,8}$/i.test(query) ? 'No live flight matches "' + query + '". Press Enter to wait for it to go live.' : 'No live flight matches "' + query + '".';
    } else if (nm) nm.remove();
  }

  // ---------- selection / card ----------
  function setFollow(on) {
    follow = on;
    $('btnFollow').setAttribute('aria-pressed', String(on));
    $('btnFollow').querySelector('.lbl').textContent = on ? 'Following' : 'Follow aircraft';
  }
  /** "Card" shows the full flight details; "Map" steps them aside so the live map can be used. */
  function setView(v) {
    $('card').dataset.view = v;
    document.body.classList.toggle('view-map', v === 'map');
    $('viewCard').setAttribute('aria-pressed', String(v === 'card'));
    $('viewMap').setAttribute('aria-pressed', String(v === 'map'));
    setTimeout(() => map.invalidateSize(), 0);
  }
  function select(id, opts = {}) {
    if (!flights.has(id)) return;
    const changed = selectedId !== id;
    const prevId = selectedId;
    selectedId = id; pendingId = null;
    if (prevId && markers.has(prevId) && flights.has(prevId)) upsertMarker(flights.get(prevId));
    if (changed) { detail = null; trailLayer.clearLayers(); routeLayer.clearLayers(); setFollow(false); $('chart').textContent = ''; resetPhoto(); }
    if (!document.body.classList.contains('card-open')) setView('card');
    document.body.classList.add('card-open');
    $('card').hidden = false;
    const f = flights.get(id);
    upsertMarker(f);
    renderCard(f);
    renderList();
    history.replaceState(null, '', '/flight/' + id);
    if (opts.pan && f.lat != null) {
      const z = opts.zoom ? Math.max(map.getZoom(), 6) : map.getZoom();
      map.flyTo(predicted(f), z, { duration: 0.8 });
    }
    if (changed) fetchDetail(true);
  }
  function deselect() {
    const prevId = selectedId;
    selectedId = null; detail = null; setFollow(false); resetPhoto();
    trailLayer.clearLayers(); routeLayer.clearLayers();
    $('card').hidden = true;
    document.title = 'GeoFS Sky Tracker';
    document.body.classList.remove('card-open', 'view-map');
    if (prevId && flights.has(prevId)) upsertMarker(flights.get(prevId));
    history.replaceState(null, '', '/');
    renderList();
  }

  function setText(id, v) { const el = $(id); if (el.textContent !== v) el.textContent = v; }
  /** One plain-English sentence about what the flight is doing right now. */
  function summaryText(f, now) {
    const place = (code, city) => (city ? city + ' (' + code + ')' : code);
    const arr = place(f.arr, f.arrCity);
    if (f.status === 'landed') return 'Landed at ' + arr + (f.takeoffAt && f.landedAt ? ' after ' + dur(f.landedAt - f.takeoffAt) + ' in the air.' : '.');
    if (f.status === 'offline') return 'No data from this pilot for ' + ago(now - f.lastSeen) + '. They may have closed GeoFS, so this is the last position received.';
    const eta = f.etaMs ? ' Estimated arrival ' + utc(f.etaMs) + ', in ' + dur(f.etaMs - now) + '.' : '';
    if (f.diverted) return 'Diverted. The crew was heading to ' + place(f.origArr, f.origArrCity) + ' and is now heading to ' + arr + '.' + eta;
    if (!f.takeoffAt) return 'On the ground at ' + place(f.dep, f.depCity) + ', getting ready to fly to ' + arr + '.';
    return 'Flying from ' + place(f.dep, f.depCity) + ' to ' + arr + ' at ' + int(f.alt) + ' ft and ' + int(f.gs) + ' kt.' + eta;
  }
  function renderCard(f) {
    const now = nowMs();
    setText('cFlight', f.flightNo);
    setText('cPhase', f.phase);
    $('cDemo').hidden = !f.demo;
    const sq = SQUAWK_NOTES[f.squawk];
    const alert = ['7700', '7600', '7500'].includes(f.squawk);
    $('cSquawkAlert').hidden = !alert;
    if (alert) setText('cSquawkAlert', sq + ' ' + f.squawk);
    setText('cAircraft', f.aircraft || 'Aircraft type not reported');
    setText('cSummary', summaryText(f, now));

    document.title = f.flightNo + (f.diverted ? ' DIVERTED to ' : ' ' + f.dep + ' to ') + f.arr + ' - GeoFS Sky Tracker';
    $('cDivert').hidden = !f.diverted;
    if (f.diverted) setText('cDivertText', 'Was going to ' + f.origArr + (f.origArrCity ? ' ' + f.origArrCity : '') + '. Now going to ' + f.arr + (f.arrCity ? ' ' + f.arrCity : '') + '.');
    setText('cDep', f.dep); setText('cArr', f.arr);
    setText('cDepCity', f.depCity); setText('cArrCity', f.arrCity);
    const pct = Math.round(f.progress * 1000) / 10;
    $('cDone').style.width = pct + '%';
    $('cPlane').style.left = pct + '%';
    $('cTrack').setAttribute('aria-valuenow', String(Math.round(pct)));
    $('cTrack').setAttribute('aria-label', Math.round(pct) + ' percent of the route flown');

    if (f.takeoffAt) {
      setText('cDepLabel', 'Departed');
      setText('cDepTime', utc(f.takeoffAt) + dayShift(f.takeoffAt));
      setText('cDepSub', localTime(f.takeoffAt) + ', ' + dur(now - f.takeoffAt) + ' ago');
    } else {
      setText('cDepLabel', 'Departure');
      setText('cDepTime', 'On the ground');
      setText('cDepSub', f.phase);
    }
    if (f.status === 'landed' && f.landedAt) {
      setText('cArrLabel', 'Landed');
      setText('cArrTime', utc(f.landedAt) + dayShift(f.landedAt));
      setText('cArrSub', localTime(f.landedAt) + ', ' + dur(now - f.landedAt) + ' ago');
    } else if (f.etaMs) {
      setText('cArrLabel', 'Estimated arrival');
      setText('cArrTime', utc(f.etaMs) + dayShift(f.etaMs));
      setText('cArrSub', 'in ' + dur(f.etaMs - now) + ', ' + localTime(f.etaMs));
    } else {
      setText('cArrLabel', 'Estimated arrival');
      setText('cArrTime', '-');
      setText('cArrSub', f.status === 'offline' ? 'Waiting for data' : 'Calculated once airborne');
    }

    setText('rAlt', int(f.alt)); setText('rAltSub', f.onGround ? 'On the ground' : int((f.alt || 0) * 0.3048) + ' m');
    setText('rGs', int(f.gs)); setText('rGsSub', int((f.gs || 0) * 1.852) + ' km/h');
    setText('rVs', signed(f.vs));
    const vsSub = $('rVsSub');
    const vs = f.vs || 0;
    vsSub.className = 'ro-sub' + (vs > 100 ? ' up' : vs < -100 ? ' down' : '');
    setText('rVsSub', f.onGround ? 'On the ground' : vs > 100 ? 'Climbing' : vs < -100 ? 'Descending' : 'Level');
    setText('rHdg', f.hdg == null ? '-' : String(f.hdg).padStart(3, '0')); setText('rHdgSub', f.hdg == null ? '' : compass(f.hdg));
    setText('rIas', f.ias == null ? '-' : int(f.ias)); setText('rIasSub', '');
    setText('rSqk', f.squawk); setText('rSqkSub', SQUAWK_NOTES[f.squawk] || '');

    const airMs = f.takeoffAt ? (f.status === 'landed' && f.landedAt ? f.landedAt : now) - f.takeoffAt : null;
    setText('fAir', airMs == null ? '-' : dur(airMs));
    setText('fFlown', int(f.flownNm) + ' nm');
    setText('fRemain', f.status === 'landed' ? '0 nm' : int(f.remainingNm) + ' nm');
    setText('fTotalLabel', f.diverted ? 'Total trip length' : (f.hasRoute ? 'Flight plan length' : 'Direct route length'));
    setText('fTotal', int(f.totalNm) + ' nm');
    setText('fMaxAlt', int(f.maxAlt) + ' ft');
    setText('fMaxGs', int(f.maxGs) + ' kt');
    setPilot(f);
    setText('fSeen', f.status === 'offline' ? 'offline, ' + ago(now - f.lastSeen) : ago(now - f.lastSeen));
  }

  function setPilot(f) {
    const d = $('fPilot'); if (!d) return;
    const name = f.pilot || '-';
    const key = name + '|' + (f.pilotPid || '');
    if (d.dataset.k === key) return;
    d.dataset.k = key; d.textContent = '';
    if (f.pilotPid && /^[a-f0-9]{12}$/.test(f.pilotPid)) {
      const a = document.createElement('a'); a.href = '/pilot/' + f.pilotPid; a.textContent = name; a.className = 'pilot-link'; a.title = 'View pilot profile';
      d.appendChild(a);
    } else d.textContent = name;
  }

  // ---------- route + trail ----------
  function drawRoute() {
    routeLayer.clearLayers();
    if (!detail || !detail.depInfo || !detail.arrInfo) return;
    const a = detail.depInfo, b = detail.arrInfo, o = detail.origArrInfo, dp = detail.divertPoint, rt = detail.route;
    const line = (p, q, opt) => { for (const seg of splitDateline(greatCircle(p[0], p[1], q[0], q[1], 96))) L.polyline(seg, { interactive: false, ...opt }).addTo(routeLayer); };
    const airport = (ap, cls) => {
      const el = document.createElement('div'); el.className = 'apt' + (cls ? ' ' + cls : '');
      const i = document.createElement('i'); const t = document.createElement('b'); t.textContent = ap.icao;
      el.append(i, t);
      L.marker([ap.lat, ap.lon], { icon: L.divIcon({ className: 'apt-wrap', html: el, iconSize: [0, 0] }), interactive: false, keyboard: false }).addTo(routeLayer);
    };
    const wpt = (p) => {
      const el = document.createElement('div'); el.className = 'wpt';
      const i = document.createElement('i'); const t = document.createElement('b'); t.textContent = p[2] || '';
      el.append(i, t);
      L.marker([p[0], p[1]], { icon: L.divIcon({ className: 'apt-wrap', html: el, iconSize: [0, 0] }), interactive: false, keyboard: false }).addTo(routeLayer);
    };
    if (rt && rt.length >= 2) { // the pilot's own GeoFS flight plan replaces the straight line
      for (let i = 1; i < rt.length; i++) line(rt[i - 1], rt[i], { color: '#9db8ff', weight: 2, opacity: 0.9, dashArray: '6 5' });
      for (const p of rt.slice(1, -1)) if (p[2] && !/^T_O_[CD]$/.test(p[2])) wpt(p);
      if (o && dp) airport(o, 'was');
    } else if (o && dp) { // diverted: faint original plan, and the new leg from the point where the plan changed
      line([a.lat, a.lon], [o.lat, o.lon], { color: '#8ea3cc', weight: 1.2, opacity: 0.5, dashArray: '2 8' });
      line(dp, [b.lat, b.lon], { color: '#ff7b6e', weight: 2, opacity: 0.9, dashArray: '6 6' });
      airport(o, 'was');
    } else {
      line([a.lat, a.lon], [b.lat, b.lon], { color: '#6d8cab', weight: 1.5, opacity: 0.8, dashArray: '3 7' });
    }
    airport(a); airport(b);
  }
  function drawTrail() {
    trailLayer.clearLayers();
    if (!detail || !detail.trail.length) return;
    const runs = []; let cur = null, curB = -1, last = null;
    const live = flights.get(selectedId);
    const pts = detail.trail.slice();
    if (live && live.lat != null) pts.push([nowMs(), live.lat, live.lon, live.alt]);
    for (const p of pts) {
      if (p === null) { cur = null; last = null; continue; }
      const b = altBucket(p[3]);
      if (!cur || b !== curB) { cur = last ? [last] : []; curB = b; runs.push({ b, pts: cur }); }
      cur.push([p[1], p[2]]);
      last = [p[1], p[2]];
    }
    for (const r of runs) {
      if (r.pts.length < 2) continue;
      for (const seg of splitDateline(r.pts)) L.polyline(seg, { color: ALT_COLORS[r.b], weight: 3, opacity: 0.95, interactive: false, lineCap: 'round' }).addTo(trailLayer);
    }
  }

  // ---------- detail polling ----------
  let detailBusy = false, detailSeq = 0;
  async function fetchDetail(reset) {
    const id = selectedId;
    if (!id || (detailBusy && !reset)) return;
    const seq = ++detailSeq;
    detailBusy = true;
    try {
      const since = !reset && detail && detail.trail.length ? lastT(detail.trail) : 0;
      const res = await fetch('/api/flight/' + encodeURIComponent(id) + (since ? '?since=' + since : ''), { cache: 'no-store' });
      if (!res.ok || id !== selectedId || seq !== detailSeq) return;
      const d = await res.json();
      if (id !== selectedId || seq !== detailSeq) return;
      const first = !detail;
      if (first) detail = { trail: [], routeKey: '' };
      Object.assign(detail, { depInfo: d.depInfo, arrInfo: d.arrInfo, origArrInfo: d.origArrInfo, divertPoint: d.divertPoint, route: d.route });
      const key = [d.depInfo && d.depInfo.icao, d.arrInfo && d.arrInfo.icao, d.origArrInfo && d.origArrInfo.icao, d.divertPoint ? d.divertPoint.join(',') : '', d.route ? d.route.length + ':' + d.route.reduce((a, p) => a + p[0] + p[1], 0).toFixed(3) : ''].join('|');
      if (first || key !== detail.routeKey) { detail.routeKey = key; drawRoute(); } // first load, or the pilot changed the route
      const have = lastT(detail.trail);
      let added = false;
      for (const p of d.trail) {
        if (p === null) { if (detail.trail.length && detail.trail[detail.trail.length - 1] !== null) { detail.trail.push(null); added = true; } }
        else if (p[0] > have) { detail.trail.push(p); added = true; }
      }
      if (first || added) { drawTrail(); renderChart(); }
      renderAcars(d.acars || []);
      applyPhoto(d);
    } catch { /* network blip, next tick retries */ } finally { if (seq === detailSeq) detailBusy = false; }
  }
  let acarsKey = '';
  function renderAcars(list) {
    const key = list.length + ':' + (list.length ? list[list.length - 1].id : 0) + ':' + selectedId;
    if (key === acarsKey) return;
    acarsKey = key;
    const ol = $('acarsList'); ol.textContent = '';
    for (const m of list.slice().reverse()) {   // newest first
      const li = document.createElement('li');
      const t = document.createElement('time'); t.textContent = new Date(m.t).toISOString().slice(11, 16) + 'Z';
      const body = document.createElement('div'); body.className = 'msg';
      const ty = document.createElement('span'); ty.className = 'ty'; ty.dataset.t = m.type; ty.textContent = m.type;
      const tx = document.createElement('span'); tx.className = 'tx'; tx.textContent = m.text;
      body.append(ty, tx); li.append(t, body); ol.appendChild(li);
    }
    $('acarsEmpty').hidden = list.length > 0;
    $('acarsCount').textContent = list.length ? String(list.length) : '';
  }
  function lastT(trail) { for (let i = trail.length - 1; i >= 0; i--) if (trail[i]) return trail[i][0]; return 0; }
  setInterval(() => fetchDetail(false), 2500);

  // ---------- aircraft photo on the card ----------
  // The server picks the photo: flight number starts with an airline's 3-letter callsign + matching aircraft type.
  let photoShown = null;
  function resetPhoto() { photoShown = null; $('cPhoto').hidden = true; $('cPhotoAdd').hidden = true; }
  const NO_PHOTO = '/no-photo.png';
  function applyPhoto(d) {
    const fig = $('cPhoto'), add = $('cPhotoAdd');
    if (d.photo) {
      add.hidden = true; fig.classList.remove('is-empty');
      if (photoShown !== d.photo.id) {
        photoShown = d.photo.id;
        const img = $('cPhotoImg');
        img.src = d.photo.url;
        img.alt = d.photo.prefix + ' ' + d.photo.type + ' aircraft';
        $('cPhotoCredit').textContent = d.photo.credit ? 'Photo: ' + d.photo.credit : '';
        fig.dataset.id = d.photo.id;
      }
      fig.hidden = false;
    } else {
      // no photo uploaded yet: show the "No picture" placeholder instead of nothing
      if (photoShown !== 'none') {
        photoShown = 'none';
        const img = $('cPhotoImg');
        img.src = NO_PHOTO; img.alt = 'No picture of this aircraft yet';
        $('cPhotoCredit').textContent = ''; delete fig.dataset.id;
      }
      fig.classList.add('is-empty'); fig.hidden = false;
      if (d.photoWanted) {
        const w = d.photoWanted;
        add.textContent = 'No photo of this ' + w.prefix + (w.type ? ' ' + w.type : '') + ' yet. Add one';
        add.href = '/photos?prefix=' + encodeURIComponent(w.prefix) + (w.type ? '&type=' + encodeURIComponent(w.type) : '') + '#upload';
        add.hidden = false;
      } else add.hidden = true;
    }
  }
  $('cPhotoImg').addEventListener('error', () => { $('cPhoto').hidden = true; });
  $('cPhotoReport').addEventListener('click', async () => {
    const id = $('cPhoto').dataset.id;
    if (!id || !window.confirm('Report this photo as breaking the guidelines?')) return;
    try {
      const res = await fetch('/api/photos/' + id + '/report', { method: 'POST' });
      toast(res.ok ? 'Thank you. Your report was sent.' : 'The report could not be sent.');
    } catch { toast('The report could not be sent.'); }
  });

  // ---------- chart (single series, interactive) ----------
  const METRICS = {
    alt: { i: 3, unit: 'ft', floor: 0, fmt: (v) => int(v) + ' ft' },
    gs: { i: 4, unit: 'kt', floor: 0, fmt: (v) => int(v) + ' kt' },
    vs: { i: 5, unit: 'fpm', floor: null, fmt: (v) => signed(v) + ' fpm' },
  };
  function niceStep(raw) { const p = 10 ** Math.floor(Math.log10(raw)); const n = raw / p; return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p; }
  function renderChart() {
    const host = $('chart');
    const w = host.clientWidth, h = host.clientHeight;
    const rows = detail ? detail.trail.filter(Boolean) : [];
    $('chartEmpty').hidden = rows.length >= 4;
    host.hidden = rows.length < 4;
    if (!w || rows.length < 4) return;
    const M = METRICS[metric];
    const stride = Math.max(1, Math.ceil(rows.length / 240));
    const data = rows.filter((_, i) => i % stride === 0 || i === rows.length - 1).map((r) => ({ t: r[0], v: r[M.i] }));
    let lo = Math.min(...data.map((d) => d.v)), hi = Math.max(...data.map((d) => d.v));
    if (M.floor != null) lo = Math.min(lo, M.floor);
    if (metric === 'vs') { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
    if (hi - lo < 10) hi = lo + 10;
    const step = niceStep((hi - lo) / 3);
    lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
    const ml = 42, mr = 6, mt = 8, mb = 18;
    const t0 = data[0].t, t1 = data[data.length - 1].t || t0 + 1;
    const x = (t) => ml + ((t - t0) / Math.max(t1 - t0, 1)) * (w - ml - mr);
    const y = (v) => mt + (1 - (v - lo) / (hi - lo)) * (h - mt - mb);
    const pts = data.map((d) => ({ ...d, x: x(d.t), y: y(d.v) }));

    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Profile of ' + M.unit + ' over time. Hover for exact values.');
    const mk = (tag, attrs, text) => { const e = document.createElementNS(SVGNS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text != null) e.textContent = text; svg.appendChild(e); return e; };
    for (let v = lo; v <= hi + 1e-9; v += step) {
      mk('line', { class: 'grid', x1: ml, x2: w - mr, y1: y(v), y2: y(v) });
      mk('text', { class: 'axis', x: ml - 6, y: y(v) + 3, 'text-anchor': 'end' }, int(v));
    }
    mk('text', { class: 'axis', x: ml, y: h - 3, 'text-anchor': 'start' }, utc(t0));
    mk('text', { class: 'axis', x: w - mr, y: h - 3, 'text-anchor': 'end' }, utc(t1));
    const defs = mk('defs', {});
    const g = document.createElementNS(SVGNS, 'linearGradient'); g.setAttribute('id', 'fill'); g.setAttribute('x1', '0'); g.setAttribute('x2', '0'); g.setAttribute('y1', '0'); g.setAttribute('y2', '1');
    for (const [o, a] of [[0, 0.28], [1, 0]]) { const s = document.createElementNS(SVGNS, 'stop'); s.setAttribute('offset', o); s.setAttribute('stop-color', '#4ec7c9'); s.setAttribute('stop-opacity', a); g.appendChild(s); }
    defs.appendChild(g);
    const base = y(Math.min(Math.max(0, lo), hi)); // area is filled down to zero (or the lowest tick)
    const line = pts.map((p, i) => (i ? 'L' : 'M') + p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join('');
    mk('path', { d: line + 'L' + pts[pts.length - 1].x.toFixed(1) + ' ' + base + 'L' + pts[0].x.toFixed(1) + ' ' + base + 'Z', fill: 'url(#fill)' });
    mk('path', { class: 'line', d: line });
    const cross = mk('line', { class: 'cross', y1: mt, y2: h - mb, visibility: 'hidden' });
    const dot = mk('circle', { class: 'dot', r: 4, visibility: 'hidden' });
    const hit = mk('rect', { x: ml, y: 0, width: w - ml - mr, height: h, fill: 'transparent' });
    host.textContent = '';
    host.appendChild(svg);
    const tip = document.createElement('div'); tip.className = 'tip'; tip.hidden = true; host.appendChild(tip);
    const move = (ev) => {
      const r = svg.getBoundingClientRect();
      const px = ((ev.clientX - r.left) / r.width) * w;
      let best = pts[0];
      for (const p of pts) if (Math.abs(p.x - px) < Math.abs(best.x - px)) best = p;
      cross.setAttribute('x1', best.x); cross.setAttribute('x2', best.x); cross.setAttribute('visibility', 'visible');
      dot.setAttribute('cx', best.x); dot.setAttribute('cy', best.y); dot.setAttribute('visibility', 'visible');
      tip.hidden = false; tip.textContent = utc(best.t) + '  ' + M.fmt(best.v);
      const half = tip.offsetWidth / 2;
      tip.style.left = Math.min(Math.max(best.x, half), w - half) + 'px';
    };
    const leave = () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); tip.hidden = true; };
    hit.addEventListener('pointermove', move); hit.addEventListener('pointerdown', move); hit.addEventListener('pointerleave', leave);
  }
  document.querySelector('.tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    metric = b.dataset.metric;
    document.querySelectorAll('.tabs button').forEach((t) => t.setAttribute('aria-selected', String(t === b)));
    renderChart();
  });
  new ResizeObserver(() => renderChart()).observe($('chart'));

  // ---------- live stream ----------
  let es = null;
  function setConn(state, text) { $('conn').dataset.state = state; $('connText').textContent = text; }
  function connect() {
    es = new EventSource('/api/stream');
    es.addEventListener('open', () => setConn('live', 'Live'));
    es.addEventListener('flights', (ev) => {
      setConn('live', 'Live');
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      skew = msg.now - Date.now();
      applyFlights(msg.flights, msg.renames);
    });
    es.addEventListener('error', () => {
      setConn('retry', 'Reconnecting');
      if (es.readyState === EventSource.CLOSED) setTimeout(connect, 3000);
    });
  }
  function applyFlights(list, renamed) {
    // the pilot edited their flight number: keep following the same flight
    if (renamed && selectedId && renamed[selectedId] && list.some((f) => f.id === renamed[selectedId])) {
      selectedId = renamed[selectedId];
      history.replaceState(null, '', '/flight/' + selectedId);
      toast('The pilot changed the flight number to ' + selectedId + '.');
    }
    const seen = new Set();
    let routeChanged = false;
    for (const f of list) {
      const old = flights.get(f.id);
      if (f.id === selectedId && old && (old.dep !== f.dep || old.arr !== f.arr || old.diverted !== f.diverted)) routeChanged = true;
      seen.add(f.id); flights.set(f.id, f); upsertMarker(f);
    }
    for (const id of [...flights.keys()]) {
      if (seen.has(id)) continue;
      flights.delete(id);
      const m = markers.get(id); if (m) { m.marker.remove(); markers.delete(id); }
      const li = rowEls.get(id); if (li) { li.remove(); rowEls.delete(id); }
      if (id === selectedId) { toast(id + ' is no longer live.'); deselect(); }
    }
    renderList();
    if (selectedId && flights.has(selectedId)) renderCard(flights.get(selectedId));
    if (routeChanged) fetchDetail(false); // redraw the route now instead of at the next poll
    if (pendingId && flights.has(pendingId)) { select(pendingId, { pan: true, zoom: true }); }
    else if (!didInitialFit && !userMoved && !pendingId && list.length) {
      didInitialFit = true;
      const pts = list.filter((f) => f.lat != null).map((f) => [f.lat, f.lon]);
      if (pts.length > 1) map.fitBounds(pts, { padding: [90, 90], maxZoom: 5, animate: false });
      else if (pts.length === 1) map.setView(pts[0], 5, { animate: false });
    }
  }

  // ---------- ui wiring ----------
  let toastTimer = 0;
  function toast(msg, ms = 3500) {
    const t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }
  $('cClose').addEventListener('click', deselect);
  $('viewCard').addEventListener('click', () => setView('card'));
  $('viewMap').addEventListener('click', () => setView('map'));
  $('acarsToggle').addEventListener('click', () => {
    const box = document.querySelector('.acars'), open = box.dataset.collapsed === 'true';
    box.dataset.collapsed = String(!open);
    $('acarsToggle').setAttribute('aria-expanded', String(open));
    $('acarsToggle').setAttribute('aria-label', open ? 'Collapse ACARS messages' : 'Expand ACARS messages');
  });
  $('btnFollow').addEventListener('click', () => { setFollow(!follow); if (follow) setView('map'); if (follow && selectedId && flights.has(selectedId)) map.setView(predicted(flights.get(selectedId)), Math.max(map.getZoom(), 7), { animate: true }); });
  $('btnFit').addEventListener('click', () => {
    setFollow(false); setView('map');
    if (!detail || !detail.depInfo) return;
    const f = flights.get(selectedId);
    const pts = detail.route && detail.route.length > 1 ? detail.route.map((p) => [p[0], p[1]]) : [[detail.depInfo.lat, detail.depInfo.lon], [detail.arrInfo.lat, detail.arrInfo.lon]];
    if (f && f.lat != null) pts.push([f.lat, f.lon]);
    setTimeout(() => map.fitBounds(pts, { paddingTopLeft: [80, 110], paddingBottomRight: [80, 130], maxZoom: 8 }), 30);
  });
  $('btnCopy').addEventListener('click', async () => {
    const link = location.origin + '/flight/' + selectedId;
    try { await navigator.clipboard.writeText(link); toast('Link copied'); } catch { window.prompt('Copy this link', link); }
  });
  $('btnList').addEventListener('click', () => {
    const on = document.body.classList.toggle('list-open');
    $('btnList').setAttribute('aria-expanded', String(on));
  });
  const joinDlg = $('join');
  const openJoin = () => { $('scriptLink').href = location.origin + '/geofs-live-tracker.user.js'; joinDlg.showModal(); };
  $('btnJoin').addEventListener('click', openJoin);
  document.querySelectorAll('[data-open-join]').forEach((b) => b.addEventListener('click', openJoin));
  joinDlg.addEventListener('click', (e) => { if (e.target === joinDlg) joinDlg.close(); });

  const q = $('q');
  q.addEventListener('input', () => { query = q.value.trim().toLowerCase(); renderList(); if (query) document.body.classList.add('list-open'); });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { q.value = ''; query = ''; renderList(); q.blur(); return; }
    if (e.key !== 'Enter') return;
    const first = [...flights.values()].sort((a, b) => a.flightNo.localeCompare(b.flightNo)).find((f) => matches(f, query));
    if (first) { select(first.id, { pan: true, zoom: true }); document.body.classList.remove('list-open'); }
    else if (/^[a-z0-9]{2,8}$/i.test(query)) { pendingId = query.toUpperCase(); toast('Waiting for ' + pendingId + ' to go live'); }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && selectedId && document.activeElement === document.body) deselect(); });
  setInterval(() => { if (selectedId && flights.has(selectedId)) renderCard(flights.get(selectedId)); }, 1000);

  // ---------- boot ----------
  const m = location.pathname.match(/^\/(?:flight|f)\/([A-Za-z0-9]{2,8})\/?$/) || null;
  const qp = new URLSearchParams(location.search).get('flight');
  const wanted = (m && m[1]) || (qp && /^[A-Za-z0-9]{2,8}$/.test(qp) ? qp : null);
  if (wanted) { pendingId = wanted.toUpperCase(); toast('Looking for ' + pendingId + '...', 4000); }
  connect();
})();
