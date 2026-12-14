import { tr } from './i18n.js';

// Chrome suppresses native confirmation prompts in cross-origin frames.
// Keep destructive actions explicit, with Cancel focused by default.
export function confirmAction(message, action) {
  if (!globalThis.PerpAtlasDetail) return window.confirm(message);
  const dialog = document.createElement('dialog');
  dialog.className = 'panel-confirm';
  dialog.setAttribute('aria-labelledby', 'confirm-message');
  const prompt = document.createElement('p');
  prompt.id = 'confirm-message';
  prompt.textContent = message;
  const cancel = document.createElement('button');
  cancel.textContent = tr('キャンセル', 'Cancel');
  cancel.onclick = () => dialog.close();
  const proceed = document.createElement('button');
  proceed.textContent = action ?? tr('削除する', 'Delete');
  proceed.onclick = event => { if (event.isTrusted) dialog.close('yes'); };
  dialog.append(prompt, cancel, proceed);
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'yes');
    };
    dialog.showModal();
    cancel.focus();
  });
}
