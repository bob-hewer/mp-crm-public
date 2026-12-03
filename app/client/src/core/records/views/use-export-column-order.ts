import { onScopeDispose, type Ref } from 'vue';
import { createDragPreview } from '@core/ui/drag-preview';
import { createHierarchicalDrop } from '@core/ui/hierarchical-drop';

export function useExportColumnOrder(keys: Ref<string[]>) {
  let cancel: (() => void) | undefined;
  onScopeDispose(() => cancel?.());
  function place(key: string, index: number) {
    const next = keys.value.filter((item) => item !== key);
    next.splice(Math.max(0, Math.min(next.length, index)), 0, key);
    keys.value = next;
  }
  function keyboard(event: KeyboardEvent, key: string) {
    if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    place(key, keys.value.indexOf(key) + (event.key === 'ArrowUp' ? -1 : 1));
  }
  function start(event: PointerEvent, key: string) {
    if (event.button !== 0 || !event.isPrimary || !(event.currentTarget instanceof HTMLElement))
      return;
    const row = event.currentTarget.closest<HTMLElement>('[data-export-column]');
    if (!row?.parentElement) return;
    cancel?.();
    const list = row.parentElement;
    const bounds = row.getBoundingClientRect();
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    let drop: ReturnType<typeof createHierarchicalDrop> | undefined;
    let preview: HTMLElement | undefined;
    let target: number | undefined;
    function cleanup() {
      listeners.abort();
      drop?.dispose();
      preview?.remove();
      cancel = undefined;
    }
    cancel = cleanup;
    window.addEventListener(
      'pointermove',
      (move) => {
        if (event.pointerId !== move.pointerId) return;
        if (!drop) {
          if (Math.abs(move.clientY - event.clientY) < 5) return;
          preview = createDragPreview(row, bounds, 'data-export-column', true);
          drop = createHierarchicalDrop(row, bounds.height, (anchor, placement) => {
            const index = keys.value
              .filter((item) => item !== key)
              .indexOf(anchor.dataset['exportColumn'] ?? '');
            target = index < 0 || !placement ? undefined : index + (placement === 'after' ? 1 : 0);
          });
        }
        move.preventDefault();
        if (preview)
          preview.style.transform = 'translateY(' + (move.clientY - event.clientY) + 'px)';
        const hit = document.elementFromPoint(move.clientX, move.clientY);
        if (hit && drop.slot.contains(hit)) return drop.hoverSlot();
        const anchor = hit?.closest<HTMLElement>('[data-export-column]');
        if (anchor && list.contains(anchor)) drop.hover(anchor, move.clientY, true, false);
        else if (hit !== list) {
          drop.leave();
          target = undefined;
        }
      },
      options,
    );
    window.addEventListener(
      'pointerup',
      (up) => {
        if (event.pointerId !== up.pointerId) return;
        cleanup();
        if (target !== undefined) place(key, target);
      },
      options,
    );
    window.addEventListener('pointercancel', cleanup, options);
    window.addEventListener('blur', cleanup, options);
    window.addEventListener(
      'keydown',
      (keyEvent) => {
        if (keyEvent.key === 'Escape') cleanup();
      },
      options,
    );
  }
  return { start, keyboard };
}
