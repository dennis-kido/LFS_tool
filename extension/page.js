// Injected on demand into the isolated world of the stafftools tab.
(function () {
  'use strict';
  if (globalThis.LfsPage) return;
  const C = globalThis.LfsCore;
  const CONTROLS = 'button, input[type="submit"], input[type="button"], a[href], a[role="button"], summary, [role="button"]';
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'SELECT', 'OPTION', 'svg']);

  const docToken = Math.random().toString(36).slice(2) + Date.now().toString(36);
  let observer = null;
  let mutated = false;
  let pending = null; // state for the Delete click issued in this document

  const qsa = (root, sel) => (sel ? Array.from(root.querySelectorAll(sel)) : []);

  function visible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest('[hidden], template')) return false;
    if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true })) {
      return getComputedStyle(el).display === 'contents';
    }
    return el.getClientRects().length > 0 || getComputedStyle(el).display === 'contents';
  }

  function textNodes(root) {
    const out = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === 1) {
          if (SKIP_TAGS.has(n.tagName) || n.hasAttribute('hidden')) return NodeFilter.FILTER_REJECT;
          const cs = getComputedStyle(n);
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

  function controlForbidden(el) {
    return [label(el), el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('name'), el.getAttribute('value')]
      .some((s) => s && C.isForbiddenAction(s));
  }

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
    const els = qsa(document, sel || `${cfg.selectors.flash}, ${cfg.selectors.errorFlash}`).filter(visible);
    return els.filter((el) => !els.some((o) => o !== el && o.contains(el))).map(textOf).filter(Boolean).map((t) => t.slice(0, 300));
  }

  // ---------- page and search ----------

  function findSearch(ctx) {
    const cfg = ctx.config;
    const inputs = qsa(document, cfg.selectors.searchInput).filter((el) => el.tagName === 'INPUT' && visible(el));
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
      for (let el = input.parentElement; el && el !== document.body; el = el.parentElement) {
        buttons = pick(el);
        if (buttons.length) break;
      }
    }
    if (buttons.length !== 1) return { error: buttons.length ? 'More than one Search button found.' : 'Search button not found.' };
    const button = buttons[0];
    const form = button.form || input.form;
    if (form) {
      const method = (button.getAttribute('formmethod') || form.getAttribute('method') || 'get').toLowerCase();
      const override = form.querySelector('input[name="_method"]');
      if (method !== 'get' || override) return { error: 'The search form does not use GET.' };
      const action = button.hasAttribute('formaction') ? button.formAction : form.action;
      if (!C.checkUrl(action, ctx.org, ctx.repo).ok) return { error: 'The search form submits to an unexpected URL.' };
    }
    return { input, button };
  }

  function httpStatus() {
    const nav = performance.getEntriesByType('navigation')[0];
    return (nav && nav.responseStatus) || 0;
  }

  // Returns a failure object, or { search }.
  function checkPage(ctx) {
    const url = C.checkUrl(location.href, ctx.org, ctx.repo);
    if (!url.ok) return { fail: { kind: 'fatal', reason: url.reason } };
    const status = httpStatus();
    if (status === 429 || status >= 500) return { fail: { kind: 'transient', reason: `The page returned HTTP ${status}.` } };
    if (status === 401 || status === 403) return { fail: { kind: 'fatal', reason: `Access denied (HTTP ${status}).` } };
    if (qsa(document, 'input[type="password"]').some(visible)) return { fail: { kind: 'fatal', reason: 'The page asks for a password (login or sudo prompt).' } };
    const search = findSearch(ctx);
    if (search.error) {
      const title = C.norm(document.title).slice(0, 80);
      return { fail: { kind: 'fatal', reason: `Unexpected page${status >= 400 ? ` (HTTP ${status})` : ''}${title ? ` "${title}"` : ''}: ${search.error}` } };
    }
    return { search, url, status };
  }

  function watchMutations() {
    if (observer) observer.disconnect();
    mutated = false;
    observer = new MutationObserver((list) => {
      if (list.some((m) => !(m.type === 'attributes' && m.attributeName && m.attributeName.startsWith('data-lfsx')))) mutated = true;
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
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
    if (row === document.body || row === document.documentElement || row.tagName === 'MAIN') return 'no distinct object row';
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
      const acts = actionControls(el, idEl).filter((a) => labelIs(a, C.DELETE_LABEL) || /^restore\b/i.test(label(a)) || (cfg.selectors.deleteButton && a.matches(cfg.selectors.deleteButton)));
      if (acts.length) return { row: el };
    }
    return stateRow ? { row: stateRow } : { error: 'Found the object ID but could not identify its row and state.' };
  }

  function targetOf(el) {
    const form = el.form || (el.tagName === 'BUTTON' ? el.closest('form') : null);
    const submits = form && ((el.tagName === 'BUTTON' && (el.getAttribute('type') || 'submit').toLowerCase() === 'submit') || (el.tagName === 'INPUT' && el.type === 'submit'));
    if (submits) return { form, url: el.hasAttribute('formaction') ? el.formAction : form.getAttribute('action') ? new URL(form.getAttribute('action'), location.href).href : location.href };
    if (el.tagName === 'A') {
      const href = el.getAttribute('href') || '';
      if (href && !href.startsWith('#') && !/^javascript:/i.test(href)) return { form: null, url: el.href };
    }
    const dataUrl = el.getAttribute('data-url');
    if (dataUrl) return { form: null, url: new URL(dataUrl, location.href).href };
    return { form: null, url: '' };
  }

  function controlProblem(el, ctx) {
    if (controlForbidden(el)) return `"${label(el)}" is a forbidden control`;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return `the "${label(el)}" control is disabled`;
    const { form, url } = targetOf(el);
    if (url) {
      const p = C.targetProblem(url, ctx.org, ctx.repo, ctx.id);
      if (p) return p;
    }
    if (form) {
      for (const f of form.querySelectorAll('input[type="hidden"]')) {
        if (/authenticity|csrf/i.test(f.name)) continue;
        if (C.findIds(f.value).some((x) => x !== ctx.id)) return 'the Delete form refers to a different object ID';
      }
    }
    for (const holder of [el, form, el.closest('[data-confirm], [data-turbo-confirm]')]) {
      if (!holder) continue;
      for (const attr of ['data-confirm', 'data-turbo-confirm', 'data-confirm-text', 'data-confirmation', 'data-confirm-message']) {
        const msg = holder.getAttribute(attr);
        if (msg) {
          const p = C.confirmProblem(msg, ctx.id);
          if (p) return p;
        }
      }
      if (holder.hasAttribute('data-confirm-cancel') && !holder.hasAttribute('data-confirm')) return 'unsupported confirmation type';
    }
    return '';
  }

  function deleteControls(row, idEl, cfg) {
    const list = cfg.selectors.deleteButton ? qsa(row, cfg.selectors.deleteButton).filter(visible) : actionControls(row, idEl);
    return list.filter((el) => labelIs(el, C.DELETE_LABEL));
  }

  function scopeFor(cfg) {
    if (!cfg.selectors.objectsPanel) return document.body;
    const panels = qsa(document, cfg.selectors.objectsPanel).filter(visible);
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
      while (block.parentElement && block.parentElement !== scope && /^(inline|contents)$/.test(getComputedStyle(block).display)) block = block.parentElement;
      const t = textOf(block);
      if (t.length <= 300 && hit(t) && !C.findIds(t).some((x) => x !== ctx.id)) return t;
    }
    return '';
  }

  // Inspect the current document for ctx.id.
  function inspect(ctx) {
    const cfg = ctx.config;
    const page = checkPage(ctx);
    if (page.fail) return { ...page.fail, doc: docToken, pageError: true };
    const base = { doc: docToken, mutated, oid: page.url.oid, flashes: flashes(cfg), errors: flashes(cfg, cfg.selectors.errorFlash) };
    if (!ctx.id) return { ...base, kind: 'ready' };
    if (page.url.oid !== ctx.id) return { ...base, kind: 'wrong_oid', reason: 'The page URL does not show the expected oid.' };

    const scope = scopeFor(cfg);
    let found = [];
    if (scope) found = idElements(scope, cfg);
    else if (qsa(document, cfg.selectors.objectsPanel).filter(visible).length > 1) return { ...base, kind: 'ambiguous', reason: 'More than one objects panel matches the configured selector.' };
    const mine = found.filter((f) => f.id === ctx.id);
    const others = found.filter((f) => f.id !== ctx.id);

    if (!mine.length) {
      if (others.length) return { ...base, kind: 'ambiguous', reason: 'The search result lists other objects but not this ID.' };
      const stray = scope ? states(scope, cfg).filter((s) => cfg.selectors.objectsPanel || (!inChrome(s.el) && page.search.input.compareDocumentPosition(s.el) & Node.DOCUMENT_POSITION_FOLLOWING)) : [];
      if (stray.length) return { ...base, kind: 'ambiguous', reason: 'The page shows an object state but no exact match for this ID.' };
      const nf = notFoundText(ctx, page.search, scope || document.body);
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
    const dels = deleteControls(row, idEl, cfg);
    const res = { ...base, state };
    if (C.lower(state) === C.lower(C.STATE_ARCHIVED)) {
      if (dels.length) return { ...res, kind: 'ambiguous', reason: 'The object is Archived but still has a Delete button.' };
      return { ...res, kind: 'archived' };
    }
    if (C.lower(state) !== C.lower(C.STATE_AVAILABLE)) return { ...res, kind: 'ambiguous', reason: `Unexpected object state "${state.slice(0, 60)}".` };
    if (dels.length !== 1) return { ...res, kind: 'ambiguous', reason: dels.length ? 'More than one Delete button in the object row.' : 'No Delete button in the object row.' };
    const problem = controlProblem(dels[0], ctx);
    if (problem) return { ...res, kind: 'ambiguous', reason: `Refusing to delete: ${problem}.` };
    Object.defineProperty(res, '_control', { value: dels[0], enumerable: false });
    res.kind = 'available';
    return res;
  }

  // ---------- actions ----------

  function search(ctx) {
    const page = checkPage(ctx);
    if (page.fail) return page.fail;
    const { input, button } = page.search;
    if (button.disabled) return { kind: 'fatal', reason: 'The Search button is disabled.' };
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ctx.id);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    if (input.value !== ctx.id) return { kind: 'fatal', reason: 'Could not fill in the search input.' };
    watchMutations();
    button.click();
    return { kind: 'ok', doc: docToken };
  }

  function openDialogs(cfg, extra) {
    let list = qsa(document, cfg.selectors.dialog).filter(visible);
    if (extra && extra.open) list.push(extra);
    list = Array.from(new Set(list));
    return list.filter((d) => !list.some((o) => o !== d && o.contains(d)));
  }

  function nativeResult() {
    const raw = document.documentElement.getAttribute('data-lfsx-native');
    try { return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
  }

  function clickDelete(ctx) {
    if (ctx.mode !== 'delete' || ctx.confirmed !== true) return { kind: 'fatal', reason: 'Delete refused: this run is not a confirmed delete run.' };
    if (ctx.doc !== docToken) return { kind: 'fatal', reason: 'The page changed before Delete was clicked.' };
    if (pending && pending.id === ctx.id) return { kind: 'fatal', reason: 'Delete was already clicked for this object on this page.' };
    const seen = inspect(ctx);
    if (seen.kind !== 'available') return { kind: 'fatal', reason: `Delete refused on re-check: ${seen.reason || seen.kind}` };
    const control = seen._control;
    const details = control.tagName === 'SUMMARY' ? control.parentElement : null;
    pending = { id: ctx.id, before: new Set(openDialogs(ctx.config)), details, control, confirmed: false, errorsBefore: seen.errors };
    watchMutations();
    control.click();
    return { kind: 'ok', doc: docToken };
  }

  function handleDialog(ctx, dialog) {
    const cfg = ctx.config;
    const text = textOf(dialog);
    const p = C.confirmProblem(text, ctx.id);
    if (p) return `Refused confirmation dialog: ${p}.`;
    const fields = qsa(dialog, 'input, textarea, select').filter((f) => visible(f) && !['hidden', 'submit', 'button', 'reset'].includes(f.type));
    if (fields.length) return 'The confirmation dialog asks for input.';
    const wanted = cfg.text.confirmButtons.map(C.lower);
    const list = cfg.selectors.confirmButton ? qsa(dialog, cfg.selectors.confirmButton).filter(visible) : controls(dialog);
    const ok = list.filter((el) => el !== pending.control && wanted.includes(C.lower(label(el))));
    if (ok.length !== 1) {
      // Dialog contents may still be rendering on the first look.
      pending.looks = (pending.looks || 0) + 1;
      if (pending.looks < 4) return '';
      return `Could not identify one confirm button in the dialog: "${text.slice(0, 120)}"`;
    }
    const problem = controlProblem(ok[0], ctx);
    if (problem) return `Refused confirmation dialog: ${problem}.`;
    pending.confirmed = true;
    ok[0].click();
    return '';
  }

  function pollDelete(ctx) {
    const native = nativeResult();
    const out = { doc: docToken, native, confirmed: !!(pending && pending.confirmed) };
    if (native && !native.accepted) return { ...out, kind: 'fatal', reason: `Refused confirmation prompt: ${native.reason}.` };
    if (pending && pending.id === ctx.id && ctx.mode === 'delete' && ctx.confirmed === true) {
      const fresh = openDialogs(ctx.config, pending.details).filter((d) => !pending.before.has(d));
      if (fresh.length && !pending.confirmed) {
        if (fresh.length > 1) return { ...out, kind: 'fatal', reason: 'More than one dialog opened after Delete.' };
        const err = handleDialog(ctx, fresh[0]);
        if (err) return { ...out, kind: 'fatal', reason: err };
        return { ...out, kind: 'waiting', confirmed: pending.confirmed };
      }
      if (fresh.length && pending.confirmed) return { ...out, kind: 'waiting' };
    }
    const seen = inspect(ctx);
    const errors = (seen.errors || []).filter((e) => !(pending && pending.errorsBefore.includes(e)));
    return { ...out, ...seen, errors };
  }

  globalThis.LfsPage = {
    run(action, ctx) {
      try {
        switch (action) {
          case 'inspect': return inspect(ctx);
          case 'search': return search(ctx);
          case 'delete': return clickDelete(ctx);
          case 'pollDelete': return pollDelete(ctx);
          default: return { kind: 'fatal', reason: `Unknown action ${action}` };
        }
      } catch (e) {
        return { kind: 'fatal', reason: `Page script error: ${e && e.message}` };
      }
    },
  };
})();
