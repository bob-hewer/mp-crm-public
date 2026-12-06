import type { Ref } from 'vue';
import { useSortableList } from '@core/ui/use-sortable-list';

export function useExportColumnOrder(
  list: Ref<HTMLElement | undefined>,
  keys: Ref<string[]>,
  busy: Ref<boolean>,
) {
  const { bind, move } = useSortableList({
    list,
    order: () => keys.value,
    change: (next) => (keys.value = next),
    disabled: () => busy.value,
  });

  function keyboard(event: KeyboardEvent, key: string) {
    if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const index = keys.value.indexOf(key);
    move(index, index + (event.key === 'ArrowUp' ? -1 : 1));
  }

  return { bind, keyboard };
}
