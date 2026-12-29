// Local stand-in for the stafftools large_files page. All data is synthetic.
'use strict';
const http = require('http');
const crypto = require('crypto');

const fakeId = (n) => crypto.createHash('sha256').update(`synthetic-lfs-object-${n}`).digest('hex');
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
    m.log = []; m.forbidden = []; m.deletes = []; m.failures = opts.failures || 0;
  };
  m.reset();
  m.add = (n, state = 'Available', behavior = '') => { const id = fakeId(n); m.objects.set(id, { state, behavior }); return id; };

  function control(id, o) {
    const action = `${BASE}/${id}/archive`;
    const c = m.opts.confirm;
    if (o.state === 'Archived') return `<form method="post" action="${BASE}/${id}/restore"><button class="btn">Restore</button></form>`;
    const msg = o.behavior === 'badconfirm' ? 'Purge all LFS objects in this repository?' : 'Are you sure you want to delete this file?';
    const attr = c === 'native' || o.behavior === 'badconfirm' ? ` data-confirm="${msg}"` : '';
    if (c === 'modal' || c === 'modal-input') {
      const extra = c === 'modal-input' ? '<input type="text" name="why">' : '';
      return `<button type="button" class="btn" onclick="document.getElementById('dlg').showModal()">Delete</button>
        <dialog id="dlg"><p>${msg}</p><form method="post" action="${action}">${extra}
        <button type="button" onclick="this.closest('dialog').close()">Cancel</button><button class="btn">Delete</button></form></dialog>`;
    }
    if (c === 'details') {
      return `<details class="details-overlay"><summary class="btn">Delete</summary><details-dialog><p>${msg}</p>
        <form method="post" action="${action}"><button class="btn">Confirm</button></form></details-dialog></details>`;
    }
    if (c === 'ajax') {
      return `<button type="button" class="btn" onclick="if(confirm('${msg}'))fetch('${action}',{method:'POST'}).then(()=>{const r=this.closest('li');r.querySelector('.Label').textContent='Archived';this.outerHTML='<button class=btn>Restore</button>';})">Delete</button>`;
    }
    const target = o.behavior === 'badtarget' ? `${BASE}/purge` : action;
    return `<form method="post" action="${target}"${attr}><button class="btn btn-danger">Delete</button></form>`;
  }

  function row(id, o) {
    if (m.opts.layout === 'table') {
      return `<tr><td><a href="${BASE}/${id}">${id}</a></td><td>Pushed by <a href="/stafftools/users/octocat">octocat</a></td><td>State: ${o.state}</td><td>12 MB</td><td>${control(id, o)}</td></tr>`;
    }
    return `<li class="Box-row"><div><a href="${BASE}/${id}"><code>${id}</code></a>
      <div class="meta"><span>Pushed by <a href="/stafftools/users/octocat">octocat</a></span><span>State: <span class="Label">${o.state}</span></span><span>12 MB</span></div></div>
      <div class="actions">${control(id, o)}</div></li>`;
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
    return `<!doctype html><html><head><meta charset="utf-8"><title>Git LFS · Stafftools</title>
<style>body{font:14px sans-serif;margin:24px;max-width:900px}.Box{border:1px solid #ccc;border-radius:6px;margin:16px 0;padding:12px}
ul{list-style:none;padding:0;margin:0}li{display:flex;justify-content:space-between;align-items:center;padding:8px}.meta span{margin-right:12px}
form{display:inline-block;margin:2px}.flash{padding:10px;background:#dfd}.flash-error{background:#fdd}details-dialog{display:block;border:1px solid #999;padding:8px}</style></head>
<body><nav><a href="/stafftools">Stafftools</a></nav><main>
${flash ? `<div class="flash ${flash.cls || ''}">${flash.text}</div>` : ''}
<div class="Box"><h2>Git LFS</h2>
<form method="get" action="${BASE}"><label>Search <input type="text" name="oid" placeholder="Object ID" value="${oid || ''}"></label><button type="submit" class="btn">Search</button></form>
${danger('disable', 'Disable')}${danger('rebuild', 'Rebuild')}${danger('default', 'Default')}</div>
<div class="Box"><h3>Danger Zone</h3>${danger('purge', 'Purge LFS objects')}${danger('restore_all', 'Restore LFS objects')}</div>
${objects}</main>
<script>
document.addEventListener('submit', e => { const c = e.target.getAttribute('data-confirm'); if (c && !window.confirm(c)) e.preventDefault(); });
document.addEventListener('click', e => { const b = e.target.closest('button,summary,a'); if (b && /purge|restore|disable|rebuild|default/i.test(b.textContent)) navigator.sendBeacon('/__forbidden', b.textContent); });
${m.opts.turbo ? `document.addEventListener('submit', e => { if (e.target.method !== 'get') return; e.preventDefault();
  const url = e.target.action + '?oid=' + e.target.oid.value; history.pushState({}, '', url);
  setTimeout(() => fetch(url).then(r => r.text()).then(h => { document.querySelector('main').innerHTML = new DOMParser().parseFromString(h, 'text/html').querySelector('main').innerHTML; }), 100); });` : ''}
</script></body></html>`;
  }

  m.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const send = (code, html, headers = {}) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers }); res.end(html); };
      if (u.pathname === '/__forbidden') { m.forbidden.push(body); return send(204, ''); }
      if (u.pathname === '/favicon.ico') return send(404, '');
      m.log.push(`${req.method} ${u.pathname}${u.search}`);
      if (u.pathname === '/login') return send(200, '<title>Sign in</title><form><input type="password"></form>');
      if (m.opts.redirect && (m.opts.redirectAfter == null || m.log.length > m.opts.redirectAfter)) return send(302, '', { location: m.opts.redirect });
      if (req.method === 'POST') {
        const hit = u.pathname.match(new RegExp(`^${BASE}/([0-9a-f]{64})/archive$`));
        if (!hit) { m.forbidden.push(u.pathname); return send(302, '', { location: BASE }); }
        const id = hit[1];
        m.deletes.push(id);
        const o = m.objects.get(id);
        if (o.behavior === 'noop') return send(302, '', { location: `${BASE}?oid=${id}&f=err` });
        if (o.behavior === 'silent') return send(302, '', { location: `${BASE}?oid=${id}` });
        o.state = 'Archived';
        if (o.behavior === 'elsewhere') return send(302, '', { location: '/stafftools/dashboard' });
        return send(302, '', { location: `${BASE}?oid=${id}&f=ok` });
      }
      if (u.pathname !== BASE) return send(200, '<title>Other</title><h1>Some other stafftools page</h1>');
      const oid = u.searchParams.get('oid');
      if (oid && m.failures > 0) { m.failures--; return send(503, '<title>Unavailable</title>Service unavailable'); }
      const f = u.searchParams.get('f');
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
