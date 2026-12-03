import { computed, nextTick, onScopeDispose, ref, type MaybeRefOrGetter, toValue } from 'vue';

/** Column slots move in the layout; the grabbed column follows the pointer above its reserved slot. */
export function useTableColumns(
  keys: MaybeRefOrGetter<readonly string[]>,
  commit: (keys: string[]) => void,
) {
  const draft = ref<string[]>();
  const dragging = ref<string>();
  const widths = ref<Record<string, number>>();
  const offset = ref(0);
  const order = computed(() => draft.value ?? [...toValue(keys)]);
  const animations = new Map<HTMLElement, Animation>();
  let dispose: (() => void) | undefined;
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

  function start(event: PointerEvent, key: string) {
    if (event.button !== 0 || !(event.currentTarget instanceof HTMLElement)) return;
    dispose?.();
    cancelAnimations();
    const table = event.currentTarget.closest('table');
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
    const neighbours = geometry.filter((column) => column.key !== key);
    const firstX = event.clientX;
    const sourceCenter = source.bounds.left + source.bounds.width / 2;
    const sourceSlot = initialKeys
      .slice(0, initialKeys.indexOf(key))
      .reduce((sum, column) => sum + (measuredWidths[column] ?? 0), 0);
    let active = false;
    let ended = false;
    let processing = false;
    let queued: { clientX: number } | undefined;
    let latestX = firstX;

    const targetFor = (clientX: number) => {
      const center = sourceCenter + clientX - firstX + (scroll?.scrollLeft ?? 0) - initialScroll;
      return neighbours.filter((column) => center > column.bounds.left + column.bounds.width / 2)
        .length;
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
      if (!active && Math.abs(move.clientX - firstX) < 5) return;
      active = true;
      suppressClick = true;
      dragging.value = key;
      widths.value = measuredWidths;
      draft.value ??= initialKeys;
      // Thresholds retain their original content coordinates. A neighbour moving
      // into the released space must not change the target under a still pointer.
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
    const finish = async (end: PointerEvent) => {
      ended = true;
      dispose?.();
      const before = capture(table);
      cancelAnimations();
      if (active && queued && end.type !== 'pointercancel') place(targetFor(queued.clientX));
      if (active && draft.value && end.type !== 'pointercancel') commit([...draft.value]);
      draft.value = undefined;
      dragging.value = undefined;
      widths.value = undefined;
      offset.value = 0;
      await nextTick();
      animate(table, before);
      setTimeout(() => {
        suppressClick = false;
      }, 0);
    };
    window.addEventListener('pointermove', step);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    const onScroll = () => {
      if (active) void step({ clientX: latestX });
    };
    scroll?.addEventListener('scroll', onScroll);
    dispose = () => {
      ended = true;
      window.removeEventListener('pointermove', step);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      scroll?.removeEventListener('scroll', onScroll);
      dispose = undefined;
    };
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
    commit(updated);
  }
  onScopeDispose(() => {
    scopeDisposed = true;
    dispose?.();
    cancelAnimations();
  });
  return { order, dragging, widths, offset, start, keyboard, canSort: () => !suppressClick };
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
