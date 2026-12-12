import { afterEach, expect, it, vi } from 'vitest';
import i18n, { setLocale } from './index';

afterEach(async () => {
  vi.restoreAllMocks();
  localStorage.removeItem('mio.locale');
  await i18n.changeLanguage('zh-CN');
});

it('changes the application language when the browser cannot save the preference', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage is disabled', 'SecurityError');
  });
  setLocale('en');
  expect(i18n.language).toBe('en');
  expect(document.documentElement.lang).toBe('en');
});

it('initializes the application language when browser preferences cannot be read', async () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new DOMException('Storage is disabled', 'SecurityError');
  });
  vi.resetModules();
  const loaded = await import('./index');
  expect(['zh-CN', 'en']).toContain(loaded.default.language);
  expect(document.documentElement.lang).toBe(loaded.default.language);
});

it('initializes the document language before extension frames read their appearance', () => {
  expect(document.documentElement.lang).toBe(i18n.language);
});

it('synchronizes programmatic and saved locale changes to the document', async () => {
  await i18n.changeLanguage('en');
  expect(document.documentElement.lang).toBe('en');
  setLocale('zh-CN');
  expect(document.documentElement.lang).toBe('zh-CN');
  expect(localStorage.getItem('mio.locale')).toBe('zh-CN');
});
