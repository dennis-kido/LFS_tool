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
  patch('manifest.json', 'https://lfs-tool.denniskariuki.com/*', 'http://localhost/*');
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
    const f = path.basename(new URL(req.url, 'http://x').pathname) || 'index.html';
    const shared = new URL(req.url, 'http://x').pathname === '/extension/core.js';
    const file = shared ? path.join(__dirname, '..', 'core.js') : path.join(__dirname, '..', '..', f);
    if (!TYPES[path.extname(f)] || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] });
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
    const statuses = (r) => r.results.map((x) => x.status);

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
    async function test(name, fn) {
      const t = Date.now();
      try {
        await fn();
        assert.deepEqual(mock.forbidden, [], 'forbidden control was used');
        assert.ok(opened <= 1, `opened ${opened} tabs`);
        assert.ok(mock.navigations <= 2, `${mock.navigations} page navigations`);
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
      for (const b of await app.locator('#confirm input[type="checkbox"]').all()) await b.check();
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

    if (!FULL) await test('long lists run in confirmed batches', async () => {
      await fresh();
      const ids = Array.from({ length: 13 }, (_, i) => mock.add(100 + i));
      const home = await context.newPage();
      await home.goto(site);
      await home.setInputFiles('#file-input', { name: 'c.txt', mimeType: 'text/plain', buffer: Buffer.from(ids.join('\n')) });
      await home.click('#use-deleter');
      await app.waitForSelector('#batchinfo');
      await home.close();
      await app.fill('#repolink', 'https://admin.github.com/stafftools/repositories/example-org/example-repo/large_files');
      await app.check('input[value="delete"]');
      assert.match(await app.textContent('#batchinfo'), /2 batches.*first 10 now.*remaining 3 in a second run/);
      await app.click('#start');
      assert.equal(await app.textContent('#c-count'), '10 LFS objects');
      await accept(4);
      let r = await settled();
      assert.equal(r.ids.length, 10);
      assert.equal(mock.deletes.length, 10);

      await app.click('#discard');
      assert.equal(await app.locator('#confirm input:visible').count(), 1);
      await app.click('#c-cancel');
      await app.reload();
      await app.waitForSelector('#queue');
      assert.ok(await app.isHidden('#clear'));
      const key = r.batch.key;
      for (const msg of [{ type: 'nextBatch', key }, { type: 'clear' }]) assert.equal((await app.evaluate((m) => chrome.runtime.sendMessage(m), msg)).ok, false);
      const [dl] = await Promise.all([app.waitForEvent('download'), app.click('#download-rest')]);
      assert.equal(fs.readFileSync(await dl.path(), 'utf8').trim(), ids.slice(10).join('\n'));

      // The next batch stops on a problem; what it did not finish is kept.
      mock.objects.get(ids[11]).state = 'Pending';
      const next = async (n) => {
        await app.click('#next');
        assert.match(await app.textContent('#c-count'), new RegExp(`^${n} LFS`));
        await accept(4);
        await until((x) => x.ids.length === n && x.status !== 'running');
        return getRun();
      };
      r = await next(3);
      assert.equal(r.status, 'halted');
      assert.equal(r.mode, 'delete');
      assert.equal(r.repo, 'example-repo');
      await app.click('#stop');
      await app.waitForSelector('#queue');
      assert.match(await app.textContent('#queue-text'), /^2 objects remaining/);

      // Undoing a batch keeps the queue too.
      await app.click('#restore');
      await accept(1);
      await until((x) => x.mode === 'restore' && x.status === 'completed');
      mock.objects.get(ids[11]).state = 'Available';
      r = await next(2);
      assert.equal(r.status, 'completed');
      assert.deepEqual(r.ids, ids.slice(11));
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

    const REPO = 'example-org/example-repo';
    const cmd = (msg) => app.evaluate((x) => chrome.runtime.sendMessage(x), msg);
    const goodConfirm = { repo: REPO, mode: 'purge', typed: REPO };
    const getAsk = () => app.evaluate(async () => (await chrome.storage.session.get('purgeAsk')).purgeAsk);
    const seedAsk = (at = Date.now()) => app.evaluate((t) => chrome.storage.session.set({ purgeAsk: { key: 'k1', org: 'example-org', repo: 'example-repo', at: t } }), at);
    const purgeCmd = async (confirm = goodConfirm) => {
      await seedAsk();
      return cmd({ type: 'purge', key: 'k1', org: 'example-org', repo: 'example-repo', confirm });
    };
    async function fillPurge(home) {
      await home.click('#open-purge');
      await home.fill('#purge-link', 'https://github.com/example-org/example-repo/tree/main');
      for (const b of await home.locator('.purge-check input').all()) await b.check();
    }
    const purgeSays = (home, id, re) => home.waitForFunction(([i, s]) => new RegExp(s).test(document.getElementById(i).textContent), [id, re.source]);

    await test('homepage purge explains a missing or outdated extension', async () => {
      const other = await context.newPage();
      await other.goto(site.replace('localhost', '127.0.0.1'));
      await fillPurge(other);
      await purgeSays(other, 'purge-status', /not found/);
      assert.equal(await other.getAttribute('#purge-status a', 'href'), 'guide.html#install');
      await other.evaluate(() => document.documentElement.setAttribute('data-lfs-deleter', 'ready'));
      await other.click('#purge-continue');
      await purgeSays(other, 'purge-status', /out of date/);
      await other.close();
      opened = 0;
    });

    await test('homepage purge hands off and needs the typed repository in the extension', async () => {
      await fresh({ purge: 'modal' });
      assert.equal(await app.locator('input[value="purge"]').count(), 0);
      assert.equal((await cmd({ type: 'purge', key: 'k1', org: 'example-org', repo: 'example-repo', confirm: goodConfirm })).ok, false);
      for (const bad of [{}, { ...goodConfirm, typed: 'example-repo' }, { ...goodConfirm, mode: 'delete' }]) assert.equal((await purgeCmd(bad)).ok, false);
      await seedAsk(Date.now() - 3600000);
      assert.match((await cmd({ type: 'purge', key: 'k1', org: 'example-org', repo: 'example-repo', confirm: goodConfirm })).error, /expired/);
      assert.equal((await cmd({ type: 'start', org: 'example-org', repo: 'example-repo', text: fakeId(1), mode: 'purge', confirm: { ...goodConfirm, count: 1 } })).ok, false);

      const home = await context.newPage();
      await home.goto(site);
      await home.click('#open-purge');
      assert.ok(await home.isHidden('#purge-status'));
      await home.fill('#purge-link', 'https://example.com/a/b');
      assert.match(await home.getAttribute('#purge-repo', 'class'), /bad/);
      await home.fill('#purge-link', 'https://github.com/example-org/example-repo.git');
      assert.equal(await home.textContent('#purge-repo'), `Repository: ${REPO}`);
      const boxes = await home.locator('.purge-check input').all();
      assert.equal(boxes.length, 3);
      for (const b of boxes) { assert.ok(await home.isDisabled('#purge-continue')); await b.check(); }
      if (process.env.PURGE_SHOTS) await home.screenshot({ path: process.env.PURGE_SHOTS });

      // Scripted clicks are ignored.
      await home.evaluate(() => document.getElementById('purge-continue').click());
      await new Promise((res) => setTimeout(res, 300));
      assert.equal(await getAsk(), undefined);
      await home.reload();

      // Cancelling in the extension drops the request.
      await fillPurge(home);
      await home.click('#purge-continue');
      await app.waitForSelector('#purge-ask');
      await app.click('#p-cancel');
      await app.waitForSelector('#setup');
      assert.equal(await getAsk(), undefined);

      await home.bringToFront();
      await fillPurge(home);
      await home.click('#purge-continue');
      await purgeSays(home, 'purge-done', /waiting/);
      await app.waitForSelector('#purge-ask');
      assert.equal(await app.textContent('#p-repo'), REPO);
      assert.ok(await app.isHidden('#setup'));
      assert.equal(await getRun(), undefined);
      assert.equal(mock.log.length, 0);
      for (const wrong of ['example-repo', 'example-org/example', 'Example-org/example-repo']) {
        await app.fill('#p-typed', wrong);
        assert.ok(await app.isDisabled('#p-go'));
      }
      await app.fill('#p-typed', REPO);
      if (process.env.PURGE_SHOTS) await app.screenshot({ path: '/tmp/p-confirm.png' });
      const ask = await getAsk();
      await app.click('#p-go');
      const r = await settled();
      assert.equal(r.purge.outcome, 'reported', r.message);
      assert.deepEqual(mock.purges, [{ csrf: true, method: 'delete' }]);
      await app.waitForSelector('#clear');
      assert.ok(await app.isHidden('#handoff'));
      assert.match(await app.textContent('#purge-result'), /HTTP status200.*has been queued/);
      for (const id of ['#pause', '#resume', '#stop', '#restore', '#bar']) assert.ok(await app.isHidden(id));
      for (const type of ['resume', 'pause', 'stop']) assert.equal((await cmd({ type })).ok, false);
      assert.equal((await cmd({ type: 'purge', key: ask.key, org: ask.org, repo: ask.repo, confirm: goodConfirm })).ok, false);
      const [dl] = await Promise.all([app.waitForEvent('download'), app.click('#download')]);
      assert.match(fs.readFileSync(await dl.path(), 'utf8'), /,purge,,reported,.*HTTP 200/);

      // A new request waits behind the finished results.
      await home.bringToFront();
      await fillPurge(home);
      await home.click('#purge-continue');
      await app.waitForSelector('#handoff');
      await app.click('#clear');
      await app.waitForSelector('#purge-ask');
      assert.equal(await app.inputValue('#p-typed'), '');
      await app.click('#p-cancel');
      await app.waitForSelector('#ids');
      assert.equal(mock.purges.length, 1);
      await home.close();
      await app.bringToFront();
      opened = 0;
    });

    for (const purge of ['details', 'unlinked', 'template']) {
      await test(`purge finds the dialog (${purge})`, async () => {
        await fresh({ purge });
        assert.ok((await purgeCmd()).ok);
        const r = await settled();
        assert.equal(r.purge.outcome, 'reported', r.message);
        assert.equal(mock.purges.length, 1);
      });
    }

    for (const [purge, re] of [
      ['missing', /no "Purge/], ['direct', /acts directly/], ['twotriggers', /more than one/], ['outsidezone', /outside the Danger Zone/],
      ['badtitle', /not titled/], ['badquestion', /expected question/], ['input', /asks for input/], ['twook', /found 2/],
      ['outside', /outside this repository/], ['unclear', /not recognisable/], ['restore', /not recognisable/], ['nocsrf', /CSRF/],
    ]) {
      await test(`purge refuses ${purge}`, async () => {
        await fresh({ purge });
        assert.ok((await purgeCmd()).ok);
        const r = await settled();
        assert.equal(r.purge.outcome, 'not_sent');
        assert.match(r.message, re);
        assert.ok(!mock.log.some((l) => l.startsWith('POST')));
      });
    }

    for (const [after, outcome] of [['silent', 'unknown'], ['error', 'error'], ['500', 'error'], ['hang', 'unknown'], ['login', 'unknown'], ['elsewhere', 'unknown']]) {
      await test(`purge reports ${after} and does not retry`, async () => {
        await fresh({ purge: 'modal', after }, after === 'hang' ? { timing: { ...FAST.timing, pageTimeoutMs: 3000 } } : FAST);
        assert.ok((await purgeCmd()).ok);
        const r = await settled();
        assert.equal(r.purge.outcome, outcome, JSON.stringify(r.purge));
        assert.match(r.message, /will not try again/);
        if (after === '500') assert.match(r.purge.excerpt, /Something broke/);
        await new Promise((res) => setTimeout(res, 200));
        assert.equal(mock.purges.length, 1);
      });
    }

    await test('an interrupted purge is never resent', async () => {
      await fresh({ purge: 'modal' });
      await app.evaluate(() => chrome.storage.local.set({ run: { org: 'example-org', repo: 'example-repo', mode: 'purge', confirmed: true, ids: [], index: 0, results: [], purge: { sent: true }, status: 'running', tabId: 1, startedAt: new Date().toISOString() } }));
      const cdp = await context.newCDPSession(app);
      const { targetInfos } = await cdp.send('Target.getTargets');
      await cdp.send('Target.closeTarget', { targetId: targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(extId)).targetId });
      await new Promise((res) => setTimeout(res, 500));
      await cmd({ type: 'ping' });
      const r = await settled(5000);
      assert.equal(r.purge.outcome, 'unknown');
      assert.equal((await cmd({ type: 'resume' })).ok, false);
      assert.equal(mock.log.length, 0);
    });

    await test('delete mode cannot send the purge request', async () => {
      await fresh({ purge: 'shared' });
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
      await status(other, /not found/);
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
    await test('no errors in the control page', async () => assert.deepEqual(pageErrors, []));
  } finally {
    await context.close();
    mock.server.close();
    siteServer.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
