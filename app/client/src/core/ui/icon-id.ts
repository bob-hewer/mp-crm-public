export function normalizeIconId(value: string | undefined): string {
  const normalized = value?.trim().replace(/^i-(?:lucide|tabler)-/, '') ?? '';
  return normalized || 'object';
}

/** Spelling accepted by the former component registry when reading saved IDs. */
export function legacyIconKey(id: string): string {
  return id
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

/** Keep picker IDs such as `align-left2` and `ab` stable across asset formats. */
export function legacyPickerId(name: string): string {
  return legacyIconKey(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
    .toLowerCase();
}
