<script setup lang="ts">
import type { FieldDescriptor } from '@core/metadata/contracts';
import UInput from '@nuxt/ui/components/Input.vue';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import { computed, inject } from 'vue';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import { fieldPlacementContext } from '@core/layouts/field-placement-context';
import { safeWebUrl } from '../handlers/url-handler';
import { formatPhone, phoneSettings, safeEmailUrl } from '../contact-values';
import { usePhoneDefaults } from '../phone-defaults';
const placement = inject(fieldPlacementContext, undefined);
const preview = inject(collectionPreviewContext, undefined);

const props = defineProps<{
  field: FieldDescriptor;
  value: unknown;
  text: string;
  control?: boolean;
}>();
const defaults = usePhoneDefaults(() => props.field.resultType === 'multi_phone');
const values = computed(() =>
  Array.isArray(props.value)
    ? props.value.filter((value): value is string => typeof value === 'string')
    : [],
);

const linked = computed(() => ['multi_url', 'multi_email'].includes(props.field.resultType));
const webLink = computed(() => props.field.resultType === 'multi_url');
function href(value: string) {
  return webLink.value ? safeWebUrl(value) : safeEmailUrl(value);
}
function formatted(value: string) {
  return props.field.resultType === 'multi_phone'
    ? formatPhone(value, phoneSettings(props.field.config, defaults?.data.value).displayFormat)
    : value;
}
</script>

<template>
  <div
    v-if="placement?.collectionStyle === 'chips'"
    class="collection-chips"
    data-collection-preview
    data-collection-wrap
  >
    <span
      v-for="(item, index) in values"
      :key="index"
      data-collection-row
      v-show="preview?.limit.value === undefined || index < preview.limit.value"
      ><a
        v-if="linked && href(item)"
        :href="href(item)"
        :target="webLink ? '_blank' : undefined"
        :rel="webLink ? 'noopener noreferrer' : undefined"
        >{{ formatted(item) }}</a
      ><template v-else>{{ formatted(item) }}</template></span
    >
  </div>
  <div v-else-if="control" class="collection-editor" data-collection-preview data-quiet="true">
    <div
      v-for="(item, index) in values"
      :key="index"
      class="collection-editor__row"
      data-collection-row
      v-show="preview?.limit.value === undefined || index < preview.limit.value"
    >
      <UInput
        :model-value="formatted(item)"
        size="md"
        variant="none"
        readonly
        disabled
        class="field-input-control"
        data-quiet="true"
        :ui="{ base: linked && href(item) ? 'text-transparent' : undefined }"
      >
        <a
          v-if="linked && href(item)"
          :href="href(item)"
          :target="webLink ? '_blank' : undefined"
          :rel="webLink ? 'noopener noreferrer' : undefined"
          class="field-link truncate"
          >{{ formatted(item) }}</a
        >
        <template #trailing
          ><CopyValueButton v-if="field.copyable" :value="formatted(item)"
        /></template>
      </UInput>
    </div>
    <UInput
      v-if="!values.length"
      model-value=""
      size="md"
      variant="none"
      readonly
      disabled
      class="field-input-control"
      data-quiet="true"
    />
  </div>
  <div v-else-if="values.length" class="array-value">
    <div v-for="(item, index) in values" :key="`${item}:${index}`" class="array-editor__row">
      <a
        v-if="linked && href(item)"
        class="field-link grow"
        :href="href(item)"
        :target="webLink ? '_blank' : undefined"
        :rel="webLink ? 'noopener noreferrer' : undefined"
        >{{ formatted(item) }}</a
      >
      <span v-else class="grow">{{ formatted(item) }}</span>
      <CopyValueButton v-if="field.copyable" :value="formatted(item)" />
    </div>
  </div>
  <span v-else>{{ text }}</span>
</template>
