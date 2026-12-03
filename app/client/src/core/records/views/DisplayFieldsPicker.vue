<script setup lang="ts">
import { computed } from 'vue';
import SearchableFieldChecklist from './SearchableFieldChecklist.vue';
import { useRelatedDisplayFields } from '@core/relations/related-display-fields';
import { useLabels } from '@core/i18n/use-labels';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { groupedScheduleField, recordTableColumns, scheduleColumn } from '../record-schedule';
const props = defineProps<{
  metadata: ObjectDescriptor;
  cards?: boolean;
  table?: boolean;
  includeRichText?: boolean;
  minimum?: number;
  withRelated?: boolean;
}>();
const selected = defineModel<string[]>({ required: true });
const labels = useLabels();
const related = useRelatedDisplayFields(() => (props.withRelated ? props.metadata : undefined));
const schedule = computed(() => scheduleColumn(props.metadata));
const tableKeys = computed(() =>
  props.table
    ? new Set(
        recordTableColumns(
          props.metadata,
          props.metadata.fields.map((field) => field.key),
        ),
      )
    : undefined,
);
const items = computed(() =>
  props.metadata.fields
    .filter(
      (field) =>
        field.api.read &&
        (field.key === schedule.value ||
          (!(field.schedulePart && groupedScheduleField(props.metadata, field.key)) &&
            (tableKeys.value ? tableKeys.value.has(field.key) : field.presentation.list))) &&
        (props.includeRichText || field.type !== 'rich_text') &&
        (!props.cards || !['relation', 'relation_many'].includes(field.type)),
    )
    .map((field) => ({
      key: field.key,
      label:
        field.key === schedule.value
          ? labels.t('recordSchedule')
          : labels.field(props.metadata.key, field.key, field.labelKey),
    })),
);
const choices = computed(() => [...items.value, ...related.value]);
function select(keys: string[]) {
  if (keys.length >= (props.minimum ?? 0)) selected.value = keys;
}
</script>
<template>
  <SearchableFieldChecklist
    :current-object="labels.entity(metadata.key)"
    :fields="choices"
    :selected="selected"
    :minimum="minimum"
    @select="select"
    @toggle="
      (key) =>
        select(
          selected.includes(key) ? selected.filter((item) => item !== key) : [...selected, key],
        )
    "
  />
</template>
