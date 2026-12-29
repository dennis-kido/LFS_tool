'use strict';
importScripts('core.js');
const C = self.LfsCore;

const POLL_MS = 150;
const CALL_TIMEOUT_MS = 15000;

let run = null; // in-memory copy of the persisted run
let loopActive = false;
let request = null; // 'pause' | 'stop'
let lock = Promise.resolve();

class Halt extends Error {
  constructor(reason, status) { super(reason); this.status = status || 'error'; }
}
class Interrupted extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();

async function save() {
  run.updatedAt = now();
  await chrome.storage.local.set({ run });
}

// A run still marked running when the worker starts was cut off. Never resume on our own.
const ready = (async () => {
  const stored = (await chrome.storage.local.get('run')).run;
  if (!stored) return;
  run = stored;
  if (run.status === 'running') {
    run.status = 'paused';
    run.message = 'The run was interrupted (browser or extension restarted). Resume to continue.';
    run.step = '';
    if (run.inflight) run.issue = { id: run.inflight.id, status: 'unverified', before: run.inflight.before, detail: 'Interrupted after Delete was clicked.', at: now() };
    await save();
  }
})();

chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('app.html');
  const contexts = chrome.runtime.getContexts ? await chrome.runtime.getContexts({ contextTypes: ['TAB'], documentUrls: [url] }) : [];
  if (contexts.length && contexts[0].tabId >= 0) {
    await chrome.tabs.update(contexts[0].tabId, { active: true });
    await chrome.windows.update(contexts[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  // Only this extension's own control page may command the worker.
  if (sender.id !== chrome.runtime.id || !sender.url || sender.url.split(/[?#]/)[0] !== chrome.runtime.getURL('app.html')) return false;
  const job = lock.then(() => ready).then(() => command(msg || {}));
  lock = job.catch(() => {});
  job.then(reply, (e) => reply({ ok: false, error: e.message }));
  return true;
});

async function command(msg) {
  switch (msg.type) {
    case 'start': return start(msg);
    case 'pause':
      if (!loopActive) return { ok: false, error: 'No run is active.' };
      if (!request) request = 'pause';
      run.message = 'Pausing after the current step…';
      await save();
      return { ok: true };
    case 'stop':
      if (!run || !['running', 'paused', 'halted'].includes(run.status)) return { ok: false, error: 'No run to stop.' };
      if (loopActive) {
        request = 'stop';
        run.message = 'Stopping…';
        await save();
      } else {
        await finishStopped();
      }
      return { ok: true };
    case 'resume': {
      if (loopActive || !run || !['paused', 'halted'].includes(run.status)) return { ok: false, error: 'No run to resume.' };
      const cfg = await loadConfig();
      run.config = cfg;
      run.status = 'running';
      run.errors = 0;
      run.issue = null;
      run.message = '';
      await save();
      launch(true);
      return { ok: true };
    }
    case 'clear':
      if (loopActive || (run && ['running', 'paused', 'halted'].includes(run.status))) return { ok: false, error: 'Stop the current run first.' };
      run = null;
      await chrome.storage.local.remove('run');
      return { ok: true };
    case 'showTab': {
      const tab = run && (await getTab());
      if (!tab) return { ok: false, error: 'The stafftools tab is closed.' };
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return { ok: true };
    }
    case 'saveConfig': {
      if (loopActive) return { ok: false, error: 'Pause the run before changing settings.' };
      const m = C.mergeConfig(msg.config);
      if (!m.ok) return m;
      await chrome.storage.local.set({ config: msg.config || {} });
      return { ok: true };
    }
    default: return { ok: false, error: 'Unknown command.' };
  }
}

async function loadConfig() {
  const m = C.mergeConfig((await chrome.storage.local.get('config')).config);
  if (!m.ok) throw new Error(`Invalid settings: ${m.error}`);
  return m.config;
}

async function start(msg) {
  if (loopActive || (run && ['running', 'paused', 'halted'].includes(run.status))) return { ok: false, error: 'Another run is in progress.' };
  const repo = C.validateRepo(msg.org, msg.repo);
  if (!repo.ok) return repo;
  const parsed = C.parseIds(msg.text);
  if (!parsed.ok) return parsed;
  if (msg.mode !== 'dry' && msg.mode !== 'delete') return { ok: false, error: 'Unknown mode.' };
  if (msg.mode === 'delete') {
    const c = msg.confirm || {};
    if (c.repo !== `${repo.org}/${repo.repo}` || c.count !== parsed.ids.length) return { ok: false, error: 'Deletion was not confirmed for this repository and count.' };
  }
  run = {
    org: repo.org, repo: repo.repo, mode: msg.mode, confirmed: msg.mode === 'delete',
    ids: parsed.ids, index: 0, results: [], issue: null, inflight: null,
    status: 'running', step: 'Opening repository page', message: '', errors: 0,
    tabId: null, config: await loadConfig(), startedAt: now(), finishedAt: null,
  };
  await save();
  launch(false);
  return { ok: true };
}

function launch(resuming) {
  loopActive = true;
  request = null;
  drive(resuming)
    .catch(async (e) => {
      if (e instanceof Interrupted) {
        if (request === 'stop') return finishStopped();
        run.status = 'paused';
        run.message = 'Paused.';
        run.step = '';
        return save();
      }
      const id = run.ids[run.index];
      const reason = e instanceof Halt ? e.message : `Unexpected error: ${e && e.message}`;
      run.status = 'halted';
      run.message = reason;
      run.step = '';
      if (id) {
        run.issue = {
          id, status: run.inflight ? 'unverified' : 'error',
          before: (run.inflight && run.inflight.before) || e.before || '',
          after: e.after || '', detail: reason, at: now(),
        };
      }
      return save();
    })
    .finally(() => { loopActive = false; request = null; });
}

async function finishStopped() {
  if (run.inflight || run.issue) {
    const issue = run.issue || { id: run.inflight.id, status: 'unverified', before: run.inflight.before, detail: 'Stopped after Delete was clicked, before verification.', at: now() };
    run.results.push(issue);
  }
  run.inflight = null;
  run.issue = null;
  run.status = 'stopped';
  run.message = 'Stopped by user.';
  run.step = '';
  run.finishedAt = now();
  await save();
}

function checkpoint(allowFinish) {
  if (request === 'stop' || (request === 'pause' && !allowFinish)) throw new Interrupted();
}

async function wait(ms, allowFinish) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    checkpoint(allowFinish);
    await sleep(Math.min(200, end - Date.now()));
  }
  checkpoint(allowFinish);
}

async function step(text) {
  run.step = text;
  await save();
}

// ---------- tab plumbing ----------

async function getTab() {
  if (run.tabId == null) return null;
  try { return await chrome.tabs.get(run.tabId); } catch (e) { return null; }
}

async function requireTab() {
  const tab = await getTab();
  if (!tab) throw new Halt('The stafftools tab was closed.');
  return tab;
}

function assertUrl(tab) {
  const u = C.checkUrl(tab.url, run.org, run.repo);
  if (!u.ok) throw new Halt(u.reason);
  return u;
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })]).finally(() => clearTimeout(t));
}

function ctxFor(extra) {
  return { org: run.org, repo: run.repo, config: run.config, mode: run.mode, confirmed: run.confirmed === true, ...extra };
}

// Run an action in the page. Returns {kind:'lost'} if the document went away mid-call.
async function call(action, extra) {
  const target = { tabId: run.tabId, frameIds: [0] };
  const ctx = ctxFor(extra);
  const invoke = () => withTimeout(chrome.scripting.executeScript({
    target, args: [action, ctx],
    func: (a, c) => (globalThis.LfsPage ? globalThis.LfsPage.run(a, c) : { kind: 'missing' }),
  }), CALL_TIMEOUT_MS);
  try {
    let [res] = await invoke();
    if (res && res.result && res.result.kind === 'missing') {
      await withTimeout(chrome.scripting.executeScript({ target, files: ['core.js', 'page.js'] }), CALL_TIMEOUT_MS);
      [res] = await invoke();
    }
    return (res && res.result) || { kind: 'lost', reason: 'No response from the page.' };
  } catch (e) {
    if (e.message === 'timeout') throw new Halt('The page stopped responding. A browser dialog may be open in the stafftools tab.');
    return { kind: 'lost', reason: `Could not access the page: ${e.message}` };
  }
}

// Runs in the page's main world, only around one Delete click.
function armNativeConfirm(id, pattern, benign, ttl) {
  const root = document.documentElement;
  root.removeAttribute('data-lfsx-native');
  if (window.__lfsxDisarm) window.__lfsxDisarm();
  const orig = { confirm: window.confirm, prompt: window.prompt, alert: window.alert };
  const bad = new RegExp(pattern, 'i');
  let used = false;
  const record = (accepted, reason, message) => {
    if (!accepted || !root.hasAttribute('data-lfsx-native')) root.setAttribute('data-lfsx-native', JSON.stringify({ accepted, reason, message: String(message || '').slice(0, 200) }));
  };
  const disarm = () => {
    Object.assign(window, orig);
    clearTimeout(timer);
    delete window.__lfsxDisarm;
  };
  window.confirm = function (message) {
    const text = String(message == null ? '' : message).replace(/\s+/g, ' ').trim();
    const m = text.replace(new RegExp(benign, 'gi'), ' ').match(bad);
    const ids = (text.match(/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gi) || []).map((x) => x.toLowerCase());
    let reason = '';
    if (used) reason = 'a second confirmation prompt appeared';
    else if (m) reason = `confirmation mentions "${m[0]}"`;
    else if (ids.some((x) => x !== id)) reason = 'confirmation mentions a different object ID';
    used = true;
    record(!reason, reason, text);
    return !reason;
  };
  window.prompt = function (message) { used = true; record(false, 'the prompt asks for typed input', message); return null; };
  window.alert = function (message) { record(false, `the page showed an alert "${String(message).slice(0, 120)}"`, message); };
  const timer = setTimeout(disarm, ttl);
  window.__lfsxDisarm = disarm;
}

async function disarm() {
  try {
    await withTimeout(chrome.scripting.executeScript({
      target: { tabId: run.tabId }, world: 'MAIN',
      func: () => { if (window.__lfsxDisarm) window.__lfsxDisarm(); document.documentElement.removeAttribute('data-lfsx-native'); },
    }), 3000);
  } catch (e) { /* the hook expires by itself */ }
}

// Wait for a freshly loaded document and return its inspection.
async function awaitDocument(prevDoc, id, allowFinish, opts = {}) {
  const t = run.config.timing;
  const started = Date.now();
  let forced = false;
  let lastLost = '';
  let idleSince = Date.now();
  while (Date.now() - started < t.pageTimeoutMs) {
    checkpoint(allowFinish);
    await sleep(POLL_MS);
    const tab = await requireTab();
    if (tab.status !== 'complete' || tab.pendingUrl) { idleSince = Date.now(); continue; }
    if (!tab.url && Date.now() - started < 1500) continue;
    assertUrl(tab);
    const obs = await call('inspect', { id });
    if (obs.kind === 'lost') { lastLost = obs.reason; continue; }
    const fresh = obs.doc !== prevDoc;
    if (obs.pageError && !fresh && id) continue;
    if (obs.pageError) {
      if (obs.kind !== 'fatal' || !C.checkUrl(tab.url, run.org, run.repo).ok) return obs;
      const later = await recheck(id, allowFinish);
      if (later) return later;
      continue;
    }
    const sameDocUpdate = !fresh && !opts.needNewDoc && obs.mutated && obs.oid === id && Date.now() - idleSince > t.settleMs;
    if (fresh || (sameDocUpdate && !forced)) {
      await wait(t.settleMs, allowFinish);
      const again = await requireTab();
      if (again.status !== 'complete') continue;
      assertUrl(again);
      const settled = await call('inspect', { id });
      if (settled.kind === 'lost') continue;
      if (!fresh && !['available', 'archived'].includes(settled.kind)) {
        // An in-page update may still show old content; confirm with a full load.
        forced = true;
        await chrome.tabs.update(run.tabId, { url: C.pageUrl(run.org, run.repo, id) });
        idleSince = Date.now();
        continue;
      }
      let final = settled;
      if (final.kind === 'ambiguous') {
        final = await recheck(id, allowFinish);
        if (!final) continue;
      }
      if (final.kind === 'wrong_oid') return { kind: 'fatal', reason: 'Searching did not open the expected ?oid= URL.' };
      return final;
    }
    // The form did not produce a new document: load the same search URL directly.
    if (id && !forced && Date.now() - idleSince > 2500) {
      forced = true;
      await chrome.tabs.update(run.tabId, { url: C.pageUrl(run.org, run.repo, id) });
      idleSince = Date.now();
    }
  }
  return { kind: 'transient', reason: lastLost || 'Timed out waiting for the page to load.' };
}

// Give late-rendering content a moment before giving up on a page.
async function recheck(id, allowFinish) {
  await wait(Math.min(1500, run.config.timing.settleMs * 4), allowFinish);
  const tab = await requireTab();
  if (tab.status !== 'complete') return null;
  assertUrl(tab);
  const obs = await call('inspect', { id });
  return obs.kind === 'lost' ? null : obs;
}

async function currentDoc() {
  const tab = await requireTab();
  if (!C.checkUrl(tab.url, run.org, run.repo).ok) return null;
  const obs = await call('inspect', {});
  return obs.doc || null;
}

async function loadDirect(id, allowFinish) {
  const prev = await currentDoc();
  await chrome.tabs.update(run.tabId, { url: C.pageUrl(run.org, run.repo, id) });
  return awaitDocument(prev, id, allowFinish, { needNewDoc: true });
}

async function openTab(resuming) {
  let tab = resuming ? await getTab() : null;
  if (tab) return retrying(() => loadDirect(null));
  tab = await chrome.tabs.create({ url: C.pageUrl(run.org, run.repo), active: false });
  run.tabId = tab.id;
  await save();
  try { await chrome.tabs.update(tab.id, { autoDiscardable: false }); } catch (e) { /* optional */ }
  let first = true;
  return retrying(() => {
    if (first) { first = false; return awaitDocument(null, null); }
    return loadDirect(null);
  });
}

async function doSearch(id, allowFinish, needNewDoc) {
  const tab = await requireTab();
  assertUrl(tab);
  const res = await call('search', { id });
  if (res.kind === 'fatal' || res.kind === 'transient') return res;
  if (res.kind === 'lost') return loadDirect(id, allowFinish);
  return awaitDocument(res.doc, id, allowFinish, { needNewDoc });
}

// Retry safe, read-only steps on transient errors.
async function retrying(fn, allowFinish) {
  let attempt = 0;
  for (;;) {
    const obs = await fn(attempt++);
    if (obs.kind === 'fatal') throw new Halt(obs.reason);
    if (obs.kind !== 'transient') { run.errors = 0; return obs; }
    run.errors++;
    const max = run.config.limits.maxConsecutiveErrors;
    if (run.errors >= max) throw new Halt(`Stopped after ${run.errors} consecutive error(s). Last error: ${obs.reason}`);
    run.message = `Error ${run.errors} of ${max}: ${obs.reason} Retrying…`;
    await save();
    await wait(run.config.timing.retryDelayMs, allowFinish);
    run.message = '';
  }
}

function lookup(id, allowFinish, needNewDoc) {
  return retrying((attempt) => (attempt === 0 ? doSearch(id, allowFinish, needNewDoc) : loadDirect(id, allowFinish)), allowFinish);
}

// ---------- the run ----------

async function record(id, status, fields) {
  run.results.push({ id, status, before: '', after: '', detail: '', ...fields, at: now() });
  run.index++;
  run.inflight = null;
}

async function drive(resuming) {
  await step('Opening repository page');
  await openTab(resuming);
  const t = run.config.timing;
  while (run.index < run.ids.length) {
    checkpoint();
    const id = run.ids[run.index];
    await step('Searching');
    const obs = await lookup(id, false, false);

    if (run.inflight && run.inflight.id === id) {
      if (obs.kind === 'archived') {
        await record(id, 'deleted', { before: run.inflight.before, after: obs.state, detail: 'Verified Archived after resuming.' });
        await afterObject();
        continue;
      }
      if (obs.kind !== 'available') throw haltFrom(obs, 'Could not verify the earlier Delete attempt');
      run.inflight = null;
    }

    if (obs.kind === 'not_found') await record(id, 'not_found', { detail: obs.reason });
    else if (obs.kind === 'archived') await record(id, 'already_deleted', { before: obs.state, after: obs.state, detail: 'Already Archived; skipped.' });
    else if (obs.kind === 'available') {
      if (run.mode === 'delete' && run.confirmed === true) await deleteOne(id, obs);
      else await record(id, 'found', { before: obs.state, detail: 'Dry run: would be deleted.' });
    } else throw haltFrom(obs);
    await afterObject();
  }
  run.status = 'completed';
  run.step = '';
  run.message = 'Run complete.';
  run.finishedAt = now();
  await save();

  async function afterObject() {
    run.step = '';
    await save();
    if (run.index < run.ids.length) await wait(t.delayBetweenObjectsMs);
  }
}

function haltFrom(obs, prefix) {
  const e = new Halt(prefix ? `${prefix}: ${obs.reason || obs.kind}` : obs.reason || `Unexpected result: ${obs.kind}`);
  e.before = obs.state || '';
  return e;
}

async function deleteOne(id, obs) {
  const t = run.config.timing;
  await wait(t.delayBetweenActionsMs);
  assertUrl(await requireTab());
  await withTimeout(chrome.scripting.executeScript({
    target: { tabId: run.tabId }, world: 'MAIN', func: armNativeConfirm,
    args: [id, C.FORBIDDEN_CONFIRM_RE.source, C.BENIGN_CONFIRM_RE.source, t.deleteTimeoutMs + 5000],
  }), CALL_TIMEOUT_MS);
  checkpoint();

  // Persist intent before clicking so a crash can never hide an issued Delete.
  run.inflight = { id, before: obs.state };
  await step('Deleting');
  if (request) { run.inflight = null; await disarm(); checkpoint(); }

  let note = '';
  try {
    const res = await call('delete', { id, doc: obs.doc });
    if (res.kind === 'fatal') { run.inflight = null; throw new Halt(res.reason); }
    note = await awaitDeleteOutcome(id, obs.doc);
  } finally {
    await disarm();
  }

  await step('Verifying');
  let last;
  for (let i = 0; i < run.config.limits.verifyAttempts; i++) {
    await wait(i === 0 ? t.delayBetweenActionsMs : t.retryDelayMs, true);
    last = await lookup(id, true, true);
    if (last.kind === 'archived') {
      await record(id, 'deleted', { before: obs.state, after: last.state, detail: note || 'Verified Archived.' });
      return;
    }
    if (last.kind !== 'available') break;
  }
  const e = new Halt(`Deletion could not be verified: ${last.kind === 'available' ? 'the object is still Available' : last.reason}${note ? ` (${note})` : ''}`);
  e.after = last.state || '';
  throw e;
}

async function awaitDeleteOutcome(id, doc) {
  const t = run.config.timing;
  const success = C.lower(run.config.text.successFlash);
  let end = Date.now() + t.deleteTimeoutMs;
  let confirmed = false;
  let newDocAt = 0;
  while (Date.now() < end) {
    checkpoint(true);
    await sleep(POLL_MS);
    const tab = await requireTab();
    if (tab.status !== 'complete' || tab.pendingUrl) continue;
    assertUrl(tab);
    const r = await call('pollDelete', { id });
    if (r.kind === 'lost') continue;
    if (r.kind === 'fatal') throw new Halt(r.reason);
    if (r.pageError) return r.reason;
    if ((r.confirmed || (r.native && r.native.accepted)) && !confirmed) { confirmed = true; end = Date.now() + t.deleteTimeoutMs; }
    const flash = (r.flashes || []).find((f) => C.lower(f).includes(success));
    const suffix = confirmed ? ' Confirmed the page prompt.' : '';
    if (r.kind === 'archived') return `${flash || 'Verified Archived.'}${suffix}`;
    if (r.errors && r.errors.length) return `Page error: ${r.errors[0]}`;
    if (r.doc !== doc) {
      if (!newDocAt) newDocAt = Date.now();
      if (Date.now() - newDocAt >= t.settleMs) return flash || '';
    }
  }
  return 'No immediate result after Delete.';
}
