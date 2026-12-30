// Injected on demand into the isolated world of one background stafftools tab.
// Every search, deletion and restore is a same-origin request from that tab. Responses are
// inspected in a hidden sandboxed frame, so nothing is clicked and no tab navigates.
(function () {
  'use strict';
  if (globalThis.LfsPage) return;
  const C = globalThis.LfsCore;
  const CONTROLS = 'button, input[type="submit"], input[type="button"], a[href], a[role="button"], summary, [role="button"]';
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'SELECT', 'OPTION', 'svg']);

  // The response currently being inspected: { doc, url, status, token, frame, csrf, challenge }.
  let cur = null;
  const doc = () => cur.doc;
  const styleOf = (el) => el.ownerDocument.defaultView.getComputedStyle(el);
  const resolve = (u) => new URL(u, cur.url).href;

  const qsa = (root, sel) => (sel ? Array.from(root.querySelectorAll(sel)) : []);

  function visible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest('[hidden], template')) return false;
    if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true })) {
      return styleOf(el).display === 'contents';
    }
    return el.getClientRects().length > 0 || styleOf(el).display === 'contents';
  }

  function textNodes(root) {
    const out = [];
    const walker = doc().createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === 1) {
          if (SKIP_TAGS.has(n.tagName) || n.hasAttribute('hidden')) return NodeFilter.FILTER_REJECT;
          const cs = styleOf(n);
          if (cs.display === 'none' || cs.visibility === 'hidden') return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_SKIP;
        }
        return n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    while (walker.nextNode()) out.push(walker.currentNode);
    return out;
  }
  const textOf = (el) => C.norm(textNodes(el).map((n) => n.nodeValue).join(' '));

  function label(el) {
    if (el.tagName === 'INPUT') return C.norm(el.value || el.getAttribute('aria-label'));
    return C.norm(el.innerText || el.textContent) || C.norm(el.getAttribute('aria-label') || el.getAttribute('title'));
  }
  const labelIs = (el, want) => C.lower(label(el)) === C.lower(want);

  function controlForbidden(el, mode) {
    return [label(el), el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('name'), el.getAttribute('value')]
      .some((s) => s && C.isForbiddenAction(s, mode));
  }
  const actLabel = (ctx) => (ctx.mode === 'restore' ? C.RESTORE_LABEL : C.DELETE_LABEL);

  function controls(root) {
    const all = qsa(root, CONTROLS).filter(visible);
    return all.filter((el) => !all.some((o) => o !== el && el.contains(o) && el.tagName !== 'SUMMARY'));
  }

  function inFlash(el, cfg) {
    return !!el.closest(`${cfg.selectors.flash}, ${cfg.selectors.errorFlash}`);
  }
  function inDialog(el, cfg) {
    return !!el.closest(cfg.selectors.dialog);
  }
  function inChrome(el) {
    return !!el.closest('nav, body > header, body > footer, aside, .Header, [role="navigation"], [role="banner"], [role="contentinfo"]');
  }

  function flashes(cfg, sel) {
    const els = qsa(doc(), sel || `${cfg.selectors.flash}, ${cfg.selectors.errorFlash}`).filter(visible);
    return els.filter((el) => !els.some((o) => o !== el && o.contains(el))).map(textOf).filter(Boolean).map((t) => t.slice(0, 300));
  }

  // ---------- requests ----------

  const CHALLENGE = 'input[type="password"], input[autocomplete="one-time-code"], input[name="otp"], input[name="app_otp"], input[name="sudo_password"], input[name*="captcha" i], .g-recaptcha, .h-captcha, .cf-turnstile, #challenge-form';
  const CHALLENGE_EMBED = 'iframe[src*="captcha" i]';

  async function request(url, init, ctx) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ctx.config.timing.pageTimeoutMs);
    try {
      const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'follow', ...init, signal: ctl.signal });
      const body = await res.text();
      return { status: res.status, url: res.url, redirected: res.redirected, type: res.headers.get('content-type') || '', mitigated: res.headers.get('cf-mitigated'), body };
    } catch (e) {
      return { failed: ctl.signal.aborted ? 'Timed out waiting for stafftools.' : 'The request to stafftools failed.', timeout: ctl.signal.aborted };
    } finally {
      clearTimeout(timer);
    }
  }

  // A redirect to another site (such as single sign-on) surfaces as a network error.
  async function explainFailure(r, ctx) {
    if (!r.timeout) {
      try {
        const probe = await fetch(C.pageUrl(ctx.org, ctx.repo), { credentials: 'same-origin', cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(ctx.config.timing.pageTimeoutMs) });
        if (probe.type === 'opaqueredirect') return { kind: 'fatal', reason: 'stafftools redirected away from the page (possibly a login redirect). Sign in again, then resume.' };
      } catch (e) { /* still unreachable */ }
    }
    return { kind: 'transient', reason: r.failed };
  }

  function drop() {
    if (cur && cur.frame) cur.frame.remove();
    cur = null;
  }

  // Render a response in an inert frame so layout-based checks still apply.
  const CHALLENGED = { kind: 'fatal', reason: 'stafftools asked for a sign-in, sudo confirmation or security check. Complete it yourself in stafftools, then resume.' };

  async function load(r, ctx, directPost) {
    drop();
    if (r.mitigated) return CHALLENGED;
    const where = C.checkUrl(r.url, ctx.org, ctx.repo);
    if (!where.ok && !directPost) return { kind: 'fatal', reason: where.reason };
    if (r.status === 401 || r.status === 403) return { kind: 'fatal', reason: `Access denied (HTTP ${r.status}). Check that you are signed in to stafftools.` };
    if (r.status === 429 || r.status >= 500) return { kind: 'transient', reason: `stafftools returned HTTP ${r.status}.` };
    if (!/text\/html|application\/xhtml/i.test(r.type)) return { kind: 'fatal', reason: `Unexpected response from stafftools (HTTP ${r.status}, ${r.type || 'no content type'}).` };

    const parsed = new DOMParser().parseFromString(r.body, 'text/html');
    const meta = (n) => { const m = parsed.querySelector(`meta[name="${n}"]`); return m ? m.getAttribute('content') : ''; };
    const csrf = { param: meta('csrf-param') || 'authenticity_token', token: meta('csrf-token') };
    const challenge = !!parsed.querySelector(CHALLENGE_EMBED);
    for (const el of qsa(parsed, 'script, noscript, meta[http-equiv], base, iframe, frame, object, embed, video, audio, link:not([rel~="stylesheet" i])')) el.remove();
    for (const el of qsa(parsed, '[autofocus]')) el.removeAttribute('autofocus');
    for (const el of qsa(parsed, 'img, source')) { el.removeAttribute('src'); el.removeAttribute('srcset'); }
    for (const el of qsa(parsed, '[target], [formtarget]')) { el.removeAttribute('target'); el.removeAttribute('formtarget'); }

    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-same-origin');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('inert', '');
    frame.tabIndex = -1;
    frame.style.cssText = 'all:initial;position:fixed!important;left:-30000px!important;top:0!important;width:1280px!important;height:900px!important;border:0!important;opacity:0!important;pointer-events:none!important;display:block!important;';
    let timer;
    const loaded = new Promise((ok) => {
      frame.addEventListener('load', () => ok(true), { once: true });
      timer = setTimeout(() => ok(false), ctx.config.timing.pageTimeoutMs);
    });
    frame.srcdoc = '<!doctype html>' + parsed.documentElement.outerHTML;
    document.documentElement.appendChild(frame);
    const ready = await loaded;
    clearTimeout(timer);
    if (!ready) {
      frame.remove();
      return { kind: 'transient', reason: 'Timed out loading the page styles.' };
    }
    const d = frame.contentDocument;
    if (!d || !d.body || d.URL !== 'about:srcdoc') {
      frame.remove();
      return { kind: 'fatal', reason: 'Could not inspect the stafftools response in the background.' };
    }
    cur = { doc: d, url: r.url, status: r.status, frame, csrf, challenge, token: Math.random().toString(36).slice(2) + Date.now().toString(36) };
    return null;
  }

  // ---------- page and search ----------

  function formAction(form, button) {
    const raw = button && button.hasAttribute('formaction') ? button.getAttribute('formaction') : form.getAttribute('action');
    return raw ? resolve(raw) : cur.url;
  }
  const formMethod = (form, button) => ((button && button.getAttribute('formmethod')) || form.getAttribute('method') || 'get').toLowerCase();

  function findSearch(ctx) {
    const cfg = ctx.config;
    const inputs = qsa(doc(), cfg.selectors.searchInput).filter((el) => el.tagName === 'INPUT' && visible(el));
    if (inputs.length !== 1) return { error: inputs.length ? 'More than one search input found.' : 'Search input "Object ID" not found.' };
    const input = inputs[0];
    const isSearch = (el) => labelIs(el, cfg.text.searchButton) && !controlForbidden(el);
    const pick = (root) => (cfg.selectors.searchButton ? qsa(root, cfg.selectors.searchButton).filter(visible) : controls(root)).filter(isSearch);
    let buttons = [];
    if (input.form) {
      buttons = pick(input.form);
      if (!buttons.length && !cfg.selectors.searchButton) buttons = Array.from(input.form.elements).filter((el) => el.matches(CONTROLS) && visible(el) && isSearch(el));
    }
    if (!buttons.length) {
      for (let el = input.parentElement; el && el !== doc().body; el = el.parentElement) {
        buttons = pick(el);
        if (buttons.length) break;
      }
    }
    if (buttons.length !== 1) return { error: buttons.length ? 'More than one Search button found.' : 'Search button not found.' };
    const button = buttons[0];
    const form = button.form || input.form;
    if (form) {
      if (formMethod(form, button) !== 'get' || form.querySelector('input[name="_method"]')) return { error: 'The search form does not use GET.' };
      if (!C.checkUrl(formAction(form, button), ctx.org, ctx.repo).ok) return { error: 'The search form submits to an unexpected URL.' };
    }
    return { input, button, form };
  }

  function searchUrl(search, ctx) {
    const { input, button, form } = search;
    if (!form || input.form !== form) return C.pageUrl(ctx.org, ctx.repo, ctx.id);
    input.value = ctx.id;
    const u = new URL(formAction(form, button));
    u.search = new URLSearchParams(formFields(form, isSubmit(button) ? button : null).fields).toString();
    u.hash = '';
    return u.href;
  }

  const challenged = () => cur.challenge || qsa(doc(), CHALLENGE).some(visible);

  // Returns a failure object, or { search }.
  function checkPage(ctx) {
    if (challenged()) return { fail: CHALLENGED };
    const url = C.checkUrl(cur.url, ctx.org, ctx.repo);
    if (!url.ok) return { fail: { kind: 'fatal', reason: url.reason } };
    const status = cur.status;
    const search = findSearch(ctx);
    if (search.error) {
      const title = C.norm(doc().title).slice(0, 80);
      return { fail: { kind: 'fatal', reason: `Unexpected page${status >= 400 ? ` (HTTP ${status})` : ''}${title ? ` "${title}"` : ''}: ${search.error}` } };
    }
    return { search, url, status };
  }

  // ---------- object rows ----------

  function stateRe(cfg) {
    const esc = cfg.text.stateLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[\\s|,;(·•])${esc}\\s*:\\s*(.*)$`, 'is');
  }

  function cleanState(s) {
    return C.norm(String(s).split(/\s*[|·•;]\s*|\s{2,}|\n/)[0]).replace(/[.,]$/, '');
  }

  // Find "State: X" markers inside root.
  function states(root, cfg) {
    if (cfg.selectors.objectState) {
      const re = stateRe(cfg);
      return qsa(root, cfg.selectors.objectState).filter(visible).map((el) => {
        const t = textOf(el);
        const m = t.match(re);
        return { el, value: C.norm(m ? m[1] : t) };
      });
    }
    const re = stateRe(cfg);
    const nodes = textNodes(root);
    const out = [];
    nodes.forEach((n, i) => {
      const el = n.parentElement;
      if (inFlash(el, cfg)) return;
      let raw = n.nodeValue.trim();
      // "<b>State</b>: Available"
      if (raw.startsWith(':') && i > 0 && C.lower(nodes[i - 1].nodeValue) === C.lower(cfg.text.stateLabel)) raw = `${cfg.text.stateLabel}${raw}`;
      const m = raw.match(re);
      if (m) {
        let value = cleanState(m[1]);
        if (!value && nodes[i + 1]) {
          const next = nodes[i + 1];
          const holder = next.parentElement;
          value = holder !== el && !holder.contains(el) && textOf(holder).length <= 40 ? textOf(holder) : cleanState(next.nodeValue.trim());
        }
        out.push({ el, value });
      }
    });
    return out;
  }

  function idElements(root, cfg) {
    const out = [];
    const consider = (el) => {
      const t = C.norm(el.textContent);
      if (!/^[0-9a-f]{64}$/i.test(t)) return;
      if (Array.from(el.children).some((c) => C.norm(c.textContent) === t)) return;
      if (!visible(el) || inFlash(el, cfg) || inDialog(el, cfg)) return;
      out.push({ el, id: t.toLowerCase() });
    };
    if (cfg.selectors.objectId) qsa(root, cfg.selectors.objectId).forEach(consider);
    else {
      const seen = new Set();
      for (const n of textNodes(root)) {
        if (!/[0-9a-f]{8}/i.test(n.nodeValue)) continue;
        let el = n.parentElement;
        for (let up = 0; el && up < 2 && root.contains(el); up++, el = el.parentElement) {
          if (!seen.has(el)) { seen.add(el); consider(el); }
        }
      }
    }
    return out;
  }

  function actionControls(row, idEl) {
    return controls(row).filter((el) => !el.contains(idEl) && !idEl.contains(el));
  }

  function rowProblem(row, id, search, cfg, heuristic) {
    if (row === doc().body || row === doc().documentElement || row.tagName === 'MAIN') return 'no distinct object row';
    if (row.contains(search.input) || row.contains(search.button)) return 'the object row encloses the search form';
    const text = textOf(row);
    if (C.findIds(text).some((x) => x !== id)) return 'the object row contains another object ID';
    if (states(row, cfg).length > 1) return 'the object row has more than one state';
    if (/danger zone/i.test(text)) return 'the object row encloses the Danger Zone';
    for (const el of controls(row)) {
      const l = C.lower(label(el));
      if (heuristic && /^[←<«‹\s]*back$/.test(l)) return 'the object row encloses the Back link';
      if (controlForbidden(el) && !/^restore\b/.test(l)) return `the object row contains a "${label(el)}" control`;
      if (/^restore\b.*\b(objects|files|all)\b/.test(l)) return `the object row contains a "${label(el)}" control`;
    }
    return '';
  }

  function hasObjectsHeading(row) {
    return qsa(row, 'h1, h2, h3, h4, h5, h6, .Box-title, [role="heading"]').some((h) => /^objects\b/i.test(textOf(h)));
  }

  function findRow(idEl, id, search, cfg) {
    if (cfg.selectors.objectRow) {
      const row = idEl.closest(cfg.selectors.objectRow);
      if (!row) return { error: 'The object ID is not inside the configured row selector.' };
      const p = rowProblem(row, id, search, cfg);
      return p ? { error: `Unsafe object row: ${p}.` } : { row };
    }
    let stateRow = null;
    for (let el = idEl.parentElement; el; el = el.parentElement) {
      if (rowProblem(el, id, search, cfg, true) || hasObjectsHeading(el)) break;
      if (!states(el, cfg).length) continue;
      if (!stateRow) stateRow = el;
      const acts = actionControls(el, idEl).filter((a) => labelIs(a, C.DELETE_LABEL) || /^restore\b/i.test(label(a)) || [cfg.selectors.deleteButton, cfg.selectors.restoreButton].some((sel) => sel && a.matches(sel)));
      if (acts.length) return { row: el };
    }
    return stateRow ? { row: stateRow } : { error: 'Found the object ID but could not identify its row and state.' };
  }

  function isSubmit(el) {
    return (el.tagName === 'BUTTON' && (el.getAttribute('type') || 'submit').toLowerCase() === 'submit') || (el.tagName === 'INPUT' && el.type === 'submit');
  }

  // The exact fields a browser would send for this form and submit button.
  function formFields(form, submitter) {
    const fields = [];
    let hasFile = false;
    for (const [k, v] of new FormData(form).entries()) {
      if (typeof v === 'string') fields.push([k, v]);
      else if (v.size) hasFile = true;
    }
    if (submitter && submitter.name) {
      // Keep the submitter in document order.
      const marker = doc().createElement('input');
      marker.type = 'hidden';
      marker.name = submitter.name;
      marker.value = submitter.getAttribute('value') || '';
      if (submitter.hasAttribute('form')) marker.setAttribute('form', submitter.getAttribute('form'));
      submitter.after(marker);
      const all = Array.from(new FormData(form).entries()).filter(([, v]) => typeof v === 'string');
      marker.remove();
      return { fields: all, hasFile };
    }
    return { fields, hasFile };
  }

  function targetOf(el) {
    const form = el.form || null;
    if (form && isSubmit(el)) return { form, url: formAction(form, el) };
    if (el.tagName === 'A') {
      const href = el.getAttribute('href') || '';
      if (href && !href.startsWith('#') && !/^javascript:/i.test(href)) return { form: null, url: resolve(href) };
    }
    const dataUrl = el.getAttribute('data-url');
    if (dataUrl) return { form: null, url: resolve(dataUrl) };
    return { form: null, url: '' };
  }

  const CONFIRM_ATTRS = ['data-confirm', 'data-turbo-confirm', 'data-confirm-text', 'data-confirmation', 'data-confirm-message'];

  // Screen confirmations declared on the control. Returns { problem, confirmed }.
  function screenConfirm(el, form, ctx) {
    let confirmed = false;
    const holders = new Set([el, form, el.closest(CONFIRM_ATTRS.map((a) => `[${a}]`).join(','))].filter(Boolean));
    for (const holder of holders) {
      for (const attr of CONFIRM_ATTRS) {
        const msg = holder.getAttribute(attr);
        if (!msg) continue;
        const p = C.confirmProblem(msg, ctx.id, ctx.mode);
        if (p) return { problem: p };
        confirmed = true;
      }
      if (holder.hasAttribute('data-confirm-cancel') && !holder.hasAttribute('data-confirm')) return { problem: 'unsupported confirmation type' };
      const code = holder.getAttribute(holder === el ? 'onclick' : 'onsubmit') || '';
      if (/\bprompt\s*\(/.test(code)) return { problem: 'the confirmation prompt asks for typed input' };
      if (/\bconfirm\s*\(/.test(code)) {
        const m = code.match(/\bconfirm\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1\s*\)/s);
        if (!m || m[2].includes('${')) return { problem: 'could not read the confirmation prompt' };
        const p = C.confirmProblem(m[2].replace(/\\(.)/g, '$1'), ctx.id, ctx.mode);
        if (p) return { problem: p };
        confirmed = true;
      }
    }
    return { problem: '', confirmed };
  }

  function controlProblem(el, ctx) {
    if (controlForbidden(el, ctx.mode)) return `"${label(el)}" is a forbidden control`;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return `the "${label(el)}" control is disabled`;
    const { form, url } = targetOf(el);
    if (url) {
      const p = C.targetProblem(url, ctx.org, ctx.repo, ctx.id, ctx.mode);
      if (p) return p;
    }
    if (form) {
      for (const f of form.querySelectorAll('input[type="hidden"]')) {
        if (/authenticity|csrf/i.test(f.name)) continue;
        if (C.findIds(f.value).some((x) => x !== ctx.id)) return `the ${actLabel(ctx)} form refers to a different object ID`;
      }
    }
    return screenConfirm(el, form, ctx).problem;
  }

  // Build the request that submitting this control would send, or null if it submits nothing.
  function submission(el, ctx) {
    const { form, url } = targetOf(el);
    if (form) {
      if (formMethod(form, el) !== 'post') return { problem: `the ${actLabel(ctx)} form does not use POST` };
      const { fields, hasFile } = formFields(form, el);
      if (ctx.mode === 'restore' && fields.some(([k, v]) => (k === '_method' && v.toLowerCase() === 'delete') || (!/authenticity|csrf/i.test(k) && /^(delete|destroy|archive|purge|restore_all|all)$/i.test(v)))) return { problem: 'the Restore form carries a destructive or bulk value' };
      if (hasFile) return { problem: `the ${actLabel(ctx)} form contains a file` };
      const enctype = (el.getAttribute('formenctype') || form.getAttribute('enctype') || 'application/x-www-form-urlencoded').toLowerCase();
      if (enctype !== 'application/x-www-form-urlencoded' && enctype !== 'multipart/form-data') return { problem: `unsupported form encoding ${enctype}` };
      return { url, fields, enctype, form, confirmed: screenConfirm(el, form, ctx).confirmed };
    }
    const method = (el.getAttribute('data-method') || el.getAttribute('data-turbo-method') || '').toLowerCase();
    if (url && ['post', 'delete', 'put', 'patch'].includes(method)) {
      if (ctx.mode === 'restore' && method === 'delete') return { problem: 'the Restore link uses the DELETE method' };
      if (!cur.csrf.token) return { problem: `the page has no CSRF token for this ${actLabel(ctx)} link` };
      const fields = [[cur.csrf.param, cur.csrf.token]];
      if (method !== 'post') fields.unshift(['_method', method]);
      return { url, fields, enctype: 'application/x-www-form-urlencoded', confirmed: screenConfirm(el, null, ctx).confirmed };
    }
    return null;
  }

  // The confirmation dialog a Delete control would open, found without running page scripts.
  function linkedDialog(el) {
    if (el.tagName === 'SUMMARY' && el.parentElement && el.parentElement.tagName === 'DETAILS') return el.parentElement;
    for (const attr of ['data-show-dialog-id', 'popovertarget', 'commandfor', 'aria-controls', 'data-dialog-id', 'data-target', 'data-bs-target', 'href']) {
      const v = (el.getAttribute(attr) || '').trim();
      if (!v || (attr === 'href' && !v.startsWith('#'))) continue;
      const found = doc().getElementById(v.replace(/^#/, ''));
      if (found && !found.contains(el)) return found.tagName === 'DIALOG' || found.matches('[role="dialog"], [role="alertdialog"]') || attr !== 'aria-controls' ? found : null;
    }
    const code = el.getAttribute('onclick') || '';
    const m = code.match(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/);
    return m ? doc().getElementById(m[1]) : null;
  }

  function dialogSubmission(trigger, dialog, ctx) {
    const cfg = ctx.config;
    const inner = dialog.matches('dialog, details, [role="dialog"], [role="alertdialog"]') ? dialog : dialog.querySelector('dialog, [role="dialog"], [role="alertdialog"]') || dialog;
    // Reveal the dialog inside the inert frame while reading it.
    const saved = [];
    for (let n = inner; n && n !== doc().documentElement; n = n.parentElement) {
      saved.push([n, n.getAttribute('style'), n.getAttribute('hidden'), n.getAttribute('open')]);
      n.removeAttribute('hidden');
      if (n.tagName === 'DIALOG' || n.tagName === 'DETAILS') n.setAttribute('open', '');
      if (styleOf(n).display === 'none') n.style.setProperty('display', 'block', 'important');
      if (styleOf(n).visibility === 'hidden') n.style.setProperty('visibility', 'visible', 'important');
    }
    try {
      const text = textOf(inner);
      const p = C.confirmProblem(text, ctx.id, ctx.mode);
      if (p) return { problem: `confirmation dialog refused: ${p}` };
      const fields = qsa(inner, 'input, textarea, select').filter((f) => visible(f) && !['hidden', 'submit', 'button', 'reset'].includes(f.type));
      if (fields.length) return { problem: 'the confirmation dialog asks for input' };
      const wanted = (ctx.mode === 'restore' ? cfg.text.restoreConfirmButtons : cfg.text.confirmButtons).map(C.lower);
      const list = cfg.selectors.confirmButton ? qsa(inner, cfg.selectors.confirmButton).filter(visible) : controls(inner);
      const ok = list.filter((el) => el !== trigger && wanted.includes(C.lower(label(el))));
      if (ok.length !== 1) return { problem: `could not identify one confirm button in the dialog "${text.slice(0, 120)}"` };
      const problem = controlProblem(ok[0], ctx);
      if (problem) return { problem: `confirmation dialog refused: ${problem}` };
      const sub = submission(ok[0], ctx);
      if (!sub) return { problem: 'the confirm button in the dialog has no form to submit' };
      return sub.problem ? sub : { ...sub, confirmed: true };
    } finally {
      for (const [n, ...vals] of saved) ['style', 'hidden', 'open'].forEach((a, i) => (vals[i] == null ? n.removeAttribute(a) : n.setAttribute(a, vals[i])));
    }
  }

  // Identifies a request regardless of its CSRF token.
  function signature(url, fields) {
    const u = new URL(url);
    const kept = fields.filter(([k]) => !/authenticity|csrf/i.test(k)).map(([k, v]) => `${k}=${v}`).sort();
    return `${u.pathname.replace(/\/+$/, '')}?${u.search}|${kept.join('&')}`;
  }

  // True when the same request backs a bulk or destructive control elsewhere on the page.
  function sharesBulkTarget(plan, row) {
    const mine = signature(plan.url, plan.fields);
    return qsa(doc(), 'form').some((form) => {
      if (form === plan.form || row.contains(form)) return false;
      const subs = Array.from(form.elements).filter((el) => el.matches(CONTROLS) && isSubmit(el));
      return (subs.length ? subs : [null]).some((b) => {
        const text = `${b ? C.norm(b.value || b.textContent) : ''} ${C.norm(form.textContent)}`;
        if (!/purge|restore/i.test(text) || (b && labelIs(b, C.RESTORE_LABEL) && !/danger zone/i.test(text))) return false;
        return signature(formAction(form, b), formFields(form, b).fields) === mine;
      });
    });
  }

  // No mode may send the request behind the Purge LFS objects control, whatever its URL.
  function sharesPurgeTarget(plan) {
    const mine = signature(plan.url, plan.fields);
    return qsa(doc(), CONTROLS).some((b) => {
      if (!b.form || !isSubmit(b)) return false;
      const name = C.lower(b.tagName === 'INPUT' ? b.value : b.textContent);
      if (name !== 'delete lfs objects' && name !== 'purge lfs objects') return false;
      return signature(formAction(b.form, b), formFields(b.form, b).fields) === mine;
    });
  }

  function planAction(el, ctx, row) {
    const problem = controlProblem(el, ctx);
    if (problem) return { problem };
    let sub = submission(el, ctx);
    const dialog = sub ? null : linkedDialog(el);
    if (dialog) sub = dialogSubmission(el, dialog, ctx);
    if (!sub) return { problem: `the ${actLabel(ctx)} control has no form that can be submitted in the background` };
    if (!sub.problem && ctx.mode === 'restore' && sharesBulkTarget(sub, row)) return { problem: 'the Restore control submits the same request as a bulk action on this page' };
    if (!sub.problem && sharesPurgeTarget(sub)) return { problem: `the ${actLabel(ctx)} control submits the same request as the Purge LFS objects action` };
    return sub;
  }

  function labelled(row, idEl, sel, want) {
    const list = sel ? qsa(row, sel).filter(visible) : actionControls(row, idEl);
    return list.filter((el) => labelIs(el, want));
  }

  function scopeFor(cfg) {
    if (!cfg.selectors.objectsPanel) return doc().body;
    const panels = qsa(doc(), cfg.selectors.objectsPanel).filter(visible);
    return panels.length === 1 ? panels[0] : null;
  }

  function notFoundText(ctx, search, scope) {
    const cfg = ctx.config;
    const pats = cfg.text.notFound.map(C.lower);
    const hit = (t) => pats.some((p) => C.lower(t).includes(p));
    const flash = flashes(cfg).find(hit);
    if (flash) return flash;
    for (const n of textNodes(scope)) {
      const el = n.parentElement;
      if (!cfg.selectors.objectsPanel) {
        if (inChrome(el) || !(search.input.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      }
      if (el.closest('button, summary, label, option')) continue;
      let block = el;
      while (block.parentElement && block.parentElement !== scope && /^(inline|contents)$/.test(styleOf(block).display)) block = block.parentElement;
      const t = textOf(block);
      if (t.length <= 300 && hit(t) && !C.findIds(t).some((x) => x !== ctx.id)) return t;
    }
    return '';
  }

  // Inspect the current document for ctx.id.
  function inspect(ctx) {
    const cfg = ctx.config;
    const page = checkPage(ctx);
    if (page.fail) {
      const missing = C.objectLookupNotFound(cur.status, doc().title, textOf(doc().body), cur.url, ctx.org, ctx.repo, ctx.id);
      if (missing) return { kind: 'not_found', reason: missing };
      return page.fail;
    }
    const base = { doc: cur.token, oid: page.url.oid, flashes: flashes(cfg), errors: flashes(cfg, cfg.selectors.errorFlash) };
    if (!ctx.id) return { ...base, kind: 'ready' };
    if (page.url.oid !== ctx.id) return { ...base, kind: 'wrong_oid', reason: 'The page URL does not show the expected oid.' };

    const scope = scopeFor(cfg);
    let found = [];
    if (scope) found = idElements(scope, cfg);
    else if (qsa(doc(), cfg.selectors.objectsPanel).filter(visible).length > 1) return { ...base, kind: 'ambiguous', reason: 'More than one objects panel matches the configured selector.' };
    const mine = found.filter((f) => f.id === ctx.id);
    const others = found.filter((f) => f.id !== ctx.id);

    if (!mine.length) {
      if (others.length) return { ...base, kind: 'ambiguous', reason: 'The search result lists other objects but not this ID.' };
      const stray = scope ? states(scope, cfg).filter((s) => cfg.selectors.objectsPanel || (!inChrome(s.el) && page.search.input.compareDocumentPosition(s.el) & Node.DOCUMENT_POSITION_FOLLOWING)) : [];
      if (stray.length) return { ...base, kind: 'ambiguous', reason: 'The page shows an object state but no exact match for this ID.' };
      const nf = notFoundText(ctx, page.search, scope || doc().body);
      if (nf) return { ...base, kind: 'not_found', reason: nf };
      if (base.errors.length) return { ...base, kind: 'transient', reason: `Error on page: ${base.errors[0]}` };
      if (cfg.emptyResultIsNotFound && page.status < 400) return { ...base, kind: 'not_found', reason: 'Empty search result.' };
      return { ...base, kind: 'ambiguous', reason: 'The object was not shown and no known "not found" message was recognised.' };
    }
    if (others.length) return { ...base, kind: 'ambiguous', reason: 'The search result lists more than one object.' };

    const rows = [];
    for (const f of mine) {
      const link = f.el.closest('a[href]');
      if (link && C.findIds(link.getAttribute('href')).some((x) => x !== ctx.id)) return { ...base, kind: 'ambiguous', reason: 'The object link points to a different ID.' };
      const r = findRow(f.el, ctx.id, page.search, cfg);
      if (r.error) return { ...base, kind: 'ambiguous', reason: r.error };
      if (!rows.some((x) => x.row === r.row)) rows.push({ row: r.row, idEl: f.el });
    }
    if (rows.length !== 1) return { ...base, kind: 'ambiguous', reason: 'More than one row matches this ID.' };
    const { row, idEl } = rows[0];
    const st = states(row, cfg);
    if (st.length !== 1 || !st[0].value) return { ...base, kind: 'ambiguous', reason: 'Could not read a single state for this object.' };
    const state = st[0].value;
    const dels = labelled(row, idEl, cfg.selectors.deleteButton, C.DELETE_LABEL);
    const res = { ...base, state };
    const withPlan = (list, kind) => {
      const L = actLabel(ctx);
      if (list.length !== 1) return { ...res, kind: 'ambiguous', reason: list.length ? `More than one ${L} button in the object row.` : `No ${L} button in the object row.` };
      const plan = planAction(list[0], ctx, row);
      if (plan.problem) return { ...res, kind: 'ambiguous', reason: `Refusing to ${L.toLowerCase()}: ${plan.problem}.` };
      Object.defineProperty(res, '_plan', { value: plan, enumerable: false });
      res.kind = kind;
      return res;
    };
    const restoring = ctx.mode === 'restore';
    const rests = restoring ? labelled(row, idEl, cfg.selectors.restoreButton, C.RESTORE_LABEL) : [];
    if (C.lower(state) === C.lower(C.STATE_ARCHIVED)) {
      if (dels.length) return { ...res, kind: 'ambiguous', reason: 'The object is Archived but still has a Delete button.' };
      return restoring ? withPlan(rests, 'archived') : { ...res, kind: 'archived' };
    }
    if (C.lower(state) !== C.lower(C.STATE_AVAILABLE)) return { ...res, kind: 'ambiguous', reason: `Unexpected object state "${state.slice(0, 60)}".` };
    if (restoring) {
      if (rests.length) return { ...res, kind: 'ambiguous', reason: 'The object is Available but still has a Restore button.' };
      return { ...res, kind: 'available' };
    }
    return withPlan(dels, 'available');
  }

  // ---------- actions ----------

  async function get(url, ctx) {
    const r = await request(url, { method: 'GET', headers: { Accept: 'text/html' } }, ctx);
    if (r.failed) { drop(); return explainFailure(r, ctx); }
    return load(r, ctx);
  }

  async function open(ctx) {
    return (await get(C.pageUrl(ctx.org, ctx.repo), ctx)) || inspect({ ...ctx, id: null });
  }

  // Read-only walk of the unfiltered large_files list. Nothing is clicked or submitted.
  async function listPage(ctx) {
    const url = ctx.url || C.pageUrl(ctx.org, ctx.repo);
    const problem = C.listPageProblem(url, ctx.org, ctx.repo);
    if (problem) return { kind: 'fatal', reason: problem };
    const r = await request(url, { method: 'GET', headers: { Accept: 'text/html' } }, ctx);
    if (r.failed) { drop(); return explainFailure(r, ctx); }
    if (r.mitigated) return CHALLENGED;
    const where = C.checkUrl(r.url, ctx.org, ctx.repo);
    if (!where.ok) return { kind: 'fatal', reason: where.reason };
    if (where.oid) return { kind: 'fatal', reason: 'The list request opened an object search instead of the full list.' };
    if (r.status === 401 || r.status === 403) return { kind: 'fatal', reason: `Access denied (HTTP ${r.status}). Check that you are signed in to stafftools.` };
    if (r.status === 429 || r.status >= 500) return { kind: 'transient', reason: `stafftools returned HTTP ${r.status}.` };
    if (!/text\/html|application\/xhtml/i.test(r.type)) return { kind: 'fatal', reason: `Unexpected response from stafftools (HTTP ${r.status}, ${r.type || 'no content type'}).` };
    const parsed = C.parseInventoryHtml(r.body, r.url, ctx.org, ctx.repo, { requireSize: !!ctx.requireSize });
    if (!parsed.ok) return { kind: 'fatal', reason: parsed.error };
    return { kind: 'listed', objects: parsed.objects, nextUrl: parsed.nextUrl, url: r.url };
  }

  async function search(ctx) {
    if (!cur || checkPage(ctx).fail) {
      const opened = await open(ctx);
      if (opened.kind !== 'ready') return opened;
    }
    const url = searchUrl(checkPage(ctx).search, ctx);
    const where = C.checkUrl(url, ctx.org, ctx.repo);
    if (!where.ok || where.oid !== ctx.id) return { kind: 'fatal', reason: 'The search form does not lead to the expected ?oid= URL.' };
    const fail = await get(url, ctx);
    if (fail) return fail;
    const seen = inspect(ctx);
    if (seen.kind === 'wrong_oid') return { kind: 'fatal', reason: 'Searching did not return the expected ?oid= URL.' };
    return seen;
  }

  // Results carry `sent` so the caller knows whether the request left the browser.
  async function submitAction(ctx) {
    const refuse = (reason) => ({ kind: 'fatal', sent: false, reason });
    const act = C.actionFor(ctx.mode);
    if (!act || ctx.confirmed !== true) return refuse('Refused: this run is not a confirmed delete or restore run.');
    if (!cur || ctx.doc !== cur.token) return refuse('The inspected page is no longer available. Nothing was submitted.');
    const seen = inspect(ctx);
    if (seen.kind !== act.from || !seen._plan) return refuse(`${act.label} refused on re-check: ${seen.reason || seen.kind}`);
    const plan = seen._plan;
    const referrer = cur.url;
    const errorsBefore = seen.errors;
    let body;
    if (plan.enctype === 'multipart/form-data') {
      body = new FormData();
      for (const [k, v] of plan.fields) body.append(k, v);
    } else body = new URLSearchParams(plan.fields);
    drop(); // each inspected page can be submitted at most once

    const r = await request(plan.url, { method: 'POST', body, referrer, headers: { Accept: 'text/html' } }, ctx);
    const out = (o) => ({ sent: true, confirmed: !!plan.confirmed, ...o });
    if (r.failed) {
      const why = await explainFailure(r, ctx);
      return out(why.kind === 'fatal' ? why : { kind: 'unknown', reason: why.reason });
    }
    if (r.status === 204 || r.status === 205) return out({ kind: 'done' });
    // A reply served straight from the form's own URL is only scanned; verification decides.
    const direct = !r.redirected;
    const fail = await load(r, ctx, direct);
    if (fail) return out(fail.kind === 'fatal' ? fail : { kind: 'unknown', reason: fail.reason });
    let after;
    if (direct) {
      after = challenged() ? CHALLENGED : { flashes: flashes(ctx.config), errors: flashes(ctx.config, ctx.config.selectors.errorFlash) };
      drop();
    } else after = inspect(ctx);
    if (after.kind === 'fatal') return out(after);
    const errors = (after.errors || []).filter((e) => !errorsBefore.includes(e));
    if (r.status >= 400) errors.unshift(`stafftools returned HTTP ${r.status}.`);
    return out({ kind: 'done', flashes: after.flashes || [], errors });
  }

  let queue = Promise.resolve();
  globalThis.LfsPage = {
    run(action, ctx) {
      const job = queue.then(async () => {
        try {
          if (location.origin !== C.ORIGIN) return { kind: 'fatal', sent: false, reason: 'The background tab left stafftools.' };
          switch (action) {
            case 'open': return await open(ctx);
            case 'search': return await search(ctx);
            case 'list': return await listPage(ctx);
            case 'submit': return await submitAction(ctx);
            default: return { kind: 'fatal', sent: false, reason: `Unknown action ${action}` };
          }
        } catch (e) {
          return { kind: 'fatal', sent: action === 'submit' && !cur, reason: `Page script error: ${e && e.message}` };
        }
      });
      queue = job;
      return job;
    },
  };
})();
