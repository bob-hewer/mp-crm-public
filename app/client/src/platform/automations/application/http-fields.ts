import { translateUi } from '@core/i18n/ui-text';
export interface HttpFieldEntry {
  key: unknown;
  value: unknown;
}

export function httpFieldEntries(value: unknown): HttpFieldEntry[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const result: HttpFieldEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    if (Object.keys(item).length !== 2 || !('key' in item) || !('value' in item)) return undefined;
    result.push({ key: item.key, value: item.value });
  }
  return result;
}

export function httpEntriesError(
  entries: readonly HttpFieldEntry[],
  headers: boolean,
): string | undefined {
  const names = new Set<string>();
  const maximum = headers ? 20 : 100;
  if (entries.length > maximum)
    return translateUi('automationsUpToValue1FieldsAreAllowed', maximum);
  for (const [index, entry] of entries.entries()) {
    if (typeof entry.key !== 'string') continue; // Expressions are checked by their binding editor.
    if (!entry.key.trim()) return translateUi('automationsEnterAFieldNameInRowValue1', index + 1);
    const key = headers ? entry.key.toLowerCase() : entry.key;
    if (names.has(key)) return translateUi('automationsTheFieldNameInRowValue1Is', index + 1);
    names.add(key);
    if (headers && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(entry.key))
      return translateUi('automationsInvalidHeaderNameInRowValue1', index + 1);
  }
  return undefined;
}

export function replaceHttpConfig(
  config: Record<string, unknown>,
  key: string,
  value: unknown,
  remove: string,
): Record<string, unknown> {
  const next = { ...config, [key]: value };
  delete next[remove];
  if (value === undefined) delete next[key];
  return next;
}
