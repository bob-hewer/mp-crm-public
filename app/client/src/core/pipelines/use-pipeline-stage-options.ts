import { computed, inject, type MaybeRefOrGetter, toValue } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { enumOptions } from '@core/fields/handlers/enum-handler';
import { pipelinesPort } from './pipelines-api';

/** Current value remains visible; targets, including reopen, come from the server. */
export function usePipelineStageOptions(
  field: MaybeRefOrGetter<FieldDescriptor>,
  objectKey: MaybeRefOrGetter<string | undefined>,
  recordId: MaybeRefOrGetter<string | undefined>,
  current: MaybeRefOrGetter<string | boolean>,
) {
  const api = inject(pipelinesPort, undefined);
  const managed = computed(
    () => toValue(field).config['pipelineRole'] === 'status' && Boolean(toValue(recordId)),
  );
  const enabled = computed(() => managed.value && Boolean(api && toValue(objectKey)));
  const config = useQuery({
    queryKey: computed(() => ['pipelines', toValue(objectKey)]),
    queryFn: ({ signal }) => api!.list(toValue(objectKey)!, signal),
    enabled,
  });
  const state = useQuery({
    queryKey: computed(() => ['records', toValue(objectKey), 'pipeline', toValue(recordId)]),
    queryFn: ({ signal }) => api!.record(toValue(objectKey)!, toValue(recordId)!, signal),
    enabled,
  });
  return {
    managed,
    pending: computed(() => managed.value && (!config.data.value || !state.data.value)),
    error: computed(() => (managed.value ? (config.error.value ?? state.error.value) : undefined)),
    options: computed(() => {
      const options = enumOptions(toValue(field).config);
      if (!managed.value) return options;
      const model = config.data.value?.pipelines.find(
        (model) => model.id === state.data.value?.pipelineId,
      );
      const targets = new Set([
        ...(state.data.value?.transitions.map((edge) => edge.toStageId) ?? []),
        ...(state.data.value?.reopenStageIds ?? []),
      ]);
      const keys = new Set(
        model?.stages.filter((stage) => targets.has(stage.id)).map((stage) => stage.key),
      );
      return options.filter((option) => option.key === toValue(current) || keys.has(option.key));
    }),
  };
}
