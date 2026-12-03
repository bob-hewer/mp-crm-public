<script setup lang="ts">
import { computed } from 'vue';
import { layoutFields } from '@core/layouts/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import DisplayFieldsPicker from '@core/records/views/DisplayFieldsPicker.vue';
import { useLayout } from '@core/records/use-record-queries';
import { configuredTableColumns } from '@core/records/record-schedule';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import type { ConfigurationBundle } from '../application/contracts';
import { displayFieldLayout } from '../application/layout-editing';

const props = defineProps<{
  metadata: ObjectDescriptor;
  bundle: ConfigurationBundle;
  kind: 'list' | 'kanban';
}>();
const emit = defineEmits<{ change: [bundle: ConfigurationBundle] }>();
const saved = computed(() =>
  props.bundle.layouts.find(
    (layout) => layout.entity === props.metadata.key && layout.kind === props.kind,
  ),
);
const fallback = useLayout(
  () => props.metadata.key,
  () => props.kind,
  () => !saved.value,
);
const source = computed(() => saved.value ?? fallback.data.value);
const selected = computed<string[]>({
  get() {
    const keys = source.value ? layoutFields(source.value) : [];
    return props.kind === 'list' ? configuredTableColumns(props.metadata, keys) : keys;
  },
  set(keys) {
    if (!source.value) return;
    const nextKeys = [...keys];
    if (props.kind === 'list') {
      layoutFields(source.value).forEach((key, position) => {
        if (!configuredTableColumns(props.metadata, [key]).length)
          nextKeys.splice(position, 0, key);
      });
    }
    const next = displayFieldLayout(source.value, nextKeys);
    const layouts = saved.value
      ? props.bundle.layouts.map((layout) => (layout === saved.value ? next : layout))
      : [...props.bundle.layouts, next];
    emit('change', { ...props.bundle, layouts });
  },
});
</script>
<template>
  <ErrorState
    v-if="!saved && fallback.error.value"
    :error="fallback.error.value"
    @retry="fallback.refetch()"
  />
  <LoadingState v-else-if="!source" />
  <DisplayFieldsPicker
    v-else
    v-model="selected"
    :metadata="metadata"
    :cards="kind === 'kanban'"
    with-related
    :table="kind === 'list'"
    :minimum="kind === 'kanban' ? 1 : 0"
  />
</template>
