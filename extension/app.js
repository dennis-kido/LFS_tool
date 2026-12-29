'use strict';
const C = window.LfsCore;
const $ = (id) => document.getElementById(id);
let current = null;
let busy = false;
let pace = null;
let loaded = false;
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
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const mode = () => document.querySelector('input[name="mode"]:checked').value;

function validate() {
  const text = $('ids').value;
  const parsed = C.parseIds(text);
  const repo = C.validateRepo($('org').value, $('repo').value);
  const info = $('idinfo');
  info.classList.toggle('bad', !!text.trim() && !parsed.ok);
  info.textContent = !text.trim() ? '' : parsed.ok
    ? `${plural(parsed.ids.length, 'object ID')}${parsed.duplicates ? ` (${plural(parsed.duplicates, 'duplicate')} ignored)` : ''}`
    : parsed.error;
  const repoBad = !repo.ok && !!$('org').value.trim() && !!$('repo').value.trim();
  $('repoinfo').hidden = !repoBad;
  $('repoinfo').textContent = repoBad ? repo.error : '';
  const action = C.actionFor(mode());
  $('start').textContent = action ? `Review and ${action.verb}…` : 'Start dry run';
  $('start').className = mode() === 'delete' ? 'danger solid' : 'primary';
  $('start').disabled = busy || !parsed.ok || !repo.ok;
  return { parsed, repo, text };
}

['org', 'repo', 'ids'].forEach((id) => $(id).addEventListener('input', validate));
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
  if (f.size > C.MAX_INPUT_BYTES) return showError('That file is larger than 1 MB.');
  const text = await f.text();
  const parsed = C.parseIds(text);
  if (!parsed.ok) return showError(`${f.name} was rejected. ${parsed.error}`);
  $('ids').value = text;
  validate();
});

function askConfirm(repo, count, m, replacing) {
  const d = $('confirm');
  const action = C.actionFor(m);
  const restore = m === 'restore';
  $('c-title').textContent = `Confirm ${action.noun.toLowerCase()}`;
  $('c-verb').textContent = action.verb;
  $('c-prep').textContent = restore ? 'in' : 'from';
  $('c-note').hidden = !replacing;
  $('c-count').textContent = plural(count, 'LFS object');
  $('c-repo').textContent = repo;
  $('c-ok').textContent = `${action.label} ${plural(count, 'object')}`;
  $('c-ok').className = restore ? 'primary' : 'danger solid';
  $('c-check').checked = false;
  $('c-ok').disabled = true;
  d.returnValue = '';
  d.showModal();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue === 'ok' && $('c-check').checked), { once: true }));
}
$('c-check').addEventListener('change', () => { $('c-ok').disabled = !$('c-check').checked; });

$('setup').addEventListener('submit', async (e) => {
  e.preventDefault();
  const { parsed, repo, text } = validate();
  if (!parsed.ok || !repo.ok || busy) return;
  const msg = { type: 'start', org: repo.org, repo: repo.repo, text, mode: mode() };
  if (C.actionFor(msg.mode)) {
    const name = `${repo.org}/${repo.repo}`;
    if (!(await askConfirm(name, parsed.ids.length, msg.mode))) return;
    msg.confirm = { repo: name, count: parsed.ids.length, mode: msg.mode };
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

for (const [id, type] of [['pause', 'pause'], ['resume', 'resume'], ['stop', 'stop'], ['clear', 'clear']]) {
  $(id).addEventListener('click', () => act({ type }));
}

$('download').addEventListener('click', () => {
  if (!current) return;
  const url = URL.createObjectURL(new Blob([C.toCsv(current)], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `lfs-${current.mode}-${current.org}-${current.repo}-${current.startedAt.replace(/[:.]/g, '-')}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});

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
    $('handoff').textContent = `${n} from the website ${prefill.count === 1 ? 'is' : 'are'} ready. ${['completed', 'stopped'].includes(current.status) ? 'Download these results if you need them, then click New run.' : 'They will be filled in when you start a new run.'}`;
    return;
  }
  if ($('confirm').open) $('confirm').close('cancel');
  showError('');
  $('org').value = '';
  $('repo').value = '';
  $('ids').value = prefill.text;
  document.querySelector('input[name="mode"][value="dry"]').checked = true;
  $('handoff').textContent = `Filled in ${n} from the website. Enter the organisation and repository to continue.`;
  prefill = null;
  chrome.storage.session.remove('prefill');
  validate();
  $('org').focus();
}

function render(run) {
  current = run || null;
  loaded = true;
  $('setup').hidden = !!run;
  $('progress').hidden = !run;
  if (!run) {
    document.title = 'LFS Object Deleter';
    document.querySelector('input[name="mode"][value="dry"]').checked = true;
    validate();
    applyPrefill();
    return;
  }
  const s = C.summarize(run);
  const st = run.status;
  document.title = `${s.done}/${s.total} · LFS Object Deleter`;
  $('run-title').textContent = `${run.org}/${run.repo}`;
  const action = C.actionFor(run.mode);
  $('run-meta').textContent = `${action ? `${action.label} mode` : 'Dry run'} · started ${new Date(run.startedAt).toLocaleString()}`;
  $('run-status').textContent = st === 'halted' ? 'Stopped on a problem' : st;
  $('run-status').className = `pill ${st}`;
  $('bar').max = s.total;
  $('bar').value = s.done;
  $('count').textContent = `${s.done} of ${s.total} processed (${Math.floor((100 * s.done) / s.total)}%)`;
  $('eta').textContent = eta(run, s);
  const id = run.ids[run.index];
  $('current').textContent = st === 'running' && id ? `${run.step || 'Waiting'}: ${id}` : st !== 'completed' && id ? `Next: ${id}` : '';

  let msg = run.message || '';
  if (st === 'completed') msg = `Run complete. All ${plural(s.total, 'object')} were processed.`;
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
  $('clear').hidden = !['completed', 'stopped'].includes(st);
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
  applyPrefill();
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
  if (area === 'local' && ch.run) render(ch.run.newValue);
  if (area === 'session' && ch.prefill && ch.prefill.newValue) { prefill = ch.prefill.newValue; applyPrefill(); }
});
chrome.storage.session.get('prefill').then((d) => { if (d.prefill) { prefill = d.prefill; applyPrefill(); } });
chrome.storage.local.get('run').then((d) => render(d.run));
loadSettings();
