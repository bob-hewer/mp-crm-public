/** Interactive descendants own clicks and keyboard events, including modifier links. */
export function fieldActivation(event: MouseEvent): boolean {
  const target = event.target;
  return (
    target instanceof Element &&
    !target.closest(
      'a,button,input,textarea,select,[role="button"],[role="combobox"],[contenteditable="true"]',
    )
  );
}
