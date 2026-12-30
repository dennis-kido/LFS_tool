// Runs only on the LFS tool website. Passes object IDs to the extension for
// prefilling, and starts a read-only repository list, only while the user is
// clicking the matching button.
(function () {
  'use strict';
  if (globalThis.lfsBridge) return;
  globalThis.lfsBridge = true;
  const root = document.documentElement;
  let armed = '';
  let busy = false;

  // Capture runs before the page's own handler, which must hand over synchronously.
  window.addEventListener('click', (e) => {
    const button = e.isTrusted && e.target instanceof Element ? e.target.closest('button#use-deleter, button#list-objects, button#total-storage') : null;
    if (!button) return;
    armed = button.id;
    setTimeout(() => { armed = ''; }, 0);
  }, true);

  function bridge(event, buttonId, resultEvent, toMessage) {
    const answer = (result) => document.dispatchEvent(new CustomEvent(resultEvent, { detail: JSON.stringify(result) }));
    document.addEventListener(event, async (e) => {
      if (armed !== buttonId || busy || typeof e.detail !== 'string') return;
      armed = '';
      busy = true;
      try {
        answer(await chrome.runtime.sendMessage(toMessage(e.detail)));
      } catch (err) {
        // Left over from before an update; a newer bridge may be handling this.
        if (!chrome.runtime || !chrome.runtime.id) {
          setTimeout(() => {
            if (root.getAttribute('data-lfs-deleter-bridge') === mark) answer({ ok: false, error: 'The extension was updated or reloaded. Reload this page and try again.' });
          }, 1500);
          return;
        }
        answer({ ok: false, error: 'The extension was updated or reloaded. Reload this page and try again.' });
      } finally {
        busy = false;
      }
    });
  }

  const mark = Math.random().toString(36).slice(2);
  bridge('lfs-deleter:handoff', 'use-deleter', 'lfs-deleter:result', (text) => ({ type: 'handoff', text }));
  bridge('lfs-deleter:inventory', 'list-objects', 'lfs-deleter:inventory-result', (detail) => {
    let d = {};
    try { d = JSON.parse(detail) || {}; } catch (err) { /* rejected by the extension */ }
    return { type: 'inventory', link: d.link, kind: 'ids' };
  });
  bridge('lfs-deleter:inventory-size', 'total-storage', 'lfs-deleter:inventory-result', (detail) => {
    let d = {};
    try { d = JSON.parse(detail) || {}; } catch (err) { /* rejected by the extension */ }
    return { type: 'inventory', link: d.link, kind: 'size' };
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'inventoryProgress') return;
    document.dispatchEvent(new CustomEvent('lfs-deleter:inventory-progress', { detail: JSON.stringify(msg) }));
  });

  root.setAttribute('data-lfs-deleter', 'ready');
  root.setAttribute('data-lfs-deleter-inventory', 'ready');
  root.setAttribute('data-lfs-deleter-bridge', mark);
})();
