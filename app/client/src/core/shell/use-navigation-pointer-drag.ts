import { onScopeDispose, ref } from 'vue';
import { createDragPreview } from '@core/ui/drag-preview';
import { createHierarchicalDrop, type HierarchicalPlacement } from '@core/ui/hierarchical-drop';
import { navigationDrop, type NavigationAuthoringEntry } from './navigation-authoring';

const menuNestingDelay = 500;

export function useNavigationPointerDrag(
  entries: () => readonly NavigationAuthoringEntry[],
  enabled: () => boolean,
  commit: (id: string, destination: NonNullable<ReturnType<typeof navigationDrop>>) => void,
) {
  const targetId = ref<string>();
  const rootTarget = ref(false);
  const position = ref<HierarchicalPlacement>();
  let cancel: (() => void) | undefined;
  function startDrag(event: PointerEvent, id: string) {
    if (
      !enabled() ||
      !event.isPrimary ||
      event.button !== 0 ||
      !(event.currentTarget instanceof HTMLElement)
    )
      return;
    const source = entries().find((entry) => entry.id === id);
    const row = event.currentTarget;
    const nav = row.closest('nav');
    const doc = row.ownerDocument;
    const view = doc.defaultView;
    if (
      !source ||
      !nav ||
      !view ||
      (event.target instanceof Element && event.target.closest('[aria-haspopup]'))
    )
      return;
    cancel?.();
    const bounds = row.getBoundingClientRect();
    const { pointerId, clientX, clientY } = event;
    const listeners = new AbortController();
    let drop: ReturnType<typeof createHierarchicalDrop> | undefined;
    let ghost: HTMLElement | undefined;
    let lastX = clientX;
    let lastY = clientY;

    function indicate(key?: string, placement?: HierarchicalPlacement, root = false) {
      rootTarget.value = root;
      targetId.value = placement ? key : undefined;
      position.value = placement;
      doc.documentElement.dataset['dragCursor'] = placement ? 'grabbing' : 'not-allowed';
    }
    function locate(x: number, y: number) {
      if (!drop) return;
      const hit = doc.elementFromPoint(x, y);
      if (hit && nav?.contains(hit)) {
        if (
          drop.slot.contains(hit) ||
          hit.matches(
            '[data-navigation-groups], [data-navigation-children], [data-navigation-group]',
          )
        )
          return drop.hoverSlot();
        const root = hit.closest<HTMLElement>('[data-navigation-root-drop]');
        if (root) {
          drop.hover(root, root.getBoundingClientRect().top, true, false);
          return;
        }
        const empty = hit.closest<HTMLElement>('[data-navigation-empty]');
        const anchor =
          empty
            ?.closest('[data-navigation-group]')
            ?.querySelector<HTMLElement>('[data-navigation-row]') ??
          hit.closest<HTMLElement>('[data-navigation-row]');
        const over = entries().find((entry) => entry.id === anchor?.dataset['navigationRow']);
        if (anchor && over && source && over.id !== source.id) {
          const rank = !empty && !!navigationDrop(entries(), source, over, 'before');
          const nest = !!navigationDrop(entries(), source, over, 'inside');
          if (rank || nest) {
            const block = anchor.parentElement?.hasAttribute('data-navigation-group')
              ? anchor.parentElement
              : anchor;
            drop.hover(anchor, y, rank, nest, block, false, block);
            return;
          }
        }
      }
      drop.leave();
      indicate();
    }
    function suppressClick(e: MouseEvent) {
      e.preventDefault();
      e.stopPropagation();
    }
    function clean() {
      listeners.abort();
      drop?.dispose();
      ghost?.remove();
      if (ghost) {
        delete doc.documentElement.dataset['dragCursor'];
        view?.setTimeout(() => view.removeEventListener('click', suppressClick, true), 0);
      }
      cancel = undefined;
      targetId.value = undefined;
      rootTarget.value = false;
      position.value = undefined;
    }
    cancel = clean;
    view.addEventListener(
      'pointermove',
      (e) => {
        if (e.pointerId !== pointerId) return;
        if (!drop) {
          if (Math.hypot(e.clientX - clientX, e.clientY - clientY) < 5) return;
          ghost = createDragPreview(row, bounds, 'data-navigation-row');
          const block = row.parentElement?.hasAttribute('data-navigation-group')
            ? row.parentElement
            : row;
          drop = createHierarchicalDrop(
            block,
            bounds.height,
            (anchor, placement) => {
              if (anchor.hasAttribute('data-navigation-root-drop'))
                indicate(undefined, placement, true);
              else if (anchor === block && !anchor.dataset['navigationRow']) indicate();
              else indicate(anchor.dataset['navigationRow'], placement);
            },
            undefined,
            menuNestingDelay,
          );
          view.addEventListener('click', suppressClick, true);
        }
        e.preventDefault();
        ghost!.style.transform = `translate3d(${e.clientX - clientX}px,${e.clientY - clientY}px,0)`;
        lastX = e.clientX;
        lastY = e.clientY;
        locate(lastX, lastY);
      },
      { passive: false, signal: listeners.signal },
    );
    view.addEventListener(
      'pointerup',
      (e) => {
        if (e.pointerId !== pointerId) return;
        if (drop && (lastX !== e.clientX || lastY !== e.clientY)) locate(e.clientX, e.clientY);
        const key = targetId.value;
        const over = entries().find((entry) => entry.id === key);
        const destination =
          enabled() && position.value && (rootTarget.value || over)
            ? navigationDrop(entries(), source, over, position.value)
            : undefined;
        clean();
        if (destination) commit(id, destination);
      },
      { signal: listeners.signal },
    );
    view.addEventListener(
      'pointercancel',
      (e) => {
        if (e.pointerId === pointerId) clean();
      },
      { signal: listeners.signal },
    );
    view.addEventListener('blur', clean, { signal: listeners.signal });
    view.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') clean();
      },
      { signal: listeners.signal },
    );
  }
  const endDrag = () => cancel?.();
  onScopeDispose(endDrag);
  return { targetId, rootTarget, position, startDrag, endDrag };
}
