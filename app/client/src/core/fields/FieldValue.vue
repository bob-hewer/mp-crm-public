<script setup lang="ts">
import { computed, inject } from 'vue';
import { useMinuteSignal } from '@core/ui/use-minute-signal';
import { useViewActivity } from '@core/runtime/view-activity';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import UInput from '@nuxt/ui/components/Input.vue';
import UTextarea from '@nuxt/ui/components/Textarea.vue';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import BooleanEditor from './views/BooleanEditor.vue';
import { booleanMode } from './handlers/boolean-handler';
import { usePhoneDefaults } from './phone-defaults';

const props = withDefaults(
  defineProps<{
    field: FieldDescriptor;
    value: unknown;
    objectKey?: string;
    control?: boolean;
    copy?: boolean;
    displayOnly?: boolean;
    allDay?: boolean;
  }>(),
  { allDay: undefined },
);
const runtime = requireInjection(fieldsPort);
const labels = useLabels();
const registration = computed(() => runtime.resolve(props.field));
const usesOwnDisplay = computed(() =>
  ['string_array', 'multi_url', 'multi_email', 'multi_phone', 'rich_text', 'attachments'].includes(
    props.field.resultType,
  ),
);
const hasBadges = computed(() => ['enum', 'multi_enum'].includes(props.field.resultType));
const hasPresentation = computed(
  () => hasBadges.value || ['url', 'email'].includes(props.field.resultType),
);
const phoneDefaults = usePhoneDefaults(() =>
  ['phone', 'multi_phone'].includes(props.field.resultType),
);
const numeric = computed(() => ['integer', 'decimal', 'currency'].includes(props.field.resultType));
const active = useViewActivity();
const preview = inject(collectionPreviewContext, undefined);
const clock = useMinuteSignal(() => active() && props.field.config['relativeDisplay'] === true);
const text = computed(() => {
  void clock.value;
  void phoneDefaults?.data.value;
  return registration.value.handler.format(props.value, {
    field: props.field,
    objectKey: props.objectKey,
    locale: labels.locale.value,
    timeZone: labels.timeZone.value,
    allDay: props.allDay,
  });
});
</script>

<template>
  <component
    v-if="field.resultType === 'image'"
    :is="registration.read"
    :value="value"
    :object-key="objectKey"
  />
  <component
    v-else-if="control && usesOwnDisplay"
    :is="registration.read"
    :text="text"
    :value="value"
    :field="field"
    :object-key="objectKey"
    control
  />
  <BooleanEditor
    v-else-if="!displayOnly && field.resultType === 'boolean' && booleanMode(field) !== 'select'"
    :field="field"
    :input="value === true"
    read-only
  />
  <UTextarea
    v-else-if="control && field.resultType === 'long_text'"
    :model-value="text"
    size="md"
    variant="none"
    readonly
    disabled
    :autoresize="!preview?.fixedHeight?.value"
    :rows="1"
    class="field-input-control field-textarea-control"
    data-quiet="true"
    :aria-label="objectKey ? labels.field(objectKey, field.key) : field.key"
  >
    <template #trailing>
      <CopyValueButton v-if="field.copyable && value != null" :value="text" />
    </template>
  </UTextarea>
  <UInput
    v-else-if="control"
    :model-value="text"
    size="md"
    variant="none"
    readonly
    disabled
    class="field-input-control"
    data-quiet="true"
    :class="{ 'font-mono': numeric }"
    :ui="{ base: hasPresentation ? 'text-transparent' : undefined }"
    :aria-label="objectKey ? labels.field(objectKey, field.key) : field.key"
  >
    <span v-if="hasPresentation" class="field-input-label">
      <component
        :is="registration.read"
        :text="text"
        :value="value"
        :field="field"
        :object-key="objectKey"
      />
    </span>
    <template #trailing>
      <CopyValueButton v-if="field.copyable && value != null" :value="text" />
    </template>
  </UInput>
  <template v-else-if="displayOnly">
    <component
      :is="registration.read"
      :text="text"
      :value="value"
      :field="field"
      :object-key="objectKey"
    />
    <CopyValueButton
      v-if="copy && field.copyable && value != null && !usesOwnDisplay"
      :value="text"
      :always-visible="field.resultType === 'phone'"
    />
  </template>
  <div
    v-else-if="copy && field.copyable && value != null && !usesOwnDisplay"
    class="flex min-w-0 items-center justify-between gap-1"
  >
    <component
      :is="registration.read"
      :text="text"
      :value="value"
      :field="field"
      :object-key="objectKey"
    />
    <CopyValueButton :value="text" />
  </div>
  <component
    v-else
    :is="registration.read"
    :text="text"
    :value="value"
    :field="field"
    :object-key="objectKey"
  />
</template>
