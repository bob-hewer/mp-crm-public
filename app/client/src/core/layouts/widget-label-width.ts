export const DEFAULT_LABEL_WIDTH = 160;
export const MAX_LABEL_WIDTH = 240;

/** Bounds belong to the rendered label/control pair, including composite actions. */
export function widgetLabelWidthBounds(container?: HTMLElement) {
  let minimum = 1;
  let maximum = MAX_LABEL_WIDTH;
  for (const shell of container?.querySelectorAll<HTMLElement>('.record-field-shell') ?? []) {
    if (!shell.offsetWidth || shell.dataset.labelPosition === 'top') continue;
    const heading = shell.querySelector<HTMLElement>('.record-field-heading');
    const label = heading?.firstElementChild;
    if (!heading || !label) continue;
    const range = document.createRange();
    range.selectNodeContents(label);
    const extra = Array.from(heading.children)
      .slice(1)
      .reduce((width, item) => width + item.getBoundingClientRect().width, 0);
    minimum = Math.max(minimum, Math.ceil(range.getBoundingClientRect().width + extra));
    const control = shell.querySelector<HTMLElement>(
      '.field-suggestion-control, .field-input-control, .phone-control, .field-temporal-control, button[role="combobox"], .pill-menu-trigger',
    );
    const input = control?.querySelector<HTMLElement>(
      ':scope > input, :scope > .field-input-control > input',
    );
    let controlMinimum = 160;
    if (control) {
      const style = getComputedStyle(control);
      controlMinimum = Math.max(
        controlMinimum,
        parseFloat(style.minWidth) ||
          parseFloat(style.getPropertyValue('--field-default-width')) ||
          0,
      );
    }
    if (control && input) {
      const inputStyle = getComputedStyle(input);
      const padding = parseFloat(inputStyle.paddingLeft) + parseFloat(inputStyle.paddingRight);
      let inputMinimum = Math.max(160 + padding, parseFloat(inputStyle.minWidth) || 0);
      // A suggestion picker has a nested input frame and an outer copy action.
      // Count each frame's direct accessories once, without counting an icon
      // inside the phone country selector a second time.
      for (const frame of new Set([control, input.parentElement!])) {
        for (const item of frame.children) {
          if (item === input || !(item instanceof HTMLElement)) continue;
          if (
            item.matches(
              '[data-slot="leading"], [data-slot="trailing"], .phone-control__country, .phone-control__actions, .field-suggestion-control__actions',
            )
          )
            inputMinimum += item.getBoundingClientRect().width;
        }
      }
      controlMinimum = Math.max(controlMinimum, inputMinimum);
    }
    const gap = parseFloat(getComputedStyle(shell).columnGap) || 0;
    maximum = Math.min(maximum, Math.floor(shell.clientWidth - controlMinimum - gap));
  }
  maximum = Math.max(1, maximum);
  return { minimum: Math.min(minimum, maximum), maximum };
}

export function clampWidgetLabelWidth(
  width: number,
  bounds = { minimum: 1, maximum: MAX_LABEL_WIDTH },
) {
  return Math.max(bounds.minimum, Math.min(bounds.maximum, Math.round(width)));
}
