import { computed, ref, type Ref } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import { keys } from '@core/query/keys';
import { enumOptions, type EnumOption } from './handlers/enum-handler';

export function useCustomEnumOption(context: {
  field: Ref<FieldDescriptor>;
  objectKey: Ref<string | undefined>;
  modelRevision: Ref<string | undefined>;
}) {
  const api = requireInjection(recordsPort);
  const cache = useQueryClient();
  const added = ref<EnumOption[]>([]);
  const pending = ref(false);
  const error = ref<unknown>('');
  const enabled = computed(
    () =>
      context.field.value.config['allowCustomOptions'] === true &&
      !context.field.value.config['pipelineRole'] &&
      (context.field.value.config['optionSource'] as { kind?: string } | undefined)?.kind !==
        'catalog' &&
      Boolean(context.objectKey.value && context.modelRevision.value),
  );
  const options = computed(() => {
    const values = [...enumOptions(context.field.value.config), ...added.value];
    return [...new Map(values.map((option) => [option.key, option])).values()];
  });

  async function add(label: string): Promise<EnumOption | undefined> {
    const objectKey = context.objectKey.value;
    const modelRevision = context.modelRevision.value;
    const value = label.trim();
    if (!enabled.value || !objectKey || !modelRevision || !value || pending.value) return undefined;
    pending.value = true;
    error.value = '';
    try {
      const option = await api.addCustomOption(
        objectKey,
        context.field.value.key,
        modelRevision,
        value,
      );
      added.value = [...added.value.filter((item) => item.key !== option.key), option];
      await cache.invalidateQueries({ queryKey: keys.metadata });
      return option;
    } catch (reason) {
      error.value = reason;
      return undefined;
    } finally {
      pending.value = false;
    }
  }

  return { enabled, options, pending, error, add };
}
