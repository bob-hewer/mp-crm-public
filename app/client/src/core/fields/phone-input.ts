import type { CountryCode } from 'libphonenumber-js/max';
import type { MaskInputOptions } from 'maska';
import {
  formatPhone,
  formatPhoneInput,
  normalizePhone,
  phoneInputParts,
  type PhoneDisplayFormat,
} from './contact-values';

export function resolvePhoneDraft(
  value: string,
  format: PhoneDisplayFormat,
  country?: CountryCode,
  callingCode?: string,
  keepInternational = false,
) {
  const raw = value.normalize('NFKC').trimStart();
  const digits = raw.replace(/[^0-9]/g, '');
  const international = raw.startsWith('+');
  let source = international
    ? `+${digits}`
    : !country && callingCode
      ? `+${callingCode}${digits}`
      : digits;
  let partial: string | undefined;
  if (digits || international) {
    try {
      source = normalizePhone(source, country);
    } catch {
      if (international) partial = source;
    }
  }
  const parts = phoneInputParts(source, country);
  const canonical = digits || international ? parts.international : '';
  const display =
    partial ??
    (international && keepInternational
      ? formatPhone(canonical, format)
      : formatPhoneInput(parts.national, parts.country, parts.callingCode, format));
  return { parts, canonical, display, partial };
}

export function phoneInputMask(
  format: () => PhoneDisplayFormat,
  country: () => CountryCode | undefined,
  callingCode?: () => string | undefined,
  keepInternational = true,
): MaskInputOptions {
  return {
    preProcess: (value) =>
      resolvePhoneDraft(value, format(), country(), callingCode?.(), keepInternational).display,
    mask: (value) => value.replace(/\d/g, '#'),
  };
}
