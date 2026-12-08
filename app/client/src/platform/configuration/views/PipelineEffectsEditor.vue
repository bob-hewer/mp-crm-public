<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import ErrorState from '@core/ui/ErrorState.vue';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import FieldEditor from '@core/fields/FieldEditor.vue';
import RelationInput from '@core/relations/views/RelationInput.vue';
import { FieldInputError } from '@core/fields/contracts';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { inputEntry, draftValue, type DraftEntry } from '@core/forms/record-draft';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import { pipelineEffectSchema, type PipelineEffect } from '@core/pipelines/pipelines-api';
const uiText = useUiText();

const props = defineProps<{ modelValue?: PipelineEffect[]; metadata: ObjectDescriptor }>();
const emit = defineEmits<{
  'update:modelValue': [PipelineEffect[]];
  invalid: [boolean];
}>();
const labels = useLabels();
const runtime = requireInjection(fieldsPort);
const effects = computed(() => props.modelValue ?? []);
const fields = computed(() =>
  props.metadata.fields.filter(
    (field) =>
      field.editability === 'editable' &&
      field.api.write &&
      !field.computed &&
      !field.config['pipelineRole'],
  ),
);
const available = computed(() =>
  fields.value
    .filter((field) => !effects.value.some((effect) => effect.field === field.key))
    .map((field) => ({ value: field.key, label: labels.field(props.metadata.key, field.key) })),
);
const entries = ref<Record<string, DraftEntry>>({});
const errors = ref<Record<string, string>>({});
const field = (key: string) => fields.value.find((field) => field.key === key);
const relation = (key: string) => props.metadata.relations.find((item) => item.field === key);
function kinds(key: string) {
  const descriptor = field(key);
  const endpoint = relation(key);
  return [
    { value: 'set', label: translateUi('settingsSetValue') },
    { value: 'clear', label: translateUi('clear') },
    ...(['date', 'datetime'].includes(descriptor?.type ?? '')
      ? [{ value: 'now', label: translateUi('settingsTransitionTime') }]
      : []),
    ...(endpoint?.direction === 'forward' &&
    endpoint.cardinality === 'one' &&
    endpoint.relatedObjects.length === 1 &&
    endpoint.relatedObjects[0] === 'User'
      ? [{ value: 'actor', label: translateUi('settingsUserWhoPerformedTheTransition') }]
      : []),
  ];
}
function update(key: string, effect: PipelineEffect) {
  emit(
    'update:modelValue',
    effects.value.map((item) => (item.field === key ? effect : item)),
  );
}
function kind(key: string, value: string) {
  const descriptor = field(key);
  if (!descriptor || !kinds(key).some((item) => item.value === value)) return;
  delete entries.value[key];
  delete errors.value[key];
  const parsed = pipelineEffectSchema.parse({
    field: key,
    kind: value,
    ...(value === 'set' ? { value: descriptor.valueSchema?.default ?? null } : {}),
  });
  update(key, parsed);
}
function add(key: string) {
  if (!available.value.some((item) => item.value === key)) return;
  const effect = pipelineEffectSchema.parse({
    field: key,
    kind: 'set',
    value: field(key)?.valueSchema?.default ?? null,
  });
  emit('update:modelValue', [...effects.value, effect]);
}
function remove(key: string) {
  delete entries.value[key];
  delete errors.value[key];
  emit(
    'update:modelValue',
    effects.value.filter((item) => item.field !== key),
  );
}
function entry(effect: Extract<PipelineEffect, { kind: 'set' }>, descriptor: FieldDescriptor) {
  return (
    entries.value[effect.field] ??
    inputEntry(descriptor, effect.value, runtime, labels.timeZone.value, labels.locale.value)
  );
}
function change(effect: PipelineEffect, descriptor: FieldDescriptor, value: DraftEntry) {
  entries.value[effect.field] = value;
  try {
    const literal = draftValue(
      descriptor,
      value,
      runtime,
      labels.timeZone.value,
      labels.locale.value,
    );
    const next = pipelineEffectSchema.parse({ field: effect.field, kind: 'set', value: literal });
    delete errors.value[effect.field];
    update(effect.field, next);
  } catch (reason) {
    errors.value[effect.field] = labels.t(
      reason instanceof FieldInputError ? reason.key : 'invalidValue',
    );
  }
}
function literal(effect: PipelineEffect, value: unknown) {
  const parsed = pipelineEffectSchema.safeParse({ field: effect.field, kind: 'set', value });
  if (parsed.success) update(effect.field, parsed.data);
}
watch(
  () =>
    Object.keys(errors.value).length > 0 ||
    effects.value.some(
      (effect) =>
        !field(effect.field) || !kinds(effect.field).some((item) => item.value === effect.kind),
    ),
  (invalid) => emit('invalid', invalid),
  { immediate: true },
);
onBeforeUnmount(() => emit('invalid', false));
</script>
<template>
  <section class="space-y-3">
    <h3 class="font-semibold">{{ uiText('settingsChangesOnTransition') }}</h3>
    <p class="text-sm text-muted">
      {{ uiText('settingsSavedWithTheStageStageChangesAre') }}
    </p>
    <div v-for="effect in effects" :key="effect.field" class="space-y-3 rounded-lg border p-3">
      <div class="flex items-center justify-between gap-2">
        <span class="text-sm font-medium">{{ labels.field(metadata.key, effect.field) }}</span>
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-tabler-x"
          :aria-label="
            uiText('settingsRemoveChangeValue1', labels.field(metadata.key, effect.field))
          "
          @click="remove(effect.field)"
        />
      </div>
      <template v-if="field(effect.field)">
        <USelect
          class="w-full"
          :model-value="effect.kind"
          :items="kinds(effect.field)"
          :aria-label="uiText('settingsActionValue1', labels.field(metadata.key, effect.field))"
          @update:model-value="kind(effect.field, String($event))"
        />
        <RelationInput
          v-if="effect.kind === 'set' && relation(effect.field)"
          :metadata="metadata"
          :relation="relation(effect.field)!"
          :field="field(effect.field)!"
          :model-value="effect.value"
          selection-only
          @update:model-value="literal(effect, $event)"
        />
        <FieldEditor
          v-else-if="effect.kind === 'set'"
          :field="field(effect.field)!"
          :label="labels.field(metadata.key, effect.field)"
          :entry="entry(effect, field(effect.field)!)"
          :error="errors[effect.field]"
          :object-key="metadata.key"
          :model-revision="metadata.modelRevision"
          options-purpose="authoring"
          hide-label
          @change="change(effect, field(effect.field)!, $event)"
        />
      </template>
      <ErrorState
        v-else
        :error="
          uiText('settingsValue1FieldCannotBeEdited', labels.field(metadata.key, effect.field))
        "
      />
    </div>
    <USelect
      :items="available"
      :disabled="!available.length || effects.length >= 30"
      :placeholder="uiText('settingsAddFieldChange')"
      :aria-label="uiText('settingsAddFieldChange')"
      @update:model-value="add(String($event))"
    />
  </section>
</template>
