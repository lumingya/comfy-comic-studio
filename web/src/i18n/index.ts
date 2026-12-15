import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { browserStorage } from '../app/browserStorage';

export const LOCALES = ['zh-CN', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

function initial(): Locale {
  const saved = browserStorage.getItem('mio.locale');
  if (saved === 'en' || saved === 'zh-CN') return saved;
  return typeof navigator !== 'undefined' && navigator.language.startsWith('zh') ? 'zh-CN' : 'en';
}

const syncDocumentLanguage = (locale: string) => {
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
};
i18n.on('languageChanged', syncDocumentLanguage);

const dictionaries = {
  'zh-CN': () => import('./zh'),
  en: () => import('./en'),
};

/** Load one dictionary before mounting the studio, without overwriting a saved preference. */
export async function startI18n(preferred = initial()) {
  syncDocumentLanguage(preferred);
  let locale = preferred;
  const dictionary = await dictionaries[locale]().catch(() => {
    locale = preferred === 'en' ? 'zh-CN' : 'en';
    return dictionaries[locale]();
  });
  await i18n.use(initReactI18next).init({
    resources: { [locale]: { translation: dictionary.default } },
    lng: locale,
    fallbackLng: 'zh-CN',
    interpolation: { escapeValue: false },
    returnNull: false,
  });
}

let switchRequest = 0;
export async function setLocale(locale: Locale): Promise<void> {
  const request = ++switchRequest;
  if (!i18n.hasResourceBundle(locale, 'translation')) {
    try {
      const dictionary = await dictionaries[locale]();
      if (request !== switchRequest) return;
      i18n.addResourceBundle(locale, 'translation', dictionary.default);
    } catch {
      if (request !== switchRequest) return;
      throw new Error(i18n.t('common.languageLoadFailed'));
    }
  }
  await i18n.changeLanguage(locale);
  if (request !== switchRequest) return;
  browserStorage.setItem('mio.locale', locale);
}

export default i18n;
