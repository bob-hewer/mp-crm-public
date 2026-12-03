export function cloneDragRow(source: HTMLElement) {
  const preview = source.cloneNode(true) as HTMLElement;
  preview.removeAttribute('id');
  preview.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'));
  preview.setAttribute('aria-hidden', 'true');
  preview.inert = true;
  return preview;
}

export function createDragPreview(
  source: HTMLElement,
  origin: DOMRect,
  dataAttribute: string,
  preserveComputedStyles = false,
) {
  const preview = cloneDragRow(source);
  if (preserveComputedStyles) {
    // A body-mounted preview loses ancestor selectors, inherited variables and
    // grid constraints. Freeze the rendered subtree before moving its clone.
    const originals = [source, ...source.querySelectorAll('*')];
    const copies = [preview, ...preview.querySelectorAll('*')];
    originals.forEach((element, index) => {
      const copy = copies[index];
      if (!(copy instanceof HTMLElement || copy instanceof SVGElement)) return;
      const style = getComputedStyle(element);
      for (const property of style)
        copy.style.setProperty(property, style.getPropertyValue(property));
      copy.style.setProperty('transition', 'none');
      copy.style.setProperty('animation', 'none');
      copy.style.setProperty('pointer-events', 'none');
    });
  }
  preview.removeAttribute(dataAttribute);
  preview.classList.add('drag-ghost');
  Object.assign(preview.style, {
    position: 'fixed',
    margin: '0',
    width: `${origin.width}px`,
    height: `${origin.height}px`,
    left: `${origin.left}px`,
    top: `${origin.top}px`,
    pointerEvents: 'none',
    zIndex: '10000',
  });
  source.ownerDocument.body.append(preview);
  return preview;
}
