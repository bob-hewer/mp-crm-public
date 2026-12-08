<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, shallowRef } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { useExportColumnOrder } from './use-export-column-order';
import ErrorState from '@core/ui/ErrorState.vue';
import SearchableFieldChecklist from './SearchableFieldChecklist.vue';
import type { ExchangeField, ExportIntent } from '../record-exchange-contracts';
const uiText = useUiText();

const props = defineProps<{
  currentObject?: string;
  fields: readonly ExchangeField[];
  visibleColumns: readonly string[];
  selectedCount: number;
  submit: (intent: ExportIntent) => Promise<void>;
}>();
const emit = defineEmits<{ close: [] }>();
const selected = ref(
  props.visibleColumns.filter((key) => props.fields.some((field) => field.key === key)),
);
const aliases = ref<Record<string, string>>(Object.create(null));
const scope = ref<ExportIntent['scope']>('filtered');
const format = ref<ExportIntent['format']>('csv');
const encoding = ref<ExportIntent['encoding']>('utf-8');
const scopes = computed(() => [
  { label: translateUi('recordsAllRecords'), value: 'all' },
  { label: translateUi('recordsCurrentFilter'), value: 'filtered' },
  {
    label: translateUi('recordsSelectedRecords') + props.selectedCount + ')',
    value: 'selected',
    disabled: !props.selectedCount,
  },
]);
const step = ref<'fields' | 'order'>('fields');
const busy = ref(false);
const orderList = ref<HTMLElement>();
const drag = useExportColumnOrder(orderList, selected, busy);
const error = shallowRef<unknown>();
function title(key: string) {
  return props.fields.find((field) => field.key === key)?.label ?? key;
}
function toggle(key: string) {
  selected.value = selected.value.includes(key)
    ? selected.value.filter((k) => k !== key)
    : [...selected.value, key];
}
async function run() {
  if (busy.value || !selected.value.length) return;
  busy.value = true;
  error.value = undefined;
  try {
    await props.submit({
      scope: scope.value,
      fields: [...selected.value],
      headers: selected.value.map((key) => aliases.value[key]?.trim() || title(key)),
      format: format.value,
      encoding: encoding.value,
    });
    emit('close');
  } catch (reason) {
    error.value = reason;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <UModal
    open
    :title="uiText('recordsExportRecords')"
    :dismissible="!busy"
    :close="!busy"
    :ui="{
      content: 'sm:max-w-[min(46rem,calc(100vw-2rem))] max-h-[calc(100dvh-2rem)]',
      body: 'min-h-0 overflow-y-auto',
    }"
    @update:open="!$event && !busy && emit('close')"
  >
    <template #body
      ><fieldset class="space-y-4 min-w-0" :disabled="busy">
        <div class="flex gap-2">
          <UButton
            :label="uiText('recordsFieldsAndFormat')"
            color="neutral"
            :variant="step === 'fields' ? 'soft' : 'ghost'"
            :aria-pressed="step === 'fields'"
            @click="step = 'fields'"
          />
          <UButton
            :label="uiText('recordsOrderAndNames')"
            color="neutral"
            :variant="step === 'order' ? 'soft' : 'ghost'"
            :aria-pressed="step === 'order'"
            :disabled="!selected.length"
            @click="step = 'order'"
          />
        </div>
        <div v-if="step === 'fields'" class="flex flex-wrap gap-3">
          <UFormField :label="uiText('records')">
            <USelect v-model="scope" :items="scopes" />
          </UFormField>
          <UFormField :label="uiText('fieldConfig_format')">
            <USelect
              v-model="format"
              :items="[
                { label: 'CSV', value: 'csv' },
                { label: 'XLSX', value: 'xlsx' },
              ]"
            />
          </UFormField>
          <UFormField v-if="format === 'csv'" :label="uiText('recordsEncoding')">
            <USelect
              v-model="encoding"
              class="min-w-36"
              :items="[
                { label: 'UTF-8', value: 'utf-8' },
                { label: 'Windows-1251', value: 'windows-1251' },
              ]"
            />
          </UFormField>
        </div>
        <SearchableFieldChecklist
          v-if="step === 'fields'"
          :fields="fields"
          :current-object="currentObject ?? ''"
          @select="selected = $event"
          :selected="selected"
          @toggle="toggle"
        />
        <ol
          v-if="step === 'order'"
          ref="orderList"
          :aria-label="uiText('recordsOrderAndNames')"
          class="grid gap-1"
        >
          <li
            v-for="key in selected"
            :key="key"
            :ref="(element) => drag.bind(key, element)"
            :data-export-column="key"
            class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-2 bg-default py-1"
          >
            <UButton
              color="neutral"
              variant="ghost"
              icon="i-tabler-grip-vertical"
              class="cursor-grab touch-none justify-start"
              :label="title(key)"
              :title="uiText('recordsDragTheFieldOrUseAltAnd')"
              data-sortable-handle
              @keydown="drag.keyboard($event, key)"
            />
            <UInput
              :model-value="aliases[key] ?? title(key)"
              :aria-label="uiText('recordsHeadingFor') + title(key)"
              @update:model-value="aliases[key] = String($event)"
            />
          </li>
        </ol>
        <ErrorState v-if="error" :error="error" @retry="run" /></fieldset
    ></template>
    <template #footer
      ><UButton color="neutral" variant="ghost" :disabled="busy" @click="emit('close')">{{
        uiText('cancel')
      }}</UButton>
      <UButton
        :loading="busy"
        :disabled="!selected.length || (scope === 'selected' && !selectedCount)"
        @click="run"
        >{{ uiText('recordsExport') }}</UButton
      ></template
    >
  </UModal>
</template>
