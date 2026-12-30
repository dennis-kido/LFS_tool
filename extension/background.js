'use strict';
importScripts('core.js');
const C = self.LfsCore;

const POLL_MS = 150;

let run = null; // in-memory copy of the persisted run
let queue = null; // later batches of a long list, stored apart so each step stays cheap to save
let loopActive = false;
let request = null; // 'pause' | 'stop'
let lock = Promise.resolve();
let inventoryTabId = null;
let inventoryBusy = false;

class Halt extends Error {
  constructor(reason, status) { super(reason); this.status = status || 'error'; }
}
class Interrupted extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const act = () => C.actionFor(run.mode) || C.actionFor('delete');

async function save() {
  run.updatedAt = now();
  await chrome.storage.local.set({ run });
}

// A run still marked running when the worker starts was cut off. Never resume on our own.
const ready = (async () => {
  const { run: stored, queue: savedQueue } = await chrome.storage.local.get(['run', 'queue']);
  queue = savedQueue || null;
  if (!stored) return;
  // Results left by the removed Purge all feature (1.7 to 1.9).
  if (stored.mode === 'purge') { await chrome.storage.local.remove('run'); return; }
  run = stored;
  if (run.status === 'running') {
    run.status = 'paused';
    run.message = 'The run was interrupted (browser or extension restarted). Resume to continue.';
    run.step = '';
    if (run.inflight) run.issue = { id: run.inflight.id, status: 'unverified', before: run.inflight.before, detail: `Interrupted after ${act().label} was submitted.`, at: now() };
    await save();
  }
})();

async function showApp() {
  const url = chrome.runtime.getURL('app.html');
  const contexts = chrome.runtime.getContexts ? await chrome.runtime.getContexts({ contextTypes: ['TAB'], documentUrls: [url] }) : [];
  if (contexts.length && contexts[0].tabId >= 0) {
    await chrome.tabs.update(contexts[0].tabId, { active: true });
    await chrome.windows.update(contexts[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}
chrome.action.onClicked.addListener(showApp);

const isActive = () => loopActive || inventoryBusy || !!(run && ['running', 'paused', 'halted'].includes(run.status));

// Prefill only. A handoff never starts, resumes or changes a run.
async function handoff(text) {
  if (isActive()) return { ok: false, error: 'A run is already in progress in the LFS Object Deleter. Finish or stop it first.' };
  if (typeof text !== 'string') return { ok: false, error: 'No object IDs provided.' };
  const parsed = C.parseIds(text);
  if (!parsed.ok) return parsed;
  await chrome.storage.session.set({ prefill: { text: parsed.ids.join('\n'), count: parsed.ids.length } });
  await showApp();
  return { ok: true };
}

function enqueue(fn, reply) {
  const job = lock.then(() => ready).then(fn);
  lock = job.catch(() => {});
  job.then(reply, (e) => reply({ ok: false, error: e.message }));
  return true;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg && (msg.type === 'handoff' || msg.type === 'inventory')) {
    if (sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0 || sender.origin !== C.SITE_ORIGIN) return false;
    if (msg.type === 'handoff') return enqueue(() => handoff(msg.text), reply);
    return enqueue(() => inventory(msg, sender.tab.id), reply);
  }
  // Only this extension's own control page may command the worker.
  if (sender.id !== chrome.runtime.id || !sender.url || sender.url.split(/[?#]/)[0] !== chrome.runtime.getURL('app.html')) return false;
  return enqueue(() => command(msg || {}), reply);
});

async function command(msg) {
  switch (msg.type) {
    case 'start': return start(msg);
    case 'restoreRun': {
      // Undo a finished delete run, using only what that run recorded.
      const ids = C.restorableIds(run);
      if (!ids.length || msg.startedAt !== run.startedAt) return { ok: false, error: 'There are no deleted objects from this run to restore.' };
      return start({ org: run.org, repo: run.repo, text: ids.join('\n'), mode: 'restore', confirm: msg.confirm }, { undo: true });
    }
    case 'nextBatch': {
      const ids = C.remainingIds(run, queue);
      if (!ids.length || msg.key !== queue.key) return { ok: false, error: 'There are no remaining objects to process.' };
      return start({ org: queue.org, repo: queue.repo, text: ids.join('\n'), mode: queue.mode, confirm: msg.confirm }, { next: true });
    }
    case 'discardQueue':
      if (isActive()) return { ok: false, error: 'Stop the current run first.' };
      queue = null;
      await chrome.storage.local.remove('queue');
      return { ok: true };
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
      launch();
      return { ok: true };
    }
    case 'clear':
      if (loopActive || (run && ['running', 'paused', 'halted'].includes(run.status))) return { ok: false, error: 'Stop the current run first.' };
      if (C.remainingIds(run, queue).length) return { ok: false, error: 'Finish or discard the remaining objects first.' };
      run = null;
      queue = null;
      await chrome.storage.local.remove(['run', 'queue']);
      return { ok: true };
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

async function start(msg, opts = {}) {
  if (isActive()) return { ok: false, error: inventoryBusy ? 'A repository list is being read. Wait for it to finish.' : 'Another run is in progress.' };
  const pending = C.remainingIds(run, queue);
  if (pending.length && !opts.next && !opts.undo) return { ok: false, error: 'Finish or discard the remaining objects first.' };
  const repo = C.validateRepo(msg.org, msg.repo);
  if (!repo.ok) return repo;
  const parsed = C.parseIds(msg.text);
  if (!parsed.ok) return parsed;
  const action = C.actionFor(msg.mode);
  if (msg.mode !== 'dry' && !action) return { ok: false, error: 'Unknown mode.' };
  const ids = parsed.ids.slice(0, C.MAX_IDS);
  const later = parsed.ids.slice(C.MAX_IDS);
  const continues = C.autoContinues(msg.mode);
  if (action || opts.next) {
    const c = msg.confirm || {};
    const expected = continues ? parsed.ids.length : ids.length;
    if (c.repo !== `${repo.org}/${repo.repo}` || c.count !== expected || c.mode !== msg.mode) return { ok: false, error: `${action ? action.noun : 'The next batch'} was not confirmed for this repository and count.` };
  }
  const config = await loadConfig();
  const startedAt = now();
  let batch = null;
  const leftover = opts.undo && queue && pending.length
    ? { key: queue.key, org: queue.org, repo: queue.repo, mode: queue.mode, number: queue.number, total: queue.total, later: pending }
    : null;
  if (opts.undo && !later.length) {
    // Keep any unfinished batches while an undo run replaces the results.
    queue = leftover;
  } else if (opts.next || later.length) {
    const number = opts.next && !continues ? queue.number + 1 : 1;
    const total = number + Math.ceil(later.length / C.MAX_IDS);
    const held = leftover || (opts.next && queue && queue.held) || null;
    queue = { key: `${startedAt}-${number}`, org: repo.org, repo: repo.repo, mode: msg.mode, number, total, later, ...(held ? { held } : {}) };
    batch = { key: queue.key, number, total, later: later.length };
  } else queue = leftover;
  run = {
    org: repo.org, repo: repo.repo, mode: msg.mode, confirmed: !!action,
    ids, batch, index: 0, results: [], priorIds: [], priorResults: [], issue: null, inflight: null,
    status: 'running', step: 'Opening repository page', message: '', errors: 0,
    tabId: null, config, startedAt, finishedAt: null, updatedAt: startedAt,
  };
  await chrome.storage.local.set({ run, queue });
  launch();
  return { ok: true };
}

function launch() {
  loopActive = true;
  request = null;
  drive()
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
    const issue = run.issue || { id: run.inflight.id, status: 'unverified', before: run.inflight.before, detail: `Stopped after ${act().label} was submitted, before verification.`, at: now() };
    run.results.push(issue);
  }
  run.inflight = null;
  run.issue = null;
  run.status = 'stopped';
  run.message = 'Stopped by user.';
  run.step = '';
  run.finishedAt = now();
  await closeTab();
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

// ---------- background tab and requests ----------

async function getTab() {
  if (run.tabId == null) return null;
  try { return await chrome.tabs.get(run.tabId); } catch (e) { return null; }
}

async function requireTab() {
  const tab = await getTab();
  if (!tab) throw new Halt('The background stafftools tab was closed.');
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

// Run an action in the background tab. Returns {kind:'lost'} if the document went away mid-call.
async function call(action, extra) {
  const target = { tabId: run.tabId, frameIds: [0] };
  const ctx = ctxFor(extra);
  // One action can involve up to three requests.
  const limit = run.config.timing.pageTimeoutMs * 4 + 15000;
  const invoke = () => withTimeout(chrome.scripting.executeScript({
    target, args: [action, ctx],
    func: (a, c) => (globalThis.LfsPage ? globalThis.LfsPage.run(a, c) : { kind: 'missing' }),
  }), limit);
  try {
    let [res] = await invoke();
    if (res && res.result && res.result.kind === 'missing') {
      await withTimeout(chrome.scripting.executeScript({ target, files: ['core.js', 'page.js'] }), 15000);
      [res] = await invoke();
    }
    return (res && res.result) || { kind: 'lost', reason: 'No response from the background tab.' };
  } catch (e) {
    if (e.message === 'timeout') throw new Halt('The background stafftools tab stopped responding.');
    return { kind: 'lost', reason: `Could not access the background tab: ${e.message}` };
  }
}

// Wait for the single background tab to finish its only navigation.
async function awaitHost() {
  const started = Date.now();
  while (Date.now() - started < run.config.timing.pageTimeoutMs) {
    checkpoint();
    await sleep(POLL_MS);
    const tab = await requireTab();
    if (tab.status !== 'complete' || tab.pendingUrl) continue;
    if (!tab.url && Date.now() - started < 1500) continue;
    assertUrl(tab);
    return;
  }
  throw new Halt('Timed out opening the background stafftools tab.');
}

async function openTab() {
  const tab = await getTab();
  if (tab && C.checkUrl(tab.url, run.org, run.repo).ok) {
    await awaitHost();
  } else if (tab) {
    await chrome.tabs.update(tab.id, { url: C.pageUrl(run.org, run.repo) });
    await awaitHost();
  } else {
    const created = await chrome.tabs.create({ url: C.pageUrl(run.org, run.repo), active: false });
    run.tabId = created.id;
    await save();
    try { await chrome.tabs.update(created.id, { autoDiscardable: false }); } catch (e) { /* optional */ }
    await awaitHost();
  }
  return retrying(() => call('open', {}));
}

async function closeTab() {
  const tab = await getTab();
  run.tabId = null;
  // Leave the tab alone if the user has since taken it somewhere else.
  if (tab && C.checkUrl(tab.url, run.org, run.repo).ok) {
    try { await chrome.tabs.remove(tab.id); } catch (e) { /* already gone */ }
  }
}

// Retry safe, read-only steps on transient errors.
async function retrying(fn, allowFinish) {
  for (;;) {
    assertUrl(await requireTab());
    const obs = await fn();
    if (obs.kind === 'fatal') throw new Halt(obs.reason);
    if (obs.kind !== 'transient' && obs.kind !== 'lost') { run.errors = 0; return obs; }
    run.errors++;
    const max = run.config.limits.maxConsecutiveErrors;
    if (run.errors >= max) throw new Halt(`Stopped after ${run.errors} consecutive error(s). Last error: ${obs.reason}`);
    run.message = `Error ${run.errors} of ${max}: ${obs.reason} Retrying…`;
    await save();
    await wait(run.config.timing.retryDelayMs, allowFinish);
    run.message = '';
  }
}

const lookup = (id, allowFinish) => retrying(() => call('search', { id }), allowFinish);

// ---------- the run ----------

async function record(id, status, fields) {
  run.results.push({ id, status, before: '', after: '', detail: '', ...fields, at: now() });
  run.index++;
  run.inflight = null;
}

async function advanceBatch() {
  const nextIds = queue.later.slice(0, C.MAX_IDS);
  const later = queue.later.slice(C.MAX_IDS);
  queue.number += 1;
  queue.later = later;
  run.priorIds = (run.priorIds || []).concat(run.ids);
  run.priorResults = (run.priorResults || []).concat(run.results);
  run.ids = nextIds;
  run.index = 0;
  run.results = [];
  run.issue = null;
  run.inflight = null;
  run.batch = { key: queue.key, number: queue.number, total: queue.total, later: later.length };
  run.step = `Starting batch ${queue.number} of ${queue.total}`;
  run.message = '';
  await chrome.storage.local.set({ run, queue });
}

async function drive() {
  await step('Opening repository page');
  await openTab();
  const t = run.config.timing;
  for (;;) {
    while (run.index < run.ids.length) {
      checkpoint();
      const id = run.ids[run.index];
      await step('Searching');
      const obs = await lookup(id, false);

      const A = act();
      if (run.inflight && run.inflight.id === id) {
        if (obs.kind === A.to) {
          await record(id, A.done, { before: run.inflight.before, after: obs.state, detail: `Verified ${A.toState} after resuming.` });
          await afterObject();
          continue;
        }
        if (obs.kind !== A.from) throw haltFrom(obs, `Could not verify the earlier ${A.label} attempt`);
        run.inflight = null;
      }

      if (obs.kind === 'gone') await record(id, 'already_deleted', { detail: obs.reason });
      else if (obs.kind === 'not_found') await record(id, 'not_found', { detail: obs.reason });
      else if (obs.kind === A.to) await record(id, A.skipped, { before: obs.state, after: obs.state, detail: `Already ${A.toState}; skipped.` });
      else if (obs.kind === A.from) {
        if (C.actionFor(run.mode) && run.confirmed === true) await applyOne(id, obs);
        else await record(id, 'found', { before: obs.state, detail: 'Dry run: would be deleted.' });
      } else throw haltFrom(obs);
      await afterObject();
    }
    if (C.autoContinues(run.mode) && queue && queue.later && queue.later.length) {
      checkpoint();
      await advanceBatch();
      await wait(t.delayBetweenObjectsMs);
      continue;
    }
    break;
  }
  run.status = 'completed';
  run.step = '';
  run.message = 'Run complete.';
  run.finishedAt = now();
  if (C.autoContinues(run.mode)) queue = queue && queue.held ? queue.held : null;
  await closeTab();
  if (queue) await chrome.storage.local.set({ run, queue });
  else {
    await chrome.storage.local.remove('queue');
    await save();
  }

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

async function applyOne(id, obs) {
  const t = run.config.timing;
  const A = act();
  await wait(t.delayBetweenActionsMs);
  assertUrl(await requireTab());

  // Persist intent before submitting so a crash can never hide an issued request.
  run.inflight = { id, before: obs.state };
  await step(A.doing);
  if (request) { run.inflight = null; checkpoint(); }

  const res = await call('submit', { id, doc: obs.doc });
  if (res.kind === 'fatal') {
    if (res.sent === false) run.inflight = null;
    throw new Halt(res.reason);
  }
  const success = C.lower(run.config.text.successFlash);
  const flash = run.mode === 'delete' ? (res.flashes || []).find((f) => C.lower(f).includes(success)) : '';
  const problem = res.reason || (res.errors && res.errors.length ? `Page error: ${res.errors[0]}` : '');
  const note = `${flash || `Verified ${A.toState}.`}${res.confirmed ? ' Confirmed the page prompt.' : ''}`;

  await step('Verifying');
  let last;
  for (let i = 0; i < run.config.limits.verifyAttempts; i++) {
    await wait(i === 0 ? t.delayBetweenActionsMs : t.retryDelayMs, true);
    last = await lookup(id, true);
    if (last.kind === A.to) {
      await record(id, A.done, { before: obs.state, after: last.state, detail: note });
      return;
    }
    if (last.kind !== A.from) break;
  }
  const e = new Halt(`${A.noun} could not be verified: ${last.kind === A.from ? `the object is still ${A.fromState}` : last.reason}${problem ? ` (${problem})` : ''}`);
  e.after = last.state || '';
  throw e;
}

async function inventoryProgress(tabId, payload) {
  if (tabId == null) return;
  try { await chrome.tabs.sendMessage(tabId, { type: 'inventoryProgress', ...payload }); } catch (e) { /* the page may have closed */ }
}

async function closeInventoryTab(org, repo) {
  const id = inventoryTabId;
  inventoryTabId = null;
  if (id == null) return;
  try {
    const tab = await chrome.tabs.get(id);
    if (tab && C.checkUrl(tab.url, org, repo).ok) await chrome.tabs.remove(id);
  } catch (e) { /* already gone */ }
}

async function inventoryCall(org, repo, url, requireSize, config) {
  if (inventoryTabId == null) throw new Error('The background stafftools tab was closed.');
  const target = { tabId: inventoryTabId, frameIds: [0] };
  const ctx = { org, repo, config, url, requireSize };
  const limit = config.timing.pageTimeoutMs * 4 + 15000;
  const invoke = () => withTimeout(chrome.scripting.executeScript({
    target, args: ['list', ctx],
    func: (a, c) => (globalThis.LfsPage ? globalThis.LfsPage.run(a, c) : { kind: 'missing' }),
  }), limit);
  try {
    let [res] = await invoke();
    if (res && res.result && res.result.kind === 'missing') {
      await withTimeout(chrome.scripting.executeScript({ target, files: ['core.js', 'page.js'] }), 15000);
      [res] = await invoke();
    }
    return (res && res.result) || { kind: 'lost', reason: 'No response from the background tab.' };
  } catch (e) {
    if (e.message === 'timeout') return { kind: 'fatal', reason: 'The background stafftools tab stopped responding.' };
    return { kind: 'lost', reason: `Could not access the background tab: ${e.message}` };
  }
}

async function openInventoryTab(org, repo, config) {
  const created = await chrome.tabs.create({ url: C.pageUrl(org, repo), active: false });
  inventoryTabId = created.id;
  try { await chrome.tabs.update(created.id, { autoDiscardable: false }); } catch (e) { /* optional */ }
  const started = Date.now();
  while (Date.now() - started < config.timing.pageTimeoutMs) {
    await sleep(POLL_MS);
    let tab;
    try { tab = await chrome.tabs.get(inventoryTabId); } catch (e) { throw new Error('The background stafftools tab was closed.'); }
    if (tab.status !== 'complete' || tab.pendingUrl) continue;
    if (!tab.url && Date.now() - started < 1500) continue;
    const where = C.checkUrl(tab.url, org, repo);
    if (!where.ok) throw new Error(where.reason);
    return;
  }
  throw new Error('Timed out opening the background stafftools tab.');
}

async function inventory(msg, siteTabId) {
  if (inventoryBusy) return { ok: false, error: 'A repository list is already being read.' };
  if (loopActive || (run && ['running', 'paused', 'halted'].includes(run.status))) {
    return { ok: false, error: 'A run is already in progress in the LFS Object Deleter. Finish or stop it first.' };
  }
  const parsed = C.parseRepoLink(msg.link);
  if (!parsed.ok) return parsed;
  const kind = msg.kind === 'size' ? 'size' : msg.kind === 'ids' ? 'ids' : '';
  if (!kind) return { ok: false, error: 'Unknown inventory request.' };
  const config = await loadConfig();
  inventoryBusy = true;
  const objects = [];
  const seenUrls = new Set();
  let page = 0;
  let url = C.pageUrl(parsed.org, parsed.repo);
  try {
    await inventoryProgress(siteTabId, { page: 0, objects: 0, message: 'Opening the stafftools list…' });
    await openInventoryTab(parsed.org, parsed.repo, config);
    while (url) {
      page += 1;
      if (page > C.MAX_INVENTORY_PAGES) return { ok: false, error: `Stopped after ${C.MAX_INVENTORY_PAGES} pages.`, page };
      if (seenUrls.has(url)) return { ok: false, error: `Stopped while reading page ${page}: the Next link repeated a page that was already read.`, page };
      seenUrls.add(url);
      await inventoryProgress(siteTabId, { page, objects: objects.length, message: `Reading page ${page}…` });
      let listed = null;
      let errors = 0;
      for (;;) {
        listed = await inventoryCall(parsed.org, parsed.repo, url, kind === 'size', config);
        if (listed.kind === 'listed') break;
        if (listed.kind === 'fatal') return { ok: false, error: `Stopped while reading page ${page}: ${listed.reason}`, page };
        errors += 1;
        if (errors >= config.limits.maxConsecutiveErrors) {
          return { ok: false, error: `Stopped while reading page ${page}: ${listed.reason || 'the page could not be read'}`, page };
        }
        await inventoryProgress(siteTabId, { page, objects: objects.length, message: `Reading page ${page} failed (${listed.reason || listed.kind}). Retrying…` });
        await sleep(config.timing.retryDelayMs);
      }
      for (const item of listed.objects) objects.push(item);
      if (objects.length > C.MAX_INVENTORY_OBJECTS) return { ok: false, error: `Stopped while reading page ${page}: more than ${C.MAX_INVENTORY_OBJECTS} objects were listed.`, page };
      url = listed.nextUrl;
    }
    const summary = C.summarizeInventory(objects);
    if (kind === 'size' && summary.count && objects.some((item) => item.sizeBytes == null)) {
      return { ok: false, error: 'Stopped after reading the list: at least one object had no size.', page };
    }
    await inventoryProgress(siteTabId, { page, objects: summary.count, message: 'Finished reading the list.', done: true });
    return {
      ok: true, kind, org: parsed.org, repo: parsed.repo, pages: page,
      ids: summary.ids, count: summary.count, bytes: summary.bytes, exact: summary.exact,
      archived: summary.archived, text: summary.text, sizeLabel: C.formatBytes(summary.bytes),
    };
  } catch (e) {
    return { ok: false, error: page ? `Stopped while reading page ${page}: ${e.message}` : e.message, page: page || 1 };
  } finally {
    await closeInventoryTab(parsed.org, parsed.repo);
    inventoryBusy = false;
  }
}

// Tabs of the website that were open before install or update have no working bridge.
chrome.runtime.onInstalled.addListener(async () => {
  try {
    const tabs = await chrome.tabs.query({ url: `${C.SITE_ORIGIN}/*` });
    await Promise.all(tabs.filter((t) => !t.discarded).map((t) => chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['bridge.js'] }).catch(() => {})));
  } catch (e) { /* reloading the page still works */ }
});
