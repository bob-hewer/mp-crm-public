<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import {
  conditionTypes,
  type ConditionMetadata,
  type ConditionSourceField,
} from '@core/filters/condition-types';
import { fieldRuleSource, validateFieldRule, type FieldRuleKey } from '@core/filters/field-rules';
import type { Filter } from '@core/records/contracts';
import { useLabels } from '@core/i18n/use-labels';
import { sourceRelationDescriptors } from '../../application/relation-authoring';
import type { ConfigurationBundle, EntitySource, FieldSource } from '../../application/contracts';
import { sourceFieldDescriptor } from '../../application/source-field-descriptor';
import type { CalculationPathChoice } from '../../application/calculation-paths';
import { readableSourceFields } from '../../application/source-field-catalogue';
const uiText = useUiText();

const props = defineProps<{
  bundle: ConfigurationBundle;
  entity: EntitySource;
  field: FieldSource;
  fieldKey: string;
  fieldLabel: string;
  pathsFor: (entity: EntitySource) => CalculationPathChoice[];
  messageInvalid?: boolean;
  ruleInvalid?: boolean;
  computedField: boolean;
  envelopeFields?: Readonly<Record<string, FieldSource>>;
}>();
const emit = defineEmits<{ change: [rules: NonNullable<FieldSource['rules']>] }>();
const labels = useLabels();
const sourceFields = computed(() => readableSourceFields(props.entity, props.envelopeFields));
const metadata = computed<ConditionMetadata>(() => ({
  key: props.entity.key,
  relations: [],
  fields: Object.entries(sourceFields.value)
    .filter(
      ([, source]) =>
        !source.archived &&
        !source.deleted &&
        source.formula?.enabled !== true &&
        fieldRuleSource({ key: '', type: source.type }),
    )
    .map(([key, source]) => sourceFieldDescriptor(key, source)),
  labels: Object.fromEntries(
    Object.keys(sourceFields.value).map((key) => [key, labels.field(props.entity.key, key)]),
  ),
  filterCapabilities: {
    localFieldsOnly: true,
    maxDepth: 4,
    logicalOperators: ['and', 'or'],
    versionedExpressions: true,
  },
}));
const subject = computed(() =>
  sourceFieldDescriptor(props.fieldKey, props.field, props.bundle.catalogs),
);
const supportsValidation = computed(() => {
  const query = props.field['query'];
  if (query && typeof query === 'object' && 'filter' in query && query.filter === false)
    return false;
  // These array types have literal operators but cannot be queried by the record API.
  return (
    !props.computedField &&
    subject.value.storage !== 'envelope' &&
    !['string_array', 'multi_url'].includes(props.field.type) &&
    subject.value.filterOperators.length > 0
  );
});
const relationSubject = computed(() => ['relation', 'relation_many'].includes(props.field.type));
const stored = computed(() => props.field.rules?.validation);
const draftTarget = ref<string>();
const draftEntry = ref<Filter[]>();
const targetKey = computed(() => draftTarget.value ?? stored.value?.relatedObject ?? '');
const entryConditions = computed(() => draftEntry.value ?? stored.value?.onEnter ?? []);
const endpoints = computed(() => sourceRelationDescriptors(props.bundle, props.entity.key));
const targetKeys = computed(
  () => endpoints.value.find((endpoint) => endpoint.field === props.fieldKey)?.relatedObjects ?? [],
);
const target = computed(() =>
  props.bundle.entities.find((entity) => entity.key === targetKey.value),
);
const paths = computed(() => props.pathsFor(target.value ?? props.entity));
const relatedSources = computed<ConditionSourceField[]>(() =>
  paths.value.flatMap((path) => {
    if (path.relationHops !== 1 || path.many || !path.type || !path.fieldKey) return [];
    const source = props.bundle.entities.find((entity) => entity.key === path.targetObject)?.fields[
      path.fieldKey
    ];
    if (
      !source ||
      source.archived ||
      source.deleted ||
      source.storage === 'virtual' ||
      source.storage === 'envelope'
    )
      return [];
    if (
      !fieldRuleSource({ key: path.value, type: path.type }) &&
      (targetKey.value || !conditionTypes.get(path.type)?.collection)
    )
      return [];
    const [relation, qualifier, leaf] = path.value.split('.');
    if (!leaf) return [path];
    return [
      {
        ...path,
        objectKey: qualifier,
        value: relation + '.' + leaf,
        label: [
          labels.field(targetKey.value || props.entity.key, relation!),
          labels.entity(path.targetObject),
          labels.field(path.targetObject, leaf),
        ].join(' → '),
      },
    ];
  }),
);
const operandSources = computed<ConditionSourceField[]>(() => {
  if (!targetKey.value) return relatedSources.value;
  return [
    ...relatedSources.value,
    ...metadata.value.fields
      .filter((field) => field.storage === 'column')
      .map((field) => ({
        value: field.key,
        scope: 'owner' as const,
        type: field.resultType,
        label: uiText('filtersCurrentRecord') + ' → ' + labels.field(props.entity.key, field.key),
      })),
  ];
});
function linkedMetadata(entity: EntitySource): ConditionMetadata {
  const fields = props.pathsFor(entity).flatMap((path) => {
    const source = entity.fields[path.value];
    if (
      path.relationHops !== 0 ||
      !path.type ||
      !source ||
      source.archived ||
      source.deleted ||
      source.storage === 'virtual' ||
      source.storage === 'envelope' ||
      !fieldRuleSource({ key: path.value, type: path.type })
    )
      return [];
    const descriptor = sourceFieldDescriptor(
      path.value,
      { ...source, type: path.type, config: path.config },
      props.bundle.catalogs,
    );
    const query = source['query'];
    if (query && typeof query === 'object' && 'filter' in query && query.filter === false)
      descriptor.filterOperators = [];
    return [descriptor];
  });
  return {
    key: entity.key,
    fields,
    relations: [],
    labels: Object.fromEntries(
      fields.map((field) => [field.key, labels.field(entity.key, field.key)]),
    ),
    filterCapabilities: {
      ...metadata.value.filterCapabilities,
      defaultExpressionVersion: 2,
      recordValidation: true,
      ownerOperands: true,
    },
  };
}

const linkedObjects = computed(() =>
  props.bundle.entities
    .filter(
      (entity) => targetKeys.value.includes(entity.key) && !entity.deleted && !entity.archived,
    )
    .map(linkedMetadata),
);
const subjectPicker = computed<ConditionMetadata['subjectPicker']>(() => {
  const label = props.fieldLabel || props.fieldKey;
  return {
    scope: targetKey.value,
    choices: [
      {
        scope: '',
        field: subject.value,
        value: props.fieldKey,
        tokenLabel: label,
        label: relationSubject.value ? label + ' → ' + uiText('settingsRelationValueScope') : label,
      },
      ...linkedObjects.value.flatMap((object) =>
        object.fields
          .filter((field) => field.filterOperators.length)
          .map((field) => ({
            scope: object.key,
            field,
            value: object.key + '.' + field.key,
            label: [
              label,
              ...(targetKeys.value.length > 1 ? [labels.entity(object.key)] : []),
              labels.field(object.key, field.key),
            ].join(' → '),
          })),
      ),
    ],
  };
});
// Existing presentation rules may refer to another scalar of the owning record.
const presentationMetadata = computed<ConditionMetadata>(() => {
  const local = metadata.value;
  const preset =
    props.fieldKey && !props.computedField && fieldRuleSource(subject.value)
      ? subject.value
      : undefined;
  const fields = preset
    ? [preset, ...local.fields.filter((field) => field.key !== preset.key)]
    : local.fields;
  return {
    ...local,
    fields,
    subjectPicker: {
      scope: '',
      choices: fields
        .filter((field) => field.filterOperators.length)
        .map((field) => ({
          value: field.key,
          field,
          scope: '',
          label:
            field.key === props.fieldKey
              ? props.fieldLabel || props.fieldKey
              : labels.field(props.entity.key, field.key),
        })),
    },
  };
});
const entryMetadata = computed<ConditionMetadata>(() => ({
  ...presentationMetadata.value,
  fields: presentationMetadata.value.fields.filter((field) => field.storage !== 'envelope'),
  subjectPicker: {
    scope: '',
    choices: presentationMetadata.value.subjectPicker!.choices.filter(
      (choice) => choice.field.storage !== 'envelope',
    ),
  },
  filterCapabilities: { ...metadata.value.filterCapabilities, defaultExpressionVersion: 2 },
}));
function resetScope() {
  draftTarget.value = undefined;
  draftEntry.value = undefined;
}
const validationMetadata = computed<ConditionMetadata>(() => {
  const linked = linkedObjects.value.find((object) => object.key === targetKey.value);
  if (linked) return { ...linked, subjectPicker: subjectPicker.value };
  const descriptor = subject.value;
  const relations = relationSubject.value ? endpoints.value : [];
  const fields = metadata.value.fields.filter(
    (field) => field.key !== props.fieldKey && field.storage !== 'envelope',
  );
  for (const [key, source] of Object.entries(sourceFields.value)) {
    if (
      key !== props.fieldKey &&
      !source.archived &&
      !source.deleted &&
      source.storage !== 'envelope' &&
      !source.formula?.enabled &&
      source.type !== 'relation_many' &&
      conditionTypes.get(source.type)?.collection
    ) {
      fields.push(sourceFieldDescriptor(key, source));
    }
  }
  for (const endpoint of relations) {
    const source = sourceFields.value[endpoint.field];
    if (endpoint.field !== props.fieldKey && source && !source.archived && !source.deleted)
      fields.push(sourceFieldDescriptor(endpoint.field, source));
  }
  fields.push(descriptor);
  return {
    ...metadata.value,
    fields,
    subjectPicker: subjectPicker.value,
    relations,
    labels: { ...metadata.value.labels, [props.fieldKey]: props.fieldLabel || props.fieldKey },
    filterCapabilities: {
      ...metadata.value.filterCapabilities,
      recordValidation: true,
      defaultExpressionVersion: 2,
      dynamicValues: relationSubject.value || fieldRuleSource(descriptor),
    },
  };
});
function setValidation(
  invalidWhen: Filter[],
  message = props.field.rules?.validation?.message ?? '',
) {
  const rules = { ...props.field.rules };
  if (invalidWhen.length)
    rules.validation = {
      invalidWhen,
      message,
      ...(targetKey.value && { relatedObject: targetKey.value }),
      ...(targetKey.value && entryConditions.value.length && { onEnter: entryConditions.value }),
    };
  else delete rules.validation;
  emit('change', rules);
}
type Choice = { key: FieldRuleKey | 'validation'; label: string };
const choices = computed(() => {
  const items: Choice[] = [];
  items.push({
    key: 'visible',
    label: props.field.hidden ? translateUi('settingsShowIf') : translateUi('settingsHideIf'),
  });
  if (!props.computedField)
    items.push(
      {
        key: 'required',
        label: props.field.required
          ? translateUi('settingsOptionalIf')
          : translateUi('settingsRequiredIf'),
      },
      {
        key: 'editable',
        label:
          props.field.editability === 'read_only'
            ? translateUi('settingsEditableIf')
            : translateUi('settingsReadOnlyIf'),
      },
    );
  if (supportsValidation.value) {
    items.push({ key: 'validation', label: translateUi('settingsFieldInvalidIf') });
  }
  return items;
});
function filtersFor(key: Choice['key']) {
  return (
    (key === 'validation'
      ? props.field.rules?.validation?.invalidWhen
      : props.field.rules?.[key]) ?? []
  );
}
function validate(filters: Filter[]) {
  if (filters.length) validateFieldRule(filters, presentationMetadata.value.fields);
}
function change(key: Choice['key'], filters: Filter[]) {
  if (key === 'validation') {
    setValidation(filters);
    return;
  }
  validate(filters);
  const rules = { ...props.field.rules };
  if (filters.length) rules[key] = filters;
  else delete rules[key];
  emit('change', rules);
}
</script>
<template>
  <section
    class="space-y-3 border-t border-default pt-4"
    :aria-label="uiText('settingsConditionalFieldRules')"
  >
    <h3 class="field-settings-standalone text-sm font-semibold">
      {{ uiText('settingsConditionalRules') }}
    </h3>
    <div class="field-settings-conditions">
      <template v-for="choice in choices" :key="choice.key">
        <FilterBuilder
          class="col-start-1 min-w-0 justify-start"
          :label="choice.label"
          :invalid="choice.key === 'validation' && ruleInvalid"
          :disabled="choice.key === 'validation' && !fieldKey"
          :metadata="choice.key === 'validation' ? validationMetadata : presentationMetadata"
          :model-value="filtersFor(choice.key)"
          :source-fields="choice.key === 'validation' ? operandSources : undefined"
          @subject-scope="choice.key === 'validation' && (draftTarget = $event)"
          @closed="choice.key === 'validation' && resetScope()"
          :validate="choice.key === 'validation' ? undefined : validate"
          @update:model-value="change(choice.key, $event)"
        >
          <template v-if="choice.key === 'validation' && relationSubject && targetKey" #settings>
            <div class="mb-3 grid gap-3">
              <FilterBuilder
                class="w-full max-w-[var(--settings-field-width)] justify-start"
                :label="uiText('settingsValidationOnEnter')"
                :model-value="entryConditions"
                :metadata="entryMetadata"
                :validate="validate"
                @update:model-value="draftEntry = $event"
              />
            </div>
          </template>
        </FilterBuilder>
        <UButton
          v-if="filtersFor(choice.key).length"
          class="ms-1"
          square
          color="neutral"
          variant="ghost"
          icon="i-tabler-x"
          :aria-label="uiText('settingsDeleteConditionValue1', choice.label)"
          @click="change(choice.key, [])"
        />
      </template>
    </div>
    <UFormField
      v-if="field.rules?.validation"
      class="field-settings-standalone"
      :label="uiText('settingsValidationFailureMessage')"
      required
      :error="messageInvalid || undefined"
    >
      <UInput
        :maxlength="512"
        :aria-invalid="messageInvalid || undefined"
        :model-value="field.rules.validation.message"
        @update:model-value="setValidation(field.rules!.validation!.invalidWhen, String($event))"
      />
    </UFormField>
  </section>
</template>
