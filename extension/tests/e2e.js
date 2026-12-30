// End-to-end tests: loads the extension in Chromium against the local mock.
// Usage: node e2e.js [--full] [--screenshot=path]
'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { createMock, fakeId, BASE } = require('./mock-server');

const FULL = process.argv.includes('--full');
const SHOT = (process.argv.find((a) => a.startsWith('--screenshot=')) || '').split('=')[1];

// The shipped extension only talks to admin.github.com. Tests load a temporary
// copy pointed at the mock, with lower pacing floors so long runs finish quickly.
function testCopy(dir, origin, site) {
  const src = path.join(__dirname, '..');
  for (const f of fs.readdirSync(src)) if (fs.statSync(path.join(src, f)).isFile()) fs.copyFileSync(path.join(src, f), path.join(dir, f));
  const patch = (f, a, b) => {
    const p = path.join(dir, f);
    const s = fs.readFileSync(p, 'utf8');
    assert.ok(s.includes(a), `patch target missing in ${f}: ${a}`);
    fs.writeFileSync(p, s.replace(a, b));
  };
  patch('manifest.json', 'https://admin.github.com/*', 'http://127.0.0.1/*');
  patch('core.js', "const ORIGIN = 'https://admin.github.com';", `const ORIGIN = '${origin}';`);
  for (let i = 0; i < 2; i++) patch('manifest.json', 'https://lfs-tool.denniskariuki.com/*', 'http://localhost/*');
  patch('core.js', "SITE_ORIGIN = 'https://lfs-tool.denniskariuki.com'", `SITE_ORIGIN = '${site}'`);
  if (!FULL) patch('core.js', 'const MAX_IDS = 500;', 'const MAX_IDS = 10;');
  patch('core.js', 'delayBetweenObjectsMs: [500,', 'delayBetweenObjectsMs: [0,');
  patch('core.js', 'delayBetweenActionsMs: [200,', 'delayBetweenActionsMs: [0,');
  patch('core.js', 'retryDelayMs: [1000,', 'retryDelayMs: [0,');
}

const FAST = { timing: { delayBetweenObjectsMs: 0, delayBetweenActionsMs: 0, retryDelayMs: 50, pageTimeoutMs: 8000 } };

(async () => {
  const mock = createMock();
  await new Promise((r) => mock.server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${mock.server.address().port}`;
  const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
  const siteServer = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.normalize(path.join(__dirname, '..', '..', rel));
    const root = path.join(__dirname, '..', '..');
    if (!file.startsWith(root) || !TYPES[path.extname(file)] || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] });
    res.end(fs.readFileSync(file));
  });
  await new Promise((r) => siteServer.listen(0, r));
  const site = `http://localhost:${siteServer.address().port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lfsx-'));
  const ext = path.join(tmp, 'ext');
  fs.mkdirSync(ext);
  testCopy(ext, origin, site);

  const context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
    channel: 'chromium', headless: true, viewport: { width: 1100, height: 900 }, acceptDownloads: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'],
  });
  let failures = 0;
  try {
    const sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
    const extId = new URL(sw.url()).host;
    const app = await context.newPage();
    const pageErrors = [];
    app.on('pageerror', (e) => pageErrors.push(e.message));
    await app.goto(`chrome-extension://${extId}/app.html`);

    let opened = 0;
    context.on('page', () => { opened++; });
    const getRun = () => app.evaluate(async () => (await chrome.storage.local.get('run')).run);
    const setConfig = (config) => app.evaluate((c) => chrome.runtime.sendMessage({ type: 'saveConfig', config: c }), config);
    const until = async (pred, ms = 30000) => {
      const end = Date.now() + ms;
      for (;;) {
        const r = await getRun();
        if (r && pred(r)) return r;
        if (Date.now() > end) throw new Error(`timeout waiting; run=${JSON.stringify(r && { s: r.status, i: r.index, step: r.step, m: r.message })}`);
        await new Promise((res) => setTimeout(res, 100));
      }
    };
    const settled = (ms) => until((r) => r.status !== 'running', ms);
    const statuses = (r) => (r.priorResults || []).concat(r.results).map((x) => x.status);
    const Cids = (r) => (r.priorIds || []).concat(r.ids);

    async function fresh(opts, config = FAST) {
      const r = await getRun();
      if (r) {
        await app.evaluate(async () => {
          await chrome.runtime.sendMessage({ type: 'stop' });
          for (let i = 0; i < 100; i++) {
            if ((await chrome.runtime.sendMessage({ type: 'clear' })).ok) break;
            await new Promise((res) => setTimeout(res, 100));
          }
        });
      }
      for (const p of context.pages()) if (p !== app && p.url().startsWith('http')) await p.close();
      mock.reset(opts);
      opened = 0;
      assert.equal((await setConfig(config)).ok, true);
      await app.reload();
      await app.fill('#repolink', 'example-org/example-repo');
    }
    // Every visible box starts clear, and each one is needed to enable the button.
    async function accept(n) {
      const boxes = await app.locator('#confirm input[type="checkbox"]:visible').all();
      assert.equal(boxes.length, n);
      for (const b of boxes) {
        assert.equal(await b.isChecked(), false);
        assert.ok(await app.isDisabled('#c-ok'));
        await b.check();
      }
      for (const b of boxes) {
        await b.uncheck();
        assert.ok(await app.isDisabled('#c-ok'));
        await b.check();
      }
      await app.click('#c-ok');
    }
    async function begin(ids, mode = 'delete') {
      await app.fill('#ids', ids.join('\n'));
      await app.check(`input[value="${mode}"]`);
      await app.click('#start');
      if (mode !== 'dry') {
        assert.equal(await app.textContent('#c-repo'), 'example-org/example-repo');
        assert.match(await app.textContent('#c-count'), new RegExp(`^${ids.length} LFS object`));
        await accept(mode === 'delete' ? 4 : 1);
      }
      await until(() => true);
    }
    async function test(name, fn, opts = {}) {
      const t = Date.now();
      try {
        await fn();
        assert.deepEqual(mock.forbidden, [], 'forbidden control was used');
        assert.ok(opened <= (opts.opened || 1), `opened ${opened} tabs`);
        assert.ok(mock.navigations <= (opts.navigations || 2), `${mock.navigations} page navigations`);
        const tabs = await app.evaluate(async () => ({ me: await chrome.tabs.getCurrent(), all: await chrome.tabs.query({ active: true }) }));
        assert.ok(tabs.me.active && tabs.all.length === 1, 'progress screen stayed in front');
        console.log(`ok   ${name} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
      } catch (e) {
        failures++;
        console.log(`FAIL ${name}\n${e.stack}\nlog: ${mock.log.slice(-8).join('\n')}`);
      }
    }

    await test('rejects invalid input and requires confirmation', async () => {
      await fresh();
      const id = mock.add(1);
      await app.fill('#ids', `sha256:${id}`);
      assert.ok(await app.isDisabled('#start'));
      assert.match(await app.textContent('#idinfo'), /line 1/);
      await app.setInputFiles('#file', { name: 'x.csv', mimeType: 'text/csv', buffer: Buffer.from(id) });
      assert.match(await app.textContent('#error'), /Only .txt/);
      await app.setInputFiles('#file', { name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from('oid,size\n') });
      await app.waitForFunction(() => /rejected/.test(document.getElementById('error').textContent));
      await app.setInputFiles('#file', { name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from(`${id}\n`) });
      await app.waitForSelector('#start:enabled');
      for (const bad of ['example-org', 'https://example.com/example-org/example-repo', 'https://github.com/orgs/example-org']) {
        await app.fill('#repolink', bad);
        assert.ok(await app.isDisabled('#start'));
        assert.equal(await app.getAttribute('#repoinfo', 'class'), 'bad');
      }
      for (const ok of ['example-org/example-repo', 'https://admin.github.com/stafftools/repositories/example-org/example-repo', 'https://github.com/example-org/example-repo/pulls']) {
        await app.fill('#repolink', ok);
        assert.equal(await app.textContent('#repoinfo'), 'Repository: example-org/example-repo');
        assert.ok(await app.isEnabled('#start'));
      }
      await app.check('input[value="delete"]');
      await app.click('#start');
      assert.ok(await app.isDisabled('#c-ok'));
      const labels = (await app.locator('#confirm label:visible').allTextContents()).map((t) => t.trim());
      assert.deepEqual(labels, [
        'I checked the repository and the number of objects.',
        'The requester is an admin or owner of the repository.',
        'The customer understands deletion is permanent, and that any commits still referencing these objects will show missing LFS files.',
        'The customer understands LFS objects are stored per repository network, so forks that reference the same objects will also lose them.',
      ]);
      for (const b of await app.locator('#confirm input').all()) await b.check();
      assert.ok(await app.isEnabled('#c-ok'));
      await app.click('#c-cancel');
      // Reopening clears the boxes, and other confirmations keep a single box.
      await app.click('#start');
      assert.equal(await app.locator('#confirm input:checked').count(), 0);
      assert.ok(await app.isDisabled('#c-ok'));
      await app.click('#c-cancel');
      await app.check('input[value="restore"]');
      await app.click('#start');
      assert.equal(await app.locator('#confirm input:visible').count(), 1);
      await app.click('#c-cancel');
      const r = await app.evaluate((t) => chrome.runtime.sendMessage({ type: 'start', org: 'example-org', repo: 'example-repo', text: t, mode: 'delete' }), id);
      assert.equal(r.ok, false);
      assert.equal(await getRun(), undefined);
      assert.equal(mock.log.length, 0);
    });

    await test('dry run only searches', async () => {
      await fresh();
      const ids = [mock.add(1), mock.add(2, 'Archived'), fakeId('missing')];
      await begin(ids, 'dry');
      const r = await settled();
      assert.equal(r.status, 'completed', r.message);
      assert.deepEqual(statuses(r), ['found', 'already_deleted', 'not_found']);
      assert.ok(mock.log.every((l) => l.startsWith('GET')));
      assert.match(await app.textContent('#message'), /Run complete/);
    });

    for (const [confirm, layout] of [['none', 'list'], ['native', 'list'], ['native', 'table'], ['modal', 'list'], ['details', 'list'], ['link', 'list'], ['inline', 'list'], ['blank', 'list']]) {
      await test(`deletes and verifies (${confirm}, ${layout})`, async () => {
        await fresh({ confirm, layout, missing: 'flash' });
        const ids = [mock.add(1), mock.add(2, 'Archived'), fakeId('missing'), mock.add(3)];
        await begin(ids);
        const r = await settled(45000);
        assert.equal(r.status, 'completed', r.message);
        assert.deepEqual(statuses(r), ['deleted', 'already_deleted', 'not_found', 'deleted']);
        assert.deepEqual(mock.deletes, [ids[0], ids[3]]);
        const after = mock.log.slice(mock.log.indexOf(`POST ${BASE}/${ids[0]}/archive`));
        assert.ok(after.includes(`GET ${BASE}?oid=${ids[0]}`), 'searched again to verify');
        assert.equal(opened, 1);
        assert.equal(mock.navigations, 1);
        assert.equal(r.tabId, null);
      });
    }

    const halts = [
      ['unknown state', {}, (m) => m.add(1, 'Pending'), /Unexpected object state/, 0],
      ['unrecognised empty result', { missing: 'empty' }, () => fakeId('missing'), /not found/, 0],
      ['different object returned', {}, (m) => m.add(1, 'Available', 'wrongid'), /other objects/, 0],
      ['forbidden form target', {}, (m) => m.add(1, 'Available', 'badtarget'), /forbidden action/, 0],
      ['dangerous confirmation', {}, (m) => m.add(1, 'Available', 'badconfirm'), /confirmation mentions/, 0],
      ['dangerous inline confirmation', {}, (m) => m.add(1, 'Available', 'badinline'), /confirmation mentions/, 0],
      ['Delete control without a form', {}, (m) => m.add(1, 'Available', 'noform'), /no form/, 0],
      ['rejected submission', {}, (m) => m.add(1, 'Available', 'rejected'), /still Available.*HTTP 422/, 1],
      ['sudo prompt after delete', {}, (m) => m.add(1, 'Available', 'sudo'), /sudo/, 1],
      ['security challenge', { challenge: true }, (m) => m.add(1), /security check/, 0],
      ['login redirect on search', { searchRedirect: '/login' }, (m) => m.add(1), /login/, 0],
      ['off-site redirect on search', { expire: `${origin.replace('127.0.0.1', 'localhost')}/login` }, (m) => m.add(1), /login redirect/, 0],
      ['dialog asking for input', { confirm: 'modal-input' }, (m) => m.add(1), /asks for input/, 0],
      ['object still Available', {}, (m) => m.add(1, 'Available', 'noop'), /still Available.*Something went wrong/, 1],
      ['unexpected page after delete', {}, (m) => m.add(1, 'Available', 'elsewhere'), /Unexpected page/, 1],
      ['login redirect', { redirect: '/login' }, (m) => m.add(1), /login/, 0],
      ['off-site redirect', { redirect: `${origin.replace('127.0.0.1', 'localhost')}/login` }, (m) => m.add(1), /left/, 0],
      ['other repository', { redirect: '/stafftools/repositories/example-org/other/large_files' }, (m) => m.add(1), /Unexpected page/, 0],
      ['repository page not found', { listMissing: true }, (m) => m.add(1), /Unexpected page \(HTTP 404\)/, 0],
      ['unrecognised object 404', { missing: '404-other' }, () => fakeId('missing'), /Unexpected page \(HTTP 404\)/, 0],
      ['repeated errors', { failures: 10 }, (m) => m.add(1), /3 consecutive/, 0],
    ];
    for (const [name, opts, make, re, deletes] of halts) {
      await test(`halts on ${name}`, async () => {
        await fresh(opts);
        await begin([make(mock), mock.add(99)]);
        const r = await settled();
        assert.equal(r.status, 'halted');
        assert.match(r.message, re);
        assert.equal(r.index, 0);
        assert.equal(mock.deletes.length, deletes);
        assert.ok(!mock.log.some((l) => l.includes(fakeId(99))));
      });
    }

    await test('a missing object lookup continues with the next object', async () => {
      await fresh({ missing: '404' });
      const gone = fakeId('already-gone');
      const next = mock.add(2);
      await begin([gone, next]);
      const r = await settled();
      assert.equal(r.status, 'completed', r.message);
      assert.deepEqual(statuses(r), ['already_deleted', 'deleted']);
      assert.equal(r.results[0].id, gone);
      assert.match(r.results[0].detail, /already deleted/);
      assert.match(r.results[0].detail, /HTTP 404/);
      assert.deepEqual(mock.deletes, [next]);
      assert.match(await app.textContent('#results'), /Already deleted/);
      assert.match(await app.textContent('#stats'), /Already deleted/);
      const [dl] = await Promise.all([app.waitForEvent('download'), app.click('#download')]);
      const csv = fs.readFileSync(await dl.path(), 'utf8');
      assert.match(csv, new RegExp(`${gone},already_deleted,.*,This object is already deleted`));
      assert.match(csv, new RegExp(`${next},deleted,`));
    });

    await test('a missing restore lookup continues with the next object', async () => {
      await fresh({ missing: '404' });
      const gone = fakeId('already-gone');
      const next = mock.add(2, 'Archived');
      await begin([gone, next], 'restore');
      const r = await settled();
      assert.equal(r.status, 'completed', r.message);
      assert.deepEqual(statuses(r), ['already_deleted', 'restored']);
      assert.match(r.results[0].detail, /already deleted/);
      assert.deepEqual(mock.restores, [next]);
      assert.match(await app.textContent('#stats'), /Already deleted/);
    });

    await test('recovers from a transient error', async () => {
      await fresh({ failures: 1 });
      await begin([mock.add(1)]);
      const r = await settled();
      assert.deepEqual(statuses(r), ['deleted']);
    });

    await test('resume verifies an interrupted delete without clicking again', async () => {
      await fresh();
      const id = mock.add(1, 'Available', 'elsewhere');
      await begin([id, mock.add(2)]);
      const r = await settled();
      assert.equal(r.issue.status, 'unverified');
      await app.click('#resume');
      await until((x) => x.status === 'running' || x.status === 'completed');
      const done = await settled();
      assert.deepEqual(statuses(done), ['deleted', 'deleted']);
      assert.equal(mock.deletes.length, 2);
    });

    await test('pause, resume, stop and CSV download', async () => {
      await fresh({}, { timing: { ...FAST.timing, delayBetweenObjectsMs: 300 } });
      const ids = [1, 2, 3, 4, 5, 6].map((n) => mock.add(n));
      await begin(ids);
      await until((r) => r.index >= 1);
      await app.click('#pause');
      const p = await settled();
      assert.equal(p.status, 'paused');
      const n = mock.log.length;
      await new Promise((res) => setTimeout(res, 800));
      assert.equal(mock.log.length, n);
      await app.reload();
      await app.click('#resume');
      await until((r) => r.index > p.index);
      await app.click('#stop');
      const s = await settled();
      assert.equal(s.status, 'stopped');
      assert.ok(s.index < 6);
      const [dl] = await Promise.all([app.waitForEvent('download'), app.click('#download')]);
      const csv = fs.readFileSync(await dl.path(), 'utf8').trim().split('\r\n');
      assert.equal(csv.length, 7);
      assert.match(csv[1], /,deleted,Available,Archived,/);
      assert.match(csv[6], /,pending,/);
      await app.click('#clear');
      await app.waitForSelector('#setup');
    });

    await test('a run cut off by a restart comes back paused', async () => {
      await fresh();
      const id = mock.add(1, 'Archived');
      await app.evaluate(async (oid) => {
        await chrome.storage.local.set({ run: { org: 'example-org', repo: 'example-repo', mode: 'delete', confirmed: true, ids: [oid], index: 0, results: [], inflight: { id: oid, before: 'Available' }, status: 'running', tabId: 1, startedAt: new Date().toISOString() } });
      }, id);
      const cdp = await context.newCDPSession(app);
      const { targetInfos } = await cdp.send('Target.getTargets');
      const target = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extId));
      await cdp.send('Target.closeTarget', { targetId: target.targetId });
      await new Promise((res) => setTimeout(res, 500));
      await app.evaluate(() => chrome.runtime.sendMessage({ type: 'ping' }));
      const r = await until((x) => x.status === 'paused', 5000);
      assert.equal(r.issue.status, 'unverified');
      assert.equal(mock.log.length, 0);
      await app.click('#resume');
      await until((x) => x.status === 'completed');
    });

    await test('custom selectors from the settings panel', async () => {
      await fresh();
      await app.click('#settings summary');
      await app.fill('#config', JSON.stringify({ selectors: { objectRow: '[[' } }));
      await app.click('#save-config');
      assert.match(await app.textContent('#config-info'), /Invalid selector/);
      await app.fill('#config', JSON.stringify({ ...FAST, selectors: { objectsPanel: '.Box:has(ul)', objectRow: 'li', objectId: 'code', objectState: '.Label', deleteButton: '.btn-danger' } }));
      await app.click('#save-config');
      await app.waitForFunction(() => document.getElementById('config-info').textContent === 'Saved.');
      await begin([mock.add(1), mock.add(2, 'Archived')]);
      const r = await settled();
      assert.deepEqual(statuses(r), ['deleted', 'already_deleted'], r.message);
    });

    await test('restores the objects deleted in a finished run', async () => {
      await fresh({ confirm: 'native' });
      const ids = [mock.add(1), mock.add(2, 'Archived'), fakeId('missing'), mock.add(3)];
      await begin(ids);
      const first = await settled();
      assert.match(await app.textContent('#restore'), /Restore 2 deleted objects/);
      const refused = await app.evaluate((s) => chrome.runtime.sendMessage({ type: 'restoreRun', startedAt: s }), first.startedAt);
      assert.equal(refused.ok, false);
      await app.click('#restore');
      assert.equal(await app.textContent('#c-count'), '2 LFS objects');
      assert.equal(await app.textContent('#c-repo'), 'example-org/example-repo');
      await app.click('#c-cancel');
      assert.equal(mock.restores.length, 0);
      await app.click('#restore');
      await accept(1);
      await until((r) => r.mode === 'restore');
      const r = await settled();
      assert.equal(r.status, 'completed', r.message);
      assert.deepEqual(statuses(r), ['restored', 'restored']);
      assert.deepEqual(mock.restores, [ids[0], ids[3]]);
      assert.equal(mock.objects.get(ids[1]).state, 'Archived');
      assert.ok(await app.isHidden('#restore'));
      const [dl] = await Promise.all([app.waitForEvent('download'), app.click('#download')]);
      assert.match(fs.readFileSync(await dl.path(), 'utf8'), /,restore,[0-9a-f]{64},restored,Archived,Available,/);
      opened = 0;
    });

    for (const confirm of ['none', 'modal']) {
      await test(`restores a supplied list (${confirm})`, async () => {
        await fresh({ confirm });
        const ids = [mock.add(1, 'Archived'), mock.add(2), fakeId('missing')];
        await begin(ids, 'restore');
        const r = await settled();
        assert.equal(r.status, 'completed', r.message);
        assert.deepEqual(statuses(r), ['restored', 'already_available', 'not_found']);
        assert.deepEqual(mock.restores, [ids[0]]);
        assert.equal(mock.deletes.length, 0);
      });
    }

    for (const [behavior, re, sent] of [
      ['bulkrestore', /bulk action/, 0], ['purgerestore', /forbidden action/, 0], ['badrestore', /confirmation mentions/, 0],
      ['norestore', /No Restore button/, 0], ['stuck', /still Archived/, 1],
    ]) {
      await test(`restore halts on ${behavior}`, async () => {
        await fresh();
        await begin([mock.add(1, 'Archived', behavior)], 'restore');
        const r = await settled();
        assert.equal(r.status, 'halted');
        assert.match(r.message, re);
        assert.equal(mock.restores.length, sent);
      });
    }

    if (!FULL) await test('a delete list longer than 500 continues past the first batch', async () => {
      await fresh();
      const ids = Array.from({ length: 13 }, (_, i) => mock.add(100 + i, i === 11 ? 'Archived' : 'Available'));
      ids[12] = fakeId('missing-batch');
      const home = await context.newPage();
      await home.goto(site);
      await home.setInputFiles('#file-input', { name: 'c.txt', mimeType: 'text/plain', buffer: Buffer.from(ids.join('\n')) });
      await home.click('#use-deleter');
      await app.waitForSelector('#batchinfo');
      await home.close();
      await app.fill('#repolink', 'https://admin.github.com/stafftools/repositories/example-org/example-repo/large_files');
      await app.check('input[value="delete"]');
      assert.match(await app.textContent('#batchinfo'), /2 batches of up to 10.*whole list.*continue automatically/);
      await app.click('#start');
      assert.equal(await app.textContent('#c-count'), '13 LFS objects');
      assert.match(await app.textContent('#c-batch'), /whole list will be deleted in 2 batches of up to 10/);
      assert.doesNotMatch(await app.textContent('#c-batch'), /later run/);
      assert.equal(await app.textContent('#c-ok'), 'Delete 13 objects');
      await accept(4);
      await until((r) => r.batch && r.batch.number === 2);
      assert.match(await app.textContent('#run-meta'), /Batch 2 of 2/);
      assert.match(await app.textContent('#count'), /of 13 processed/);
      const r = await settled();
      assert.equal(r.status, 'completed', r.message);
      assert.equal(r.batch.number, 2);
      assert.deepEqual(Cids(r), ids);
      assert.deepEqual(statuses(r), ids.map((id, i) => (i === 11 ? 'already_deleted' : i === 12 ? 'not_found' : 'deleted')));
      assert.equal(mock.deletes.length, 11);
      assert.ok(mock.deletes.includes(ids[10]));
      assert.equal(mock.objects.get(ids[11]).state, 'Archived');
      assert.match(await app.textContent('#message'), /Run complete\. All 13 objects were processed/);
      assert.ok(await app.isHidden('#queue'));
      const [dl] = await Promise.all([app.waitForEvent('download'), app.click('#download')]);
      const csv = fs.readFileSync(await dl.path(), 'utf8').trim().split('\r\n');
      assert.equal(csv.length, 14);
      assert.match(csv[11], new RegExp(`${ids[10]},deleted,`));
      assert.match(csv[13], new RegExp(`${ids[12]},not_found,`));
      await app.click('#clear');
      await app.waitForSelector('#setup');
      opened = 0;
      mock.navigations = 0;
    });

    if (!FULL) await test('a restore list longer than 500 continues past the first batch', async () => {
      await fresh();
      const ids = Array.from({ length: 13 }, (_, i) => mock.add(300 + i, i === 11 ? 'Available' : 'Archived'));
      ids[12] = fakeId('missing-restore');
      await app.fill('#ids', ids.join('\n'));
      await app.check('input[value="restore"]');
      assert.match(await app.textContent('#batchinfo'), /2 batches of up to 10.*whole list.*continue automatically/);
      await app.click('#start');
      assert.equal(await app.textContent('#c-count'), '13 LFS objects');
      assert.match(await app.textContent('#c-batch'), /whole list will be restored in 2 batches of up to 10/);
      assert.doesNotMatch(await app.textContent('#c-batch'), /later run/);
      assert.equal(await app.textContent('#c-ok'), 'Restore 13 objects');
      await accept(1);
      await until((r) => r.mode === 'restore' && r.batch && r.batch.number === 2);
      assert.match(await app.textContent('#run-meta'), /Batch 2 of 2/);
      assert.match(await app.textContent('#count'), /of 13 processed/);
      const r = await settled();
      assert.equal(r.status, 'completed', r.message);
      assert.deepEqual(Cids(r), ids);
      assert.deepEqual(statuses(r), ids.map((id, i) => (i === 11 ? 'already_available' : i === 12 ? 'not_found' : 'restored')));
      assert.equal(mock.restores.length, 11);
      assert.ok(mock.restores.includes(ids[10]));
      assert.equal(mock.deletes.length, 0);
      assert.match(await app.textContent('#message'), /Run complete\. All 13 objects were processed/);
      assert.ok(await app.isHidden('#queue'));
      await app.click('#clear');
      await app.waitForSelector('#setup');
      opened = 0;
      mock.navigations = 0;
    });

    if (!FULL) await test('a stopped dry-run batch can continue or be discarded', async () => {
      await fresh({}, { timing: { ...FAST.timing, delayBetweenObjectsMs: 200 } });
      const ids = Array.from({ length: 12 }, (_, i) => mock.add(200 + i));
      await begin(ids, 'dry');
      await until((r) => r.index >= 1);
      await app.click('#stop');
      const r = await settled();
      const left = 12 - r.index;
      await app.click('#next');
      assert.equal(await app.textContent('#c-title'), 'Confirm next batch');
      await accept(1);
      await until((x) => x.batch.number === 2);
      await app.click('#stop');
      const s = await settled();
      assert.equal(s.ids.length, 10);
      assert.equal(s.batch.later, left - 10);
      await app.click('#discard');
      await accept(1);
      await app.click('#clear');
      await app.waitForSelector('#setup');
      opened = 0;
    });

    await test('delete mode cannot send the purge request', async () => {
      await fresh({ purgeDialog: true });
      await begin([mock.add(1, 'Available', 'sharedpurge')]);
      const r = await settled();
      assert.equal(r.status, 'halted');
      assert.match(r.message, /same request as the Purge/);
    });

    await test('website handoff only prefills', async () => {
      await fresh();
      const ids = [mock.add(1), mock.add(2)];
      const upload = async (p, list = ids) => {
        await p.setInputFiles('#file-input', { name: 'c.txt', mimeType: 'text/plain', buffer: Buffer.from(list.join('\n')) });
        await p.waitForSelector('#results');
      };
      const status = (p, re) => p.waitForFunction((s) => new RegExp(s).test(document.getElementById('handoff-status').textContent), re.source);
      const stored = () => app.evaluate(async () => (await chrome.storage.session.get('prefill')).prefill);

      // Another origin gets no bridge and is pointed to the install docs.
      const other = await context.newPage();
      await other.goto(site.replace('localhost', '127.0.0.1'));
      await upload(other);
      await other.click('#use-deleter');
      await status(other, /Install or update/);
      assert.equal(await other.getAttribute('#handoff-status a', 'href'), 'guide.html#install');
      await other.close();

      const home = await context.newPage();
      await home.goto(site);
      await upload(home);
      const [dl] = await Promise.all([home.waitForEvent('download'), home.click('#download-objects')]);
      assert.equal(fs.readFileSync(await dl.path(), 'utf8').trim(), ids.join('\n'));

      // Scripted clicks and stray events are ignored.
      await home.evaluate((t) => {
        document.getElementById('use-deleter').click();
        document.dispatchEvent(new CustomEvent('lfs-deleter:handoff', { detail: t }));
      }, ids[0]);
      await new Promise((res) => setTimeout(res, 300));
      assert.equal(await app.inputValue('#ids'), '');

      await app.check('input[value="delete"]');
      await home.bringToFront();
      await home.click('#use-deleter');
      await status(home, /filled in/);
      await app.waitForFunction(() => document.getElementById('ids').value);
      assert.equal(await app.inputValue('#ids'), ids.join('\n'));
      assert.equal(await app.inputValue('#repolink'), '');
      assert.ok(await app.isChecked('input[value="dry"]'));
      assert.equal(app.url(), `chrome-extension://${extId}/app.html`);
      assert.equal(await getRun(), undefined);
      assert.equal(await stored(), undefined);
      assert.equal(mock.log.length, 0);

      // Invalid IDs are rejected even on a real click.
      await home.evaluate(() => document.getElementById('use-deleter').addEventListener('click', (e) => {
        e.stopImmediatePropagation();
        document.dispatchEvent(new CustomEvent('lfs-deleter:handoff', { detail: 'nope' }));
      }, { capture: true, once: true }));
      await home.click('#use-deleter');
      await status(home, /not a bare/);

      // An active run is left alone.
      await app.fill('#repolink', 'https://github.com/example-org/example-repo.git');
      mock.objects.get(ids[0]).state = 'Pending';
      await begin(ids, 'dry');
      const halted = await settled();
      await home.click('#use-deleter');
      await status(home, /already in progress/);
      assert.deepEqual(await getRun(), halted);

      // After a finished run the IDs wait until the user starts a new one.
      await app.click('#stop');
      await upload(home, [ids[1]]);
      await home.click('#use-deleter');
      await status(home, /filled in/);
      await app.waitForFunction(() => /New run/.test(document.getElementById('handoff').textContent));
      await app.click('#clear');
      await app.waitForFunction((v) => document.getElementById('ids').value === v, ids[1]);

      // With the control page closed, a new one opens prefilled.
      await app.goto('about:blank');
      const [reopened] = await Promise.all([context.waitForEvent('page'), home.click('#use-deleter')]);
      await reopened.waitForFunction((v) => document.getElementById('ids') && document.getElementById('ids').value === v, ids[1]);
      await reopened.close();
      await home.close();
      await app.goto(`chrome-extension://${extId}/app.html`);
      await app.bringToFront();
      opened = 0;
    });

    if (FULL || SHOT) {
      await test('400-object run', async () => {
        await fresh({ confirm: 'native' });
        const ids = [];
        const expect = [];
        for (let i = 0; i < 420; i++) {
          if (i % 20 === 7) { ids.push(mock.add(i, 'Archived')); expect.push('already_deleted'); }
          else if (i % 25 === 11) { ids.push(fakeId(i)); expect.push('not_found'); }
          else { ids.push(mock.add(i)); expect.push('deleted'); }
        }
        await app.setInputFiles('#file', { name: 'ids.txt', mimeType: 'text/plain', buffer: Buffer.from(ids.join('\n') + '\n') });
        await app.waitForSelector('#start:enabled');
        await app.check('input[value="delete"]');
        await app.click('#start');
        await accept(4);
        if (SHOT) {
          await until((r) => r.index >= 137 && r.step, 600000);
          await app.screenshot({ path: SHOT });
          if (!FULL) { await app.click('#stop'); await settled(); return; }
        }
        const r = await settled(1800000);
        assert.equal(r.status, 'completed', r.message);
        assert.deepEqual(statuses(r), expect);
        assert.equal(mock.deletes.length, expect.filter((x) => x === 'deleted').length);
        assert.equal(new Set(mock.deletes).size, mock.deletes.length);
      });
    }
    await test('homepage lists repository objects and totals size', async () => {
      await fresh({ pageSize: 5, duplicate: true, exactSize: true });
      const ids = [];
      let bytes = 0;
      for (let i = 0; i < 12; i++) {
        const size = 1500 + i * 100;
        ids.push(mock.add(i, i === 3 ? 'Archived' : 'Available', '', size));
        bytes += size;
      }
      const home = await context.newPage();
      await home.goto(site);
      await home.fill('#repo-link', 'https://admin.github.com/stafftools/repositories/example-org/example-repo/large_files');
      assert.equal(await home.textContent('#repo-info'), 'Repository: example-org/example-repo');
      const [download] = await Promise.all([home.waitForEvent('download'), home.click('#list-objects')]);
      await home.waitForFunction(() => /Finished/.test(document.getElementById('inventory-status').textContent));
      const text = fs.readFileSync(await download.path(), 'utf8');
      const listed = text.trim().split('\n');
      assert.equal(listed.length, 12);
      assert.deepEqual([...listed].sort(), [...ids].sort());
      assert.match(text, /^[0-9a-f]{64}(?:\n[0-9a-f]{64})*\n$/);
      assert.match(await home.textContent('#inventory-note'), /archived/);
      assert.equal(mock.deletes.length, 0);
      assert.equal(mock.forbidden.length, 0);

      await home.click('#total-storage');
      await home.waitForFunction(() => /Finished/.test(document.getElementById('inventory-status').textContent) && /bytes/.test(document.getElementById('inventory-status').textContent));
      assert.equal(await home.textContent('#inventory-count'), '12');
      assert.match(await home.textContent('#inventory-size'), new RegExp(`^${bytes} bytes`));
      await home.close();
      opened = 0;
    }, { opened: 3, navigations: 2 });

    await test('homepage stops and names the failed list page', async () => {
      await fresh({ pageSize: 5 });
      const ids = [];
      for (let i = 0; i < 8; i++) ids.push(mock.add(i));
      ids.sort();
      mock.opts.failStart = ids[4];
      const home = await context.newPage();
      await home.goto(site);
      await home.fill('#repo-link', 'example-org/example-repo');
      await home.click('#list-objects');
      await home.waitForFunction(() => /Stopped while reading page 2/.test(document.getElementById('inventory-status').textContent), { timeout: 20000 });
      assert.equal(await home.locator('#inventory-result').isHidden(), true);
      await home.close();
      opened = 0;
    }, { opened: 2, navigations: 1 });

    await test('no errors in the control page', async () => assert.deepEqual(pageErrors, []));
    await test('updating the extension reconnects open website tabs', async () => {
      const home = await context.newPage();
      await home.goto(site + '/index.html');
      const before = await home.getAttribute('html', 'data-lfs-deleter-bridge');
      const mgr = await context.newPage();
      await mgr.goto('chrome://extensions');
      await mgr.evaluate(() => new Promise((r) => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, r)));
      await app.goto('about:blank');
      await mgr.evaluate((id) => new Promise((r) => chrome.developerPrivate.reload(id, { failQuietly: false }, r)), extId);
      await mgr.close();
      await home.waitForFunction((b) => document.documentElement.getAttribute('data-lfs-deleter-bridge') !== b, before, { timeout: 15000 });
      await home.setInputFiles('#file-input', { name: 'c.txt', mimeType: 'text/plain', buffer: Buffer.from(fakeId(1)) });
      const [w] = await Promise.all([context.waitForEvent('page'), home.click('#use-deleter')]);
      await w.waitForFunction((v) => document.getElementById('ids') && document.getElementById('ids').value === v, fakeId(1));
      await w.close();
      await home.close();
      opened = 0;
      await app.goto(`chrome-extension://${extId}/app.html`);
      await app.bringToFront();
    });
  } finally {
    await context.close();
    mock.server.close();
    siteServer.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
