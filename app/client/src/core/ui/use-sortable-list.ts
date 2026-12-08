import { AutoScroller, Feedback } from '@dnd-kit/dom';
import { OptimisticSortingPlugin, Sortable } from '@dnd-kit/dom/sortable';
import { nextTick, watch, type ComponentPublicInstance, type Ref } from 'vue';
import { usePointerDrag } from './use-pointer-drag';

export function useSortableList(options: {
  list: Ref<HTMLElement | undefined>;
  order: () => readonly string[];
  change: (order: string[], movedId: string) => void;
  axis?: 'horizontal' | 'vertical' | 'any';
  disabled: () => boolean;
  threshold?: number;
}) {
  const rows = new Map<string, Sortable>();
  const { manager, cancel } = usePointerDrag(
    (_event, id) => {
      const row = rows.get(id);
      const list = options.list.value;
      if (!row?.draggable.handle || !list || options.disabled()) return;
      return {
        accepts(event) {
          const hit = list.ownerDocument.elementFromPoint(event.clientX, event.clientY);
          return !options.disabled() && !!hit && list.contains(hit);
        },
        finish(event) {
          if (event && options.order()[row.initialIndex] === id) move(row.initialIndex, row.index);
        },
      };
    },
    options.axis ?? 'vertical',
    {
      threshold: options.threshold,
      plugins: [AutoScroller, Feedback],
    },
  );

  function move(from: number, to: number) {
    const order = options.order();
    if (options.disabled() || from === to || to < 0 || to >= order.length) return;
    const id = order[from];
    if (id === undefined) return;
    const handle = rows.get(id)?.draggable.handle;
    const restoreFocus =
      handle instanceof HTMLElement && handle === handle.ownerDocument.activeElement;
    const next = [...order];
    next.splice(from, 1);
    next.splice(to, 0, id);
    options.change(next, id);
    if (restoreFocus) {
      void nextTick(() => {
        if (handle.isConnected && handle.ownerDocument.activeElement === handle.ownerDocument.body)
          handle.focus();
      });
    }
  }

  function bind(id: string, value: Element | ComponentPublicInstance | null) {
    const element = value instanceof HTMLElement ? value : undefined;
    const previous = rows.get(id);
    const handle = element?.querySelector<HTMLElement>('[data-sortable-handle]');
    if (previous?.element === element && previous?.draggable.handle === handle) return;
    if (previous) {
      cancel();
      previous.destroy();
      rows.delete(id);
    }
    if (!element || !handle) return;
    rows.set(
      id,
      new Sortable(
        {
          id,
          element,
          handle,
          index: options.order().indexOf(id),
          transition: { duration: 160 },
          plugins: [OptimisticSortingPlugin],
        },
        manager,
      ),
    );
  }

  watch(options.order, (order) => {
    cancel();
    order.forEach((id, index) => {
      const row = rows.get(id);
      if (row) row.index = index;
    });
  });
  watch(options.disabled, (disabled) => {
    if (disabled) cancel();
  });

  return { bind, move };
}
