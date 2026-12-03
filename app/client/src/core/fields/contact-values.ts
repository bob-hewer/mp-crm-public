import {
  AsYouType,
  getCountries,
  getCountryCallingCode,
  isSupportedCountry,
  parsePhoneNumberFromString,
  type CountryCode,
  type PhoneNumber,
} from 'libphonenumber-js/max';
import { FieldInputError } from './contracts';

export const phoneFormats = [
  'national',
  'international',
  'compact',
  'spaced',
  'parentheses',
] as const;
export type PhoneDisplayFormat = (typeof phoneFormats)[number];
export interface PhoneDefaults {
  defaultCountry: string | null;
  displayFormat: PhoneDisplayFormat;
}
export const initialPhoneDefaults: PhoneDefaults = {
  defaultCountry: null,
  displayFormat: 'national',
};

export function phoneCountry(value: unknown): CountryCode | undefined {
  return typeof value === 'string' && isSupportedCountry(value) ? value : undefined;
}
export function phoneSettings(
  config: Readonly<Record<string, unknown>>,
  defaults: PhoneDefaults = initialPhoneDefaults,
) {
  return {
    defaultCountry: phoneCountry(config['defaultCountry']) ?? phoneCountry(defaults.defaultCountry),
    displayFormat: phoneFormats.includes(config['displayFormat'] as PhoneDisplayFormat)
      ? (config['displayFormat'] as PhoneDisplayFormat)
      : defaults.displayFormat,
  };
}

/** Syntax only: the server owns the final mailbox policy, never a remote DNS request. */
export function normalizeEmail(value: string): string {
  const text = value.trim().normalize('NFC');
  const separator = text.lastIndexOf('@');
  if (separator <= 0 || separator !== text.indexOf('@')) throw new FieldInputError('invalidEmail');
  const local = text.slice(0, separator);
  const domain = text.slice(separator + 1).toLowerCase();
  if (
    !domain.includes('.') ||
    /[\s\p{Cc}\p{Cf}]/u.test(local) ||
    [...local].some((character) => '<>(),;:[]\\"'.includes(character)) ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    /[\s\p{Cc}\p{Cf}]/u.test(domain) ||
    [...domain].some((character) => '/@:?#[\\]'.includes(character))
  )
    throw new FieldInputError('invalidEmail');
  let host: string;
  try {
    host = new URL(`https://${domain}`).hostname;
  } catch {
    throw new FieldInputError('invalidEmail');
  }
  if (
    host
      .split('.')
      .some(
        (part) => !part || part.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part),
      ) ||
    new TextEncoder().encode(local).length > 64 ||
    new TextEncoder().encode(`${local}@${host}`).length > 254
  )
    throw new FieldInputError('invalidEmail');
  return `${local}@${domain}`;
}

export function safeEmailUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return `mailto:${encodeURIComponent(normalizeEmail(value)).replace(/%40/g, '@')}`;
  } catch {
    return undefined;
  }
}

/** Same candidate order as the backend: explicit +, RU trunk, national, international. */
export function normalizePhone(value: string, country?: CountryCode): string {
  const raw = value.trim();
  const digits = raw.replace(/[^0-9]/g, '');
  const candidates: [string, CountryCode?][] = [];
  if (raw.startsWith('+')) candidates.push([`+${digits}`]);
  else {
    if (
      digits.length === 11 &&
      digits.startsWith('8') &&
      (!country || ['RU', 'KZ'].includes(country))
    )
      candidates.push([`+7${digits.slice(1)}`]);
    if (country) candidates.push([digits, country]);
    candidates.push([`+${digits}`]);
    if (
      digits.length === 11 &&
      digits.startsWith('8') &&
      country &&
      !['RU', 'KZ'].includes(country)
    )
      candidates.push([`+7${digits.slice(1)}`]);
  }
  for (const [candidate, defaultCountry] of candidates) {
    const parsed = parsePhoneNumberFromString(candidate, { defaultCountry, extract: false });
    if (parsed?.isValid()) return parsed.number;
  }
  throw new FieldInputError('invalidPhone');
}

function nationalText(number: PhoneNumber, format: PhoneDisplayFormat): string {
  if (format === 'compact') return number.nationalNumber;
  const international = number
    .formatInternational()
    .slice(number.countryCallingCode.length + 1)
    .trim();
  if (format === 'international' || format === 'spaced')
    return international.replace(/[^0-9]+/g, ' ');
  if (format === 'parentheses') {
    const groups = international.split(/[^0-9]+/).filter(Boolean);
    return groups.length > 1 ? `(${groups[0]}) ${groups.slice(1).join('-')}` : international;
  }
  return number.formatNational({ nationalPrefix: false });
}
export function formatPhone(value: unknown, format: PhoneDisplayFormat = 'national'): string {
  if (typeof value !== 'string') return '';
  const number = parsePhoneNumberFromString(value, { extract: false });
  if (!number?.isValid()) return value;
  if (format === 'compact') return number.number;
  return `+${number.countryCallingCode} ${nationalText(number, format)}`;
}

export function countryFlag(country: CountryCode): string {
  return String.fromCodePoint(...[...country].map((character) => character.charCodeAt(0) + 127397));
}
export function phoneCountries(locale: string) {
  const names = new Intl.DisplayNames([locale], { type: 'region' });
  return getCountries()
    .map((country) => ({
      value: country,
      label: `${countryFlag(country)} ${names.of(country) ?? country} +${getCountryCallingCode(country)}`,
      shortLabel: `${countryFlag(country)} +${getCountryCallingCode(country)}`,
    }))
    .sort((a, b) => a.label.localeCompare(b.label, locale));
}

export interface PhoneInputParts {
  country?: CountryCode;
  callingCode?: string;
  national: string;
  international: string;
}
/** Incomplete +1/+7 prefixes stay ambiguous until enough digits identify a numbering plan. */
export function phoneInputParts(value: string, selectedCountry?: CountryCode): PhoneInputParts {
  const raw = value.trim();
  const digits = raw.replace(/[^0-9]/g, '');
  const international = raw.startsWith('+');
  const formatter = new AsYouType(international ? undefined : selectedCountry);
  formatter.input(international ? `+${digits}` : digits);
  const callingCode = formatter.getCallingCode();
  const detected = formatter.getCountry();
  const country =
    international && !callingCode
      ? undefined
      : (detected ??
        (selectedCountry && (!callingCode || getCountryCallingCode(selectedCountry) === callingCode)
          ? selectedCountry
          : undefined));
  const national =
    formatter.getNumber()?.nationalNumber ??
    (international && callingCode ? digits.slice(callingCode.length) : digits);
  return {
    country,
    callingCode: callingCode ?? (country ? getCountryCallingCode(country) : undefined),
    national,
    international:
      formatter.getNumberValue() ??
      (international
        ? `+${digits}`
        : country
          ? `+${getCountryCallingCode(country)}${national}`
          : digits),
  };
}

export function formatPhoneInput(
  national: string,
  country: CountryCode | undefined,
  callingCode: string | undefined,
  format: PhoneDisplayFormat,
): string {
  if (!national) return '';
  const parsed = callingCode ? parsePhoneNumberFromString(`+${callingCode}${national}`) : undefined;
  if (parsed?.isValid()) return nationalText(parsed, format);
  if (format === 'compact') return national;
  if (callingCode) {
    const formatter = new AsYouType();
    const text = formatter.input(`+${callingCode}${national}`);
    return text.slice(callingCode.length + 1).trim();
  }
  return new AsYouType(country).input(national);
}
