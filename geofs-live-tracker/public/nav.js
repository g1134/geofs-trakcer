/* GeoFS Sky Tracker - shared account button for the top bar. Shows only when Discord sign-in is set up. */
(() => {
  'use strict';
  const bar = document.querySelector('.topbar-right');
  if (!bar) return;
  fetch('/api/me', { credentials: 'same-origin' }).then((r) => r.json()).then((m) => {
    if (!m || !m.enabled) return;
    const a = document.createElement('a');
    a.id = 'btnAccount'; a.className = 'btn acct'; a.href = '/profile';
    if (m.signedIn && m.profile) {
      const img = document.createElement('img');
      img.className = 'acct-av'; img.alt = ''; img.width = 22; img.height = 22; img.referrerPolicy = 'no-referrer';
      img.src = m.profile.avatar;
      const n = document.createElement('span'); n.textContent = m.profile.name;
      a.append(img, n); a.setAttribute('aria-label', 'Your pilot profile: ' + m.profile.name);
    } else { a.textContent = 'Sign in'; a.setAttribute('aria-label', 'Sign in with Discord'); }
    const join = document.getElementById('btnJoin');
    bar.insertBefore(a, join && join.parentNode === bar ? join : null);
  }).catch(() => {});
})();
