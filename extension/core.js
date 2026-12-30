// Shared logic for the service worker, the control page, injected page scripts and unit tests.
(function (root) {
  'use strict';
  if (root.LfsCore) return;

  // Fixed safety rules. These cannot be changed from settings.
  const ORIGIN = 'https://admin.github.com';
  // The only website allowed to hand over IDs for prefilling.
  const SITE_ORIGIN = 'https://lfs-tool.denniskariuki.com';
  const STATE_AVAILABLE = 'Available';
  const STATE_ARCHIVED = 'Archived';
  const DELETE_LABEL = 'Delete';
  const RESTORE_LABEL = 'Restore';
  const ID_RE = /^[0-9a-f]{64}$/;
  const MAX_IDS = 500; // per batch; longer delete and restore lists continue automatically
  const MAX_TOTAL_IDS = 50000; // keeps the stored queue well inside the storage quota
  const MAX_INPUT_BYTES = 4 * 1024 * 1024;

  const FORBIDDEN_ACTION_RE = /purge|restore|disable|rebuild|default|destroy[\s_-]*all|nuke|wipe/i;
  const FORBIDDEN_CONFIRM_RE = new RegExp(
    [
      '\\b(purg\\w*|restor\\w*|disabl\\w*|rebuild\\w*|bulk|entire|every\\w*|multiple|several|mass)\\b',
      '\\b(delet|remov|archiv|destroy)\\w*\\s+all\\b',
      '\\ball\\s+(of\\s+)?(the\\s+|these\\s+|this\\s+)?(\\d+\\s+)?(git\\s+)?(lfs|objects?|files?|data|large)\\b',
      '\\b(delet|remov|archiv)\\w*\\s+(this\\s+|the\\s+)?(repository|repo|account|user|organi[sz]ation)\\b',
    ].join('|'),
    'i'
  );
  // Restore runs may use the word "restore", but nothing destructive or bulk.
  const FORBIDDEN_RESTORE_RE = /purge|disable|rebuild|default|destroy|nuke|wipe/i;
  const FORBIDDEN_RESTORE_CONFIRM_RE = new RegExp(
    [
      '\\b(purg\\w*|disabl\\w*|rebuild\\w*|destroy\\w*|permanent\\w*|bulk|entire|every\\w*|multiple|several|mass)\\b',
      '\\b(delet|remov|archiv|restor|unarchiv)\\w*\\s+all\\b',
      '\\ball\\s+(of\\s+)?(the\\s+|these\\s+|this\\s+)?(\\d+\\s+)?(archived\\s+|deleted\\s+)?(git\\s+)?(lfs|objects?|files?|data|large)\\b',
      '\\b(restor|unarchiv)\\w*\\s+(the\\s+|these\\s+)?(archived\\s+|deleted\\s+)?(git\\s+)?(lfs\\s+)?(objects|files)\\b',
      '(^|[.?!]\\s*|\\b(to|you)\\s+)(delete|remove|archive)\\b',
    ].join('|'),
    'i'
  );
  // Reassurance such as "it can be restored later" does not make a prompt a restore action.
  const BENIGN_CONFIRM_RE = /\b(can|could|may|able to)\s+(still\s+|always\s+)?(be\s+)?(later\s+)?restor\w*|\brestor\w*\s+(it\s+|this\s+\w+\s+|the\s+\w+\s+)?(later|at any time|afterwards?)\b/gi;
  const LOGIN_PATH_RE = /(^|\/)(login|log_in|signin|sign_in|sign-in|log-in|logout|session|sessions|auth|oauth|sso|saml|sudo|reauth|two-factor|2fa)(\/|$|\.)/i;

  const DEFAULT_CONFIG = {
    selectors: {
      searchInput: 'input[placeholder="Object ID" i]',
      searchButton: '',
      objectsPanel: '',
      objectRow: '',
      objectId: '',
      objectState: '',
      deleteButton: '',
      restoreButton: '',
      flash: '.flash, .js-flash-alert, .Banner, [role="alert"], [role="status"]',
      errorFlash: '.flash-error, .flash-warn, .Banner--error, .Banner--warning, .alert-danger, .alert-error',
      dialog: 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], details[open] details-menu, details[open] details-dialog, details[open] .SelectMenu-modal, details[open] .dropdown-menu, .Overlay, .Box-overlay, .modal.show, .modal.in',
      confirmButton: '',
    },
    text: {
      searchButton: 'Search',
      stateLabel: 'State',
      successFlash: 'File was archived successfully',
      confirmButtons: [
        'Delete', 'Delete object', 'Delete file', 'Delete LFS object', 'Delete this object', 'Delete this file',
        'Archive', 'Archive object', 'Archive file', 'Confirm', 'Confirm delete', 'Confirm deletion',
        'OK', 'Okay', 'Yes', 'Yes, delete', 'Yes, delete it', 'I understand, delete this object',
      ],
      restoreConfirmButtons: [
        'Restore', 'Restore object', 'Restore file', 'Restore LFS object', 'Restore this object', 'Restore this file',
        'Unarchive', 'Confirm', 'Confirm restore', 'OK', 'Okay', 'Yes', 'Yes, restore', 'Yes, restore it',
      ],
      notFound: [
        'not found', 'no object', 'no lfs object', 'no git lfs object', 'no large file', 'no file',
        'no result', 'no match', 'nothing found', 'does not exist', "doesn't exist", 'could not find',
        "couldn't find", "can't find", 'cannot find', 'unable to find', 'could not be found',
        "couldn't be found", 'no such',
      ],
    },
    timing: {
      delayBetweenObjectsMs: 1500,
      delayBetweenActionsMs: 500,
      pageTimeoutMs: 20000,
      retryDelayMs: 5000,
    },
    limits: {
      maxConsecutiveErrors: 3,
      verifyAttempts: 2,
    },
    emptyResultIsNotFound: false,
  };

  const RANGES = {
    delayBetweenObjectsMs: [500, 20000],
    delayBetweenActionsMs: [200, 10000],
    pageTimeoutMs: [3000, 60000],
    retryDelayMs: [1000, 25000],
    maxConsecutiveErrors: [1, 10],
    verifyAttempts: [1, 5],
  };

  // Settings from version 1.0 that may still be saved.
  const RETIRED = ['timing.settleMs', 'timing.deleteTimeoutMs'];

  const clone = (v) => JSON.parse(JSON.stringify(v));
  const norm = (s) => String(s == null ? '' : s).replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
  const lower = (s) => norm(s).toLowerCase();

  function isForbiddenAction(s, mode) {
    return (mode === 'restore' ? FORBIDDEN_RESTORE_RE : FORBIDDEN_ACTION_RE).test(String(s || ''));
  }

  function findIds(s) {
    return (String(s || '').match(/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gi) || []).map((x) => x.toLowerCase());
  }

  // Returns '' when a confirmation message is acceptable, otherwise the reason to refuse it.
  function confirmProblem(message, id, mode) {
    const text = norm(message);
    const bad = mode === 'restore' ? text.match(FORBIDDEN_RESTORE_CONFIRM_RE) : text.replace(BENIGN_CONFIRM_RE, ' ').match(FORBIDDEN_CONFIRM_RE);
    if (bad) return `confirmation mentions "${bad[0]}"`;
    const other = findIds(text).find((x) => x !== id);
    if (other) return 'confirmation mentions a different object ID';
    return '';
  }

  function parseIds(input) {
    const text = String(input == null ? '' : input).replace(/^\uFEFF/, '');
    if (text.length > MAX_INPUT_BYTES) return { ok: false, error: 'Input is larger than 4 MB.' };
    const lines = text.split(/\r\n|\n|\r/);
    const seen = new Set();
    const ids = [];
    const bad = [];
    let duplicates = 0;
    lines.forEach((raw, i) => {
      const line = raw.trim();
      if (!line) return;
      if (!ID_RE.test(line)) {
        bad.push({ n: i + 1, line });
        return;
      }
      if (seen.has(line)) duplicates++;
      else {
        seen.add(line);
        ids.push(line);
      }
    });
    if (bad.length) {
      const sample = bad[0].line.length > 80 ? bad[0].line.slice(0, 80) + '…' : bad[0].line;
      return {
        ok: false,
        error: `${bad.length} line(s) are not a bare 64-character lowercase SHA-256 ID. First problem on line ${bad[0].n}: "${sample}". Use the object ID list produced by LFS_tool.`,
      };
    }
    if (!ids.length) return { ok: false, error: 'No object IDs provided.' };
    if (ids.length > MAX_TOTAL_IDS) return { ok: false, error: `Too many object IDs (${ids.length}). The limit is ${MAX_TOTAL_IDS} in one list.` };
    return { ok: true, ids, duplicates };
  }

  function validateRepo(org, repo) {
    org = String(org || '').trim();
    repo = String(repo || '').trim();
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,99})$/.test(org)) return { ok: false, error: 'Enter a valid organisation or owner name.' };
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || repo === '.' || repo === '..') return { ok: false, error: 'Enter a valid repository name.' };
    return { ok: true, org, repo };
  }

  // github.com paths whose first segment is a site section and never an owner.
  const SITE_SECTIONS = new Set(['about', 'account', 'apps', 'codespaces', 'collections', 'contact', 'customer-stories', 'dashboard', 'enterprises', 'events', 'explore', 'features', 'issues', 'login', 'marketplace', 'new', 'notifications', 'organizations', 'orgs', 'pricing', 'pulls', 'search', 'security', 'settings', 'site', 'sponsors', 'stafftools', 'topics', 'trending', 'users']);

  // Reads the owner and repository out of a pasted link. The link itself is never opened.
  function parseRepoLink(input) {
    const text = String(input || '').trim();
    const bad = (error) => ({ ok: false, error: error || 'Paste a GitHub or stafftools repository link, or enter org/repo.' });
    if (!text || /[\s\\]/.test(text)) return bad();
    const done = (org, repo) => {
      if (!org || !repo) return bad('That link does not include both an organisation and a repository.');
      const r = validateRepo(org, repo.replace(/\.git$/i, ''));
      return r.ok ? r : bad(`"${org}/${repo}" is not a valid organisation and repository.`);
    };

    // Clone addresses: git@github.com:org/repo.git and ssh://git@github.com/org/repo.git
    let m = /^(?:ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+)\/([^/]+)\/?$/i.exec(text);
    if (m) return done(m[1], m[2]);

    m = /^(?:https?:\/\/)?((?:www\.|admin\.)?github\.com)(?:\/([^?#]*))?(?:[?#].*)?$/i.exec(text);
    if (m) {
      const parts = (m[2] || '').split('/');
      if (parts[parts.length - 1] === '') parts.pop();
      if (parts.some((p) => p === '.' || p === '..')) return bad();
      if (m[1].toLowerCase() === 'admin.github.com') {
        if (parts[0] !== 'stafftools' || parts[1] !== 'repositories') return bad('Use a stafftools link that contains /stafftools/repositories/org/repo.');
        return done(parts[2], parts[3]);
      }
      if (SITE_SECTIONS.has((parts[0] || '').toLowerCase())) return bad('That GitHub link does not point to a repository.');
      return done(parts[0], parts[1]);
    }
    if (/^[a-z][a-z0-9+.-]*:\/\/|^[^/]*\.[^/]*\//i.test(text)) return bad('Only github.com and stafftools links are accepted.');

    m = /^([^/]+)\/([^/]+)\/?$/.exec(text);
    return m ? done(m[1], m[2]) : bad();
  }

  function repoPath(org, repo) {
    return `/stafftools/repositories/${org}/${repo}`;
  }
  function pageUrl(org, repo, id) {
    return `${ORIGIN}${repoPath(org, repo)}/large_files${id ? `?oid=${id}` : ''}`;
  }

  // A GitHub "Page not found" response for one object's ?oid= lookup. Other 404s stay unexpected.
  function objectLookupNotFound(status, title, text, href, org, repo, id) {
    if (!id || Number(status) !== 404) return '';
    const where = checkUrl(href, org, repo);
    if (!where.ok || (where.oid && where.oid !== id)) return '';
    const blob = lower(`${title || ''} ${text || ''}`);
    if (!/\bpage not found\b/.test(blob)) return '';
    return 'This object is already deleted. Stafftools search returned HTTP 404 Page not found.';
  }

  // Classify a URL relative to the expected repository page.
  function checkUrl(href, org, repo) {
    if (!href) return { ok: false, kind: 'offsite', reason: 'The tab left admin.github.com (possibly a login redirect).' };
    let u;
    try { u = new URL(href); } catch (e) { return { ok: false, kind: 'unexpected', reason: 'Unreadable tab URL.' }; }
    if (u.origin !== ORIGIN) return { ok: false, kind: 'offsite', reason: `The tab left ${new URL(ORIGIN).host} (possibly a login redirect).` };
    const path = u.pathname.replace(/\/+$/, '').toLowerCase();
    const expected = `${repoPath(org, repo)}/large_files`.toLowerCase();
    if (path !== expected) {
      if (LOGIN_PATH_RE.test(path)) return { ok: false, kind: 'login', reason: `Redirected to a login or re-authentication page (${u.pathname}).` };
      return { ok: false, kind: 'unexpected', reason: `Unexpected page: ${u.pathname}` };
    }
    const oids = u.searchParams.getAll('oid');
    if (oids.length > 1) return { ok: false, kind: 'unexpected', reason: 'The URL has more than one oid parameter.' };
    return { ok: true, oid: oids.length ? oids[0] : null };
  }

  // Check where a Delete control would submit. Returns '' if acceptable.
  function targetProblem(target, org, repo, id, mode) {
    const L = mode === 'restore' ? RESTORE_LABEL : DELETE_LABEL;
    let u;
    try { u = new URL(target); } catch (e) { return `${L} control has an unreadable target URL`; }
    if (u.origin !== ORIGIN) return `${L} control targets another site`;
    let path;
    try { path = decodeURIComponent(u.pathname + u.search); } catch (e) { return `${L} control has an unreadable target URL`; }
    const prefix = repoPath(org, repo).toLowerCase() + '/';
    if (!path.toLowerCase().startsWith(prefix)) return `${L} control targets a URL outside this repository (${u.pathname})`;
    const rest = path.slice(prefix.length);
    if (isForbiddenAction(rest, mode) || /(^|[\/_.=&-])(all|bulk|mass)([\/_.=&-]|$)/i.test(rest)) return `${L} control targets a forbidden action (${u.pathname})`;
    if (mode === 'restore' && (/(^|[\/_.=&-])(delete|remove|archive)([\/_.=&-]|$)/i.test(rest) || /restore[\/_-]*(git[\/_-]*)?(lfs[\/_-]*)?(objects|files)|restore[\/_-]+(git[\/_-]*)?lfs\b/i.test(rest))) {
      return `${L} control targets a forbidden action (${u.pathname})`;
    }
    if (findIds(rest).some((x) => x !== id)) return `${L} control targets a different object ID`;
    return '';
  }

  function mergeConfig(overrides) {
    const cfg = clone(DEFAULT_CONFIG);
    const errors = [];
    if (overrides == null) return { ok: true, config: cfg };
    if (typeof overrides !== 'object' || Array.isArray(overrides)) return { ok: false, error: 'Settings must be a JSON object.' };
    for (const [group, value] of Object.entries(overrides)) {
      if (!Object.prototype.hasOwnProperty.call(cfg, group)) { errors.push(`Unknown setting "${group}".`); continue; }
      if (typeof cfg[group] === 'boolean') {
        if (typeof value !== 'boolean') errors.push(`${group} must be true or false.`);
        else cfg[group] = value;
        continue;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) { errors.push(`${group} must be an object.`); continue; }
      for (const [key, v] of Object.entries(value)) {
        const name = `${group}.${key}`;
        if (RETIRED.includes(name)) continue;
        if (!Object.prototype.hasOwnProperty.call(cfg[group], key)) { errors.push(`Unknown setting "${name}".`); continue; }
        const def = cfg[group][key];
        if (typeof def === 'number') {
          const [min, max] = RANGES[key];
          if (!Number.isInteger(v) || v < min || v > max) errors.push(`${name} must be a whole number from ${min} to ${max}.`);
          else cfg[group][key] = v;
        } else if (Array.isArray(def)) {
          if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || norm(x).length < 2)) errors.push(`${name} must be a list of strings.`);
          else if (key === 'confirmButtons' && v.some((x) => isForbiddenAction(x) || confirmProblem(x, ''))) errors.push(`${name} contains a forbidden action.`);
          else if (key === 'restoreConfirmButtons' && v.some((x) => isForbiddenAction(x, 'restore') || confirmProblem(x, '', 'restore') || /delet|archiv|remov/i.test(x.replace(/unarchiv/gi, '')))) errors.push(`${name} contains a forbidden action.`);
          else if (key === 'notFound' && v.some((x) => norm(x).length < 5)) errors.push(`${name} entries must be at least 5 characters.`);
          else cfg[group][key] = v.map(norm);
        } else if (typeof v !== 'string') {
          errors.push(`${name} must be a string.`);
        } else if (group === 'text' && !norm(v)) {
          errors.push(`${name} cannot be empty.`);
        } else if (group === 'selectors' && def && !v.trim()) {
          errors.push(`${name} cannot be empty.`);
        } else if (key === 'searchButton' && group === 'text' && (isForbiddenAction(v) || /delet|archiv|remov/i.test(v))) {
          errors.push(`${name} contains a forbidden action.`);
        } else {
          cfg[group][key] = v.trim();
        }
      }
    }
    return errors.length ? { ok: false, error: errors.join(' ') } : { ok: true, config: cfg };
  }

  const RESULT_LABELS = {
    deleted: 'Deleted',
    already_deleted: 'Already deleted',
    restored: 'Restored',
    already_available: 'Already available',
    found: 'Found (dry run)',
    not_found: 'Not found',
    error: 'Error',
    unverified: 'Unverified',
    pending: 'Pending',
  };

  // The two directions a confirmed run can move an object.
  const ACTIONS = {
    delete: { label: DELETE_LABEL, noun: 'Deletion', doing: 'Deleting', verb: 'delete', from: 'available', to: 'archived', fromState: STATE_AVAILABLE, toState: STATE_ARCHIVED, done: 'deleted', skipped: 'already_deleted' },
    restore: { label: RESTORE_LABEL, noun: 'Restore', doing: 'Restoring', verb: 'restore', from: 'archived', to: 'available', fromState: STATE_ARCHIVED, toState: STATE_AVAILABLE, done: 'restored', skipped: 'already_available' },
  };
  const actionFor = (mode) => (mode === 'delete' || mode === 'restore' ? ACTIONS[mode] : null);
  const autoContinues = (mode) => mode === 'delete' || mode === 'restore';

  function runIds(run) {
    return ((run && run.priorIds) || []).concat((run && run.ids) || []);
  }
  function runResults(run) {
    return ((run && run.priorResults) || []).concat((run && run.results) || []);
  }

  // Objects a finished delete run removed, including any whose outcome was not verified.
  function restorableIds(run) {
    if (!run || run.mode !== 'delete' || !['completed', 'stopped'].includes(run.status)) return [];
    return runResults(run).filter((r) => r.status === 'deleted' || r.status === 'unverified').map((r) => r.id);
  }

  // IDs still to process in a batched list: anything left in an unfinished batch, then later batches.
  function remainingIds(run, queue) {
    if (!queue) return [];
    const left = run && run.batch && run.batch.key === queue.key ? run.ids.slice(run.index) : [];
    return left.concat(queue.later);
  }

  function summarize(run) {
    const ids = runIds(run);
    const results = runResults(run);
    const counts = {};
    for (const k of Object.keys(RESULT_LABELS)) counts[k] = 0;
    for (const r of results) counts[r.status] = (counts[r.status] || 0) + 1;
    let recorded = results.length;
    if (run.issue) { counts[run.issue.status]++; recorded++; }
    counts.pending = ids.length - recorded;
    return { total: ids.length, done: ((run.priorIds || []).length) + run.index, counts };
  }

  function csvCell(v) {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function toCsv(run) {
    const rows = [['index', 'repository', 'mode', 'object_id', 'result', 'state_before', 'state_after', 'detail', 'timestamp_utc']];
    const ids = runIds(run);
    const results = runResults(run);
    ids.forEach((id, i) => {
      const r = results[i] || (run.issue && run.issue.id === id ? run.issue : { status: 'pending' });
      rows.push([i + 1, `${run.org}/${run.repo}`, run.mode, id, r.status, r.before, r.after, r.detail, r.at]);
    });
    return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
  }

  // Stafftools prints sizes with 1024-byte units. Exact bytes are used when the page exposes them.
  const SIZE_UNITS = {
    b: 1, byte: 1, bytes: 1,
    kb: 1024, kib: 1024,
    mb: 1024 ** 2, mib: 1024 ** 2,
    gb: 1024 ** 3, gib: 1024 ** 3,
    tb: 1024 ** 4, tib: 1024 ** 4,
    pb: 1024 ** 5, pib: 1024 ** 5,
  };
  const SIZE_RE = /(\d+(?:\.\d+)?)\s*(bytes?|[kmgtp]i?b|b)\b/i;
  const MAX_INVENTORY_PAGES = 10000;
  const MAX_INVENTORY_OBJECTS = 200000;

  function decodeEntities(text) {
    return String(text || '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
  }

  function htmlToText(html) {
    return decodeEntities(String(html || '')
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseSizeText(text) {
    const raw = norm(text);
    if (!raw) return null;
    const exact = /(?:^|[^\d.])(\d+)\s*bytes?\b/i.exec(raw);
    const human = SIZE_RE.exec(raw);
    if (exact && (!human || /bytes?/i.test(human[2]))) {
      return { bytes: Number(exact[1]), exact: true, label: `${exact[1]} bytes` };
    }
    if (!human) return null;
    const unit = human[2].toLowerCase();
    const factor = SIZE_UNITS[unit];
    if (!factor) return null;
    const amount = Number(human[1]);
    if (!Number.isFinite(amount) || amount < 0) return null;
    return { bytes: Math.round(amount * factor), exact: factor === 1, label: `${human[1]} ${human[2]}` };
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    const units = [['PB', 1024 ** 5], ['TB', 1024 ** 4], ['GB', 1024 ** 3], ['MB', 1024 ** 2], ['KB', 1024]];
    for (const [name, size] of units) {
      if (n >= size) {
        const value = n / size;
        const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
        return `${value.toFixed(digits).replace(/\.0+$/, '').replace(/(\.\d)0$/, '$1')} ${name}`;
      }
    }
    return `${n} ${n === 1 ? 'byte' : 'bytes'}`;
  }

  function attr(tag, name) {
    const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
    return m ? decodeEntities(m[1] || m[2] || m[3] || '') : '';
  }

  function exactBytesNear(html, id) {
    const around = String(html || '');
    const at = around.toLowerCase().indexOf(id);
    if (at < 0) return null;
    const slice = around.slice(Math.max(0, at - 400), Math.min(around.length, at + 800));
    const data = /\bdata-(?:byte-)?size\s*=\s*["']?(\d+)["']?/i.exec(slice);
    if (data) return { bytes: Number(data[1]), exact: true, label: `${data[1]} bytes` };
    const title = /\btitle\s*=\s*["']([^"']*\d[^"']*)["']/i.exec(slice);
    if (title) {
      const parsed = parseSizeText(title[1]);
      if (parsed && parsed.exact) return parsed;
    }
    return null;
  }

  function listPageProblem(href, org, repo) {
    const checked = checkUrl(href, org, repo);
    if (!checked.ok) return checked.reason;
    if (checked.oid) return 'The list page URL includes an object search.';
    return '';
  }

  function resolveListUrl(href, base, org, repo) {
    let url;
    try { url = new URL(href, base); } catch (e) { return { ok: false, error: 'The Next link is not a readable URL.' }; }
    url.hash = '';
    const problem = listPageProblem(url.href, org, repo);
    return problem ? { ok: false, error: problem } : { ok: true, url: url.href };
  }

  function nextPageUrl(html, pageUrl, org, repo) {
    const source = String(html || '');
    const links = [];
    const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(source))) {
      const label = htmlToText(m[2]).replace(/^[←<«‹\s]+|[→>»›\s]+$/g, '');
      if (!/^next$/i.test(label) && !/\brel\s*=\s*["']?next\b/i.test(m[1])) continue;
      const href = attr(m[1], 'href');
      if (!href || href.startsWith('#') || /^javascript:/i.test(href)) continue;
      links.push(href);
    }
    if (!links.length) return { ok: true, url: null };
    const resolved = [];
    for (const href of links) {
      const next = resolveListUrl(href, pageUrl, org, repo);
      if (next.ok) resolved.push(next.url);
    }
    if (!resolved.length) return { ok: false, error: 'The Next link does not stay on this repository list.' };
    const unique = [...new Set(resolved)];
    if (unique.length !== 1) return { ok: false, error: 'More than one Next link was found on the list page.' };
    return { ok: true, url: unique[0] };
  }

  function objectWindows(text) {
    const ids = [];
    const re = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gi;
    let m;
    while ((m = re.exec(text))) ids.push({ id: m[0].toLowerCase(), start: m.index, end: m.index + 64 });
    return ids.map((item, i) => ({
      id: item.id,
      before: text.slice(i ? ids[i - 1].end : 0, item.start),
      after: text.slice(item.end, i + 1 < ids.length ? ids[i + 1].start : text.length),
    }));
  }

  function rowSize(window, html, id) {
    const exact = exactBytesNear(html, id);
    if (exact) return exact;
    return parseSizeText(window.after) || parseSizeText(window.before);
  }

  function rowState(window) {
    const m = /\bState\s*:\s*([A-Za-z][A-Za-z ]{0,40}?)(?=\s+\d|\s+Delete\b|\s+Restore\b|\s+Pushed\b|$)/i.exec(`${window.after} ${window.before}`);
    return m ? norm(m[1]).replace(/[.,]$/, '') : '';
  }

  // Reads one stafftools large_files list page. Pagination IDs in hrefs are ignored.
  function parseInventoryHtml(html, pageUrl, org, repo, opts = {}) {
    const source = String(html || '');
    if (/input[^>]+type=["']password["']|challenge-form|g-recaptcha|h-captcha|cf-turnstile/i.test(source)) {
      return { ok: false, error: 'stafftools asked for a sign-in, sudo confirmation or security check. Complete it yourself in stafftools, then try again.' };
    }
    const text = htmlToText(source);
    if (!text) return { ok: false, error: 'The list page was empty.' };
    const windows = objectWindows(text);
    const objects = [];
    const seen = new Set();
    for (const window of windows) {
      if (!/\bState\s*:/i.test(`${window.after} ${window.before}`) && !/\bPushed by\b|\bCopied from fork\b/i.test(`${window.after} ${window.before}`)) continue;
      const size = rowSize(window, source, window.id);
      if (opts.requireSize && !size) return { ok: false, error: `Could not read the size of object ${window.id}.` };
      if (seen.has(window.id)) continue;
      seen.add(window.id);
      objects.push({
        id: window.id,
        state: rowState(window),
        sizeBytes: size ? size.bytes : null,
        sizeExact: !!(size && size.exact),
        sizeLabel: size ? size.label : '',
      });
    }
    if (!objects.length && !/no large files/i.test(text) && !windows.length) {
      if (!/object id/i.test(text) && !/git lfs/i.test(text)) return { ok: false, error: 'This does not look like the stafftools large files list.' };
    }
    if (!objects.length && windows.length && !/no large files/i.test(text)) {
      return { ok: false, error: 'Object IDs were found, but none looked like list rows.' };
    }
    const next = nextPageUrl(source, pageUrl, org, repo);
    if (!next.ok) return next;
    return { ok: true, objects, nextUrl: next.url, textSample: text.slice(0, 200) };
  }

  function inventoryText(ids) {
    return ids.length ? `${ids.join('\n')}\n` : '';
  }

  function summarizeInventory(objects) {
    const ids = [];
    const seen = new Set();
    let bytes = 0;
    let exact = true;
    let archived = 0;
    for (const item of objects) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      ids.push(item.id);
      if (item.sizeBytes == null) exact = false;
      else {
        bytes += item.sizeBytes;
        if (!item.sizeExact) exact = false;
      }
      if (lower(item.state) === 'archived') archived++;
    }
    return { ids, count: ids.length, bytes, exact, archived, text: inventoryText(ids) };
  }

  const api = {
    ORIGIN, SITE_ORIGIN, STATE_AVAILABLE, STATE_ARCHIVED, DELETE_LABEL, RESTORE_LABEL, actionFor, autoContinues, runIds, runResults, restorableIds, ID_RE, MAX_IDS, MAX_TOTAL_IDS, MAX_INPUT_BYTES, remainingIds,
    DEFAULT_CONFIG, RANGES, RESULT_LABELS, FORBIDDEN_CONFIRM_RE, BENIGN_CONFIRM_RE, MAX_INVENTORY_PAGES, MAX_INVENTORY_OBJECTS,
    norm, lower, isForbiddenAction, findIds, confirmProblem, parseIds, validateRepo, parseRepoLink,
    pageUrl, checkUrl, objectLookupNotFound, targetProblem, mergeConfig, summarize, toCsv,
    parseSizeText, formatBytes, parseInventoryHtml, inventoryText, summarizeInventory, listPageProblem,
  };
  root.LfsCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(globalThis);
