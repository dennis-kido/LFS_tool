// Runs only on the LFS tool website. On a real click it passes object IDs to the
// extension for prefilling, or asks it to open the purge window. Nothing sent
// from here can start a run.
(function () {
  'use strict';
  if (globalThis.lfsBridge) return;
  globalThis.lfsBridge = true;
  const root = document.documentElement;
  let armed = '';
  let busy = false;

  // Capture runs before the page's own handler, which must hand over synchronously.
  window.addEventListener('click', (e) => {
    const button = e.isTrusted && e.target instanceof Element ? e.target.closest('button#use-deleter, button#open-purge') : null;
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
  bridge('lfs-deleter:open-purge', 'open-purge', 'lfs-deleter:purge-result', () => ({ type: 'openPurge' }));

  root.setAttribute('data-lfs-deleter', 'ready');
  root.setAttribute('data-lfs-deleter-purge', 'window');
  root.setAttribute('data-lfs-deleter-bridge', mark);
})();
