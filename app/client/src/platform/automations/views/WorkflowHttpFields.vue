<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import WorkflowValue from './WorkflowValue.vue';
import WorkflowKeyValueRows from './WorkflowKeyValueRows.vue';
import {
  httpEntriesError,
  httpFieldEntries,
  replaceHttpConfig,
  type HttpFieldEntry,
} from '../application/http-fields';
import { workflowBinding } from '../application/workflow-expression';
import type { ReferenceOption } from '../application/reference-options';
import { workflowValidationAttemptKey } from '../application/workflow-validation';
const uiText = useUiText();
const props = defineProps<{ config: Record<string, unknown>; sources: ReferenceOption[] }>();
const emit = defineEmits<{ change: [Record<string, unknown>]; invalid: [boolean] }>();
const invalid = ref<Record<string, boolean>>({});
const validationAttempted = inject(workflowValidationAttemptKey, ref(false));
watch(invalid, (state) => emit('invalid', Object.values(state).some(Boolean)), { deep: true });
onBeforeUnmount(() => emit('invalid', false));
function set(key: string, value: unknown) {
  emit('change', { ...props.config, [key]: value });
}
function objectEntries(value: unknown): HttpFieldEntry[] | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) && !workflowBinding(value)
    ? Object.entries(value).map(([key, value]) => ({ key, value }))
    : undefined;
}
const headerRows = computed(() =>
  props.config['headerEntries'] !== undefined
    ? httpFieldEntries(props.config['headerEntries'])
    : (objectEntries(props.config['headers']) ?? []),
);
const rawHeaders = computed(
  () =>
    props.config['headers'] !== undefined && objectEntries(props.config['headers']) === undefined,
);
const bodyMode = computed(() =>
  props.config['bodyEntries'] !== undefined
    ? 'rows'
    : props.config['body'] != null
      ? 'json'
      : 'none',
);
const bodyRows = computed(() => httpFieldEntries(props.config['bodyEntries']));
const savedRows = ref<HttpFieldEntry[]>();
const savedBody = ref<unknown>();
let hasSavedBody = false;
function bodyModeChanged(mode: string) {
  if (mode === bodyMode.value) return;
  if (bodyMode.value === 'rows') savedRows.value = bodyRows.value ?? [];
  if (bodyMode.value === 'json') {
    savedBody.value = props.config['body'];
    hasSavedBody = true;
  }
  if (mode === 'rows') {
    savedRows.value ??= objectEntries(savedBody.value) ?? [];
    emit('change', replaceHttpConfig(props.config, 'bodyEntries', savedRows.value, 'body'));
  } else if (mode === 'json') {
    if (!hasSavedBody) {
      const rows = savedRows.value ?? [];
      const convertible =
        !httpEntriesError(rows, false) && rows.every((row) => typeof row.key === 'string');
      savedBody.value = convertible
        ? Object.fromEntries(rows.map((row) => [String(row.key), row.value]))
        : {};
      hasSavedBody = true;
    }
    emit('change', replaceHttpConfig(props.config, 'body', savedBody.value, 'bodyEntries'));
  } else emit('change', replaceHttpConfig(props.config, 'body', undefined, 'bodyEntries'));
}
watch(
  [headerRows, bodyRows],
  () => {
    invalid.value['rows'] = headerRows.value === undefined || bodyRows.value === undefined;
  },
  { immediate: true },
);
</script>
<template>
  <div class="grid min-w-0 gap-4">
    <WorkflowValue
      :model-value="config['url']"
      :sources="sources"
      label="URL"
      text-only
      @update:model-value="set('url', $event)"
      @invalid="invalid['url'] = $event"
    />
    <WorkflowValue
      :model-value="config['method'] ?? 'GET'"
      :sources="sources"
      :label="uiText('automationsMethod')"
      text-only
      @update:model-value="set('method', $event)"
      @invalid="invalid['method'] = $event"
    >
      <template #literal="{ value, update }"
        ><USelect
          :model-value="String(value ?? 'GET')"
          :items="['GET', 'POST', 'PUT', 'PATCH', 'DELETE']"
          :aria-label="uiText('automationsHTTPMethod')"
          @update:model-value="update($event)"
      /></template>
    </WorkflowValue>
    <fieldset class="grid min-w-0 gap-2">
      <legend class="mb-2 text-sm font-medium">{{ uiText('automationsHeaders') }}</legend>
      <WorkflowValue
        v-if="rawHeaders"
        :model-value="config['headers']"
        :sources="sources"
        :label="uiText('automationsHeadersFromResult')"
        structured
        @update:model-value="set('headers', $event)"
        @invalid="invalid['headers'] = $event"
      />
      <WorkflowKeyValueRows
        v-else-if="headerRows"
        :model-value="headerRows"
        :sources="sources"
        headers
        :label="uiText('automationsHeaderFields')"
        @update:model-value="
          emit('change', replaceHttpConfig(config, 'headerEntries', $event, 'headers'))
        "
        @invalid="invalid['headers'] = $event"
      />
      <p v-else-if="validationAttempted" role="alert" class="text-sm text-error">
        {{ uiText('automationsInvalidHeaderRowsCorrectTheConfiguration') }}
      </p>
    </fieldset>
    <fieldset class="grid min-w-0 gap-2">
      <legend class="mb-2 text-sm font-medium">{{ uiText('automationsRequestBody') }}</legend>
      <USelect
        :model-value="bodyMode"
        :items="[
          { value: 'none', label: uiText('automationsNoBody') },
          { value: 'rows', label: uiText('automationsKeyValuePairs') },
          { value: 'json', label: uiText('automationsJSONExpression') },
        ]"
        :aria-label="uiText('automationsHowToSpecifyTheBody')"
        @update:model-value="bodyModeChanged(String($event))"
      />
      <WorkflowKeyValueRows
        v-if="bodyMode === 'rows' && bodyRows"
        :model-value="bodyRows"
        :sources="sources"
        :label="uiText('automationsBodyFields')"
        @update:model-value="
          emit('change', replaceHttpConfig(config, 'bodyEntries', $event, 'body'))
        "
        @invalid="invalid['body'] = $event"
      />
      <WorkflowValue
        v-else-if="bodyMode === 'json'"
        :model-value="config['body']"
        :sources="sources"
        :label="uiText('automationsJSONBody')"
        structured
        @update:model-value="set('body', $event)"
        @invalid="invalid['body'] = $event"
      />
      <p
        v-else-if="bodyMode === 'rows' && validationAttempted"
        role="alert"
        class="text-sm text-error"
      >
        {{ uiText('automationsInvalidRequestBodyRows') }}
      </p>
    </fieldset>
    <WorkflowValue
      :model-value="config['timeoutSeconds'] ?? 10"
      :sources="sources"
      :expected="{ kind: 'integer' }"
      :label="uiText('automationsTimeoutSeconds110')"
      @update:model-value="set('timeoutSeconds', $event)"
      @invalid="invalid['timeout'] = $event"
    >
      <template #literal="{ value, update }"
        ><UInput
          type="number"
          min="1"
          max="10"
          :model-value="Number(value ?? 10)"
          :aria-label="uiText('automationsHTTPTimeout')"
          @update:model-value="update(Number($event))"
      /></template>
    </WorkflowValue>
    <p class="text-xs text-muted">
      {{ uiText('automationsTheBodyIsSentAsJSONKeys') }}
    </p>
  </div>
</template>
