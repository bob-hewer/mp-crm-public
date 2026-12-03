/** Make padding part of the segmented input without stealing a segment or action click. */
export function focusTemporalPadding(event: PointerEvent) {
  if (
    event.button !== 0 ||
    !(event.currentTarget instanceof HTMLElement) ||
    !(event.target instanceof Element)
  )
    return;
  if (
    event.target.closest(
      'button, [role="spinbutton"], [data-segment]:not([data-segment="literal"]), [role="dialog"]',
    )
  )
    return;
  const segment = event.currentTarget.querySelector<HTMLElement>(
    '[role="spinbutton"]:not([aria-disabled="true"])',
  );
  if (segment) {
    event.preventDefault();
    segment.focus();
  }
}

export function keepTemporalAnchor(
  event: CustomEvent<{ originalEvent: Event }>,
  anchor?: HTMLElement,
) {
  const target = event.detail.originalEvent.target;
  if (target instanceof Node && anchor?.contains(target)) event.preventDefault();
}
