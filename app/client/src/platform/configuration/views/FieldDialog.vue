<script setup lang="ts">
import { enumOptions } from '@core/fields/handlers/enum-handler';
import { uniqueFieldAllowed } from '../application/source-operations';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import type { Filter } from '@core/records/contracts';
import { usePageMessage } from '@core/ui/page-messages';
import { useDraftUnloadGuard } from '@core/forms/use-draft-unload-guard';
import {
  computed,
  nextTick,
  provide,
  ref,
  watch,
  defineAsyncComponent,
  defineComponent,
  h,
} from 'vue';
const RelationFieldSettings = defineAsyncComponent(
  () => import('./field-editor/RelationFieldSettings.vue'),
);
const FieldRuleSettings = defineAsyncComponent(
  () => import('./field-editor/FieldRuleSettings.vue'),
);
const FieldOptionRulesSettings = defineAsyncComponent(
  () => import('./field-editor/FieldOptionRulesSettings.vue'),
);
const ObjectAccessEditor = defineAsyncComponent(() => import('./ObjectAccessEditor.vue'));
import FieldTheme from '@core/fields/FieldTheme.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { pageValidation } from '@core/ui/page-validation';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import FieldRebuildButton from './FieldRebuildButton.vue';
import {
  cloneJson,
  type ConfigurationBundle,
  type EntitySource,
  type FieldSource,
  type FieldSettingsPolicy,
  fieldSourceSchema,
} from '../application/contracts';
import { useLabels } from '@core/i18n/use-labels';
import { parseFormula } from '@core/formulas/expression-parser';
import { mapExpressionReferences } from '@core/formulas/binding-expression';
import { expressionProgramText, expressionSourceText } from '@core/formulas/expression-source';
import { ApiError } from '@core/http/errors';
import { useObjectDefinitions } from '@core/metadata/use-object-definitions';
import { calculationPathChoices, expressionSourceObjects } from '../application/calculation-paths';
import { fieldEditorContext } from '../application/field-editor-context';
import { fieldEditorComposition } from '../application/field-editor-composition';
import { sourceFieldDescriptor } from '../application/source-field-descriptor';
import { fieldSettingAllowed, readableSourceFields } from '../application/source-field-catalogue';
import { useQuery } from '@tanstack/vue-query';
import { fieldsPort, metadataPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { draftValue, type ControlDraft, type DraftInput } from '@core/forms/record-draft';
import { FieldInputError } from '@core/fields/contracts';
import { isGeneratedField } from '@core/fields/generated-field';
import { sameConfiguration } from '../application/configuration-snapshot';
import { booleanNullable } from '@core/fields/handlers/boolean-handler';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
const uiText = useUiText();
const props = defineProps<{
  open: boolean;
  panelTarget?: string;
  entity: EntitySource;
  bundle: ConfigurationBundle;
  fieldKey?: string;
  fieldLabel?: string;
  types: readonly { key: string; formula?: boolean }[];
  envelopeFields?: Readonly<Record<string, FieldSource>>;
  settingsPolicy?: FieldSettingsPolicy;
  persist: (
    key: string,
    field: FieldSource,
    label: string,
    options?: { unique?: boolean },
  ) => Promise<void>;
}>();
const EmbeddedDialog = defineComponent({
  inheritAttrs: false,
  setup:
    (_, { slots }) =>
    () =>
      h(
        'section',
        {
          class:
            'field-settings-body mx-auto h-full w-full max-w-[660px] overflow-auto px-2.5 py-3 space-y-4',
        },
        [slots['body']?.(), slots['footer']?.()],
      ),
});
const emit = defineEmits<{
  'update:open': [value: boolean];
}>();
const labels = useLabels();
const { t } = labels;
const fields = requireInjection(fieldsPort);
const metadata = requireInjection(metadataPort);
const expressionType = ref<string>();
const retypeConfirmed = ref(false);
const keepExpressionArchive = ref(false);
const tab = ref<'details' | 'access'>('details');
const key = ref('');
const label = ref('');
const field = ref<FieldSource>({ type: 'short_text' });
const unique = ref(false);
let originalUnique = false;
let originalUniqueIndex = false;
const hasDefault = ref(false);
const defaultInput = ref<DraftInput>('');
const defaultControls = ref<ControlDraft>();
const defaultError = ref('');
const inputErrors = ref<Partial<Record<'label' | 'key' | 'path' | 'filter' | 'formula', string>>>(
  {},
);
const editor = ref<HTMLFieldSetElement>();
const typeSettingsValid = ref(true);
const saving = ref(false);
const validationNotice = usePageMessage();
const validationMessageInvalid = ref(false);
const validationRuleInvalid = ref(false);
useDraftUnloadGuard(() => props.open);
const saveError = ref('');
const calculationFilterValid = ref(true);
function canEdit(path: string) {
  return (
    fieldSettingAllowed(props.settingsPolicy, path) &&
    (!field.value.config?.['pipelineRole'] || Boolean(props.settingsPolicy))
  );
}
function defaultDescriptor() {
  return sourceFieldDescriptor(key.value, field.value, props.bundle.catalogs ?? []);
}
function resetDefaultInput() {
  defaultControls.value = undefined;
  defaultError.value = '';
  try {
    defaultInput.value = fields
      .resolve(defaultDescriptor())
      .handler.toInput(field.value.defaultValue ?? null, {
        field: defaultDescriptor(),
        timeZone: labels.timeZone.value,
        locale: labels.locale.value,
      });
  } catch {
    defaultInput.value = '';
  }
}
watch(
  () => props.open,
  () => {
    validationNotice.clear();
    validationMessageInvalid.value = false;
    validationRuleInvalid.value = false;
    if (!props.open) return;
    saveError.value = '';
    inputErrors.value = {};
    typeSettingsValid.value = true;
    tab.value = 'details';
    calculationFilterValid.value = true;
    key.value = props.fieldKey ?? '';
    label.value = props.fieldLabel ?? props.fieldKey ?? '';
    field.value = cloneJson(
      props.fieldKey
        ? (readableSourceFields(props.entity, props.envelopeFields)[props.fieldKey] ?? {
            type: 'short_text',
          })
        : { type: 'short_text', editability: 'editable' },
    );
    originalUniqueIndex = Boolean(
      props.fieldKey &&
      props.entity.indexes?.some(
        (index) => index.unique && index.fields.length === 1 && index.fields[0] === props.fieldKey,
      ),
    );
    originalUnique =
      originalUniqueIndex ||
      (field.value.type === 'uuid' && field.value.config?.['unique'] !== false);
    unique.value = originalUnique;
    hasDefault.value = Object.hasOwn(field.value, 'defaultValue');
    resetDefaultInput();
  },
  { immediate: true },
);
const generated = computed(() => isGeneratedField(field.value.type));
const expressionField = computed(() => field.value.type === 'expression');
const entityMetadata = useQuery({
  queryKey: computed(() => ['metadata', 'object', props.entity.key]),
  enabled: computed(() => props.open && expressionField.value && !!props.fieldKey),
  queryFn: ({ signal }) => metadata.object(props.entity.key, signal),
});
const publishedExpression = computed(() =>
  entityMetadata.data.value?.fields.find(
    (descriptor) => descriptor.key === props.fieldKey && descriptor.type === 'expression',
  ),
);
const expressionRetype = computed(
  () =>
    !!publishedExpression.value &&
    !!expressionType.value &&
    publishedExpression.value.resultType !== expressionType.value,
);
watch(expressionRetype, () => {
  retypeConfirmed.value = false;
  keepExpressionArchive.value = false;
});
const retypeAllowed = computed(() => publishedExpression.value?.expressionRetypeAllowed === true);
const retypeReady = computed(
  () =>
    (!props.fieldKey || !expressionField.value || !entityMetadata.isPending.value) &&
    (!expressionRetype.value || (retypeAllowed.value && retypeConfirmed.value)),
);
const derived = computed(() => ['lookup', 'rollup'].includes(field.value.type));
const computedField = computed(
  () => expressionField.value || derived.value || field.value.formula?.enabled === true,
);
const uniqueAvailable = computed(() => uniqueFieldAllowed(field.value));
const pipelineManaged = computed(() => Boolean(field.value.config?.['pipelineRole']));
const showFillGenerated = computed(
  () =>
    props.open &&
    generated.value &&
    props.fieldKey !== 'recordId' &&
    field.value.storage !== 'envelope' &&
    !props.entity.archived &&
    !props.entity.deleted &&
    !field.value.archived &&
    !field.value.deleted &&
    tab.value === 'details' &&
    canEdit('config'),
);
const canFillGenerated = computed(() => {
  const fieldKey = props.fieldKey;
  if (!showFillGenerated.value || !fieldKey) return false;
  const published = props.entity.fields[fieldKey];
  return (
    !!published &&
    published.type === field.value.type &&
    published.storage !== 'envelope' &&
    !published.archived &&
    !published.deleted &&
    typeSettingsValid.value &&
    label.value === (props.fieldLabel ?? fieldKey) &&
    unique.value === originalUnique &&
    sameConfiguration(field.value, published)
  );
});
watch(
  () => [field.value.type, field.value.config, computedField.value] as const,
  ([type, config, computed], previous) => {
    if (!canEdit('required') || !canEdit('defaultValue')) return;
    if (computed || type !== 'boolean' || booleanNullable({ config })) {
      if (
        type === 'boolean' &&
        previous?.[0] === 'boolean' &&
        !booleanNullable({ config: previous[1] })
      )
        field.value.required = false;
      return;
    }
    field.value.required = true;
    hasDefault.value = true;
    if (typeof defaultInput.value !== 'boolean') defaultInput.value = false;
  },
);
const formulaAllowed = computed(
  () =>
    !generated.value && props.types.find((type) => type.key === field.value.type)?.formula === true,
);
const needsSourceDefinitions = () =>
  props.open &&
  (derived.value || expressionField.value || formulaAllowed.value || canEdit('rules'));
const sourceDefinitions = useObjectDefinitions(
  () => (needsSourceDefinitions() ? expressionSourceObjects(props.bundle, props.entity) : []),
  needsSourceDefinitions,
);
function pathsFor(entity: EntitySource) {
  return calculationPathChoices(
    props.bundle,
    entity,
    labels.field,
    props.envelopeFields,
    sourceDefinitions.value,
  );
}
const pathChoices = computed(() =>
  pathsFor(props.entity).filter((choice) => choice.value !== key.value),
);

const scalarExpressionSources = new Set([
  'short_text',
  'long_text',
  'integer',
  'decimal',
  'currency',
  'boolean',
  'date',
  'datetime',
  'duration',
  'uuid',
  'auto_number',
  'enum',
  'url',
  'email',
  'phone',
]);
const formulaFields = computed(() =>
  pathChoices.value
    .filter(
      (choice) =>
        choice.relationHops <= 1 &&
        (!choice.relationHops || choice.targetObject !== props.entity.key) &&
        choice.type &&
        (!expressionField.value || scalarExpressionSources.has(choice.type)) &&
        !choice.many,
    )
    .map((choice) => ({
      value: choice.value,
      label: choice.label,
      type: choice.type,
    })),
);
const calculationPaths = computed(() => {
  const aggregate = String(calculation.value['aggregate'] ?? 'sum');
  return pathChoices.value
    .filter((choice) => {
      if (
        choice.relationHops > 1 ||
        (choice.relationHops && choice.targetObject === props.entity.key)
      )
        return false;
      if (field.value.type === 'lookup') {
        if (!choice.type || !choice.value.includes('.')) return false;
        return (
          !choice.many ||
          [
            'short_text',
            'long_text',
            'uuid',
            'auto_number',
            'url',
            'email',
            'phone',
            'enum',
            'string_array',
            'multi_url',
            'multi_email',
            'multi_phone',
            'multi_enum',
          ].includes(choice.type)
        );
      }
      if (!choice.many) return false;
      if (aggregate === 'count') return choice.fieldKey === undefined;
      if (!choice.type) return false;
      if (aggregate === 'count_distinct')
        return ![
          'string_array',
          'multi_url',
          'multi_email',
          'multi_phone',
          'multi_enum',
          'relation',
          'relation_many',
        ].includes(choice.type);
      if (aggregate === 'sum' || aggregate === 'avg')
        return ['integer', 'decimal', 'currency'].includes(choice.type);
      return ['integer', 'decimal', 'currency', 'date', 'datetime', 'duration'].includes(
        choice.type,
      );
    })
    .map((choice) => ({ value: choice.value, label: choice.label }));
});
const calculationFilterFields = computed(() => {
  const selected = pathChoices.value.find(
    (choice) => choice.value === String(calculation.value['path'] ?? ''),
  );
  const terminal = props.bundle.entities.find((entity) => entity.key === selected?.targetObject);
  if (!terminal) return [];
  return pathsFor(terminal)
    .filter(
      (choice) =>
        choice.type &&
        choice.relationHops <= 1 &&
        (!choice.relationHops || choice.targetObject !== terminal.key),
    )
    .map((choice) => ({
      value: choice.value,
      label: choice.label,
      type: choice.type!,
      many: choice.many,
      config: choice.config,
    }));
});
const calculationResultType = computed(() => {
  const selected = pathChoices.value.find(
    (choice) => choice.value === String(calculation.value['path'] ?? ''),
  );
  const sourceType = selected?.type;
  if (field.value.type === 'lookup') {
    if (!sourceType) return '';
    if (!selected?.many) return sourceType;
    return (
      {
        short_text: 'string_array',
        long_text: 'string_array',
        uuid: 'string_array',
        auto_number: 'string_array',
        url: 'multi_url',
        email: 'multi_email',
        phone: 'multi_phone',
        enum: 'multi_enum',
        string_array: 'string_array',
        multi_url: 'multi_url',
        multi_email: 'multi_email',
        multi_phone: 'multi_phone',
        multi_enum: 'multi_enum',
      }[sourceType] ?? ''
    );
  }
  const aggregate = String(calculation.value['aggregate'] ?? 'sum');
  if (aggregate === 'count' || aggregate === 'count_distinct') return 'integer';
  if (aggregate === 'avg' && sourceType === 'integer') return 'decimal';
  return sourceType ?? '';
});
const sections = computed(() => fieldEditorComposition(field.value.type));
const calculation = computed<Record<string, unknown>>(() => {
  const value = field.value.config?.['calculation'];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
});
const presentation = computed<Record<string, unknown>>(() => {
  const value = field.value['presentation'];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
});
function setPresentation(name: 'copyable' | 'inlineEditable', value: boolean) {
  if (!canEdit(`presentation.${name}`)) return;
  field.value['presentation'] = { ...presentation.value, [name]: value };
}
function setCalculation(name: string, value: unknown) {
  if (!canEdit(`config.calculation.${name}`)) return;
  const next = { ...calculation.value };
  if (name === 'filter' && !value) delete next[name];
  else next[name] = value;
  field.value.config = { ...field.value.config, calculation: next };
  if (
    name === 'aggregate' &&
    next['path'] &&
    !calculationPaths.value.some((choice) => choice.value === next['path'])
  ) {
    delete next['path'];
    field.value.config = { ...field.value.config, calculation: next };
  }
}
function formula(enabled: boolean) {
  if (!canEdit('formula')) return;
  field.value.formula = {
    enabled,
    expression: field.value.formula?.expression ?? { source: '', version: 2 },
  };
  if (enabled) {
    field.value.required = false;
    hasDefault.value = false;
    if (field.value.rules)
      field.value.rules = field.value.rules.visible ? { visible: field.value.rules.visible } : {};
  } else if (field.value.storage === 'virtual') {
    field.value.storage = 'column';
  }
}
function changedType(type: string) {
  const wasGenerated = generated.value;
  field.value.type = type;
  typeSettingsValid.value = true;
  field.value.config =
    type === 'expression'
      ? { source: '[@number]', timeZone: effectiveZone(labels.timeZone.value) }
      : {};
  delete field.value.formula;
  field.value.storage = 'column';
  unique.value = type === 'email' || type === 'uuid';
  if (generated.value) {
    field.value.editability = 'read_only';
    delete field.value.required;
    hasDefault.value = false;
    if (field.value.rules)
      field.value.rules = field.value.rules.visible ? { visible: field.value.rules.visible } : {};
  } else if (wasGenerated) {
    field.value.editability = 'editable';
  }
  if (derived.value) {
    field.value.required = false;
    hasDefault.value = false;
    if (field.value.rules)
      field.value.rules = field.value.rules.visible ? { visible: field.value.rules.visible } : {};
    field.value.config = {
      calculation: { path: '', ...(field.value.type === 'rollup' ? { aggregate: 'sum' } : {}) },
    };
  }
  delete field.value.defaultValue;
  resetDefaultInput();
}
watch(label, () => delete inputErrors.value.label);
watch(key, (owner) => {
  delete inputErrors.value.key;
  const validation = field.value.rules?.validation;
  if (!props.fieldKey && owner && validation && !validation.relatedObject) {
    function bindOwner(filters: Filter[]) {
      for (const condition of filters) {
        if ('logic' in condition) bindOwner(condition.filters);
        else {
          if (condition.left) {
            const previous = condition.left.$expr;
            const source = mapExpressionReferences(expressionSourceText(previous), (path) =>
              path === 'currentRecord.values.' + condition.field
                ? 'ref(' + JSON.stringify('currentRecord.values.' + owner) + ')'
                : undefined,
            );
            condition.left.$expr = typeof previous === 'string' ? source : { ...previous, source };
          }
          condition.field = owner;
        }
      }
    }
    bindOwner(validation.invalidWhen);
  }
});
watch(defaultInput, () => (defaultError.value = ''));
watch(
  () => calculation.value['path'],
  () => delete inputErrors.value.path,
);
watch(
  () => calculation.value['filter'],
  () => delete inputErrors.value.filter,
);
watch(
  () => field.value.formula?.enabled,
  () => delete inputErrors.value.formula,
);

function reportFailure(error: unknown) {
  if (error instanceof ApiError && error.status === 0) {
    saveError.value = translateUi('settingsCouldNotConfirmTheSaveCheckYour');
    return;
  }
  if (error instanceof ApiError && error.status === 422) {
    const reason = pageValidation(error, t);
    if (reason?.field === 'rules.validation') {
      validationRuleInvalid.value = true;
      validationNotice.show('error', t('pageValidationTitle'), reason.description);
      return;
    }
    const message = error.message;
    if (message === 'Service object settings are managed by the application') {
      saveError.value = translateUi('settingsThisFieldIsManagedByTheApplication');
      return;
    }
    if (
      /system field|envelope field|protected field|field .+ property .+ managed by the application/i.test(
        message,
      ) ||
      error.details?.['configurationFieldSection'] === 'settings'
    ) {
      saveError.value = translateUi('settingsThisSystemFieldHasProtectedPropertiesChange');
      return;
    }
    const section = error.details?.['configurationFieldSection'];
    const matches =
      !section ||
      (error.details?.['configurationObjectKey'] === props.entity.key &&
        error.details?.['configurationFieldKey'] === key.value);
    if (
      matches &&
      field.value.formula?.enabled &&
      (section === 'formula' || /\bformula\b/i.test(message))
    ) {
      inputErrors.value.formula =
        message === 'Formula result type differs from the field type'
          ? translateUi('settingsTheFormulaResultMustMatchTheSelected')
          : publicErrorDescription(error);
      return;
    }
    if (
      matches &&
      derived.value &&
      (section === 'calculation' || /lookup|rollup|calculation path/i.test(message))
    ) {
      inputErrors.value.path = publicErrorDescription(error);
      return;
    }
  }
  saveError.value = publicErrorDescription(error);
}

async function focusInvalid() {
  await nextTick();
  const invalid = editor.value?.querySelector<HTMLElement>('[aria-invalid="true"]');
  const details = invalid?.closest('details');
  if (details) details.open = true;
  invalid?.focus();
}

async function save() {
  if (saving.value || tab.value !== 'details') return;
  saveError.value = '';
  inputErrors.value = {};
  defaultError.value = '';
  validationMessageInvalid.value = false;
  validationRuleInvalid.value = false;
  validationNotice.clear();
  try {
    if (field.value.rules?.validation && !field.value.rules.validation.message.trim()) {
      validationMessageInvalid.value = true;
      validationNotice.show('error', t('pageValidationTitle'), t('settingsEnterValidationReason'));
      await focusInvalid();
      return;
    }
    if (derived.value && !calculation.value['path'])
      inputErrors.value.path = translateUi('settingsSelectADataPathForTheCalculation');
    if (field.value.type === 'rollup' && !calculationFilterValid.value)
      inputErrors.value.filter = translateUi('settingsCorrectTheRollupFilterConditions');
    const normalizedLabel = label.value.trim();
    if (!normalizedLabel) inputErrors.value.label = translateUi('settingsEnterAFieldName');
    if (!/^[a-z][A-Za-z0-9]{0,62}$/.test(key.value))
      inputErrors.value.key = translateUi('settingsEnterAKeyContainingLatinLettersAnd');
    else if (
      !props.fieldKey &&
      Object.hasOwn(readableSourceFields(props.entity, props.envelopeFields), key.value) &&
      !readableSourceFields(props.entity, props.envelopeFields)[key.value]?.deleted
    )
      inputErrors.value.key = t('alreadyExists');
    const formula = field.value.formula;
    if (formula?.enabled) {
      try {
        parseFormula(expressionProgramText(formula.expression));
      } catch (error) {
        inputErrors.value.formula = publicErrorDescription(error);
      }
    }
    const result = cloneJson(field.value);
    if ((computedField.value || generated.value) && canEdit('presentation.inlineEditable')) {
      result.presentation = { ...presentation.value, inlineEditable: false };
    }
    if (canEdit('defaultValue') && hasDefault.value && !computedField.value && !generated.value) {
      const descriptor = defaultDescriptor();
      try {
        result.defaultValue = draftValue(
          descriptor,
          { state: 'value', input: defaultInput.value, controls: defaultControls.value },
          fields,
          labels.timeZone.value,
          labels.locale.value,
        );
      } catch (error) {
        defaultError.value =
          error instanceof FieldInputError ? t(error.key) : publicErrorDescription(error);
      }
    } else if (canEdit('defaultValue')) delete result.defaultValue;
    if (
      !typeSettingsValid.value ||
      !retypeReady.value ||
      Object.keys(inputErrors.value).length ||
      defaultError.value
    ) {
      await focusInvalid();
      return;
    }
    const changeUniqueness =
      uniqueAvailable.value &&
      canEdit('unique') &&
      (!props.fieldKey || unique.value !== originalUnique);
    if (result.type === 'uuid' && changeUniqueness) {
      result.config = { ...result.config, unique: unique.value };
    }
    if (expressionRetype.value && publishedExpression.value) {
      const previous = publishedExpression.value.resultType;
      const suffix = previous
        .split('_')
        .map((part) => part[0]!.toUpperCase() + part.slice(1))
        .join('');
      const prefix = key.value.slice(0, 63 - suffix.length - 4) + suffix;
      let archive = prefix;
      for (let index = 2; Object.hasOwn(props.entity.fields, archive); index++)
        archive = prefix + index.toString(36);
      result.config = {
        ...result.config,
        archivePrevious: {
          key: archive,
          type: previous,
          visible: keepExpressionArchive.value,
        },
      };
    }
    const parsed = fieldSourceSchema.parse(result);
    saving.value = true;
    if (changeUniqueness && (result.type !== 'uuid' || (originalUniqueIndex && !unique.value)))
      await props.persist(key.value, parsed, normalizedLabel, { unique: unique.value });
    else await props.persist(key.value, parsed, normalizedLabel);
    emit('update:open', false);
  } catch (error) {
    reportFailure(error);
    saving.value = false;
    await focusInvalid();
  } finally {
    saving.value = false;
  }
}
function editability(value: unknown) {
  if (generated.value || !canEdit('editability')) return;
  if (
    value === 'editable' ||
    value === 'read_only' ||
    value === 'api_only' ||
    value === 'read_only_after_create'
  )
    field.value.editability = value;
}
function expression(value: string) {
  if (!canEdit('formula.expression')) return;
  delete inputErrors.value.formula;
  const previous = field.value.formula?.expression;
  field.value.formula = {
    enabled: field.value.formula?.enabled ?? true,
    expression: typeof previous === 'string' ? value : { source: value, version: 2 },
  };
}
provide(fieldEditorContext, {
  key,
  label,
  field,
  unique,
  uniqueAvailable,
  fieldKey: computed(() => props.fieldKey),
  publishedOptionKeys: computed(() =>
    enumOptions((props.fieldKey && props.entity.fields[props.fieldKey]?.config) || {}).map(
      (item) => item.key,
    ),
  ),
  catalogs: computed(() => props.bundle.catalogs ?? []),
  types: props.types,
  hasDefault,
  defaultInput,
  defaultControls,
  defaultError,
  inputErrors,
  typeSettingsValid,
  derived,
  computedField,
  formulaAllowed,
  formulaFields,
  expressionType,
  expressionResultLocked: computed(() =>
    retypeAllowed.value ? undefined : publishedExpression.value?.resultType,
  ),
  calculationFilterFields,
  calculationFilterValid,
  calculationPaths,
  calculationResultType,
  calculation,
  presentation,
  t,
  canEdit,
  changedType,
  resetDefaultInput,
  setEditability: editability,
  setFormula: formula,
  setExpression: expression,
  setCalculation,
  setPresentation,
});
</script>
<template>
  <FieldTheme size="md" settings>
    <Teleport :to="panelTarget ?? 'body'" :disabled="!panelTarget">
      <component
        v-if="!panelTarget || open"
        :is="panelTarget ? EmbeddedDialog : UModal"
        :open="open"
        :dismissible="!saving"
        :close="!saving"
        :title="
          fieldKey
            ? uiText('settingsEditFieldValue1', fieldLabel ?? fieldKey)
            : uiText('importNewField')
        "
        :ui="{
          content: 'max-w-[660px]',
          body: 'field-settings-body px-2.5 sm:px-2.5',
          header: 'px-2.5 sm:px-2.5',
          footer: 'px-2.5 sm:px-2.5',
        }"
        @update:open="!saving && emit('update:open', $event)"
      >
        <template #body>
          <div v-if="fieldKey" class="flex gap-2 mb-4">
            <UButton
              color="neutral"
              :variant="tab === 'details' ? 'soft' : 'ghost'"
              :disabled="saving"
              @click="tab = 'details'"
              >{{ uiText('settingsParameters') }}</UButton
            >
            <UButton
              color="neutral"
              :variant="tab === 'access' ? 'soft' : 'ghost'"
              :disabled="saving"
              @click="tab = 'access'"
              >{{ uiText('metaAccess') }}</UButton
            >
          </div>
          <ObjectAccessEditor
            v-if="tab === 'access' && fieldKey"
            :object-key="entity.key"
            :field-key="fieldKey"
            :system="entity.persistence === 'system'"
          />
          <fieldset v-else ref="editor" class="field-settings-grid" :disabled="saving">
            <p v-if="pipelineManaged" class="text-sm text-muted">
              {{ uiText('settingsThisFieldIsManagedByAPipeline') }}
            </p>
            <p v-else-if="settingsPolicy" class="text-sm text-muted">
              {{ uiText('settingsThisFieldSStructureAndValueWrites') }}
            </p>
            <UCheckbox
              :model-value="field.hidden === true"
              :label="uiText('settingsHidden')"
              :disabled="!!field.workflowService || !canEdit('hidden')"
              @update:model-value="field.hidden = $event === true"
            />
            <UCheckbox
              v-if="field.workflowService"
              v-model="field.workflowService.publishExternal"
              :label="uiText('settingsPublishServiceFieldInTheExternalAPI')"
              :disabled="!canEdit('workflowService.publishExternal')"
            />
            <UCheckbox
              :model-value="field.showInFeed === true"
              :label="uiText('settingsShowInActivityFeed')"
              :disabled="!canEdit('showInFeed')"
              @update:model-value="field.showInFeed = $event === true"
            />
            <p v-if="field.showInFeed && !entity.feedEnabled" class="text-sm text-muted">
              {{ uiText('settingsThisObjectSFeedIsDisabledEnable') }}
            </p>
            <slot name="placement" />
            <component :is="section" v-for="(section, index) in sections" :key="index" />
            <div
              v-if="expressionRetype"
              class="field-settings-wide grid gap-2 rounded-md border border-warning p-3 text-sm"
            >
              <template v-if="retypeAllowed">
                <p>{{ t('expressionRetypeWarning') }}</p>
                <UCheckbox v-model="retypeConfirmed" :label="t('expressionRetypeConfirm')" />
                <UCheckbox
                  v-model="keepExpressionArchive"
                  :label="t('expressionRetypeKeepArchive')"
                />
              </template>
              <p v-else role="alert">{{ t('expressionRetypeBlocked') }}</p>
            </div>
            <fieldset :disabled="!canEdit('rules')">
              <FieldRuleSettings
                :bundle="bundle"
                :entity="entity"
                :field="field"
                :field-key="key"
                :field-label="label"
                :message-invalid="validationMessageInvalid"
                :rule-invalid="validationRuleInvalid"
                :paths-for="pathsFor"
                :computed-field="computedField || generated"
                :envelope-fields="envelopeFields"
                @change="
                  (rules) => {
                    field.rules = rules;
                    validationMessageInvalid = false;
                    validationRuleInvalid = false;
                    validationNotice.clear();
                  }
                "
              />
            </fieldset>
            <fieldset
              v-if="['enum', 'multi_enum'].includes(field.type) && !computedField"
              :disabled="!canEdit('config.optionRules')"
            >
              <FieldOptionRulesSettings
                :entity="entity"
                :bundle="bundle"
                :field="field"
                :catalogs="bundle.catalogs ?? []"
                :envelope-fields="envelopeFields"
                @change="field.config = $event"
              />
            </fieldset>
            <fieldset
              v-if="['relation', 'relation_many'].includes(field.type)"
              :disabled="!canEdit('config')"
            >
              <RelationFieldSettings
                :field="field"
                :field-key="key"
                :entity="entity"
                :bundle="bundle"
                @change="field.config = $event"
              />
            </fieldset>
          </fieldset>
        </template>
        <template #footer>
          <FieldRebuildButton
            v-if="
              showFillGenerated ||
              (fieldKey &&
                !entity.fields[fieldKey]?.archived &&
                (entity.fields[fieldKey]?.formula?.enabled ||
                  ['lookup', 'rollup'].includes(entity.fields[fieldKey]?.type ?? '')))
            "
            :object-key="entity.key"
            :field-key="fieldKey ?? key"
            :label="fieldLabel ?? fieldKey ?? label"
            :disabled="saving"
            :fill-generated="showFillGenerated && !expressionField"
            :recalculate-expression="showFillGenerated && expressionField"
            :save-required="showFillGenerated && !canFillGenerated"
          />
          <div class="ml-auto flex gap-2">
            <UButton
              color="neutral"
              variant="outline"
              :disabled="saving"
              @click="emit('update:open', false)"
            >
              {{ t('cancel') }}
            </UButton>
            <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="saveError">
              <UButton
                :loading="saving"
                :disabled="tab !== 'details' || !retypeReady"
                :aria-invalid="invalid || undefined"
                :aria-describedby="describedBy"
                @click="save"
                >{{ t('save') }}</UButton
              >
            </FieldErrorTooltip>
          </div>
        </template>
      </component>
    </Teleport>
  </FieldTheme>
</template>
