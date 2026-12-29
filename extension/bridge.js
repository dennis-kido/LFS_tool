// Runs only on the LFS tool website. Passes object IDs to the extension for
// prefilling, and only while the user is clicking the handoff button.
(function () {
  'use strict';
  const root = document.documentElement;
  let armed = false;
  let busy = false;

  // Capture runs before the page's own handler, which must hand over synchronously.
  window.addEventListener('click', (e) => {
    const button = e.isTrusted && e.target instanceof Element ? e.target.closest('button#use-deleter') : null;
    if (!button) return;
    armed = true;
    setTimeout(() => { armed = false; }, 0);
  }, true);

  const answer = (result) => document.dispatchEvent(new CustomEvent('lfs-deleter:result', { detail: JSON.stringify(result) }));

  document.addEventListener('lfs-deleter:handoff', async (e) => {
    if (!armed || busy || typeof e.detail !== 'string') return;
    armed = false;
    busy = true;
    try {
      answer(await chrome.runtime.sendMessage({ type: 'handoff', text: e.detail }));
    } catch (err) {
      answer({ ok: false, error: 'The extension was updated or reloaded. Reload this page and try again.' });
    } finally {
      busy = false;
    }
  });

  root.setAttribute('data-lfs-deleter', 'ready');
})();
