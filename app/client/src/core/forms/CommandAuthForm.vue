<script setup lang="ts">
import { translateUi } from '@core/i18n/ui-text';

import { computed, onScopeDispose, reactive, ref, watch } from 'vue';
import UAuthForm, { type AuthFormField } from '@nuxt/ui/components/AuthForm.vue';
import type { FormError, Form } from '@nuxt/ui';
import type { ObjectDescriptor, FieldDescriptor } from '@core/metadata/contracts';
import type { RecordValues } from '@core/records/contracts';
import FieldEditor from '@core/fields/FieldEditor.vue';
import { requireInjection } from '@core/runtime/injection';
import { fieldsPort } from '@core/runtime/ports';
import { useLabels } from '@core/i18n/use-labels';
import { compileDraft, inputEntry, type DraftEntry } from './record-draft';
import PasswordRequirements from './PasswordRequirements.vue';
import { passwordRequirementIssue } from '@core/auth/password-policy';
import ErrorState from '@core/ui/ErrorState.vue';

const props = defineProps<{
  descriptor: ObjectDescriptor;
  preset?: RecordValues;
  busy?: boolean;
  error?: unknown;
  title: string;
  description?: string;
  submitLabel: string;
  labels?: Readonly<Record<string, string>>;
  validateValues?: (values: RecordValues) => FormError[];
  readonlyFields?: FieldDescriptor[];
}>();
const emit = defineEmits<{ save: [values: RecordValues]; dirty: [value: boolean] }>();
const translations = useLabels();
const runtime = requireInjection(fieldsPort);
const auth = ref<{
  state: Record<string, unknown>;
  formRef: Form<Record<string, unknown>> | null;
}>();
const controls = reactive<Record<string, DraftEntry>>({});
const validationError = ref('');
const fields = computed(() =>
  props.descriptor.fields.filter((field) =>
    Object.hasOwn(props.descriptor.valuesSchemas.create.properties, field.key),
  ),
);
function baseline(field: FieldDescriptor) {
  return inputEntry(
    field,
    props.preset?.[field.key] ?? field.valueSchema?.default,
    runtime,
    translations.timeZone.value,
    translations.locale.value,
  );
}
const authFields = computed<AuthFormField[]>(() =>
  [...fields.value, ...(props.readonlyFields ?? [])].map((field) => ({
    name: field.key,
    label: props.labels?.[field.key] ?? translations.field(props.descriptor.key, field.key),
    // Nuxt UI uses the help prop to associate the slot with the input.
    help: field.key === 'password' ? translations.t('formsPasswordRequirements') : undefined,
    type: field.config['inputType'] === 'password' ? 'password' : 'text',
    required: field.required,
    error: false,
    readonly: props.readonlyFields?.some((item) => item.key === field.key) === true,
    defaultValue: baseline(field).input,
    autocomplete:
      field.config['inputType'] === 'password'
        ? 'new-password'
        : field.key === 'username'
          ? 'username'
          : undefined,
  })),
);
function entry(field: FieldDescriptor, state = auth.value?.state): DraftEntry {
  const control = controls[field.key];
  if (control) return control;
  const input = state?.[field.key] ?? baseline(field).input;
  return { state: 'value', input: typeof input === 'boolean' ? input : String(input ?? '') };
}
function compiled(state = auth.value?.state) {
  return compileDraft(
    props.descriptor,
    Object.fromEntries(fields.value.map((field) => [field.key, entry(field, state)])),
    undefined,
    runtime,
    translations.timeZone.value,
    translations.locale.value,
    'form',
  );
}
function validate(state: Record<string, unknown>): FormError[] {
  const result = compiled(state);
  const errors = [
    ...result.issues.map((issue) => {
      const field = fields.value.find((candidate) => candidate.key === issue.field);
      const min = field?.config['minLength'];
      const max = field?.config['maxLength'];
      const input = field ? String(entry(field, state).input) : '';
      const tooShort =
        issue.code === 'invalidLength' &&
        typeof min === 'number' &&
        (field?.config['inputType'] === 'password'
          ? passwordRequirementIssue(input, min, typeof max === 'number' ? max : Infinity) ===
            'tooShort'
          : input.length < min);
      const message = tooShort
        ? translateUi('formsAtLeastValue1Characters', min)
        : issue.code === 'invalidLength' && typeof max === 'number'
          ? translateUi('formsNoMoreThanValue1Characters', max)
          : translations.t(issue.code);
      return { name: issue.field, message };
    }),
    ...(result.issues.length ? [] : (props.validateValues?.(result.values) ?? [])),
  ];
  validationError.value = errors
    .map(
      (issue) =>
        `${issue.name ? translations.field(props.descriptor.key, issue.name) + ': ' : ''}${issue.message}`,
    )
    .join('\n');
  return errors;
}
function collect() {
  if (props.busy) return undefined;
  const errors = validate(auth.value?.state ?? {});
  auth.value?.formRef?.setErrors(errors);
  return errors.length ? undefined : compiled().values;
}
function submit() {
  const values = collect();
  if (values) emit('save', values);
}
function change(field: FieldDescriptor, value: DraftEntry) {
  controls[field.key] = value;
  if (auth.value) auth.value.state[field.key] = value.controls?.input ?? value.input;
}
function reset() {
  for (const key of Object.keys(controls)) delete controls[key];
  if (auth.value) for (const key of Object.keys(auth.value.state)) auth.value.state[key] = '';
  auth.value?.formRef?.clear();
  emit('dirty', false);
}
const dirty = computed(() =>
  fields.value.some((field) => {
    const current = entry(field);
    return (
      (current.controls?.input ?? current.input) !== baseline(field).input ||
      !!current.controls?.invalid
    );
  }),
);
watch(dirty, (value) => emit('dirty', value));
onScopeDispose(reset);
defineExpose({ collect, reset });
</script>
<template>
  <UAuthForm
    ref="auth"
    :title="title"
    :description="description"
    :fields="authFields"
    :validate="validate"
    :disabled="busy"
    :loading="busy"
    :submit="{ label: submitLabel, block: true, trailingIcon: undefined }"
    :ui="{ header: 'text-left', title: 'text-[26px] leading-tight', form: 'space-y-5' }"
    @submit="submit"
  >
    <template #title
      ><h1>{{ title }}</h1></template
    >
    <template
      v-for="field in fields.filter((item) => item.type !== 'short_text')"
      :key="field.key"
      #[`${field.key}-field`]
    >
      <FieldEditor
        :field="field"
        :label="props.labels?.[field.key] ?? translations.field(descriptor.key, field.key)"
        :entry="entry(field)"
        :disabled="busy"
        hide-label
        @change="change(field, $event)"
      />
    </template>
    <template #password-help
      ><PasswordRequirements :value="String(auth?.state.password ?? '')"
    /></template>
    <template #validation
      ><ErrorState v-if="error" :error="error" />
      <ErrorState v-if="validationError" :error="validationError"
    /></template>
  </UAuthForm>
</template>
