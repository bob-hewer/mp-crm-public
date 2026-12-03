<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import { useRecordPreferences } from '@core/preferences/use-record-preferences';
import SearchableFieldChecklist from '@core/records/views/SearchableFieldChecklist.vue';
import { useRelatedDisplayFields, useRelatedDisplayRecords } from '../related-display-fields';
import RelatedDisplayValue from './RelatedDisplayValue.vue';
const uiText = useUiText();
const props = defineProps<{ metadata: ObjectDescriptor; record: RecordEnvelope }>();
const choosing = ref(false);
const options = useRelatedDisplayFields(() => props.metadata);
const preferences = useRecordPreferences(() => props.metadata.key);
const selected = computed(() => preferences.values.value.cardRelatedFields ?? []);
const visible = computed(() => options.value.filter((field) => selected.value.includes(field.key)));
const records = useRelatedDisplayRecords(
  () => visible.value,
  () => [props.record],
  () => true,
);
function toggle(key: string) {
  preferences.patch({
    cardRelatedFields: selected.value.includes(key)
      ? selected.value.filter((field) => field !== key)
      : [...selected.value, key],
  });
}
</script>
<template>
  <div v-if="options.length" class="grid min-w-0 gap-2 py-2">
    <UButton
      :label="uiText('relationsRelatedRecordFields')"
      icon="i-tabler-columns-3"
      variant="ghost"
      color="neutral"
      size="sm"
      class="justify-self-start"
      @click="choosing = true"
    />
    <UModal v-if="choosing" v-model:open="choosing" :title="uiText('relationsRelatedRecordFields')">
      <template #body>
        <SearchableFieldChecklist :fields="options" :selected="selected" @toggle="toggle" />
      </template>
    </UModal>
    <dl
      v-if="visible.length"
      class="grid grid-cols-[min(var(--record-label-width),60%)_minmax(0,1fr)] items-center gap-2 text-sm"
    >
      <template v-for="field in visible" :key="field.key">
        <dt class="text-muted">{{ field.label }}</dt>
        <dd>
          <RelatedDisplayValue
            :option="field"
            :record="records.get(field.relation.field)?.get(record.id)"
          />
        </dd>
      </template>
    </dl>
  </div>
</template>
