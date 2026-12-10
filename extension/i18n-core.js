// Shared by the MV3 worker, extension pages and isolated content scripts.
// The setting belongs to the extension, never to an exchange's website.
(() => {
  if (globalThis.PerpAtlasI18n) return;
  const key = 'perp-atlas/language';
  const api = globalThis.chrome;
  const demo = typeof location !== 'undefined' && !api?.runtime?.id && (
    (location.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(location.hostname)) ||
    (typeof document !== 'undefined' && document.documentElement?.hasAttribute('data-replay-only'))
  );
  // A tab can override getUILanguage independently of the MV3 worker.
  // Use the locale that Chrome selected for the extension in both contexts.
  const ui = api?.i18n?.getMessage?.('@@ui_locale') || api?.i18n?.getUILanguage?.() || (demo ? navigator.language : 'ja');
  const defaultLanguage = /^ja(?:[-_]|$)/i.test(ui) ? 'ja' : 'en';
  const valid = value => value === 'en' || value === 'ja';
  let language = defaultLanguage;
  async function read() {
    try {
      const value = demo ? localStorage.getItem(key) : (await api?.storage?.local?.get?.(key))?.[key];
      language = valid(value) ? value : defaultLanguage;
    } catch {
      // Keep the UI usable when the browser rejects access to local settings.
    }
  }
  async function save(value) {
    if (!valid(value)) throw new RangeError('Unsupported language');
    if (demo) localStorage.setItem(key, value);
    else await api.storage.local.set({ [key]: value });
  }
  // Leave the language of open forms stable. The worker handles messages from
  // newly opened tabs without needing to be restarted.
  if (typeof document === 'undefined') {
    api?.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && Object.hasOwn(changes, key)) {
        const value = changes[key].newValue;
        language = valid(value) ? value : defaultLanguage;
      }
    });
  }
  globalThis.PerpAtlasI18n = Object.freeze({
    get language() { return language; },
    tr: (ja, en) => language === 'ja' ? ja : en,
    ready: read(),
    save,
  });
})();
