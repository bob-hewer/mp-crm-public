export function installDragFeedback(): () => void {
  let source: HTMLElement | undefined;
  let ghost: HTMLElement | undefined;
  let origin: DOMRect;
  let offsetX = 0;
  let offsetY = 0;
  let frame = 0;
  let x = 0;
  let y = 0;
  let verticalOnly = false;
  let moving = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clean = () => {
    cancelAnimationFrame(frame);
    moving = false;
    source?.classList.remove('drag-source', 'sortable-drag-source');
    ghost?.remove();
    source = undefined;
    ghost = undefined;
  };

  const render = () => {
    if (!ghost || !moving) return;
    ghost.style.transform = `translate3d(${verticalOnly ? 0 : x}px, ${y}px, 0)`;
    frame = requestAnimationFrame(render);
  };

  const start = (event: DragEvent) => {
    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      event.defaultPrevented ||
      target.closest('[data-drag-feedback="native"]') ||
      !target.closest('[draggable="true"]') ||
      !event.dataTransfer
    )
      return;
    clearTimeout(timer);
    clean();
    source =
      target.closest<HTMLElement>(
        '.enum-options-editor__row, .layout-field, .layout-palette-field, .navigation-editor__row',
      ) ?? target;
    const linear = source.matches('.enum-options-editor__row, .navigation-editor__row');
    const blank = document.createElement('canvas');
    blank.width = 1;
    blank.height = 1;
    event.dataTransfer.setDragImage(blank, 0, 0);
    if (linear) {
      source.classList.add('sortable-drag-source');
      return;
    }
    origin = source.getBoundingClientRect();
    offsetX = event.clientX - origin.left;
    offsetY = event.clientY - origin.top;
    x = 0;
    y = 0;
    verticalOnly = source.matches('.enum-options-editor__row, .layout-field, .nav-editor-row');
    ghost = source.cloneNode(true) as HTMLElement;
    ghost.removeAttribute('id');
    ghost.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'));
    ghost.setAttribute('aria-hidden', 'true');
    ghost.classList.remove('opacity-40', 'drag-source', 'drop-before');
    ghost.classList.add('drag-ghost');
    Object.assign(ghost.style, {
      position: 'fixed',
      margin: '0',
      width: `${origin.width}px`,
      height: `${origin.height}px`,
      left: `${origin.left}px`,
      top: `${origin.top}px`,
      transformOrigin: `${offsetX}px ${offsetY}px`,
    });
    document.body.append(ghost);
    timer = setTimeout(() => source?.classList.add('drag-source'), 0);
    moving = true;
    frame = requestAnimationFrame(render);
  };

  const move = (event: DragEvent) => {
    if (!ghost || !moving) return;
    x = event.clientX - offsetX - origin.left;
    y = event.clientY - offsetY - origin.top;
  };

  const end = () => {
    clearTimeout(timer);
    clean();
  };
  const dropped = () => {
    clearTimeout(timer);
    timer = setTimeout(clean, 0);
  };
  const cancelled = () => {
    clearTimeout(timer);
    clean();
  };
  const key = (event: KeyboardEvent) => {
    if (event.key === 'Escape') end();
  };
  const hidden = () => {
    if (document.hidden) cancelled();
  };

  document.addEventListener('dragstart', start);
  window.addEventListener('dragover', move, true);
  window.addEventListener('dragend', end, true);
  window.addEventListener('drop', dropped, true);
  window.addEventListener('blur', cancelled);
  const pointerup = () => {
    if (!moving) cancelled();
  };
  window.addEventListener('pointerup', pointerup);
  window.addEventListener('keydown', key, true);
  document.addEventListener('visibilitychange', hidden);

  return () => {
    cancelled();
    document.removeEventListener('dragstart', start);
    window.removeEventListener('dragover', move, true);
    window.removeEventListener('dragend', end, true);
    window.removeEventListener('drop', dropped, true);
    window.removeEventListener('blur', cancelled);
    window.removeEventListener('pointerup', pointerup);
    window.removeEventListener('keydown', key, true);
    document.removeEventListener('visibilitychange', hidden);
  };
}
