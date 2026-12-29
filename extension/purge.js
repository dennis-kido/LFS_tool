'use strict';
// The purge prompt lives in its own extension window, out of reach of website scripts.
const C = window.LfsCore;
const $ = (id) => document.getElementById(id);
const boxes = [...document.querySelectorAll('#ask input[type="checkbox"]')];
let sent = false;
let startedAt = null;
let checkedFor = '';

const nameOf = (r) => (r.ok ? `${r.org}/${r.repo}` : '');
const ticked = () => boxes.filter((b) => b.checked).length;
function el(tag, text) {
  const n = document.createElement(tag);
  n.textContent = text;
  return n;
}

function validate() {
  const repo = C.parseRepoLink($('repolink').value);
  const info = $('repoinfo');
  if (repo.ok) {
    info.className = '';
    info.replaceChildren('Repository: ', el('strong', nameOf(repo)));
  } else {
    const typed = !!$('repolink').value.trim();
    info.className = typed ? 'bad' : 'muted';
    info.textContent = typed ? repo.error : 'Paste a GitHub or stafftools link, or type org/repo.';
  }
  $('go').disabled = sent || !repo.ok || ticked() !== C.PURGE.acknowledgements;
  return repo;
}

$('repolink').addEventListener('input', () => {
  // Checks given for one repository do not carry over to another.
  if (checkedFor && nameOf(C.parseRepoLink($('repolink').value)) !== checkedFor) {
    boxes.forEach((b) => { b.checked = false; });
    checkedFor = '';
  }
  validate();
});
boxes.forEach((b) => b.addEventListener('change', () => { checkedFor = nameOf(validate()); }));
$('ask').addEventListener('submit', (e) => e.preventDefault());
for (const id of ['cancel', 'close']) $(id).addEventListener('click', () => window.close());

$('go').addEventListener('click', async (e) => {
  const repo = validate();
  if (!e.isTrusted || $('go').disabled) return;
  sent = true;
  validate();
  $('error').hidden = true;
  let r;
  try {
    r = await chrome.runtime.sendMessage({ type: 'purge', org: repo.org, repo: repo.repo, confirm: { repo: nameOf(repo), mode: 'purge', acknowledged: ticked() } });
  } catch (err) {
    r = { ok: false, error: err.message };
  }
  if (!r || !r.ok) {
    $('error').textContent = (r && r.error) || 'No response from the extension.';
    $('error').hidden = false;
    sent = false;
    validate();
    return;
  }
  startedAt = r.startedAt;
  $('ask').hidden = true;
  $('outcome').hidden = false;
  $('target').textContent = nameOf(repo);
  render((await chrome.storage.local.get('run')).run);
});

function render(run) {
  if (!startedAt || !run || run.mode !== 'purge' || run.startedAt !== startedAt) return;
  const p = run.purge || {};
  const running = run.status === 'running';
  const bad = p.outcome === 'not_sent' || p.outcome === 'error';
  $('status').hidden = false;
  $('status').textContent = running ? 'running' : C.PURGE_OUTCOMES[p.outcome] || C.PURGE_OUTCOMES.unknown;
  $('status').className = `pill plain ${running || p.outcome === 'reported' ? 'running' : bad ? 'halted' : 'paused'}`;
  $('step').textContent = running ? `${run.step || 'Working'}…` : '';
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
  $('result').replaceChildren(...rows.flatMap(([k, v]) => [el('dt', k), el('dd', v)]));
}

chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch.run) render(ch.run.newValue); });
validate();
chrome.storage.local.get('run').then(({ run }) => {
  if (!run || startedAt || run.mode === 'purge') return;
  $('replaces').textContent = `This replaces the results of your last run on ${run.org}/${run.repo} in the extension.`;
  $('replaces').hidden = false;
});
