import { translateUi } from '@core/i18n/ui-text';
import { nextTick, onBeforeUnmount } from 'vue';

const activationDistance = 5;

export type LayoutDropTarget =
  | { kind: 'list'; element: HTMLElement; before?: string; sidebar?: boolean }
  | { kind: 'node'; element: HTMLElement; node: string }
  | {
      kind: 'card';
      element: HTMLElement;
      block: number;
      row: number;
      column: number;
      before?: string;
    }
  | { kind: 'remove'; element: HTMLElement };

interface DragSession {
  field: string;
  source: HTMLElement;
  root: HTMLElement;
  pointerId?: number;
  keyboard: boolean;
  active: boolean;
  returning?: boolean;
  origin: DOMRect;
  offsetX: number;
  offsetY: number;
  x: number;
  y: number;
  frame: number;
  ghost?: HTMLElement;
  drop?: LayoutDropTarget;
}

function sourceFor(target: EventTarget | null): HTMLElement | undefined {
  if (!(target instanceof Element) || target.closest('button, input, textarea, select, a'))
    return undefined;
  const field = target.closest<HTMLElement>('[data-layout-drag-field]');
  if (field) return field;
  if (target.closest('.layout-column')) return undefined;
  return target.closest<HTMLElement>('[data-layout-drag-node]') ?? undefined;
}

function number(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  return Number(value);
}

function dropFor(
  target: Element | null,
  clientY?: number,
  draggedField?: string,
): LayoutDropTarget | undefined {
  if (draggedField?.startsWith('@') || target?.closest('[data-layout-node-target]')) {
    const prefix = draggedField?.split(':')[0];
    const node = target?.closest<HTMLElement>(
      prefix ? `[data-layout-node-target^="${prefix}:"]` : '[data-layout-node-target]',
    );
    if (node && (draggedField?.startsWith('@') || !draggedField))
      return { kind: 'node', element: node, node: node.dataset.layoutNodeTarget! };
    if (draggedField?.startsWith('@')) return undefined;
  }
  const element = target?.closest<HTMLElement>('[data-layout-drop], [data-layout-node-target]');
  if (!element) return undefined;
  const kind = element.dataset.layoutDrop;
  if (kind === 'remove') return { kind, element };
  if (kind === 'list') {
    const list = element.closest<HTMLElement>('.layout-list') ?? element;
    if (clientY !== undefined) {
      const rows = [...list.querySelectorAll<HTMLElement>('[data-layout-before]')].filter(
        (row) => row.dataset.layoutDragField !== draggedField,
      );
      const before = rows.find((row) => {
        const rect = row.getBoundingClientRect();
        return clientY < rect.top + rect.height / 2;
      })?.dataset.layoutBefore;
      return { kind, element: list, before, sidebar: list.dataset.layoutRegion === 'sidebar' };
    }
    return {
      kind,
      element,
      before: element.dataset.layoutBefore,
      sidebar: list.dataset.layoutRegion === 'sidebar',
    };
  }
  const block = number(element.dataset.layoutBlock);
  const row = number(element.dataset.layoutRow);
  const column = number(element.dataset.layoutColumn);
  if (kind === 'card' && block !== undefined && row !== undefined && column !== undefined)
    return {
      kind,
      element,
      block,
      row,
      column,
      before: element.dataset.layoutBefore,
    };
  return undefined;
}

function announce(root: HTMLElement, message: string) {
  const status = root.querySelector<HTMLElement>('[data-layout-drag-status]');
  if (status) status.textContent = message;
}

function ghostFor(session: DragSession): HTMLElement {
  const ghost = document.createElement('div');
  const handle = document.createElement('span');
  const label = document.createElement('strong');
  handle.className = 'layout-field__handle';
  handle.textContent = '⠿';
  label.textContent = session.source.dataset.layoutDragLabel ?? session.field;
  ghost.className = 'drag-ghost layout-drag-ghost';
  ghost.setAttribute('aria-hidden', 'true');
  ghost.append(handle, label);
  Object.assign(ghost.style, {
    position: 'fixed',
    width: `${session.origin.width}px`,
    height: `${session.origin.height}px`,
    left: `${session.origin.left}px`,
    top: `${session.origin.top}px`,
    transformOrigin: `${session.offsetX}px ${session.offsetY}px`,
  });
  document.body.append(ghost);
  return ghost;
}

export function useLayoutPointerDrag(options: {
  disabled: () => boolean;
  apply: (field: string, target: LayoutDropTarget) => void;
  accepts: (field: string, target: LayoutDropTarget) => boolean;
  preview?: (field: string, target: LayoutDropTarget | undefined) => void;
  cancel?: () => void;
}) {
  let session: DragSession | undefined;

  function setDrop(next?: LayoutDropTarget) {
    if (session?.drop?.element !== next?.element)
      session?.drop?.element.classList.remove('layout-drop-target--active');
    if (session) session.drop = next;
    next?.element.classList.add('layout-drop-target--active');
  }

  function clean(rejected = false, restoreFocus = false) {
    const current = session;
    if (!current) return;
    cancelAnimationFrame(current.frame);
    setDrop();
    session = undefined;
    current.source.classList.remove(
      'drag-source',
      'sortable-drag-source',
      'layout-keyboard-grabbed',
    );
    current.source.removeAttribute('aria-pressed');
    current.root
      .querySelectorAll<HTMLElement>('[data-layout-drop], [data-layout-node-target]')
      .forEach((target) => (target.tabIndex = -1));
    if (current.pointerId !== undefined && current.root.hasPointerCapture(current.pointerId))
      current.root.releasePointerCapture(current.pointerId);
    current.ghost?.remove();
    delete current.root.dataset.dragCursor;
    options.cancel?.();
    if (restoreFocus && current.source.isConnected) current.source.focus();
    announce(
      current.root,
      rejected ? translateUi('settingsMoveCanceled') : translateUi('settingsItemMoved'),
    );
  }

  function render() {
    if (!session?.active || !session.ghost) return;
    session.ghost.style.transform = `translate3d(${session.x}px, ${session.y}px, 0)`;
    session.frame = requestAnimationFrame(render);
  }

  function activate(current: DragSession) {
    current.active = true;
    current.source.classList.add('drag-source');
    current.ghost = ghostFor(current);
    announce(current.root, translateUi('settingsItemGrabbedForMoving'));
    current.frame = requestAnimationFrame(render);
  }

  function pointerdown(event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary || options.disabled() || session) return;
    const source = sourceFor(event.target);
    const field = source?.dataset.layoutDragField ?? source?.dataset.layoutDragNode;
    if (!source || !field) return;
    const origin = source.getBoundingClientRect();
    session = {
      field,
      source,
      root: event.currentTarget as HTMLElement,
      pointerId: event.pointerId,
      keyboard: false,
      active: false,
      origin,
      offsetX: event.clientX - origin.left,
      offsetY: event.clientY - origin.top,
      x: 0,
      y: 0,
      frame: 0,
    };
    session.root.setPointerCapture(event.pointerId);
  }

  function pointermove(event: PointerEvent) {
    const current = session;
    if (!current || current.returning || current.keyboard || current.pointerId !== event.pointerId)
      return;
    if (!current.active) {
      const distance = Math.hypot(
        event.clientX - (current.origin.left + current.offsetX),
        event.clientY - (current.origin.top + current.offsetY),
      );
      if (distance < activationDistance) return;
      activate(current);
    }
    event.preventDefault();
    current.x = event.clientX - current.offsetX - current.origin.left;
    current.y = event.clientY - current.offsetY - current.origin.top;
    const next = dropFor(
      document.elementFromPoint(event.clientX, event.clientY),
      event.clientY,
      current.field,
    );
    const accepted = next && options.accepts(current.field, next) ? next : undefined;
    current.root.dataset.dragCursor = accepted ? 'grabbing' : 'not-allowed';
    setDrop(accepted);
    options.preview?.(current.field, accepted);
  }

  async function returnToSource(current: DragSession) {
    current.returning = true;
    cancelAnimationFrame(current.frame);
    setDrop();
    options.cancel?.();
    await nextTick();
    if (session !== current) return;
    const attribute = current.field.startsWith('@')
      ? 'data-layout-drag-node'
      : 'data-layout-drag-field';
    const source = current.root.querySelector<HTMLElement>(
      `[${attribute}="${CSS.escape(current.field)}"]`,
    );
    const destination = source?.getBoundingClientRect() ?? current.origin;
    if (current.ghost && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      try {
        await current.ghost.animate(
          [
            { transform: current.ghost.style.transform },
            {
              transform: `translate3d(${destination.left - current.origin.left}px, ${destination.top - current.origin.top}px, 0)`,
            },
          ],
          { duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' },
        ).finished;
      } catch {
        /* An interrupted return still releases capture and the ghost. */
      }
    }
    if (session === current) clean(true);
  }

  function pointerup(event: PointerEvent) {
    const current = session;
    if (!current || current.returning || current.keyboard || current.pointerId !== event.pointerId)
      return;
    const accepted = current.active && current.drop;
    if (accepted) {
      options.apply(current.field, accepted);
      clean();
    } else if (current.active) void returnToSource(current);
    else clean(true);
  }

  function keydown(event: KeyboardEvent) {
    const current = session;
    if (event.key === 'Escape' && current) {
      event.preventDefault();
      clean(true, true);
      return;
    }
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (current?.keyboard) {
      const target = dropFor(event.target as Element, undefined, current.field);
      if (!target) return;
      event.preventDefault();
      if (!options.accepts(current.field, target)) {
        announce(current.root, translateUi('settingsCannotMoveHere'));
        return;
      }
      options.apply(current.field, target);
      clean(false, true);
      return;
    }
    const source = sourceFor(event.target);
    const field = source?.dataset.layoutDragField ?? source?.dataset.layoutDragNode;
    if (!source || !field || options.disabled()) return;
    event.preventDefault();
    const origin = source.getBoundingClientRect();
    session = {
      field,
      source,
      root: event.currentTarget as HTMLElement,
      keyboard: true,
      active: true,
      origin,
      offsetX: origin.width / 2,
      offsetY: origin.height / 2,
      x: 0,
      y: 0,
      frame: 0,
    };
    source.classList.add('layout-keyboard-grabbed');
    source.setAttribute('aria-pressed', 'true');
    const targets = [
      ...session.root.querySelectorAll<HTMLElement>(
        '[data-layout-drop], [data-layout-node-target]',
      ),
    ];
    targets.forEach((target) => (target.tabIndex = 0));
    announce(session.root, translateUi('settingsFieldGrabbedMoveToTheDestinationAnd'));
    targets.find((target) => target !== source)?.focus();
  }

  const cancel = () => clean(true);
  const hidden = () => document.hidden && cancel();
  window.addEventListener('blur', cancel);
  document.addEventListener('visibilitychange', hidden);
  onBeforeUnmount(() => {
    window.removeEventListener('blur', cancel);
    document.removeEventListener('visibilitychange', hidden);
    clean();
  });

  return {
    pointerdown,
    pointermove,
    pointerup,
    pointercancel: cancel,
    lostpointercapture: () => {
      if (!session?.returning) cancel();
    },
    keydown,
  };
}
