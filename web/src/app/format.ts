/** API limits count Unicode code points. Keep the last visible character whole, too. */
export function limitTitle(value: string, limit: number) {
  if (value.length <= limit) return value;
  const prefix = Array.from(value).slice(0, limit).join('');
  if (prefix === value || typeof Intl.Segmenter !== 'function') return prefix;
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value);
  return value.slice(0, segments.containing(prefix.length)?.index ?? prefix.length);
}

/** Reserve room for version, volume and copy labels in a compact display name. */
export function compactTitle(name: string, size: 'card' | 'summary' = 'card'): string {
  if (name.length <= 16) return name;
  const width = (part: string) => (part.codePointAt(0)! >= 0x2e80 ? 2 : 1);
  const letters =
    typeof Intl.Segmenter === 'function'
      ? Array.from(new Intl.Segmenter().segment(name), (part) => part.segment)
      : Array.from(name);
  if (letters.reduce((sum, part) => sum + width(part), 0) <= 32) return name;
  const edge = (fromEnd: boolean) => {
    let remaining = size === 'summary' ? 15 : 9;
    let count = 0;
    while (count < letters.length) {
      const part = letters[fromEnd ? letters.length - 1 - count : count];
      remaining -= width(part);
      if (remaining < 0) break;
      count++;
    }
    const text = (fromEnd ? letters.slice(-count) : letters.slice(0, count)).join('').trim();
    const next = letters[fromEnd ? letters.length - count - 1 : count];
    if (!/^[a-z]/i.test(next)) return text;
    const whole = text.replace(fromEnd ? /^[a-z]+\s+/i : /\s+[a-z]+$/i, '');
    return whole.length >= 4 ? whole : text;
  };
  return `${edge(false)}…${edge(true)}`;
}

/** "9/26 22:41" for a unix timestamp in seconds, in the UI language. */
export function shortDateTime(seconds: number, locale: string): string {
  return new Date(seconds * 1000).toLocaleString(locale, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** "刚刚 / 3 分钟前 / 昨天" (or the date for anything older than a week). */
export function relativeTime(iso: string | null | undefined, locale: string, now = Date.now()) {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const seconds = (then - now) / 1000;
  const abs = Math.abs(seconds);
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (abs < 45) return rtf.format(0, 'second');
  if (abs < 3600) return rtf.format(Math.round(seconds / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(seconds / 3600), 'hour');
  if (abs < 7 * 86400) return rtf.format(Math.round(seconds / 86400), 'day');
  return new Date(iso).toLocaleDateString(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}
