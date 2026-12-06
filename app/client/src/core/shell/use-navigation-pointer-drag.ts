import { nextTick, ref } from 'vue';
import { usePointerDrag } from '@core/ui/use-pointer-drag';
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
  const pointer = usePointerDrag(prepareDrag);
  function prepareDrag(event: PointerEvent, id: string, row: HTMLElement) {
    if (!enabled()) return;
    const source = entries().find((entry) => entry.id === id);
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
    const bounds = row.getBoundingClientRect();
    const { clientX, clientY } = event;
    let drop: ReturnType<typeof createHierarchicalDrop> | undefined;
    let ghost: HTMLElement | undefined;
    let focused: HTMLElement | undefined;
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
      drop?.dispose();
      ghost?.remove();
      if (ghost) {
        delete doc.documentElement.dataset['dragCursor'];
        view?.setTimeout(() => view.removeEventListener('click', suppressClick, true), 0);
      }
      targetId.value = undefined;
      rootTarget.value = false;
      position.value = undefined;
    }
    return {
      move(e: PointerEvent) {
        if (!drop) {
          const active = doc.activeElement;
          if (active instanceof HTMLElement && row.contains(active)) focused = active;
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
        ghost!.style.transform = `translate3d(${e.clientX - clientX}px,${e.clientY - clientY}px,0)`;
        lastX = e.clientX;
        lastY = e.clientY;
        locate(lastX, lastY);
      },
      finish(release?: PointerEvent) {
        if (release && drop && (lastX !== release.clientX || lastY !== release.clientY)) {
          locate(release.clientX, release.clientY);
        }
        const key = targetId.value;
        const over = entries().find((entry) => entry.id === key);
        const destination =
          release && enabled() && position.value && (rootTarget.value || over)
            ? navigationDrop(entries(), source, over, position.value)
            : undefined;
        clean();
        if (destination) commit(id, destination);
        if (focused) {
          void nextTick(() => {
            if (doc.activeElement !== doc.body) return;
            const control = focused?.isConnected
              ? focused
              : nav.querySelector<HTMLElement>(
                  `[data-navigation-row="${CSS.escape(id)}"] a, [data-navigation-row="${CSS.escape(id)}"] button`,
                );
            control?.focus({ preventScroll: true });
          });
        }
      },
    };
  }
  return { targetId, rootTarget, position, endDrag: pointer.cancel, bindPointer: pointer.bind };
}
