import type { MaskInputOptions } from 'maska';

export function numericDraft(source: string, decimal: boolean): string {
  let result = '';
  let separated = false;
  for (const character of source.normalize('NFKC')) {
    if (/[0-9]/.test(character)) result += character;
    else if (!result && (character === '-' || character === '−')) result = '-';
    else if (decimal && !separated && (character === '.' || character === ',')) {
      result += '.';
      separated = true;
    }
  }
  return result;
}

export function currencyInputFormat(locale: string) {
  const formatter = new Intl.NumberFormat(locale, { numberingSystem: 'latn' });
  const parts = formatter.formatToParts(1234567890123.5);
  const separator = parts.find((part) => part.type === 'decimal')?.value ?? '.';
  const group = parts.find((part) => part.type === 'group')?.value ?? '';
  const widths = parts.filter((part) => part.type === 'integer').map((part) => part.value.length);
  const units = widths.at(-1) ?? 3;
  const thousands = widths.at(-2) ?? units;
  const firstGrouped = formatter.formatToParts(1000).some((part) => part.type === 'group') ? 4 : 5;

  function groupDigits(digits: string) {
    if (!group || digits.length < firstGrouped) return digits;
    const groups = [digits.slice(-units)];
    let remaining = digits.slice(0, -units);
    while (remaining.length > thousands) {
      groups.unshift(remaining.slice(-thousands));
      remaining = remaining.slice(0, -thousands);
    }
    return [remaining, ...groups].join(group);
  }

  function display(draft: string) {
    const sign = draft.startsWith('-') ? '-' : '';
    const [whole = '', fractional] = draft.slice(sign.length).split('.');
    return sign + groupDigits(whole) + (fractional === undefined ? '' : separator + fractional);
  }

  function parse(value: string) {
    // Keep a grouping mark distinct from the decimal mark even immediately after
    // a digit is inserted or removed, when the groups may have uneven widths.
    const digits = group ? value.replaceAll(group, '') : value;
    return numericDraft(digits.replaceAll(separator, '.'), true);
  }

  const mask: MaskInputOptions = {
    preProcess: (value) => display(parse(value)),
    mask: (value) => value.replace(/\d/g, '#'),
  };
  return { display, parse, mask };
}
