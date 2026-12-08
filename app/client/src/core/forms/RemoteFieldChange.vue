<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import { useLabels } from '@core/i18n/use-labels';
import { useQuery } from '@tanstack/vue-query';
import { recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { relationReferences } from '@core/relations/relation-values';
import UPopover from '@nuxt/ui/components/Popover.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordChanges } from '@core/records/contracts';
import FieldValue from '@core/fields/FieldValue.vue';
import RecordAuthorValue from '@core/records/views/RecordAuthorValue.vue';
const uiText = useUiText();
const props = defineProps<{
  field: FieldDescriptor;
  metadata: ObjectDescriptor;
  before: unknown;
  after: unknown;
  change?: RecordChanges['fields'][number];
  writable: boolean;
  resolved: boolean;
  busy?: boolean;
}>();
defineEmits<{ apply: [] }>();

const api = requireInjection(recordsPort);
const labels = useLabels();
function time(value: string) {
  return new Intl.DateTimeFormat(labels.locale.value, {
    dateStyle: 'short',
    timeStyle: 'medium',
    timeZone: labels.timeZone.value,
  }).format(new Date(value));
}
const relation = computed(() =>
  props.metadata.relations.find((item) => item.field === props.field.key),
);
const references = computed(() =>
  relation.value
    ? [
        ...relationReferences(props.before, relation.value),
        ...relationReferences(props.after, relation.value),
      ]
    : [],
);
const names = useQuery({
  queryKey: computed(() => ['records', 'relation-labels', references.value]),
  enabled: computed(() => references.value.length > 0),
  queryFn: async ({ signal }) => {
    const result: Record<string, string> = {};
    for (const key of new Set(references.value.map((item) => item.objectKey))) {
      const ids = [
        ...new Set(
          references.value.filter((item) => item.objectKey === key).map((item) => item.recordId),
        ),
      ];
      // A before/after preview may contain two disjoint sets of 50 references.
      for (let offset = 0; offset < ids.length; offset += 50) {
        const page = await api.labels(key, ids.slice(offset, offset + 50), signal);
        for (const item of page.items) result[key + ':' + item.id] = item.label;
      }
    }
    return result;
  },
});
function relationText(value: unknown) {
  if (!relation.value) return '';
  return (
    relationReferences(value, relation.value)
      .map(
        (item) =>
          names.data.value?.[item.objectKey + ':' + item.recordId] ??
          translateUi('formsRecordUnavailable'),
      )
      .join(', ') || ''
  );
}
</script>
<template>
  <UPopover mode="hover" :open-delay="150" :close-delay="200">
    <UButton
      color="warning"
      variant="ghost"
      size="xs"
      icon="i-tabler-alert-circle"
      :aria-label="uiText('formsChangeToFieldValue1', labels.field(metadata.key, field.key))"
    />
    <template #content>
      <div class="p-4 space-y-3 max-w-sm text-sm">
        <p class="font-semibold">{{ uiText('formsFieldChangedAfterTheFormWasOpened') }}</p>
        <p v-if="change">
          <RecordAuthorValue v-if="change.actorId" :value="change.actorId" /><span v-else>{{
            uiText('formsAutomaticChange')
          }}</span>
          · {{ time(change.at) }}
        </p>
        <div class="grid gap-1">
          <span class="text-muted">{{ uiText('formsWhenOpened') }}</span
          ><span v-if="relation">{{ relationText(before) }}</span
          ><FieldValue v-else :field="field" :value="before" />
        </div>
        <div class="grid gap-1">
          <span class="text-muted">{{ uiText('formsCurrentlySaved') }}</span
          ><span v-if="relation">{{ relationText(after) }}</span
          ><FieldValue v-else :field="field" :value="after" />
        </div>
        <p v-if="resolved" class="text-muted">{{ uiText('formsTheChangeHasBeenIncludedInThe') }}</p>
        <div v-if="writable" class="flex gap-2">
          <UButton
            color="neutral"
            variant="link"
            size="sm"
            :ui="{ base: 'p-0 focus-visible:outline-1' }"
            type="button"
            class="text-primary font-semibold cursor-pointer disabled:opacity-50"
            :disabled="busy"
            @click="$emit('apply')"
          >
            {{ uiText('apply') }}
          </UButton>
        </div>
      </div>
    </template>
  </UPopover>
</template>
