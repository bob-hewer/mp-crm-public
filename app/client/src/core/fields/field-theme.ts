export type FieldSize = 'sm' | 'md';
export type FieldVariant = 'ghost' | 'outline' | 'none';

const invalidRing = 'aria-invalid:ring aria-invalid:ring-inset aria-invalid:ring-error';

export const fieldFocusClasses = {
  input: `focus-visible:outline-0 ${invalidRing} aria-invalid:focus-visible:ring-error`,
  composite: `has-focus-visible:outline-0 ${invalidRing} aria-invalid:has-focus-visible:ring-error`,
  dormant: 'disabled:cursor-default disabled:opacity-100 caret-transparent',
  button: 'focus-visible:outline-1',
} as const;

/** A settings dropdown aligns with the whole value, including its action segments. */
export function settingsFieldAnchor(element?: Element | null): HTMLElement | undefined {
  if (!element || typeof element.closest !== 'function') return undefined;
  return (
    element.closest<HTMLElement>('.settings-field-group') ??
    element.closest<HTMLElement>('.settings-field') ??
    undefined
  );
}
