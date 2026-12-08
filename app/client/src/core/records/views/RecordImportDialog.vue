<script setup lang="ts">
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { computed, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue';
import UFileUpload from '@nuxt/ui/components/FileUpload.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import UAlert from '@nuxt/ui/components/Alert.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import { supportedTimeZones } from '@core/fields/time-zones';
import { useLabels } from '@core/i18n/use-labels';
import USelect from '@nuxt/ui/components/Select.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { formatValidationMessage } from '@core/i18n/localized-error';
import FieldIdentityInputs from '@core/fields/FieldIdentityInputs.vue';
import { readExchangeFile } from '../record-exchange-file';
import { matchingFields } from './record-exchange-dialog';
import {
  recordExchangeLimits,
  type ExchangeField,
  type ImportIntent,
  type RecordImportPreview,
  type RelationFallback,
} from '../record-exchange-contracts';
import { translateUi } from '@core/i18n/ui-text';

const props = defineProps<{
  fields: readonly ExchangeField[];
  canCreateFields: boolean;
  newFieldTypes?: readonly string[];
  submit: (intent: ImportIntent) => Promise<void>;
  preview: (intent: ImportIntent) => Promise<RecordImportPreview>;
}>();
const emit = defineEmits<{ close: [] }>();
const { t } = useLabels();
const mappingId = useId();
const validFieldKey = /^[a-z][A-Za-z0-9]{0,62}$/;
const skipAutomations = ref(false);
const source = shallowRef<Pick<ImportIntent, 'headers' | 'rows'>>();
interface MappingChoice {
  mode: 'existing' | 'new' | 'ignore';
  target: string;
  key: string;
  label: string;
  type: string;
}
const choices = ref<MappingChoice[]>([]);
const settings = ref<{ index: number; draft: MappingChoice }>();
const modes = computed(() => [
  { value: 'ignore', label: t('importSkipColumn') },
  { value: 'existing', label: t('importExistingField') },
  ...(props.canCreateFields ? [{ value: 'new', label: t('importNewField') }] : []),
]);
function configure(index: number, choice: MappingChoice) {
  settings.value = { index, draft: { ...choice } };
}
function saveSettings() {
  const edit = settings.value;
  if (edit) choices.value[edit.index] = edit.draft;
  settings.value = undefined;
}
const crmZone = 'crm';
const timeZone = ref(crmZone);
const timeZones = computed(() => [
  { value: crmZone, label: t('importCrmZone') },
  ...supportedTimeZones.map((value) => ({ value, label: value })),
]);
const reading = ref(false);
const saving = ref(false);
const previewing = ref(false);
const report = shallowRef<RecordImportPreview>();
const error = shallowRef<unknown>();
const errorText = computed(() => (error.value ? publicErrorDescription(error.value) : ''));
const types = computed(() =>
  (props.newFieldTypes ?? ['short_text']).map((value) => ({
    value,
    label: t('fieldType_' + value),
  })),
);
const targets = computed(() =>
  source.value?.headers.map((header) => {
    const suggested = matchingFields(header, props.fields).map((item) => item.field);
    return [
      ...[...suggested, ...props.fields.filter((field) => !suggested.includes(field))].map(
        (field) => ({ value: field.key, label: field.label }),
      ),
    ];
  }),
);
const file = shallowRef<File | null>(null);
const linkedFields = computed(() => {
  const keys = new Set(
    choices.value.filter((choice) => choice.mode === 'existing').map((choice) => choice.target),
  );
  return props.fields.filter(
    (field) =>
      keys.has(field.key) &&
      (field.relationTarget || field.type === 'relation' || field.type === 'relation_many'),
  );
});
const mappingRows = computed(() => {
  const links = new Map(linkedFields.value.map((field) => [field.key, field]));
  return choices.value.map((choice) => ({
    choice,
    link: choice.mode === 'existing' ? links.get(choice.target) : undefined,
  }));
});
const optionalLinks = computed(() =>
  linkedFields.value.filter((field) => !field.userRelation && !field.required),
);
const createTextField = '$create';
const fallbackModes = computed<{ value: RelationFallback['mode']; label: string }[]>(() => [
  { value: 'skip', label: t('importUnmatchedSkip') },
  { value: 'text', label: t('importUnmatchedText') },
  { value: 'reject', label: t('importUnmatchedReject') },
]);
const fallbackChoices = ref<Record<string, Partial<RelationFallback>>>({});
function textTargets(link: ExchangeField) {
  const mapped = new Set(mapping.value.map((entry) => entry.field));
  const assigned = new Set<string>();
  for (const other of optionalLinks.value) {
    const policy = fallbackChoices.value[other.key];
    if (other.key !== link.key && policy?.mode === 'text' && policy.field)
      assigned.add(policy.field === createTextField ? other.key + 'String' : policy.field);
  }
  const options = props.fields
    .filter(
      (field) =>
        (field.type === 'short_text' || field.type === 'long_text') &&
        !mapped.has(field.key) &&
        !assigned.has(field.key),
    )
    .map((field) => ({ value: field.key, label: field.label }));
  const defaultKey = link.key + 'String';
  return props.canCreateFields &&
    validFieldKey.test(defaultKey) &&
    !mapped.has(defaultKey) &&
    !assigned.has(defaultKey) &&
    !props.fields.some((field) => field.key === defaultKey)
    ? [
        ...options,
        { value: createTextField, label: translateUi('importUnmatchedCreate', defaultKey) },
      ]
    : options;
}
const hasUserLink = computed(() => linkedFields.value.some((field) => field.userRelation));
const userFallback = ref<NonNullable<ImportIntent['userFallback']>>('system');
const fallbackOptions = computed(() => [
  { value: 'system', label: t('importSystem') },
  { value: 'administrator', label: t('importAdministrator') },
  { value: 'currentUser', label: t('importCurrentUser') },
]);
let generation = 0;
onBeforeUnmount(() => {
  generation++;
});
async function upload(selected: File | null | undefined) {
  file.value = selected ?? null;
  const current = ++generation;
  error.value = undefined;
  source.value = undefined;
  choices.value = [];
  fallbackChoices.value = {};
  reading.value = !!selected;
  if (!selected) return;
  try {
    const parsed = await readExchangeFile(selected);
    if (current !== generation) return;
    if (
      parsed.rows.length > recordExchangeLimits.rows ||
      parsed.headers.length > recordExchangeLimits.columns
    )
      throw new Error(limitHint());
    source.value = parsed;
    const suggestions = parsed.headers.map((header) => matchingFields(header, props.fields));
    const exactKeys = new Set(
      suggestions.flatMap((items) =>
        items.filter((item) => item.score === 2).map((item) => item.field.key),
      ),
    );
    const used = new Set<string>();
    choices.value = parsed.headers.map((header, index) => {
      const [best, next] = suggestions[index] ?? [];
      const safePartial = best && !exactKeys.has(best.field.key) && !/[.]|\s[-–—]\s/u.test(header);
      const target =
        best &&
        best.score !== next?.score &&
        !used.has(best.field.key) &&
        (best.score === 2 || safePartial)
          ? best.field.key
          : '';
      used.add(target);
      return {
        mode: target ? 'existing' : 'ignore',
        target,
        key: validFieldKey.test(header) ? header : '',
        label: header,
        type: 'short_text',
      };
    });
  } catch (reason) {
    if (current === generation) error.value = reason;
  } finally {
    if (current === generation) reading.value = false;
  }
}
const mapping = computed<ImportIntent['mapping']>(() =>
  choices.value.flatMap((choice, column) => {
    if (choice.mode === 'ignore') return [];
    if (choice.mode === 'existing') return [{ column, field: choice.target }];
    return [
      {
        column,
        field: choice.key.trim(),
        newField: { label: choice.label.trim(), type: choice.type },
      },
    ];
  }),
);
const issue = computed(() => {
  const used = new Set<string>();
  for (const item of mapping.value) {
    if (!item.field && !item.newField) return t('importChooseExisting');
    if (item.newField) {
      if (!item.newField.label) return t('importEnterLabel');
      if (!validFieldKey.test(item.field)) return t('importInvalidKey');
      if (props.fields.some((field) => field.key === item.field)) return t('importDuplicateKey');
    }
    if (used.has(item.field)) return t('importUniqueMapping');
    used.add(item.field);
  }
  for (const link of optionalLinks.value) {
    const policy = fallbackChoices.value[link.key];
    if (!policy?.mode) return t('importUnmatchedChoose');
    if (policy.mode === 'text' && !textTargets(link).some((item) => item.value === policy.field))
      return t('importUnmatchedChooseField');
  }
  return '';
});
function limitHint() {
  return translateUi(
    'importLimits',
    recordExchangeLimits.rows,
    recordExchangeLimits.columns,
    recordExchangeLimits.bodyMiB,
  );
}
const intent = computed<ImportIntent | undefined>(() => {
  if (!source.value || !source.value.rows.length || !mapping.value.length || issue.value) return;
  const relationFallbacks: Record<string, RelationFallback> = {};
  for (const link of optionalLinks.value) {
    const { mode, field } = fallbackChoices.value[link.key] ?? {};
    if (mode)
      relationFallbacks[link.key] = {
        mode,
        ...(mode === 'text' && field && field !== createTextField ? { field } : {}),
      };
  }
  return {
    ...source.value,
    skipAutomations: skipAutomations.value,
    mapping: mapping.value,
    ...(optionalLinks.value.length ? { relationFallbacks } : {}),
    ...(hasUserLink.value ? { userFallback: userFallback.value } : {}),
    ...(timeZone.value === crmZone ? {} : { timeZone: timeZone.value }),
  };
});
watch(intent, () => {
  report.value = undefined;
});
async function analyze() {
  const input = intent.value;
  if (!input || previewing.value || saving.value) return;
  previewing.value = true;
  report.value = undefined;
  error.value = undefined;
  try {
    const result = await props.preview(input);
    if (intent.value === input) report.value = result;
  } catch (reason) {
    if (intent.value === input) error.value = reason;
  } finally {
    previewing.value = false;
  }
}
async function run() {
  const input = intent.value;
  if (!input || saving.value || previewing.value || report.value?.invalidRows) return;
  saving.value = true;
  error.value = undefined;
  try {
    await props.submit(input);
    emit('close');
  } catch (reason) {
    error.value = reason;
  } finally {
    saving.value = false;
  }
}
</script>
<template>
  <UModal
    open
    :title="t('importTitle')"
    :dismissible="!saving"
    :close="!saving"
    :ui="{ content: 'sm:max-w-4xl' }"
    @update:open="!$event && !saving && emit('close')"
  >
    <template #body
      ><fieldset class="space-y-4" :disabled="saving || previewing">
        <UFileUpload
          :model-value="file"
          :ui="{
            base: 'data-[dragging=true]:bg-primary/15 data-[dragging=true]:ring-2 data-[dragging=true]:ring-primary',
          }"
          accept=".csv,.xlsx"
          variant="area"
          :label="t('importDropFile')"
          :aria-label="t('importDropFile')"
          :disabled="saving"
          @update:model-value="upload"
        >
          <template #file-leading="{ file: selectedFile }">
            <span
              class="max-w-full break-all px-8 py-4 text-center text-lg font-semibold text-toned"
              >{{ selectedFile.name }}</span
            >
          </template>
        </UFileUpload>
        <p class="text-sm text-muted">{{ limitHint() }}</p>
        <UFormField :label="t('importZone')" :help="t('importZoneHint')" size="sm">
          <USelectMenu
            v-model="timeZone"
            value-key="value"
            :items="timeZones"
            :aria-label="t('importZone')"
            class="w-full"
          />
        </UFormField>
        <p v-if="reading" role="status">{{ t('importReading') }}</p>
        <section v-if="source" class="space-y-2">
          <h3 class="font-medium">{{ t('importMapping') }}</h3>
          <div class="hidden sm:grid sm:grid-cols-4 gap-3 text-sm text-muted" aria-hidden="true">
            <span>{{ t('importColumn') }}</span
            ><span>{{ t('importAction') }}</span
            ><span>{{ t('importTarget') }}</span
            ><span>{{ t('settings') }}</span>
          </div>
          <div
            v-for="({ choice, link }, index) in mappingRows"
            :key="index"
            role="group"
            :aria-labelledby="`${mappingId}-column-${index}`"
            class="grid grid-cols-1 items-start gap-2 border-b border-default py-2 sm:grid-cols-4 sm:gap-3"
          >
            <span :id="`${mappingId}-column-${index}`" class="font-medium break-words">
              {{ source.headers[index] }}
            </span>
            <USelect
              v-model="choice.mode"
              :items="modes"
              :aria-label="t('importColumnAction').replace('{n}', String(index + 1))"
            />
            <USelectMenu
              v-if="choice.mode === 'existing'"
              v-model="choice.target"
              :items="targets?.[index]"
              value-key="value"
              :placeholder="t('importChooseField')"
              :aria-label="t('importColumnTarget').replace('{n}', String(index + 1))"
            />
            <template v-if="choice.mode === 'new'">
              <span>{{ choice.label }}</span>
              <UButton
                :label="t('importConfigure')"
                icon="i-tabler-settings"
                variant="ghost"
                color="neutral"
                @click="configure(index, choice)"
              />
            </template>
            <UFormField
              v-if="link?.userRelation"
              :label="t('importUserMatch')"
              class="min-w-0"
              size="sm"
            >
              <USelect
                :id="`${mappingId}-user-fallback-${index}`"
                v-model="userFallback"
                :items="fallbackOptions"
                class="w-full"
                :ui="{ value: 'whitespace-normal wrap-anywhere' }"
              />
            </UFormField>
            <div v-else-if="link && !link.required" class="grid min-w-0 grid-cols-1 gap-2">
              <UFormField :label="translateUi('importUnmatchedRelation', link.label)" size="sm">
                <USelect
                  :id="`${mappingId}-fallback-${index}`"
                  :model-value="fallbackChoices[link.key]?.mode"
                  :items="
                    fallbackModes.filter(
                      (item) => item.value !== 'text' || textTargets(link).length,
                    )
                  "
                  class="w-full"
                  :ui="{ value: 'whitespace-normal wrap-anywhere' }"
                  @update:model-value="fallbackChoices[link.key] = { mode: $event }"
                />
              </UFormField>
              <USelect
                v-if="fallbackChoices[link.key]?.mode === 'text'"
                v-model="fallbackChoices[link.key]!.field"
                :items="textTargets(link)"
                :placeholder="t('importChooseField')"
                :aria-label="translateUi('importUnmatchedField', link.label)"
                size="sm"
                :ui="{ value: 'whitespace-normal wrap-anywhere' }"
              />
              <p v-if="fallbackChoices[link.key]?.mode === 'skip'" class="text-sm text-muted">
                {{ t('importUnmatchedSkipWarning') }}
              </p>
            </div>
            <UAlert
              v-if="link && !link.userRelation && (link.relationTarget || link.required)"
              color="error"
              variant="subtle"
              icon="i-tabler-alert-circle"
              class="sm:col-span-4"
              :title="
                link.relationTarget
                  ? t('importLinksFirst').replace('{objects}', link.relationTarget)
                  : undefined
              "
              :description="
                link.required ? t('importLinkRequired').replace('{fields}', link.label) : undefined
              "
            />
          </div>
          <p v-if="issue" class="text-sm text-error" role="status">
            {{ issue }}
          </p>
        </section>
        <div v-if="report" class="space-y-2 text-sm" role="status">
          <p class="text-muted">{{ t('importPreviewScope') }}</p>
          <p>
            {{
              translateUi(
                'importPreviewSummary',
                report.rows,
                report.invalidRows,
                report.matches.matched,
                report.matches.missing,
                report.matches.ambiguous,
              )
            }}
          </p>
          <p v-if="report.newFields.length">
            {{ translateUi('importPreviewNewFields', report.newFields.join(', ')) }}
          </p>
          <ul v-if="report.errors.length" class="list-disc ps-5 text-error">
            <li v-for="(problem, index) in report.errors" :key="index">
              {{ formatValidationMessage(problem) }}
            </li>
          </ul>
        </div>
        <p v-if="error" role="alert" class="text-error text-sm whitespace-pre-line">
          {{ errorText }}
        </p>
        <UCheckbox
          v-model="skipAutomations"
          :label="t('skipAutomations')"
          :disabled="saving"
        /></fieldset
    ></template>
    <template #footer
      ><UButton color="neutral" variant="ghost" :disabled="saving" @click="emit('close')">{{
        t('cancel')
      }}</UButton>
      <UButton
        color="neutral"
        variant="outline"
        :loading="previewing"
        :disabled="!intent || saving"
        @click="analyze"
      >
        {{ t('importPreview') }}
      </UButton>
      <UButton
        :loading="saving"
        :disabled="!intent || previewing || !!report?.invalidRows"
        @click="run"
        >{{ t('importRun') }}</UButton
      ></template
    >
  </UModal>
  <UModal
    v-if="settings"
    open
    :title="t('importFieldSettings')"
    @update:open="!$event && (settings = undefined)"
  >
    <template #body
      ><div class="grid gap-3">
        <FieldIdentityInputs
          v-model:label="settings.draft.label"
          v-model:field-key="settings.draft.key"
          v-model:type="settings.draft.type"
          :types="types"
        /></div
    ></template>
    <template #footer
      ><UButton variant="ghost" color="neutral" @click="settings = undefined">{{
        t('cancel')
      }}</UButton
      ><UButton @click="saveSettings">{{ t('apply') }}</UButton></template
    >
  </UModal>
</template>
