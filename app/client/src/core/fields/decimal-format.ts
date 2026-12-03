const formats = new Map<string, { integer: Intl.NumberFormat; separator: string }>();
function decimalFormat(locale: string) {
  let format = formats.get(locale);
  if (!format) {
    format = {
      integer: new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }),
      separator:
        new Intl.NumberFormat(locale).formatToParts(1.1).find((part) => part.type === 'decimal')
          ?.value ?? '.',
    };
    if (formats.size >= 32) formats.delete(formats.keys().next().value!);
    formats.set(locale, format);
  }
  return format;
}
/** Format exact decimal text without passing the value through binary floating point. */
export function formatDecimal(
  value: unknown,
  precision: unknown,
  locale: string,
  currency = false,
): string {
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value)) return '';
  const negative = value.startsWith('-');
  const [whole = '0', fraction = ''] = value.replace(/^-/, '').split('.');
  const places =
    typeof precision === 'number' &&
    Number.isInteger(precision) &&
    precision >= 0 &&
    precision <= 12
      ? precision
      : currency
        ? 2
        : fraction.replace(/0+$/, '').length;
  const scale = 10n ** BigInt(places);
  let absolute =
    BigInt(whole) * scale + BigInt(fraction.slice(0, places).padEnd(places, '0') || '0');
  if (Number(fraction[places] ?? '0') >= 5) absolute += 1n;
  const integer = absolute / scale;
  const digits = places ? (absolute % scale).toString().padStart(places, '0') : '';
  const format = decimalFormat(locale);
  return `${negative && absolute !== 0n ? '-' : ''}${format.integer.format(integer)}${places ? format.separator + digits : ''}`;
}
