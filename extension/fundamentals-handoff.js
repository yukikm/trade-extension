import { currentLanguage, ready, tr } from './i18n.js';
import './fundamentals-ui.js';

await ready;
document.documentElement.lang = currentLanguage();
document.querySelector('h1').textContent = tr('AI総合分析', 'AI analysis');
const claim = location.hash.slice(1);
if (claim && window !== window.top && document.documentElement.dataset.view === 'fundamentals' &&
    location.protocol === 'chrome-extension:') {
  globalThis.PerpAtlasFundamentals.mount(document.querySelector('main'), { claim });
} else {
  document.querySelector('main').append(tr('対象を選び直してください。', 'Select the target again.'));
}
