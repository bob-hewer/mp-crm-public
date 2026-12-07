import { Temporal } from 'temporal-polyfill';
import { fieldTextForLocale } from '@core/i18n/ui-text';

const dateTokens = {
  yyyy: 'year',
  dd: 'day',
  mm: 'month',
  mmm: 'month',
  mmmm: 'month',
  HH: 'hour',
} as const;
const tokenPattern = /yyyy|mmmm|mmm|mm|dd|HH/g;

type DateToken = keyof typeof dateTokens;
type DateSegment = (typeof dateTokens)[DateToken] | 'minute';
type DateFields = { year: number; month: number; day: number; hour?: number; minute?: number };
export type DatePatternPart =
  | { readonly part: 'literal'; readonly value: string }
  | { readonly part: DateSegment; readonly token: DateToken };
const patterns = new Map<string, readonly DatePatternPart[]>();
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
  const configured = config['displayFormat'];
  if (typeof configured !== 'string') return dateOnly ? 'dd.mm.yyyy' : 'dd.mm.yyyy, HH:mm';
  const time = configured.indexOf('HH');
  return dateOnly && time !== -1 ? configured.slice(0, time).replace(/[ .,:/-]+$/, '') : configured;
}

export function datePatternParts(pattern: string): readonly DatePatternPart[] {
  const cached = patterns.get(pattern);
  if (cached) return cached;
  const parts: DatePatternPart[] = [];
  let position = 0;
  let time = false;
  for (const match of pattern.matchAll(tokenPattern)) {
    const token = match[0] as DateToken;
    if (match.index > position)
      parts.push({ part: 'literal', value: pattern.slice(position, match.index) });
    const part = token === 'mm' && time ? 'minute' : dateTokens[token];
    parts.push({ part, token });
    if (part === 'hour') time = true;
    position = match.index + token.length;
  }
  if (position < pattern.length) parts.push({ part: 'literal', value: pattern.slice(position) });
  if (patterns.size >= 64) patterns.delete(patterns.keys().next().value!);
  patterns.set(pattern, parts);
  return parts;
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
export function formatDateSegment(
  segment: Exclude<DatePatternPart, { part: 'literal' }>,
  value: number,
  locale: string,
): string {
  if (segment.token === 'mmm' || segment.token === 'mmmm')
    return monthNames(locale, segment.token === 'mmm')[value - 1] ?? '';
  return String(value).padStart(segment.part === 'year' ? 4 : 2, '0');
}

function datePartText(part: DatePatternPart, value: DateFields | undefined, locale: string) {
  if (part.part === 'literal') return part.value;
  return value ? formatDateSegment(part, value[part.part] ?? 0, locale) : '';
}

export function dateValueParts(value: DateFields | undefined, pattern: string, locale: string) {
  return datePatternParts(pattern).map((part) => ({
    part: part.part,
    value: datePartText(part, value, locale),
  }));
}

export function formatLocalDate(value: string, pattern: string, locale: string): string {
  const date = value.includes('T')
    ? Temporal.PlainDateTime.from(value)
    : Temporal.PlainDate.from(value);
  return datePatternParts(pattern)
    .map((part) => datePartText(part, date, locale))
    .join('');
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
