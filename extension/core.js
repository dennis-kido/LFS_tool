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
  const MAX_IDS = 500; // per run; longer lists are split into batches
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

  // ---------- Purge all: fixed wording, used only by the dedicated purge mode ----------

  const PURGE = {
    label: 'Purge LFS objects',
    question: "Are you sure you want to remove all LFS objects from this repository's network?",
    cancel: 'Cancel',
    confirm: 'Delete LFS objects',
    acknowledgements: 3,
    requestTtlMs: 15 * 60 * 1000,
  };
  const PURGE_OUTCOMES = {
    not_sent: 'Not submitted',
    reported: 'stafftools reported acceptance',
    error: 'stafftools reported an error',
    unknown: 'Outcome unknown',
  };

  const purgeAskLive = (ask) => !!ask && Date.now() - ask.at < PURGE.requestTtlMs;

  // The purge form must post to a recognisable bulk LFS removal under this repository.
  function purgeTargetProblem(target, org, repo, method) {
    let u;
    try { u = new URL(target); } catch (e) { return 'the purge form has an unreadable target URL'; }
    if (u.origin !== ORIGIN || u.username || u.password) return 'the purge form targets another site';
    const prefix = repoPath(org, repo).toLowerCase() + '/';
    const path = u.pathname.toLowerCase().replace(/\/+$/, '');
    if (!path.startsWith(prefix)) return `the purge form targets a URL outside this repository (${u.pathname})`;
    const rest = path.slice(prefix.length);
    const unclear = `the purge target ${u.pathname}${u.search} is not recognisable as a bulk LFS removal`;
    if (u.search || !/^[a-z_-]+(\/[a-z_-]+)?$/.test(rest)) return unclear;
    const words = rest.split(/[\/_-]+/).filter(Boolean);
    const LFS = /^(large_?files?|lfs|media_blobs?|git_lfs)$/;
    const joined = words.join('_');
    if (!/(^|_)(large_?files?|lfs|media_blobs?)(_|$)/.test(joined) && !LFS.test(rest)) return unclear;
    const REMOVE = ['purge', 'delete', 'destroy', 'remove', 'archive', 'clear', 'wipe', 'erase', 'expunge'];
    const FILLER = ['large', 'file', 'files', 'largefile', 'largefiles', 'lfs', 'git', 'media', 'blob', 'blobs', 'object', 'objects', 'all', 'bulk', 'network', 'data', 'storage', 'contents', 'content'];
    if (words.some((w) => !REMOVE.includes(w) && !FILLER.includes(w))) return unclear;
    if (method !== 'post' && method !== 'delete') return unclear;
    if (!words.some((w) => REMOVE.includes(w)) && method !== 'delete') return unclear;
    return '';
  }

  // Classify what stafftools returned. Success is never inferred from an HTTP status alone.
  function purgeOutcome(res) {
    const messages = res.messages || [];
    const errors = res.errors || [];
    if (res.reason || res.challenge) return 'unknown';
    if (res.status >= 400 || errors.length) return 'error';
    if (!(res.status >= 200 && res.status < 300) || !res.expectedPage) return 'unknown';
    const negative = /\b(fail\w*|error|unable|cannot|can't|couldn't|could not|not|denied|invalid|forbidden|refus\w*|reject\w*|sorry|wrong|try again|unauthori[sz]ed)\b/i;
    if (messages.some((m) => negative.test(norm(m)))) return 'unknown';
    const positive = /\b(purg(ed|ing)|deleted|deleting|removed|removing|archived|archiving|destroyed|queued|enqueued|scheduled|started|initiated|in progress|success\w*)\b/i;
    const subject = /\b(lfs|large files?|objects?|files|purge|deletion|removal)\b/i;
    return messages.some((m) => positive.test(m) && subject.test(m)) ? 'reported' : 'unknown';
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

  // Objects a finished delete run removed, including any whose outcome was not verified.
  function restorableIds(run) {
    if (!run || run.mode !== 'delete' || !['completed', 'stopped'].includes(run.status)) return [];
    return run.results.filter((r) => r.status === 'deleted' || r.status === 'unverified').map((r) => r.id);
  }

  // IDs still to process in a batched list: anything left in an unfinished batch, then later batches.
  function remainingIds(run, queue) {
    if (!queue) return [];
    const left = run && run.batch && run.batch.key === queue.key ? run.ids.slice(run.index) : [];
    return left.concat(queue.later);
  }

  function summarize(run) {
    const counts = {};
    for (const k of Object.keys(RESULT_LABELS)) counts[k] = 0;
    for (const r of run.results) counts[r.status] = (counts[r.status] || 0) + 1;
    let recorded = run.results.length;
    if (run.issue) { counts[run.issue.status]++; recorded++; }
    counts.pending = run.ids.length - recorded;
    return { total: run.ids.length, done: run.index, counts };
  }

  function csvCell(v) {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function toCsv(run) {
    const rows = [['index', 'repository', 'mode', 'object_id', 'result', 'state_before', 'state_after', 'detail', 'timestamp_utc']];
    if (run.mode === 'purge') {
      const p = run.purge || {};
      const detail = [run.message, p.target && `Target: ${p.target}`, p.status && `HTTP ${p.status}`, p.page && `Page: ${p.page}`, ...(p.messages || []), p.excerpt].filter(Boolean).join(' | ');
      rows.push([1, `${run.org}/${run.repo}`, run.mode, '', p.outcome || 'pending', '', '', detail, run.finishedAt || '']);
    }
    run.ids.forEach((id, i) => {
      const r = run.results[i] || (run.issue && run.issue.id === id ? run.issue : { status: 'pending' });
      rows.push([i + 1, `${run.org}/${run.repo}`, run.mode, id, r.status, r.before, r.after, r.detail, r.at]);
    });
    return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
  }

  const api = {
    ORIGIN, SITE_ORIGIN, STATE_AVAILABLE, STATE_ARCHIVED, DELETE_LABEL, RESTORE_LABEL, actionFor, restorableIds, ID_RE, MAX_IDS, MAX_TOTAL_IDS, MAX_INPUT_BYTES, remainingIds,
    DEFAULT_CONFIG, RANGES, RESULT_LABELS, FORBIDDEN_CONFIRM_RE, BENIGN_CONFIRM_RE,
    norm, lower, isForbiddenAction, findIds, confirmProblem, parseIds, validateRepo, parseRepoLink,
    PURGE, PURGE_OUTCOMES, purgeAskLive, purgeTargetProblem, purgeOutcome,
    pageUrl, checkUrl, targetProblem, mergeConfig, summarize, toCsv,
  };
  root.LfsCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(globalThis);
