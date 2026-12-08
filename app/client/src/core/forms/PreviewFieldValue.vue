<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import RecordAuthorValue from '@core/records/views/RecordAuthorValue.vue';
import { inject } from 'vue';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { fieldReferenceTarget } from '@core/metadata/field-reference';
import FieldValue from '@core/fields/FieldValue.vue';
import type { FieldSize } from '@core/fields/field-theme';
import { recordPreviewContext } from './use-record-preview';
import ErrorState from '@core/ui/ErrorState.vue';
const uiText = useUiText();
withDefaults(
  defineProps<{
    field: FieldDescriptor;
    value: unknown;
    objectKey?: string;
    recordId?: string;
    control?: boolean;
    copy?: boolean;
    displayOnly?: boolean;
    allDay?: boolean;
    size?: FieldSize;
  }>(),
  { control: true, copy: undefined },
);
const preview = inject(recordPreviewContext, undefined);
</script>

<template>
  <span v-if="field.computed && preview?.status === 'incomplete'">—</span>
  <ErrorState
    v-else-if="field.computed && preview?.status === 'error'"
    :error="preview.error ?? uiText('formsCouldNotRecalculateDraft')"
  />
  <RecordAuthorValue
    :size="size"
    v-else-if="
      fieldReferenceTarget(field) === 'User' ||
      field.key === '$createdBy' ||
      field.key === '$updatedBy'
    "
    :value="value"
    :object-key="objectKey"
    :record-id="recordId"
  />
  <FieldValue
    v-else
    :field="field"
    :control="control ?? true"
    :copy="copy"
    :display-only="displayOnly"
    :all-day="allDay"
    :size="size"
    :object-key="objectKey"
    :value="
      field.computed &&
      preview &&
      ['ready', 'pending'].includes(preview.status) &&
      Object.hasOwn(preview.values, field.key)
        ? preview.values[field.key]
        : value
    "
  />
</template>
