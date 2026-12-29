// Local stand-in for the stafftools large_files page. All data is synthetic.
'use strict';
const http = require('http');
const crypto = require('crypto');

const fakeId = (n) => crypto.createHash('sha256').update(`synthetic-lfs-object-${n}`).digest('hex');
const CSRF = 'mock-csrf-token';
const BASE = '/stafftools/repositories/example-org/example-repo/large_files';

function createMock() {
  const m = {
    objects: new Map(), // id -> { state, behavior }
    opts: {},
    log: [],
    forbidden: [],
    deletes: [],
  };
  m.reset = (opts = {}) => {
    m.objects = new Map();
    m.opts = { confirm: 'none', missing: 'message', layout: 'list', ...opts };
    m.log = []; m.forbidden = []; m.deletes = []; m.restores = []; m.purges = []; m.navigations = 0; m.failures = opts.failures || 0;
  };
  m.reset();
  m.add = (n, state = 'Available', behavior = '') => { const id = fakeId(n); m.objects.set(id, { state, behavior }); return id; };

  function control(id, o) {
    const action = `${BASE}/${id}/archive`;
    const c = m.opts.confirm;
    const hidden = `<input type="hidden" name="_method" value="delete"><input type="hidden" name="authenticity_token" value="${CSRF}">`;
    const form = (inner, attrs = '', to = action) => `<form method="post" action="${to}" ${attrs}>${hidden}${inner}</form>`;
    if (o.state === 'Archived') {
      const to = o.behavior === 'bulkrestore' ? `${BASE}/unarchive` : o.behavior === 'purgerestore' ? `${BASE}/purge` : `${BASE}/${id}/restore`;
      const rmsg = o.behavior === 'badrestore' ? 'Restore all LFS objects?' : 'Are you sure you want to restore this file?';
      const rform = (inner, attrs = '') => `<form method="post" action="${to}" ${attrs}><input type="hidden" name="authenticity_token" value="${CSRF}">${inner}</form>`;
      if (o.behavior === 'norestore') return '';
      if (c === 'modal') return `<button type="button" class="btn" data-show-dialog-id="dlg">Restore</button><dialog id="dlg"><p>${rmsg}</p>${rform('<button class="btn">Confirm</button>')}</dialog>`;
      return rform('<button class="btn">Restore</button>', c === 'native' || o.behavior === 'badrestore' ? `data-confirm="${rmsg}"` : '');
    }
    const msg = o.behavior === 'badconfirm' ? 'Purge all LFS objects in this repository?' : 'Are you sure you want to delete this file?';
    if (o.behavior === 'badinline') return form(`<button class="btn" onclick="return confirm('Delete all objects?')">Delete</button>`);
    if (o.behavior === 'noform') return '<button type="button" class="btn">Delete</button>';
    if (c === 'modal' || c === 'modal-input') {
      const extra = c === 'modal-input' ? '<input type="text" name="why">' : '';
      return `<button type="button" class="btn" data-show-dialog-id="dlg">Delete</button>
        <dialog id="dlg"><p>${msg}</p>${form(`${extra}<button type="button">Cancel</button><button class="btn">Delete</button>`)}</dialog>`;
    }
    if (c === 'details') {
      return `<details class="details-overlay"><summary class="btn">Delete</summary><details-dialog><p>${msg}</p>
        ${form('<button class="btn">Confirm</button>')}</details-dialog></details>`;
    }
    if (c === 'link') return `<a class="btn" href="${action}" data-method="delete" data-confirm="${msg}">Delete</a>`;
    if (c === 'inline') return form(`<input type="submit" class="btn" name="commit" value="Delete">`, `onsubmit="return confirm('${msg}')"`);
    const attr = c === 'native' || o.behavior === 'badconfirm' ? `data-confirm="${msg}"` : c === 'blank' ? 'target="_blank"' : '';
    const target = o.behavior === 'badtarget' ? `${BASE}/purge` : o.behavior === 'sharedpurge' ? `${BASE}/archive` : action;
    return form('<button class="btn btn-danger">Delete</button>', attr, target);
  }

  function row(id, o) {
    if (m.opts.layout === 'table') {
      return `<tr><td><a href="${BASE}/${id}">${id}</a></td><td>Pushed by <a href="/stafftools/users/octocat">octocat</a></td><td>State: ${o.state}</td><td>12 MB</td><td>${control(id, o)}</td></tr>`;
    }
    return `<li class="Box-row"><div><a href="${BASE}/${id}"><code>${id}</code></a>
      <div class="meta"><span>Pushed by <a href="/stafftools/users/octocat">octocat</a></span><span>State: <span class="Label">${o.state}</span></span><span>12 MB</span></div></div>
      <div class="actions">${control(id, o)}</div></li>`;
  }

  // The Danger Zone purge control and its dialog. opts.purge picks a variant.
  function purgeControl(fallback) {
    const v = m.opts.purge;
    if (!v) return fallback;
    if (v === 'missing') return '';
    if (v === 'direct') return fallback;
    const to = { outside: '/stafftools/repositories/example-org/other/large_files/purge', unclear: `${BASE}/sync`, restore: `${BASE}/unarchive`, shared: `${BASE}/archive` }[v] || `${BASE}/purge`;
    const title = v === 'badtitle' ? 'Remove repository' : 'Purge LFS objects';
    const q = v === 'badquestion' ? 'Are you sure you want to remove this repository?' : 'Are you sure you want to remove all LFS objects from this repository’s network?';
    const ok = '<button type="submit" class="btn btn-danger">Delete LFS objects</button>';
    const form = `<form method="post" action="${to}"><input type="hidden" name="_method" value="delete">${v === 'nocsrf' ? '' : `<input type="hidden" name="authenticity_token" value="${CSRF}">`}${v === 'input' ? '<input name="reason">' : ''}${ok}${v === 'twook' ? ok : ''}</form>`;
    const inner = `<h1>${title}</h1><button type="button" aria-label="Close">×</button><p>${q}</p><button type="button">Cancel</button>${form}`;
    const trigger = '<button type="button" class="btn" data-show-dialog-id="purge-dlg">Purge LFS objects</button>';
    if (v === 'details') return `<details><summary class="btn">Purge LFS objects</summary><details-dialog>${inner}</details-dialog></details>`;
    if (v === 'unlinked') return `<button type="button" class="btn js-purge">Purge LFS objects</button><div class="modal" style="display:none">${inner}</div>`;
    if (v === 'template') return `<button type="button" class="btn">Purge LFS objects</button><template><dialog>${inner}</dialog></template>`;
    return `${trigger}${v === 'twotriggers' ? trigger : ''}<dialog id="purge-dlg">${inner}</dialog>`;
  }

  function page(oid, flash) {
    const o = oid && m.objects.get(oid);
    let objects = '';
    if (oid) {
      let inner;
      if (o) {
        const shown = o.behavior === 'wrongid' ? fakeId('other') : oid;
        const r = row(shown, o);
        inner = m.opts.layout === 'table' ? `<table><tbody>${r}</tbody></table>` : `<ul>${r}</ul>`;
      } else if (m.opts.missing === 'flash') {
        flash = { cls: 'flash-error', text: `Object ${oid} not found.` };
        inner = '';
      } else inner = m.opts.missing === 'empty' ? '' : '<div class="blankslate">No objects found.</div>';
      objects = `<div class="Box"><div class="Box-header"><h3 class="Box-title">Objects</h3></div>${inner}</div><a href="${BASE}">Back</a>`;
    }
    const danger = (name, label) => `<form method="post" action="${BASE}/${name}" data-confirm="Are you sure?"><button class="btn">${label}</button></form>`;
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="csrf-param" content="authenticity_token"><meta name="csrf-token" content="${CSRF}"><title>Git LFS · Stafftools</title>
<link rel="stylesheet" href="/site.css"><style>body{font:14px sans-serif;margin:24px;max-width:900px}.Box{border:1px solid #ccc;border-radius:6px;margin:16px 0;padding:12px}
ul{list-style:none;padding:0;margin:0}li{display:flex;justify-content:space-between;align-items:center;padding:8px}.meta span{margin-right:12px}
form{display:inline-block;margin:2px}.flash{padding:10px;background:#dfd}.flash-error{background:#fdd}details-dialog{display:block;border:1px solid #999;padding:8px}</style></head>
<body><nav><a href="/stafftools">Stafftools</a></nav><main>
${flash ? `<div class="flash ${flash.cls || ''}">${flash.text}</div>` : ''}
<div class="Box"><h2>Git LFS</h2>
<form method="get" action="${BASE}"><label>Search <input type="text" name="oid" placeholder="Object ID" value="${oid || ''}"></label><button type="submit" class="btn">Search</button></form>
${danger('disable', 'Disable')}${danger('rebuild', 'Rebuild')}${danger('default', 'Default')}</div>
${m.opts.purge === 'outsidezone' ? purgeControl('') : ''}<div class="Box"><h3>Danger Zone</h3>${m.opts.purge === 'outsidezone' ? '' : purgeControl(danger('purge', 'Purge LFS objects'))}${danger('unarchive', 'Restore LFS objects')}</div>
${objects}<div class="decoy"><input placeholder="Object ID"></div></main>
<script>
document.addEventListener('submit', e => { const c = e.target.getAttribute('data-confirm'); if (c && !window.confirm(c)) e.preventDefault(); });
document.addEventListener('click', e => { const b = e.target.closest('button,summary,a'); if (b && /purge|restore|disable|rebuild|default/i.test(b.textContent)) navigator.sendBeacon('/__forbidden', b.textContent); });
</script></body></html>`;
  }

  m.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const send = (code, html, headers = {}) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'set-cookie': 'session=ok; HttpOnly; SameSite=Lax; Path=/', 'content-security-policy': "default-src 'none'; base-uri 'none'; style-src 'self' 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'", ...headers }); res.end(html); };
      if (u.pathname === '/__forbidden') { m.forbidden.push(body); return send(204, ''); }
      if (u.pathname === '/site.css') return send(200, '.decoy{display:none}', { 'content-type': 'text/css' });
      if (u.pathname === '/' || u.pathname === '/favicon.ico') return send(404, '');
      m.log.push(`${req.method} ${u.pathname}${u.search}`);
      if (req.headers['sec-fetch-mode'] === 'navigate') m.navigations++;
      if (u.pathname === '/login') return send(200, '<title>Sign in</title><form><input type="password"></form>');
      if (m.opts.redirect && u.pathname !== m.opts.redirect && (m.opts.redirectAfter == null || m.log.length > m.opts.redirectAfter)) return send(302, '', { location: m.opts.redirect });
      if (req.method === 'POST') {
        if (m.opts.purge && u.pathname === `${BASE}/purge`) {
          const params = new URLSearchParams(body);
          m.purges.push({ csrf: params.get('authenticity_token') === CSRF, method: params.get('_method') });
          const after = m.opts.after || 'flash';
          if (after === '500') return send(500, '<title>Server error</title><h1>Something broke</h1>');
          if (after === 'hang') return;
          if (after === 'login') return send(302, '', { location: '/login' });
          if (after === 'elsewhere') return send(302, '', { location: '/stafftools/dashboard' });
          return send(302, '', { location: `${BASE}?f=p-${after}` });
        }
        const back = u.pathname.match(new RegExp(`^${BASE}/([0-9a-f]{64})/restore$`));
        if (back) {
          if (new URLSearchParams(body).get('authenticity_token') !== CSRF) return send(422, '<title>Invalid</title>');
          m.restores.push(back[1]);
          const o = m.objects.get(back[1]);
          if (o.behavior !== 'stuck') o.state = 'Available';
          return send(302, '', { location: `${BASE}?oid=${back[1]}` });
        }
        const hit = u.pathname.match(new RegExp(`^${BASE}/([0-9a-f]{64})/archive$`));
        if (!hit) { m.forbidden.push(u.pathname); return send(302, '', { location: BASE }); }
        const id = hit[1];
        const params = new URLSearchParams(body);
        if (params.get('authenticity_token') !== CSRF || params.get('_method') !== 'delete' || !/session=ok/.test(req.headers.cookie || '') || req.headers.origin !== `http://${req.headers.host}`) return send(422, '<title>Invalid</title>');
        if (m.opts.confirm === 'inline' && params.get('commit') !== 'Delete') return send(422, '<title>Invalid</title>');
        m.deletes.push(id);
        const o = m.objects.get(id);
        if (o.behavior === 'noop') return send(302, '', { location: `${BASE}?oid=${id}&f=err` });
        if (o.behavior === 'silent') return send(302, '', { location: `${BASE}?oid=${id}` });
        if (o.behavior === 'rejected') return send(422, '<title>Unprocessable</title><h1>Invalid</h1>');
        if (o.behavior === 'sudo') return send(200, '<title>Confirm access</title><form><input type="password" name="sudo_password"></form>');
        o.state = 'Archived';
        if (o.behavior === 'elsewhere') return send(302, '', { location: '/stafftools/dashboard' });
        return send(302, '', { location: `${BASE}?oid=${id}&f=ok` });
      }
      if (u.pathname !== BASE) return send(200, '<title>Other</title><h1>Some other stafftools page</h1>');
      const oid = u.searchParams.get('oid');
      if (oid && m.opts.challenge) return send(200, '<title>Verify</title><form id="challenge-form"><div class="g-recaptcha">check</div></form>');
      if (oid && m.opts.expire) m.opts.redirect = m.opts.expire;
      if (oid && m.opts.expire) return send(302, '', { location: m.opts.expire });
      if (oid && m.opts.searchRedirect) return send(302, '', { location: m.opts.searchRedirect });
      if (oid && m.failures > 0) { m.failures--; return send(503, '<title>Unavailable</title>Service unavailable'); }
      const f = u.searchParams.get('f');
      if (f === 'p-flash') return send(200, page(null, { text: 'Purge of LFS objects has been queued.' }));
      if (f === 'p-error') return send(200, page(null, { cls: 'flash-error', text: 'Could not purge LFS objects.' }));
      const flash = f === 'ok' ? { text: 'File was archived successfully.' } : f === 'err' ? { cls: 'flash-error', text: 'Something went wrong.' } : null;
      send(200, page(oid, flash));
    });
  });
  return m;
}

module.exports = { createMock, fakeId, BASE };

if (require.main === module) {
  const m = createMock();
  for (let i = 0; i < 20; i++) m.add(i, i % 5 === 4 ? 'Archived' : 'Available');
  m.server.listen(8765, '127.0.0.1', () => console.log(`http://127.0.0.1:8765${BASE}`));
}
