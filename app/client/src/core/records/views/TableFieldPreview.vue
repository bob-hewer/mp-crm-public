<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { ref, computed } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import type { FieldDescriptor } from '@core/metadata/contracts';
import PreviewFieldValue from '@core/forms/PreviewFieldValue.vue';
import { useLabels } from '@core/i18n/use-labels';
const uiText = useUiText();
const props = defineProps<{
  field: FieldDescriptor;
  value: unknown;
  objectKey: string;
  recordId?: string;
}>();
const labels = useLabels();
const open = ref(false);
const expandable = computed(() =>
  Array.isArray(props.value)
    ? props.value.length > 0
    : ['short_text', 'long_text', 'url', 'email', 'phone', 'json'].includes(props.field.resultType),
);
</script>
<template>
  <div class="table-field-preview" :data-field-type="field.resultType">
    <div class="table-field-preview__content">
      <PreviewFieldValue
        :field="field"
        :value="value"
        :object-key="objectKey"
        :record-id="recordId"
      />
    </div>
    <UButton
      v-if="expandable && value !== null && value !== undefined && value !== ''"
      color="neutral"
      variant="ghost"
      size="xs"
      icon="i-tabler-arrows-maximize"
      class="table-field-preview__expand"
      :aria-label="uiText('recordsExpandField')"
      @click="open = true"
    />
    <UModal
      v-model:open="open"
      :title="labels.field(objectKey, field.key)"
      :ui="{ content: 'sm:max-w-3xl' }"
    >
      <template #body
        ><div class="record-value table-field-full" :data-field-type="field.resultType">
          <PreviewFieldValue
            :field="field"
            :value="value"
            :object-key="objectKey"
            :record-id="recordId"
          /></div
      ></template>
    </UModal>
  </div>
</template>
