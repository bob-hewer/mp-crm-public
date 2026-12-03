export type HierarchicalPlacement = 'before' | 'after' | 'inside';

export function createHierarchicalDrop(
  source: HTMLElement,
  height: number,
  onPlacement: (anchor: HTMLElement, placement: HierarchicalPlacement | undefined) => void,
  children?: HTMLElement,
  dwellMs = 500,
) {
  const slot = source.ownerDocument.createElement(source.localName);
  slot.setAttribute('aria-hidden', 'true');
  slot.classList.add('hierarchical-drop-slot');
  slot.style.height = `${height}px`;
  slot.style.flexShrink = '0';
  const display = source.style.display;
  const childrenDisplay = children?.style.display;
  source.before(slot);
  source.style.display = 'none';
  if (children) children.style.display = 'none';

  let anchor: HTMLElement | undefined;
  let edge: 'before' | 'after' | undefined;
  let nested = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function stopDwell() {
    clearTimeout(timer);
    timer = undefined;
    nested = false;
  }

  function leave() {
    stopDwell();
    anchor = undefined;
    edge = undefined;
    slot.style.opacity = '1';
    if (source.previousElementSibling !== slot) source.before(slot);
  }

  function hover(
    row: HTMLElement,
    y: number,
    rank: boolean,
    nest: boolean,
    subtree?: Element,
    immediate = false,
    first: Element = row,
  ) {
    if (row !== anchor || !nest) stopDwell();
    anchor = row;
    const bounds = row.getBoundingClientRect();
    edge = rank ? (y < bounds.top + bounds.height / 2 ? 'before' : 'after') : undefined;
    const last = subtree ?? row;
    if (edge === 'before' && first.previousElementSibling !== slot) first.before(slot);
    if (edge === 'after' && last.nextElementSibling !== slot) last.after(slot);
    if (!edge && source.previousElementSibling !== slot) source.before(slot);

    if (immediate && nest) nested = true;
    if (nest && timer === undefined && !nested) {
      timer = setTimeout(() => {
        nested = true;
        slot.style.opacity = '0';
        onPlacement(row, 'inside');
      }, dwellMs);
    }
    slot.style.opacity = nested ? '0' : '1';
    onPlacement(row, nested ? 'inside' : edge);
  }

  function hoverSlot() {
    stopDwell();
    slot.style.opacity = '1';
    onPlacement(anchor ?? source, edge);
  }

  function dispose() {
    clearTimeout(timer);
    slot.remove();
    source.style.display = display;
    if (children) children.style.display = childrenDisplay ?? '';
  }
  return { slot, hover, hoverSlot, leave, dispose };
}
