import type { ExchangeField } from '../record-exchange-contracts';

export function matchingFields(header: string, fields: readonly ExchangeField[]) {
  const needle = header.trim().toLocaleLowerCase();
  if (!needle) return [];
  const score = (field: ExchangeField) => {
    const names = [field.label, field.key].map((name) => name.toLocaleLowerCase());
    if (names.includes(needle)) return 2;
    return names.some((name) => name && (name.includes(needle) || needle.includes(name))) ? 1 : 0;
  };
  return fields
    .map((field) => ({ field, score: score(field) }))
    .filter((item) => item.score)
    .sort((a, b) => b.score - a.score);
}
