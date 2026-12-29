'use strict';
const C = window.LfsCore;
const $ = (id) => document.getElementById(id);
let current = null;
let queue = null;
let busy = false;
let pace = null;
let loaded = false;
let purgeAsk = null; // purge request from the website, awaiting confirmation here
let prefill = null; // IDs handed over by the website, waiting to fill the form

const send = async (msg) => {
  try { return (await chrome.runtime.sendMessage(msg)) || { ok: false, error: 'No response from the extension.' }; }
  catch (e) { return { ok: false, error: e.message }; }
};
function showError(text) {
  $('error').textContent = text || '';
  $('error').hidden = !text;
}
async function act(msg) {
  showError('');
  const r = await send(msg);
  if (!r.ok) showError(r.error);
  return r;
}
const fmt = (n) => n.toLocaleString('en-US');
const plural = (n, w) => `${fmt(n)} ${w}${n === 1 ? '' : 's'}`;
const VERBS = { dry: 'check', delete: 'delete', restore: 'restore' };
const MODES = { dry: 'Dry run', delete: 'Delete mode', restore: 'Restore mode', purge: 'Purge all mode' };

function batchPlan(n, m) {
  if (n <= C.MAX_IDS) return '';
  const rest = n - C.MAX_IDS;
  const runs = Math.ceil(n / C.MAX_IDS);
  return `This list will run in ${runs} batches. We will ${VERBS[m]} the first ${fmt(C.MAX_IDS)} now, then you can start ${runs === 2 ? `the remaining ${fmt(rest)} in a second run` : `the remaining ${fmt(rest)} in ${runs - 1} more runs`}.`;
}
const mode = () => document.querySelector('input[name="mode"]:checked').value;

function validate() {
  const text = $('ids').value;
  const parsed = C.parseIds(text);
  const repo = C.parseRepoLink($('repolink').value);
  const info = $('idinfo');
  info.classList.toggle('bad', !!text.trim() && !parsed.ok);
  info.textContent = !text.trim() ? '' : parsed.ok
    ? `${plural(parsed.ids.length, 'object ID')}${parsed.duplicates ? ` (${plural(parsed.duplicates, 'duplicate')} ignored)` : ''}`
    : parsed.error;
  const repoinfo = $('repoinfo');
  if (repo.ok) {
    repoinfo.className = '';
    repoinfo.replaceChildren('Repository: ', el('strong', `${repo.org}/${repo.repo}`));
  } else {
    const typed = !!$('repolink').value.trim();
    repoinfo.className = typed ? 'bad' : 'muted';
    repoinfo.textContent = typed ? repo.error : 'Paste a GitHub or stafftools link, or type org/repo.';
  }
  const plan = parsed.ok ? batchPlan(parsed.ids.length, mode()) : '';
  $('batchinfo').textContent = plan;
  $('batchinfo').hidden = !plan;
  const action = C.actionFor(mode());
  $('start').textContent = action ? `Review and ${action.verb}…` : 'Start dry run';
  $('start').className = mode() === 'delete' ? 'danger solid' : 'primary';
  $('start').disabled = busy || !parsed.ok || !repo.ok;
  return { parsed, repo, text };
}

['repolink', 'ids'].forEach((id) => $(id).addEventListener('input', validate));
document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener('change', validate));

$('upload').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  showError('');
  $('ids').value = '';
  validate();
  if (!/\.txt$/i.test(f.name)) return showError('Only .txt files are accepted.');
  if (f.size > C.MAX_INPUT_BYTES) return showError('That file is larger than 4 MB.');
  const text = await f.text();
  const parsed = C.parseIds(text);
  if (!parsed.ok) return showError(`${f.name} was rejected. ${parsed.error}`);
  $('ids').value = text;
  validate();
});

const boxes = [...$('confirm').querySelectorAll('input[type="checkbox"]')];
// The extra acknowledgements apply to delete confirmations only.
const allChecked = () => boxes.every((b) => b.checked || ($('c-delete-checks').hidden && $('c-delete-checks').contains(b)));

function openDialog(isDelete = false) {
  const d = $('confirm');
  $('c-delete-checks').hidden = !isDelete;
  d.classList.toggle('wide', isDelete);
  boxes.forEach((b) => { b.checked = false; });
  $('c-ok').disabled = true;
  d.returnValue = '';
  d.showModal();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue === 'ok' && allChecked()), { once: true }));
}

function askConfirm(repo, total, m, replacing) {
  const count = Math.min(total, C.MAX_IDS);
  const label = m === 'dry' ? 'Check' : C.actionFor(m).label;
  $('c-body').hidden = false;
  $('c-ack').textContent = 'I checked the repository and the number of objects.';
  $('c-title').textContent = m === 'dry' ? 'Confirm next batch' : `Confirm ${C.actionFor(m).noun.toLowerCase()}`;
  $('c-verb').textContent = VERBS[m];
  $('c-prep').textContent = m === 'delete' ? 'from' : 'in';
  $('c-note').hidden = !replacing;
  $('c-batch').hidden = total <= C.MAX_IDS;
  $('c-batch').textContent = `${plural(total - count, 'more object')} will be kept for a later run.`;
  $('c-count').textContent = plural(count, 'LFS object');
  $('c-repo').textContent = repo;
  $('c-ok').textContent = `${label} ${plural(count, 'object')}`;
  $('c-ok').className = m === 'delete' ? 'danger solid' : 'primary';
  return openDialog(m === 'delete');
}
boxes.forEach((b) => b.addEventListener('change', () => { $('c-ok').disabled = !allChecked(); }));

$('setup').addEventListener('submit', async (e) => {
  e.preventDefault();
  const { parsed, repo, text } = validate();
  if (!parsed.ok || !repo.ok || busy) return;
  const msg = { type: 'start', org: repo.org, repo: repo.repo, text, mode: mode() };
  if (C.actionFor(msg.mode)) {
    const name = `${repo.org}/${repo.repo}`;
    if (!(await askConfirm(name, parsed.ids.length, msg.mode))) return;
    msg.confirm = { repo: name, count: Math.min(parsed.ids.length, C.MAX_IDS), mode: msg.mode };
  }
  busy = true;
  $('handoff').hidden = true;
  validate();
  await act(msg);
  busy = false;
  validate();
});

$('restore').addEventListener('click', async () => {
  if (!current || busy) return;
  const { org, repo, startedAt } = current;
  const count = C.restorableIds(current).length;
  const name = `${org}/${repo}`;
  if (!count || !(await askConfirm(name, count, 'restore', true))) return;
  busy = true;
  await act({ type: 'restoreRun', startedAt, confirm: { repo: name, count, mode: 'restore' } });
  busy = false;
});

$('next').addEventListener('click', async () => {
  if (!queue || busy) return;
  const { key, org, repo, mode: m } = queue;
  const total = C.remainingIds(current, queue).length;
  const name = `${org}/${repo}`;
  if (!total || !(await askConfirm(name, total, m, true))) return;
  busy = true;
  await act({ type: 'nextBatch', key, confirm: { repo: name, count: Math.min(total, C.MAX_IDS), mode: m } });
  busy = false;
});

$('discard').addEventListener('click', async () => {
  const n = plural(C.remainingIds(current, queue).length, 'remaining object ID');
  $('c-title').textContent = `Discard ${n}?`;
  $('c-body').hidden = $('c-batch').hidden = $('c-note').hidden = true;
  $('c-ack').textContent = 'I no longer need these IDs.';
  $('c-ok').textContent = 'Discard';
  $('c-ok').className = 'danger solid';
  if (await openDialog()) await act({ type: 'discardQueue' });
});

$('download-rest').addEventListener('click', () => {
  if (queue) saveFile(`lfs-remaining-${queue.org}-${queue.repo}.txt`, C.remainingIds(current, queue).join('\n') + '\n', 'text/plain');
});

for (const [id, type] of [['pause', 'pause'], ['resume', 'resume'], ['stop', 'stop'], ['clear', 'clear']]) {
  $(id).addEventListener('click', () => act({ type }));
}

$('download').addEventListener('click', () => {
  if (!current) return;
  const part = current.batch ? `-batch${current.batch.number}` : '';
  saveFile(`lfs-${current.mode}${part}-${current.org}-${current.repo}-${current.startedAt.replace(/[:.]/g, '-')}.csv`, C.toCsv(current), 'text/csv');
});

function saveFile(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}

function eta(run, s) {
  if (run.status !== 'running') { pace = null; return ''; }
  if (!pace || pace.key !== run.startedAt) pace = { key: run.startedAt, t: Date.now(), n: s.done };
  const k = s.done - pace.n;
  if (k < 2) return '';
  const secs = Math.round(((Date.now() - pace.t) / k) * (s.total - s.done) / 1000);
  return secs < 60 ? `about ${secs}s left` : `about ${Math.ceil(secs / 60)} min left`;
}

function applyPrefill() {
  if (!loaded || !prefill) return;
  const n = plural(prefill.count, 'object ID');
  $('handoff').hidden = false;
  if (current) {
    $('handoff').textContent = `${n} from the website ${prefill.count === 1 ? 'is' : 'are'} ready. ${C.remainingIds(current, queue).length && ['completed', 'stopped'].includes(current.status) ? 'Finish or discard the remaining batch first, then click New run.' : ['completed', 'stopped'].includes(current.status) ? 'Download these results if you need them, then click New run.' : 'They will be filled in when you start a new run.'}`;
    return;
  }
  if (purgeAsk) {
    $('handoff').textContent = `${n} from the website ${prefill.count === 1 ? 'is' : 'are'} ready. Confirm or cancel this purge request first.`;
    return;
  }
  if ($('confirm').open) $('confirm').close('cancel');
  showError('');
  $('repolink').value = '';
  $('ids').value = prefill.text;
  document.querySelector('input[name="mode"][value="dry"]').checked = true;
  $('handoff').textContent = `Filled in ${n} from the website. Paste the repository link to continue.`;
  prefill = null;
  chrome.storage.session.remove('prefill');
  validate();
  $('repolink').focus();
}

// ---------- purge request handed over by the website ----------

const purgeName = () => (purgeAsk ? `${purgeAsk.org}/${purgeAsk.repo}` : '');
const syncPurge = () => { $('p-go').disabled = busy || !purgeAsk || $('p-typed').value !== purgeName(); };
$('p-typed').addEventListener('input', syncPurge);
$('p-go').addEventListener('click', async (e) => {
  if (!e.isTrusted || busy || !purgeAsk || $('p-typed').value !== purgeName()) return;
  const { key, org, repo } = purgeAsk;
  const confirm = { repo: purgeName(), mode: 'purge', typed: $('p-typed').value };
  busy = true;
  syncPurge();
  await act({ type: 'purge', key, org, repo, confirm });
  busy = false;
  syncPurge();
});
$('p-cancel').addEventListener('click', () => { if (purgeAsk) act({ type: 'cancelPurge', key: purgeAsk.key }); });

function setPurgeAsk(next) {
  const ask = next && C.purgeAskLive(next) ? next : null;
  if ((ask && ask.key) === (purgeAsk && purgeAsk.key)) return;
  purgeAsk = ask;
  $('p-typed').value = '';
  $('p-repo').textContent = $('p-name').textContent = purgeName();
  $('handoff').hidden = true;
  if (ask && $('confirm').open) $('confirm').close('cancel');
  syncPurge();
  if (loaded) render(current);
}

function renderPurge(run) {
  const p = run.purge || {};
  const running = run.status === 'running';
  document.title = 'Purge all · LFS Object Deleter';
  $('run-title').textContent = `${run.org}/${run.repo}`;
  $('run-meta').textContent = `${MODES.purge} · started ${new Date(run.startedAt).toLocaleString()}`;
  $('run-status').textContent = running ? 'running' : C.PURGE_OUTCOMES[p.outcome] || C.PURGE_OUTCOMES.unknown;
  const bad = p.outcome === 'not_sent' || p.outcome === 'error';
  $('run-status').className = `pill plain ${running ? 'running' : bad ? 'halted' : p.outcome === 'reported' ? 'running' : 'paused'}`;
  $('current').textContent = running ? run.step || '' : '';
  $('message').textContent = run.message || '';
  $('message').hidden = !run.message;
  $('message').className = `banner ${bad ? 'error' : p.outcome === 'reported' ? '' : 'warn'}`;
  const rows = [];
  if (p.target && p.sent) rows.push(['Request sent to', p.target]);
  if (p.status) rows.push(['HTTP status', String(p.status)]);
  if (p.page) rows.push([p.redirected ? 'Redirected to' : 'Reply from', p.page]);
  if (p.title) rows.push(['Page title', p.title]);
  if (p.status) rows.push(['Message', (p.messages || []).join(' · ') || 'No message found in the reply.']);
  if (p.excerpt) rows.push(['Start of reply', p.excerpt]);
  $('purge-result').replaceChildren(...rows.flatMap(([k, v]) => [el('dt', k), el('dd', v)]));
  for (const id of ['pause', 'resume', 'stop', 'restore', 'queue']) $(id).hidden = true;
  $('clear').hidden = running;
}

function render(run) {
  current = run || null;
  loaded = true;
  $('setup').hidden = !!run || !!purgeAsk;
  $('purge-ask').hidden = !!run || !purgeAsk;
  $('progress').hidden = !run;
  if (run && purgeAsk && Date.parse(run.startedAt) < purgeAsk.at) {
    $('handoff').hidden = false;
    $('handoff').textContent = `A purge request for ${purgeName()} is waiting. ${C.remainingIds(run, queue).length ? 'Finish or discard the remaining batch first, then click New run.' : 'Download these results if you need them, then click New run to review it.'}`;
  }
  if (!run) {
    document.title = 'LFS Object Deleter';
    document.querySelector('input[name="mode"][value="dry"]').checked = true;
    validate();
    applyPrefill();
    return;
  }
  const purging = run.mode === 'purge';
  for (const id of ['bar', 'stats', 'results-title', 'results-wrap']) $(id).hidden = purging;
  $('count').parentElement.hidden = purging;
  $('purge-result').hidden = !purging;
  if (purging) { renderPurge(run); if (!purgeAsk) applyPrefill(); return; }
  const s = C.summarize(run);
  const st = run.status;
  document.title = `${s.done}/${s.total} · LFS Object Deleter`;
  $('run-title').textContent = `${run.org}/${run.repo}`;
  const action = C.actionFor(run.mode);
  const part = run.batch ? ` · Batch ${run.batch.number} of ${run.batch.total}${run.batch.later && run.status !== 'completed' && run.status !== 'stopped' ? ` (${fmt(run.batch.later)} saved for later)` : ''}` : '';
  $('run-meta').textContent = `${MODES[run.mode]}${part} · started ${new Date(run.startedAt).toLocaleString()}`;
  $('run-status').textContent = st === 'halted' ? 'Stopped on a problem' : st;
  $('run-status').className = `pill ${st}`;
  $('bar').max = s.total;
  $('bar').value = s.done;
  $('count').textContent = `${s.done} of ${s.total} processed (${Math.floor((100 * s.done) / s.total)}%)`;
  $('eta').textContent = eta(run, s);
  const id = run.ids[run.index];
  $('current').textContent = st === 'running' && id ? `${run.step || 'Waiting'}: ${id}` : st !== 'completed' && id ? `Next: ${id}` : '';

  let msg = run.message || '';
  const finished = st === 'completed' || st === 'stopped';
  const rest = finished ? C.remainingIds(run, queue).length : 0;
  if (st === 'completed') msg = `${run.batch ? `Batch ${run.batch.number}` : 'Run'} complete. All ${plural(s.total, 'object')} were processed.`;
  if (st === 'halted') msg = `Run stopped: ${msg}`;
  if ((st === 'halted' || st === 'paused') && run.inflight) msg += ` Resuming searches this object again and ${action.verb}s it if it is still ${action.fromState}.`;
  $('message').textContent = msg;
  $('message').hidden = !msg;
  $('message').className = `banner ${st === 'completed' ? 'ok' : st === 'halted' ? 'error' : 'warn'}`;

  const keys = [action ? action.done : 'found', action ? action.skipped : 'already_deleted', 'not_found', 'pending'];
  for (const k of ['error', 'unverified']) if (s.counts[k]) keys.push(k);
  $('stats').replaceChildren(...keys.map((k) => {
    const d = el('div');
    d.dataset.key = k;
    d.append(el('dt', C.RESULT_LABELS[k]), el('dd', String(s.counts[k])));
    return d;
  }));

  $('pause').hidden = st !== 'running';
  $('resume').hidden = !(st === 'paused' || st === 'halted');
  $('stop').hidden = !['running', 'paused', 'halted'].includes(st);
  $('clear').hidden = !finished || rest > 0;
  $('queue').hidden = !rest;
  if (rest) {
    const size = Math.min(rest, C.MAX_IDS);
    $('queue-text').textContent = `${plural(rest, 'object')} remaining for ${queue.org}/${queue.repo} (${MODES[queue.mode]}).${st === 'stopped' && run.batch ? ' This includes the objects this batch did not finish.' : ''}`;
    $('next').textContent = `Start next batch (${fmt(size)})…`;
  }
  const undo = C.restorableIds(run).length;
  $('restore').hidden = !undo;
  $('restore').textContent = `Restore ${plural(undo, 'deleted object')}…`;

  const rows = run.results.map((r, i) => [i + 1, r]);
  if (run.issue) rows.push([run.index + 1, run.issue]);
  $('results').replaceChildren(...rows.slice(-50).reverse().map(([n, r]) => {
    const tr = el('tr');
    tr.append(el('td', String(n)), el('td', r.id, 'id'), el('td', C.RESULT_LABELS[r.status], `res r-${r.status}`), el('td', r.detail));
    return tr;
  }));
  if (!purgeAsk) applyPrefill();
}

async function loadSettings() {
  const m = C.mergeConfig((await chrome.storage.local.get('config')).config);
  $('config').value = JSON.stringify(m.ok ? m.config : C.DEFAULT_CONFIG, null, 2);
}
$('save-config').addEventListener('click', async () => {
  let cfg;
  try { cfg = JSON.parse($('config').value); } catch (e) { $('config-info').textContent = `Invalid JSON: ${e.message}`; return; }
  const m = C.mergeConfig(cfg);
  if (!m.ok) { $('config-info').textContent = m.error; return; }
  for (const [k, sel] of Object.entries(m.config.selectors)) {
    try { if (sel) document.querySelector(sel); } catch (e) { $('config-info').textContent = `Invalid selector in selectors.${k}.`; return; }
  }
  const r = await send({ type: 'saveConfig', config: cfg });
  $('config-info').textContent = r.ok ? 'Saved.' : r.error;
});
$('reset-config').addEventListener('click', async () => {
  const r = await send({ type: 'saveConfig', config: {} });
  $('config-info').textContent = r.ok ? 'Defaults restored.' : r.error;
  if (r.ok) loadSettings();
});

chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.queue) queue = ch.queue.newValue || null;
  if (area === 'local' && ch.run) render(ch.run.newValue);
  else if (area === 'local' && ch.queue && current) render(current);
  if (area === 'session' && ch.purgeAsk) setPurgeAsk(ch.purgeAsk.newValue);
  if (area === 'session' && ch.prefill && ch.prefill.newValue) { prefill = ch.prefill.newValue; applyPrefill(); }
});
chrome.storage.session.get(['prefill', 'purgeAsk']).then((d) => {
  setPurgeAsk(d.purgeAsk);
  if (d.prefill) { prefill = d.prefill; applyPrefill(); } });
chrome.storage.local.get(['run', 'queue']).then((d) => { queue = d.queue || null; render(d.run); });
loadSettings();
