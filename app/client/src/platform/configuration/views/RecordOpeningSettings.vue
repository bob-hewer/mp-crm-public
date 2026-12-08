<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import UCollapsible from '@nuxt/ui/components/Collapsible.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import USelect from '@nuxt/ui/components/Select.vue';
import { computed } from 'vue';
import { useLabels } from '@core/i18n/use-labels';
import {
  recordOpeningContexts,
  recordOpeningMode,
  recordOpeningModeSchema,
  recordOpeningModes,
  recordOpeningLabels,
  type RecordOpeningContext,
  type RecordOpeningPolicy,
} from '@core/records/record-opening';
const uiText = useUiText();
const props = defineProps<{ modelValue?: RecordOpeningPolicy }>();
const emit = defineEmits<{ 'update:modelValue': [policy: RecordOpeningPolicy] }>();
const i18n = useLabels();
const labels = computed<Record<RecordOpeningContext, string>>(() => ({
  table: translateUi('table'),
  kanban: translateUi('kanban'),
  calendar: translateUi('calendar'),
  relation: translateUi('settingsRelationField'),
  relatedView: i18n.t('recordOpeningRelatedView'),
  taskList: translateUi('taskMarkdownChecklist'),
  search: translateUi('search'),
  notification: translateUi('notifications'),
  direct: translateUi('settingsDirectLink'),
}));
const modes = computed(() =>
  recordOpeningModes.map((value) => ({ value, label: recordOpeningLabels[value] })),
);
function changed(context: RecordOpeningContext, operation: 'view' | 'create', value: unknown) {
  const parsed = recordOpeningModeSchema.safeParse(value);
  if (!parsed.success) return;
  emit('update:modelValue', {
    ...props.modelValue,
    [context]: { ...props.modelValue?.[context], [operation]: parsed.data },
  });
}
</script>
<template>
  <UCollapsible :unmount-on-hide="false" class="record-opening-settings">
    <template #default="{ open }">
      <UButton
        type="button"
        size="md"
        color="neutral"
        variant="ghost"
        :icon="open ? 'i-tabler-chevron-up' : 'i-tabler-chevron-down'"
        :label="uiText('settingsOpenRecordCard')"
      />
    </template>
    <template #content>
      <div class="record-opening-settings__scroll">
        <table>
          <thead>
            <tr>
              <th>{{ uiText('settingsOpeningFrom') }}</th>
              <th>{{ uiText('read') }}</th>
              <th>{{ uiText('permissionCreate') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="context in recordOpeningContexts" :key="context">
              <th scope="row">{{ labels[context] }}</th>
              <td v-for="operation in ['view', 'create'] as const" :key="operation">
                <USelect
                  :aria-label="
                    uiText(
                      'settingsRecordOpeningAction',
                      labels[context],
                      uiText(operation === 'view' ? 'view' : 'create'),
                    )
                  "
                  :items="modes"
                  :model-value="recordOpeningMode(modelValue, context, operation)"
                  @update:model-value="changed(context, operation, $event)"
                />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </UCollapsible>
</template>
<style scoped>
.record-opening-settings {
  grid-column: 1 / -1;
  min-width: 0;
}
.record-opening-settings__scroll {
  overflow: auto;
}
.record-opening-settings table {
  width: 100%;
  border-collapse: collapse;
}
.record-opening-settings th {
  text-align: left;
  font-weight: 500;
  padding: 6px;
}
.record-opening-settings td {
  padding: 6px;
  min-width: 200px;
}
</style>
