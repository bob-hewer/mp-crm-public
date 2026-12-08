<script setup lang="ts">
import type { FieldDescriptor } from '@core/metadata/contracts';
import UInput from '@nuxt/ui/components/Input.vue';
import UInputTags from '@nuxt/ui/components/InputTags.vue';
import { vTagRows } from '../native-tag-rows';
import ULink from '@nuxt/ui/components/Link.vue';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import { computed, inject } from 'vue';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import { fieldPlacementContext } from '@core/layouts/field-placement-context';
import { safeWebUrl } from '../handlers/url-handler';
import { formatPhone, phoneSettings, safeEmailUrl } from '../contact-values';
import { usePhoneDefaults } from '../phone-defaults';
import { fieldFocusClasses, type FieldSize } from '../field-theme';
const placement = inject(fieldPlacementContext, undefined);
const preview = inject(collectionPreviewContext, undefined);

const props = defineProps<{
  field: FieldDescriptor;
  value: unknown;
  text: string;
  control?: boolean;
  size?: FieldSize;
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
  <UInputTags
    v-if="placement?.collectionStyle === 'chips'"
    v-tag-rows="{ total: values.length, limit: preview?.limit.value, disabled: true }"
    :model-value="values"
    :display-value="formatted"
    :size="size"
    disabled
    variant="none"
    :ui="{ input: 'hidden', itemDelete: 'hidden' }"
  >
    <template v-if="linked" #item-text="{ item }">
      <ULink
        v-if="href(item)"
        raw
        :href="href(item)"
        :target="webLink ? '_blank' : undefined"
        :rel="webLink ? 'noopener noreferrer' : undefined"
        >{{ formatted(item) }}</ULink
      >
      <template v-else>{{ formatted(item) }}</template>
    </template>
  </UInputTags>
  <div v-else-if="control" class="collection-editor" data-collection-preview data-quiet="true">
    <div
      v-for="(item, index) in values"
      :key="index"
      class="collection-editor__row"
      data-collection-row
      v-show="preview?.limit.value === undefined || index < preview.limit.value"
    >
      <div v-if="linked && href(item)" class="flex min-w-0 items-center gap-1">
        <ULink
          :href="href(item)"
          :target="webLink ? '_blank' : undefined"
          :rel="webLink ? 'noopener noreferrer' : undefined"
          class="field-link min-w-0 grow truncate"
          >{{ formatted(item) }}</ULink
        >
        <CopyValueButton v-if="field.copyable" :size="size" :value="formatted(item)" />
      </div>
      <UInput
        v-else
        :model-value="formatted(item)"
        :size="size"
        variant="none"
        readonly
        disabled
        class="field-input-control"
        data-quiet="true"
        :ui="{ base: fieldFocusClasses.dormant }"
      >
        <template #trailing
          ><CopyValueButton v-if="field.copyable" :size="size" :value="formatted(item)"
        /></template>
      </UInput>
    </div>
    <UInput
      v-if="!values.length"
      model-value=""
      :size="size"
      variant="none"
      readonly
      disabled
      :ui="{ base: fieldFocusClasses.dormant }"
      class="field-input-control"
      data-quiet="true"
    />
  </div>
  <div v-else-if="values.length" class="array-value">
    <div v-for="(item, index) in values" :key="`${item}:${index}`" class="array-editor__row">
      <ULink
        v-if="linked && href(item)"
        class="field-link grow"
        :href="href(item)"
        :target="webLink ? '_blank' : undefined"
        :rel="webLink ? 'noopener noreferrer' : undefined"
        >{{ formatted(item) }}</ULink
      >
      <span v-else class="grow">{{ formatted(item) }}</span>
      <CopyValueButton v-if="field.copyable" :size="size" :value="formatted(item)" />
    </div>
  </div>
  <span v-else>{{ text }}</span>
</template>
