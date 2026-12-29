'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const C = require('../core.js');
const { fakeId } = require('./mock-server');

const A = fakeId('a');
const B = fakeId('b');

test('parseIds accepts plain lists', () => {
  assert.deepEqual(C.parseIds(`${A}\r\n\n${B}\n${A}\n`), { ok: true, ids: [A, B], duplicates: 1 });
});

test('parseIds rejects anything else', () => {
  for (const bad of ['', '  \n', `sha256:${A}`, A.toUpperCase(), A.slice(1), `${A}0`, `${A},${B}`, `${A} ${B}`, `oid\n${A}`, `["${A}"]`, `"${A}"`, `${A}\nhello`]) {
    assert.equal(C.parseIds(bad).ok, false, bad);
  }
  const list = (n) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(64, '0')).join('\n');
  assert.equal(C.parseIds(list(C.MAX_TOTAL_IDS + 1)).ok, false);
  assert.equal(C.parseIds(list(C.MAX_TOTAL_IDS)).ids.length, C.MAX_TOTAL_IDS);
});

test('remainingIds', () => {
  assert.equal(C.MAX_IDS, 500);
  assert.match(fs.readFileSync(path.join(__dirname, "..", "app.html"), "utf8"), /up to 500 objects per run/);
  const queue = { key: 'k', later: ['c'] };
  assert.deepEqual(C.remainingIds({ batch: { key: 'k' }, ids: [A, B], index: 1 }, queue), [B, 'c']);
  assert.deepEqual(C.remainingIds({ ids: [A], index: 0 }, queue), ['c']);
  assert.deepEqual(C.remainingIds(null, null), []);
});

test('parseRepoLink', () => {
  for (const ok of [
    'example-org/my.repo_1', '  example-org/my.repo_1/ ', 'example-org/my.repo_1.git',
    'https://github.com/example-org/my.repo_1', 'http://www.GitHub.com/example-org/my.repo_1/', 'github.com/example-org/my.repo_1',
    'https://github.com/example-org/my.repo_1.git', 'https://github.com/example-org/my.repo_1/tree/main/src?x=1#top',
    'https://github.com/example-org/my.repo_1?tab=readme', 'git@github.com:example-org/my.repo_1.git', 'ssh://git@github.com/example-org/my.repo_1.git',
    'https://admin.github.com/stafftools/repositories/example-org/my.repo_1', 'https://admin.github.com/stafftools/repositories/example-org/my.repo_1/large_files?oid=abc',
  ]) assert.deepEqual({ ...C.parseRepoLink(ok) }, { ok: true, org: 'example-org', repo: 'my.repo_1' }, ok);
  for (const bad of [
    '', 'example-org', 'o/r/extra', 'o/.git', 'o r/x', 'https://github.com', 'https://github.com/o', 'https://github.com//r',
    'https://github.com/orgs/o/repositories', 'https://github.com/settings/profile', 'https://github.com/o/../r',
    'https://gitlab.com/o/r', 'gitlab.com/o', 'https://github.com.evil.test/o/r', 'https://github.com@evil.test/o/r',
    'https://evil.test/github.com/o/r', 'ftp://github.com/o/r', 'https://github.com:8080/o/r', 'https://github.com\\o/r',
    'https://admin.github.com/o/r', 'https://admin.github.com/stafftools/users/o', 'https://admin.github.com/stafftools/repositories/o',
    'git@gitlab.com:o/r.git', 'https://github.com/o/r%2Fx',
  ]) {
    const r = C.parseRepoLink(bad);
    assert.equal(r.ok, false, bad);
    assert.ok(r.error, bad);
  }
});

test('validateRepo', () => {
  assert.ok(C.validateRepo('example-org', 'my.repo_1').ok);
  for (const [o, r] of [['', 'r'], ['o', ''], ['o/x', 'r'], ['o', '..'], ['o', 'a/b'], ['o', 'a?b'], ['-o', 'r']]) assert.equal(C.validateRepo(o, r).ok, false);
});

test('checkUrl', () => {
  const u = C.pageUrl('o', 'r', A);
  assert.equal(u, `https://admin.github.com/stafftools/repositories/o/r/large_files?oid=${A}`);
  assert.deepEqual(C.checkUrl(u, 'O', 'R'), { ok: true, oid: A });
  assert.equal(C.checkUrl(u, 'o', 'r2').kind, 'unexpected');
  assert.equal(C.checkUrl(undefined, 'o', 'r').kind, 'offsite');
  assert.equal(C.checkUrl(u.replace('admin.', 'evil.'), 'o', 'r').kind, 'offsite');
  assert.equal(C.checkUrl('https://admin.github.com/login', 'o', 'r').kind, 'login');
  assert.equal(C.checkUrl('https://admin.github.com/sessions/sudo', 'o', 'r').kind, 'login');
  assert.equal(C.checkUrl(`${u}&oid=${B}`, 'o', 'r').ok, false);
});

test('targetProblem', () => {
  const base = 'https://admin.github.com/stafftools/repositories/o/r';
  assert.equal(C.targetProblem(`${base}/large_files/${A}`, 'o', 'r', A), '');
  assert.equal(C.targetProblem(`${base}/large_files/123`, 'o', 'r', A), '');
  for (const t of [`${base}/large_files/purge`, `${base}/large_files/${B}`, `${base}/large_files/delete_all`, `${base}x/large_files/1`, 'https://example.com/x']) {
    assert.notEqual(C.targetProblem(t, 'o', 'r', A), '', t);
  }
});

test('confirmation screening', () => {
  for (const ok of ['Are you sure?', `Delete ${A}?`, 'Are you sure you want to delete this file?', 'This action cannot be undone.', 'Archive this file? It can be restored later.']) {
    assert.equal(C.confirmProblem(ok, A), '', ok);
  }
  for (const bad of ['Purge LFS objects?', 'Restore this file?', 'Delete all objects?', 'Are you sure you want to delete all LFS files?', 'Disable LFS?', `Delete ${B}?`, 'Delete this repository?']) {
    assert.notEqual(C.confirmProblem(bad, A), '', bad);
  }
});

test('restore screening', () => {
  const base = 'https://admin.github.com/stafftools/repositories/o/r/large_files';
  assert.equal(C.targetProblem(`${base}/${A}/restore`, 'o', 'r', A, 'restore'), '');
  assert.equal(C.targetProblem(`${base}/${A}/unarchive`, 'o', 'r', A, 'restore'), '');
  for (const t of ['purge', 'restore_all', 'restore_lfs_objects', `${A}/delete`, `${B}/restore`]) assert.notEqual(C.targetProblem(`${base}/${t}`, 'o', 'r', A, 'restore'), '', t);
  for (const ok of ['Are you sure?', 'Restore this deleted file?', `Are you sure you want to restore ${A}?`]) assert.equal(C.confirmProblem(ok, A, 'restore'), '', ok);
  for (const bad of ['Restore all objects?', 'Restore LFS objects?', 'Purge this?', 'Are you sure you want to delete this file?', 'Delete this file?']) assert.notEqual(C.confirmProblem(bad, A, 'restore'), '', bad);
  assert.equal(C.mergeConfig({ text: { restoreConfirmButtons: ['Delete'] } }).ok, false);
  const run = { mode: 'delete', status: 'stopped', results: [{ id: A, status: 'deleted' }, { id: B, status: 'already_deleted' }] };
  assert.deepEqual(C.restorableIds(run), [A]);
  assert.deepEqual(C.restorableIds({ ...run, status: 'paused' }), []);
});

test('purge rules', () => {
  const base = 'https://admin.github.com/stafftools/repositories/o/r';
  for (const [t, m] of [['large_files/purge', 'post'], ['large_files', 'delete'], ['large_files/destroy_all', 'delete'], ['purge_lfs_objects', 'post']]) assert.equal(C.purgeTargetProblem(`${base}/${t}`, 'o', 'r', m), '', t);
  for (const [t, m] of [['large_files', 'post'], ['large_files/restore', 'post'], ['large_files/disable', 'post'], ['large_files/123', 'delete'], [`large_files/${A}`, 'delete'], ['delete', 'delete'], ['large_files/purge?oid=1', 'post'], ['large_files/purge', 'put'], ['', 'delete']]) assert.notEqual(C.purgeTargetProblem(`${base}/${t}`, 'o', 'r', m), '', t);
  assert.notEqual(C.purgeTargetProblem(`${base}x/large_files/purge`, 'o', 'r', 'post'), '');
  assert.notEqual(C.purgeTargetProblem('https://example.com/stafftools/repositories/o/r/large_files/purge', 'o', 'r', 'post'), '');
  assert.equal(C.actionFor('purge'), null);
  for (const mode of ['delete', 'restore']) {
    assert.ok(C.isForbiddenAction(C.PURGE.label, mode));
    assert.notEqual(C.confirmProblem(C.PURGE.question, A, mode), '');
  }
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
  assert.equal((html.match(/type="checkbox"/g) || []).length, C.PURGE.acknowledgements);
  const ok = { status: 200, expectedPage: true, messages: [], errors: [] };
  assert.equal(C.purgeOutcome(ok), 'unknown');
  assert.equal(C.purgeOutcome({ ...ok, messages: ['Saved.'] }), 'unknown');
  assert.equal(C.purgeOutcome({ ...ok, messages: ['LFS objects were not purged.'] }), 'unknown');
  assert.equal(C.purgeOutcome({ ...ok, messages: ['LFS objects have been purged.'] }), 'reported');
  assert.equal(C.purgeOutcome({ ...ok, expectedPage: false, messages: ['LFS objects have been purged.'] }), 'unknown');
  assert.equal(C.purgeOutcome({ ...ok, status: 422 }), 'error');
});

test('config validation keeps safety limits', () => {
  assert.ok(C.mergeConfig(C.DEFAULT_CONFIG).ok);
  assert.deepEqual(C.mergeConfig({ timing: { settleMs: 400, deleteTimeoutMs: 10000 } }).config, C.DEFAULT_CONFIG);
  assert.equal(C.mergeConfig({ selectors: { objectRow: 'tr' } }).config.selectors.objectRow, 'tr');
  for (const bad of [[], { origin: 'x' }, { timing: { delayBetweenObjectsMs: 0 } }, { text: { deleteButton: 'Purge' } }, { text: { confirmButtons: ['Restore'] } }, { text: { searchButton: 'Delete' } }, { text: { notFound: ['no'] } }, { selectors: { searchInput: '' } }]) {
    assert.equal(C.mergeConfig(bad).ok, false, JSON.stringify(bad));
  }
});

test('CSV log lists every object', () => {
  const run = { org: 'o', repo: 'r', mode: 'delete', ids: [A, B, fakeId('c')], index: 1, results: [{ id: A, status: 'deleted', detail: 'a, "b"', at: 't' }], issue: { id: B, status: 'error', detail: '=1+1' } };
  const lines = C.toCsv(run).trim().split('\r\n');
  assert.equal(lines.length, 4);
  assert.ok(lines[1].includes('"a, ""b"""'));
  assert.ok(lines[2].includes("'=1+1"));
  assert.ok(lines[3].includes(',pending,'));
  assert.equal(C.summarize(run).counts.pending, 1);
});

test('docs link points at the published guide', () => {
  const root = path.join(__dirname, '..', '..');
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  const host = read('CNAME').trim();
  assert.ok(read('extension/app.html').includes(`href="https://${host}/guide.html#use"`));
  assert.ok(read('guide.html').includes('id="use"'));
  assert.ok(read('index.html').includes('href="guide.html"'));
  assert.match(read('.github/workflows/pages.yml'), /cp .*guide\.html/);
  assert.match(read('.github/workflows/pages.yml'), /cp extension\/core\.js/);
});

test('manifest is minimal and closed to websites', () => {
  const dir = path.join(__dirname, '..');
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  assert.equal(m.manifest_version, 3);
  assert.deepEqual(m.permissions, ['storage', 'scripting']);
  assert.deepEqual(m.host_permissions, ['https://admin.github.com/*']);
  for (const k of ['externally_connectable', 'web_accessible_resources', 'optional_permissions']) assert.equal(m[k], undefined);
  assert.deepEqual(m.content_scripts, [{ matches: [`${C.SITE_ORIGIN}/*`], js: ['bridge.js'], run_at: 'document_start' }]);
  assert.equal(C.SITE_ORIGIN, `https://${fs.readFileSync(path.join(dir, '..', 'CNAME'), 'utf8').trim()}`);
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.doesNotMatch(src, /XMLHttpRequest|WebSocket|document\.cookie|innerHTML|window\.open/, f);
    if (f === 'page.js') {
      // Requests only ever go to the page's own origin, and nothing is clicked.
      assert.doesNotMatch(src, /\.click\(|\.submit\(|requestSubmit|credentials: 'include'/, f);
    } else assert.doesNotMatch(src, /\bfetch\(/, f);
  }
  assert.equal((fs.readFileSync(path.join(dir, 'background.js'), 'utf8').match(/tabs\.create/g) || []).length, 2);
});
