// Runs only on the LFS tool website. Passes object IDs or a purge request to the
// extension for the user to review there, and only while the user is clicking
// the matching button. Nothing sent from here can start a run.
(function () {
  'use strict';
  const root = document.documentElement;
  let armed = '';
  let busy = false;

  // Capture runs before the page's own handler, which must hand over synchronously.
  window.addEventListener('click', (e) => {
    const button = e.isTrusted && e.target instanceof Element ? e.target.closest('button#use-deleter, button#purge-continue') : null;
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
        answer({ ok: false, error: 'The extension was updated or reloaded. Reload this page and try again.' });
      } finally {
        busy = false;
      }
    });
  }

  bridge('lfs-deleter:handoff', 'use-deleter', 'lfs-deleter:result', (text) => ({ type: 'handoff', text }));
  bridge('lfs-deleter:purge', 'purge-continue', 'lfs-deleter:purge-result', (detail) => {
    let d = {};
    try { d = JSON.parse(detail) || {}; } catch (err) { /* rejected by the extension */ }
    return { type: 'purgeHandoff', link: d.link, acknowledged: d.acknowledged };
  });

  root.setAttribute('data-lfs-deleter', 'ready');
  root.setAttribute('data-lfs-deleter-purge', 'ready');
})();
