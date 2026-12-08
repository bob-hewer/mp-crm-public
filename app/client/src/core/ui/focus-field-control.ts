/** The empty area of a field focuses its first editable control. */
export function focusFieldControl(event: MouseEvent) {
  const root = event.currentTarget;
  const target = event.target;
  if (!(root instanceof HTMLElement) || !(target instanceof Element)) return;
  if (root.dataset['fieldType'] === 'enum' && root.querySelector('.pill-menu-trigger')) return;
  if (
    target.closest(
      'input, textarea, select, button, a, label, [role="combobox"], [role="spinbutton"], [role="checkbox"], [role="switch"], [contenteditable="true"]',
    )
  )
    return;
  const control = editableFieldControl(root);
  if (!control) return;
  event.stopPropagation();
  if (control.matches('button, input[type="checkbox"], input[type="radio"]')) control.click();
  else control.focus();
}

export function editableFieldControl(root: HTMLElement) {
  return root.querySelector<HTMLElement>(
    'input:not([disabled]):not([readonly]):not([type="hidden"]), textarea:not([disabled]):not([readonly]), select:not([disabled]), [role="spinbutton"]:not([aria-disabled="true"]):not([data-disabled]), [role="combobox"]:not([disabled]):not([aria-disabled="true"]), [role="checkbox"]:not([disabled]):not([aria-disabled="true"]), [role="switch"]:not([disabled]):not([aria-disabled="true"]), [aria-haspopup="menu"]:not([disabled]), [aria-haspopup="listbox"]:not([disabled]), [contenteditable="true"]',
  );
}
