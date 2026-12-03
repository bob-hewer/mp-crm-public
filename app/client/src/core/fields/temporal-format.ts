import { Temporal } from 'temporal-polyfill';
import { fieldTextForLocale } from '@core/i18n/ui-text';

const tokenPattern = /(?:yyyy|mmmm|mmm|mm|dd|HH)/g;
const months = new Map<string, string[]>();
const relativeFormats = new Map<
  string,
  {
    auto: Intl.RelativeTimeFormat;
    days: Intl.NumberFormat;
    hours: Intl.NumberFormat;
  }
>();
export function datePattern(config: Record<string, unknown>, dateOnly: boolean): string {
  return typeof config['displayFormat'] === 'string'
    ? config['displayFormat']
    : dateOnly
      ? 'dd.mm.yyyy'
      : 'dd.mm.yyyy, HH:mm';
}
function monthNames(locale: string, short: boolean): string[] {
  const key = `${locale}:${short}`;
  const cached = months.get(key);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: short ? 'short' : 'long',
    timeZone: 'UTC',
  });
  const names = Array.from(
    { length: 12 },
    (_, month) =>
      formatter
        .formatToParts(new Date(Date.UTC(2024, month, 1)))
        .find((part) => part.type === 'month')?.value ?? '',
  );
  if (months.size >= 32) months.delete(months.keys().next().value!);
  months.set(key, names);
  return names;
}
export function formatLocalDate(value: string, pattern: string, locale: string): string {
  const date = value.includes('T')
    ? Temporal.PlainDateTime.from(value)
    : Temporal.PlainDate.from(value);
  return pattern.replace(tokenPattern, (token: string, index: number) => {
    switch (token) {
      case 'yyyy':
        return String(date.year).padStart(4, '0');
      case 'dd':
        return String(date.day).padStart(2, '0');
      case 'mmmm':
        return monthNames(locale, false)[date.month - 1] ?? '';
      case 'mmm':
        return monthNames(locale, true)[date.month - 1] ?? '';
      case 'HH':
        return String('hour' in date ? date.hour : 0).padStart(2, '0');
      default:
        return String(
          pattern.slice(0, index).includes('HH') && 'minute' in date ? date.minute : date.month,
        ).padStart(2, '0');
    }
  });
}
export function parseLocalDate(
  text: string,
  pattern: string,
  locale: string,
  dateOnly: boolean,
): string {
  const tokens: { token: string; minute: boolean }[] = [];
  let cursor = 0;
  let expression = '^';
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const match of pattern.matchAll(tokenPattern)) {
    expression += escape(pattern.slice(cursor, match.index));
    const token = match[0];
    tokens.push({ token, minute: pattern.slice(0, match.index).includes('HH') });
    expression +=
      token === 'mmm' || token === 'mmmm' ? '(.+?)' : token === 'yyyy' ? '(\\d{4})' : '(\\d{1,2})';
    cursor = match.index + token.length;
  }
  const match = new RegExp(expression + escape(pattern.slice(cursor)) + '$', 'iu').exec(
    text.trim(),
  );
  if (!match) throw new Error('Invalid date');
  const parts = { year: 0, month: 0, day: 0, hour: 0, minute: 0 };
  tokens.forEach(({ token, minute }, index) => {
    const value = match[index + 1] ?? '';
    if (token === 'yyyy') parts.year = Number(value);
    else if (token === 'dd') parts.day = Number(value);
    else if (token === 'HH') parts.hour = Number(value);
    else if (token === 'mmm' || token === 'mmmm')
      parts.month =
        monthNames(locale, token === 'mmm').findIndex(
          (name) => name.toLocaleLowerCase(locale) === value.toLocaleLowerCase(locale),
        ) + 1;
    else if (minute) parts.minute = Number(value);
    else parts.month = Number(value);
  });
  return dateOnly
    ? Temporal.PlainDate.from(parts, { overflow: 'reject' }).toString()
    : Temporal.PlainDateTime.from(parts, { overflow: 'reject' }).toString();
}

export function relativeDate(
  value: string,
  dateOnly: boolean,
  locale: string,
  zone: string,
): string {
  const now = Temporal.Now.zonedDateTimeISO(zone);
  let formats = relativeFormats.get(locale);
  if (!formats) {
    formats = {
      auto: new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }),
      days: new Intl.NumberFormat(locale, { style: 'unit', unit: 'day', unitDisplay: 'long' }),
      hours: new Intl.NumberFormat(locale, { style: 'unit', unit: 'hour', unitDisplay: 'long' }),
    };
    if (relativeFormats.size >= 32) relativeFormats.delete(relativeFormats.keys().next().value!);
    relativeFormats.set(locale, formats);
  }
  const relative = formats.auto;
  if (dateOnly) {
    const days = now.toPlainDate().until(Temporal.PlainDate.from(value)).days;
    return relative.format(days, 'day');
  }
  const minutes = Math.round(
    (Temporal.Instant.from(value).epochMilliseconds - now.epochMilliseconds) / 60000,
  );
  if (Math.abs(minutes) < 60) return relative.format(minutes, 'minute');
  const hours = Math.trunc(minutes / 60);
  if (Math.abs(hours) < 24) return relative.format(hours, 'hour');
  const days = Math.trunc(hours / 24);
  const remainder = Math.abs(hours % 24);
  if (!remainder) return relative.format(days, 'day');
  const duration = formats.hours.format(remainder);
  if (!['ru', 'en'].includes(locale.split('-')[0]!)) {
    return `${new Intl.RelativeTimeFormat(locale, { numeric: 'always' }).format(days, 'day')} ${duration}`;
  }
  return fieldTextForLocale(
    locale,
    days < 0 ? 'fieldsRelativePastDuration' : 'fieldsRelativeFutureDuration',
    formats.days.format(Math.abs(days)),
    duration,
  );
}
