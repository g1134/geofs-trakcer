/* GeoFS Sky Tracker - remote control page. Sends commands to your own linked GeoFS panel. All dynamic text uses textContent. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  let toastTimer = 0;
  function toast(msg, ms = 3500) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms); }
  const show = (id, on) => { $(id).hidden = !on; };

  async function post(path, body) {
    const r = await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    let j = {}; try { j = await r.json(); } catch { /* ignore */ }
    if (!r.ok) throw new Error(j.error || 'Something went wrong.');
    return j;
  }

  function steps(title, list) {
    $('nrTitle').textContent = title;
    const ol = $('nrSteps'); ol.textContent = '';
    list.forEach((t) => ol.appendChild(el('li', null, t)));
    show('vNotReady', true); show('vPanel', false);
  }

  let lastLog = '';
  function render(c) {
    show('loading', false); show('vSignin', false);
    if (!c.flight) {
      steps('No flight to control', [
        'Open GeoFS with the Sky Tracker panel and link it to your Discord profile (panel Settings, "Link to your Discord profile").',
        'Turn on "Allow remote control from my radar profile" in the panel Settings.',
        'Fill in your flight and press Start tracking. This page connects by itself.',
      ]);
      return;
    }
    if (!c.ready) {
      steps('Your GeoFS panel is not accepting commands', [
        'In the GeoFS panel open Settings and tick "Allow remote control from my radar profile".',
        'Keep tracking your flight (' + c.flight.flightNo + '). Remote control only works while tracking.',
        'This page connects by itself within a few seconds.',
      ]);
      return;
    }
    show('vNotReady', false); show('vPanel', true);
    $('rcFlight').textContent = c.flight.flightNo;
    $('rcRoute').textContent = c.flight.dep + ' \u2192 ' + c.flight.arr + (c.flight.onGround ? ' (on the ground)' : '');
    const s = c.state;
    $('apNow').textContent = s
      ? 'Autopilot ' + (s.on ? 'ON' : 'OFF') + ' - heading ' + (s.heading == null ? '-' : s.heading) + '\u00b0, altitude ' + (s.altitude == null ? '-' : s.altitude.toLocaleString('en-US')) + ' ft, speed ' + (s.kias == null ? '-' : s.kias) + ' kt, vertical speed ' + (s.climbrate == null ? '-' : s.climbrate) + ' fpm'
      : 'Autopilot state unknown.';
    const key = JSON.stringify(c.results);
    if (key !== lastLog) {
      lastLog = key;
      const ul = $('lgList'); ul.textContent = '';
      show('lgEmpty', !c.results.length);
      c.results.forEach((r) => {
        const li = el('li', r.ok ? 'ok' : 'bad');
        li.append(el('strong', null, r.label), el('span', null, ' - ' + r.msg));
        ul.appendChild(li);
      });
    }
  }

  async function poll() {
    try {
      const r = await fetch('/api/me/control', { credentials: 'same-origin' });
      if (r.status === 401) { show('loading', false); show('vSignin', true); show('vPanel', false); show('vNotReady', false); return; }
      render(await r.json());
    } catch { /* retry */ }
  }

  async function send(cmd, value) {
    try { await post('/api/me/command', { cmd, value }); poll(); }
    catch (e) { toast(e.message); }
  }
  document.querySelectorAll('button[data-cmd]').forEach((b) => b.addEventListener('click', () => send(b.dataset.cmd)));
  document.querySelectorAll('form[data-cmd]').forEach((f) => f.addEventListener('submit', (e) => {
    e.preventDefault();
    const i = f.querySelector('input');
    if (i.value === '') { toast('Type a value first.'); return; }
    send(f.dataset.cmd, i.value);
  }));

  poll(); setInterval(() => { if (!document.hidden) poll(); }, 1500);
})();
