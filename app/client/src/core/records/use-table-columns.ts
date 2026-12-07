import { usePointerDrag } from '@core/ui/use-pointer-drag';
import { computed, nextTick, onScopeDispose, ref, type MaybeRefOrGetter, toValue } from 'vue';

function headerFocus(header: HTMLElement) {
  const focused = header.ownerDocument.activeElement;
  if (focused instanceof HTMLElement && header.contains(focused)) return focused;
}

function restoreHeaderFocus(focused: HTMLElement | undefined) {
  if (focused?.isConnected && focused.ownerDocument.activeElement === focused.ownerDocument.body) {
    focused.focus({ preventScroll: true });
  }
}

/** Column slots move in the layout; the grabbed column follows the pointer above its reserved slot. */
export function useTableColumns(
  keys: MaybeRefOrGetter<readonly string[]>,
  commit: (keys: string[]) => void,
  enabled: () => boolean = () => true,
) {
  const draft = ref<string[]>();
  const dragging = ref<string>();
  const widths = ref<Record<string, number>>();
  const offset = ref(0);
  const order = computed(() => draft.value ?? [...toValue(keys)]);
  const animations = new Map<HTMLElement, Animation>();
  const pointer = usePointerDrag(prepareDrag, 'horizontal');
  let suppressClick = false;
  let scopeDisposed = false;

  function cells(table: HTMLTableElement) {
    return Array.from(table.querySelectorAll<HTMLElement>('[data-column-key]'));
  }
  function capture(table: HTMLTableElement) {
    return new Map(cells(table).map((cell) => [cell, cell.getBoundingClientRect().left]));
  }
  function cancelAnimations() {
    for (const animation of animations.values()) animation.cancel();
    animations.clear();
  }
  function animate(table: HTMLTableElement, before: Map<HTMLElement, number>, excluded?: string) {
    if (scopeDisposed || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    for (const cell of cells(table)) {
      if (cell.dataset['columnKey'] === excluded || typeof cell.animate !== 'function') continue;
      const previous = before.get(cell);
      if (previous === undefined) continue;
      const delta = previous - cell.getBoundingClientRect().left;
      if (Math.abs(delta) < 0.5) continue;
      const animation = cell.animate(
        [{ transform: `translateX(${delta}px)` }, { transform: 'translateX(0)' }],
        { duration: 180, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)' },
      );
      animations.set(cell, animation);
      // Reversing direction and disposing the view intentionally cancel running motion.
      void animation.finished.catch(() => undefined);
      animation.onfinish = () => {
        if (animations.get(cell) === animation) animations.delete(cell);
      };
    }
  }

  function prepareDrag(event: PointerEvent, key: string, header: HTMLElement) {
    if (!enabled()) return;
    const table = header.closest('table');
    if (!table) return;
    const scroll = table.closest<HTMLElement>('.table-scroll');
    const initialScroll = scroll?.scrollLeft ?? 0;
    const headers = Array.from(table.querySelectorAll<HTMLElement>('th[data-column-key]'));
    const geometry = headers.map((cell) => ({
      key: cell.dataset['columnKey']!,
      bounds: cell.getBoundingClientRect(),
    }));
    const source = geometry.find((column) => column.key === key);
    if (!source) return;
    const initialKeys = [...toValue(keys)];
    const measuredWidths = Object.fromEntries(
      geometry.map((column) => [column.key, column.bounds.width]),
    );
    const firstSlotLeft = geometry[0]?.bounds.left ?? source.bounds.left;
    const firstX = event.clientX;
    const sourceCenter = source.bounds.left + source.bounds.width / 2;
    const sourceSlot = initialKeys
      .slice(0, initialKeys.indexOf(key))
      .reduce((sum, column) => sum + (measuredWidths[column] ?? 0), 0);
    let active = false;
    let focused: HTMLElement | undefined;
    let ended = false;
    let processing = false;
    let queued: { clientX: number } | undefined;
    let latestX = firstX;

    const targetFor = (clientX: number) => {
      const center = sourceCenter + clientX - firstX + (scroll?.scrollLeft ?? 0) - initialScroll;
      let slotLeft = firstSlotLeft;
      let target = 0;
      // The draft order defines the current slots. Rendered cells may still be animating.
      for (const column of draft.value ?? initialKeys) {
        const width = measuredWidths[column] ?? 0;
        if (column !== key && center > slotLeft + width / 2) target++;
        slotLeft += width;
      }
      return target;
    };
    const place = (target: number) => {
      const updated = initialKeys.filter((column) => column !== key);
      updated.splice(target, 0, key);
      draft.value = updated;
    };

    const updateOffset = () => {
      const slot = (draft.value ?? initialKeys)
        .slice(0, (draft.value ?? initialKeys).indexOf(key))
        .reduce((sum, column) => sum + (measuredWidths[column] ?? 0), 0);
      offset.value =
        sourceSlot + latestX - firstX + (scroll?.scrollLeft ?? 0) - initialScroll - slot;
    };
    const step = async (move: { clientX: number }) => {
      if (ended) return;
      latestX = move.clientX;
      if (processing) {
        queued = move;
        return;
      }
      if (!active) focused = headerFocus(header);
      active = true;
      suppressClick = true;
      dragging.value = key;
      widths.value = measuredWidths;
      draft.value ??= initialKeys;
      const target = targetFor(move.clientX);
      if (draft.value.indexOf(key) === target) {
        updateOffset();
        return;
      }
      processing = true;
      const before = capture(table);
      cancelAnimations();
      place(target);
      updateOffset();
      await nextTick();
      if (ended) return;
      animate(table, before, key);
      processing = false;
      if (queued) {
        const latest = queued;
        queued = undefined;
        void step(latest);
      }
    };
    const onScroll = () => {
      if (active) void step({ clientX: latestX });
    };
    const finish = async (release?: PointerEvent) => {
      ended = true;
      scroll?.removeEventListener('scroll', onScroll);
      if (!active) return;
      const before = capture(table);
      cancelAnimations();
      if (release && queued) place(targetFor(queued.clientX));
      if (release && draft.value && enabled()) commit([...draft.value]);
      draft.value = undefined;
      dragging.value = undefined;
      widths.value = undefined;
      offset.value = 0;
      await nextTick();
      animate(table, before);
      restoreHeaderFocus(focused);
      setTimeout(() => {
        suppressClick = false;
      }, 0);
    };
    cancelAnimations();
    scroll?.addEventListener('scroll', onScroll);
    return { move: step, finish };
  }
  function keyboard(event: KeyboardEvent, key: string) {
    if (!event.altKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const updated = [...order.value];
    const index = updated.indexOf(key);
    const target = index + (event.key === 'ArrowRight' ? 1 : -1);
    if (target < 0 || target >= updated.length) return;
    updated.splice(index, 1);
    updated.splice(target, 0, key);
    const focused =
      event.currentTarget instanceof HTMLElement ? headerFocus(event.currentTarget) : undefined;
    commit(updated);
    // Moving a keyed node may blur it when Vue inserts it at the new slot.
    void nextTick(() => restoreHeaderFocus(focused));
  }
  onScopeDispose(() => {
    scopeDisposed = true;
    cancelAnimations();
  });
  return {
    order,
    dragging,
    widths,
    offset,
    keyboard,
    bindPointer: pointer.bind,
    canSort: () => !suppressClick,
  };
}

export const automaticColumnWidth = 320;

/** Automatic columns share the viewport. For fully sized layouts the last column fills any gap. */
export function resolveTableColumnWidths(
  keys: readonly string[],
  manual: Readonly<Partial<Record<string, number>>>,
  viewportWidth: number,
  utilityWidth: number,
): Record<string, number> {
  const explicit = (key: string) => (Object.hasOwn(manual, key) ? manual[key] : undefined);
  const automatic = keys.filter((key) => explicit(key) === undefined);
  const fixed = keys.reduce((sum, key) => sum + (explicit(key) ?? 0), 0);
  const available = Math.max(0, Math.floor(viewportWidth - utilityWidth - fixed));
  const size = Math.max(
    automaticColumnWidth,
    Math.floor(available / Math.max(1, automatic.length)),
  );
  let remainder = Math.max(0, available - size * automatic.length);

  const last = keys.at(-1);
  return Object.fromEntries(
    keys.map((key) => {
      const value = explicit(key);
      if (value !== undefined) {
        return [key, value + (automatic.length === 0 && key === last ? available : 0)] as const;
      }
      const extra = remainder > 0 ? 1 : 0;
      remainder -= extra;
      return [key, size + extra] as const;
    }),
  );
}
