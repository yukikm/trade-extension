import './i18n-core.js';

const i18n = globalThis.PerpAtlasI18n;
export const { tr, ready, save: saveLanguage } = i18n;
export const currentLanguage = () => i18n.language;
