import { computed, onBeforeUnmount, provide, ref } from 'vue';
import type { Filter, RecordEnvelope, RecordValues } from './contracts';
import { recordCreationPanel } from './record-creation-panel';
import type { RecordOpeningContext } from './record-opening';

/** Each nested creation keeps its form mounted until that draft is completed. */
export function provideRecordCreationPanel() {
  const drafts = ref<
    {
      id: number;
      objectKey: string;
      values: RecordValues;
      option?: string;
      context?: RecordOpeningContext;
      filters?: Filter[];
      full: boolean;
    }[]
  >([]);
  const pending = new Map<number, (record: RecordEnvelope | undefined) => void>();
  let sequence = 0;
  function open(
    objectKey: string,
    values: RecordValues = {},
    option?: string,
    context?: RecordOpeningContext,
    filters?: Filter[],
  ) {
    const id = ++sequence;
    const result = new Promise<RecordEnvelope | undefined>((resolve) => pending.set(id, resolve));
    drafts.value.push({ id, objectKey, values, option, context, filters, full: false });
    return result;
  }
  function finish(id: number, record?: RecordEnvelope) {
    const resolve = pending.get(id);
    pending.delete(id);
    drafts.value = drafts.value.filter((draft) => draft.id !== id);
    resolve?.(record);
  }
  onBeforeUnmount(() => {
    for (const resolve of pending.values()) resolve(undefined);
    pending.clear();
  });
  provide(recordCreationPanel, { open });
  return { drafts, current: computed(() => drafts.value.at(-1)), open, finish };
}
