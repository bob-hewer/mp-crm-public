<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import { z } from 'zod';
import { RouterLink } from 'vue-router';
import FieldValue from '@core/fields/FieldValue.vue';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { recordOpenRoute } from '@core/routing/routes';
const uiText = useUiText();
const props = defineProps<{
  field?: FieldDescriptor;
  fieldType: string;
  value: unknown;
  objectKey: string;
}>();
const references = computed(() => {
  const result = z
    .array(z.object({ id: z.string().uuid(), objectKey: z.string(), label: z.string() }))
    .safeParse(Array.isArray(props.value) ? props.value : props.value ? [props.value] : []);
  return result.success ? result.data : [];
});
</script>
<template>
  <span v-if="value == null" class="text-muted">{{ uiText('none') }}</span>
  <div v-else-if="['relation', 'relation_many'].includes(fieldType)" class="flex flex-wrap gap-2">
    <RouterLink
      v-for="item in references"
      :key="`${item.objectKey}:${item.id}`"
      :to="recordOpenRoute(item.objectKey, item.id)"
      class="text-primary"
      >{{ item.label }}</RouterLink
    >
    <span v-if="!references.length" class="text-muted">{{
      uiText('collaborationNoAvailableRecords')
    }}</span>
  </div>
  <FieldValue
    v-else-if="field && field.type === fieldType"
    :field="field"
    :value="value"
    :object-key="objectKey"
  />
  <pre v-else class="whitespace-pre-wrap break-words">{{ JSON.stringify(value, null, 2) }}</pre>
</template>
