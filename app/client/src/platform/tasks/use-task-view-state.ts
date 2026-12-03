import { nextTick, onScopeDispose, watch } from 'vue';
import { useQueryClient, type QueryClient } from '@tanstack/vue-query';
import { useSession } from '@core/auth/use-session';
import type { useRecordList } from '@core/records/use-record-list';

type TaskList = ReturnType<typeof useRecordList>;
type ViewState = {
  list: ReturnType<TaskList['snapshot']>;
  sort: string | undefined;
  direction: 'asc' | 'desc';
  scroll: { left: number; top: number };
};
const contexts = new WeakMap<QueryClient, Map<string, ViewState>>();

export function useTaskViewState(routePath: () => string, list: TaskList) {
  const cache = useQueryClient();
  const memory = contexts.get(cache) ?? new Map<string, ViewState>();
  contexts.set(cache, memory);
  const { user } = useSession();
  const path = () => `${user.value?.id ?? ''}:${routePath()}`;
  const initialList = list.snapshot();
  let active: string | undefined;

  function save() {
    if (active === undefined) return;
    memory.delete(active);
    memory.set(active, {
      list: list.snapshot(),
      sort: list.sortField.value,
      direction: list.sortDirection.value,
      scroll: { left: window.scrollX, top: window.scrollY },
    });
    if (memory.size > 30) memory.delete(memory.keys().next().value!);
  }

  watch(
    path,
    async (next) => {
      save();
      active = next;
      const restored = memory.get(next);
      list.restore(restored?.list ?? initialList);
      list.sortField.value = restored?.sort;
      list.sortDirection.value = restored?.direction ?? 'asc';
      await nextTick();
      if (active === next) window.scrollTo(restored?.scroll ?? { left: 0, top: 0 });
    },
    { immediate: true },
  );
  onScopeDispose(save);
}
