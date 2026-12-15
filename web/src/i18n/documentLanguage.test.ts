import { afterEach, expect, it, vi } from 'vitest';
import i18n, { setLocale, startI18n } from './index';

afterEach(async () => {
  vi.restoreAllMocks();
  vi.doUnmock('./en');
  localStorage.removeItem('mio.locale');
  await i18n.changeLanguage('zh-CN');
});

it('changes the application language when the browser cannot save the preference', async () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage is disabled', 'SecurityError');
  });
  await setLocale('en');
  expect(i18n.language).toBe('en');
  expect(document.documentElement.lang).toBe('en');
});

it('initializes the application language when browser preferences cannot be read', async () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new DOMException('Storage is disabled', 'SecurityError');
  });
  await startI18n();
  expect(['zh-CN', 'en']).toContain(i18n.language);
  expect(document.documentElement.lang).toBe(i18n.language);
});

it('initializes the document language before extension frames read their appearance', () => {
  expect(document.documentElement.lang).toBe(i18n.language);
});

it('synchronizes programmatic and saved locale changes to the document', async () => {
  await i18n.changeLanguage('en');
  expect(document.documentElement.lang).toBe('en');
  await setLocale('zh-CN');
  expect(document.documentElement.lang).toBe('zh-CN');
  expect(localStorage.getItem('mio.locale')).toBe('zh-CN');
});

it('loads just the preferred dictionary and reuses it when switching back', async () => {
  localStorage.setItem('mio.locale', 'en');
  await startI18n();
  expect(i18n.language).toBe('en');
  expect(i18n.t('guide.keyNames.save')).toBe('Save now');
  expect(i18n.hasResourceBundle('zh-CN', 'translation')).toBe(false);
  const english = i18n.getResourceBundle('en', 'translation');
  await setLocale('zh-CN');
  expect(i18n.t('guide.keyNames.save')).toBe('立即保存');
  await setLocale('en');
  expect(i18n.getResourceBundle('en', 'translation')).toBe(english);
});

it('keeps the last choice when an earlier dictionary request finishes late', async () => {
  await startI18n('zh-CN');
  const pending = setLocale('en');
  await setLocale('zh-CN');
  await pending;
  expect(i18n.language).toBe('zh-CN');
  expect(document.documentElement.lang).toBe('zh-CN');
  expect(localStorage.getItem('mio.locale')).toBe('zh-CN');
});

it('uses another dictionary on startup failure without losing the saved choice', async () => {
  localStorage.setItem('mio.locale', 'en');
  vi.doMock('./en', () => {
    throw new Error('missing language chunk');
  });
  await startI18n();
  expect(i18n.language).toBe('zh-CN');
  expect(document.documentElement.lang).toBe('zh-CN');
  expect(i18n.t('guide.keyNames.save')).toBe('立即保存');
  expect(localStorage.getItem('mio.locale')).toBe('en');
  await setLocale('zh-CN');
  await expect(setLocale('en')).rejects.toThrow(/语言包加载失败/);
  expect(localStorage.getItem('mio.locale')).toBe('zh-CN');
  expect(document.documentElement.lang).toBe('zh-CN');
});
