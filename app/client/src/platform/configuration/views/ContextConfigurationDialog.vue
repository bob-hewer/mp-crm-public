<script setup lang="ts">
import FieldTheme from '@core/fields/FieldTheme.vue';
import { LocalizedError } from '@core/i18n/localized-error';
import { computed, ref, watch } from 'vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { useLabels } from '@core/i18n/use-labels';
import EmptyState from '@core/ui/EmptyState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import {
  contextEntity,
  relationDefinition,
  type ContextConfigurationRequest,
} from '../application/context-configuration';
import type { ConfigurationBundle, FieldSource } from '../application/contracts';
import { useConfigurationDraft } from '../application/use-configuration-draft';
import { fieldSettingsPolicy, readableSourceFields } from '../application/source-field-catalogue';
import { auditProperty } from '@core/layouts/record-layout';
import MetadataLifecycleActions from './MetadataLifecycleActions.vue';
import EntityEditor from './EntityEditor.vue';
import EntityCreatePage from './EntityCreatePage.vue';
import RelationsEditor from './RelationsEditor.vue';
import FieldDialog from './FieldDialog.vue';
import ConfigurationSaveStatus from './ConfigurationSaveStatus.vue';

const request = defineModel<ContextConfigurationRequest>('request');
const emit = defineEmits<{ published: [objectKey: string] }>();
const labels = useLabels();
const draft = useConfigurationDraft();
const bundle = draft.bundle;
const capabilities = draft.capabilities.data;
const baseRevision = ref<string>();
watch(
  [request, draft.revision],
  ([target, revision], previous) => {
    if (previous?.[0] !== target || !baseRevision.value) baseRevision.value = revision;
  },
  { immediate: true },
);
const entity = computed(() =>
  bundle.value && request.value
    ? contextEntity(
        bundle.value,
        { ...request.value, key: fieldKey.value },
        capabilities.value?.managedFactoryFields,
        capabilities.value,
      )
    : undefined,
);
const relation = computed(() => {
  const target = request.value;
  if (!target || target.kind !== 'relation' || !bundle.value || !target.key) return;
  const found = relationDefinition(bundle.value, target.objectKey, target.key);
  return found &&
    !found.entity.serviceManaged &&
    (capabilities.value?.relationSettingsPolicy?.[found.entity.key]?.[found.key]?.editor ??
      !capabilities.value?.protectedRelations?.[found.entity.key]?.includes(found.key))
    ? found
    : undefined;
});
const fieldKey = computed(() =>
  request.value?.create
    ? undefined
    : request.value?.key && (auditProperty(request.value.key) ?? request.value.key),
);
const locale = computed(() => {
  const exact = labels.locale.value;
  const base = exact.split('-')[0] ?? exact;
  return bundle.value?.translations[exact] || !bundle.value?.translations[base] ? exact : base;
});
const types = computed(() => [
  ...(capabilities.value?.types ?? []),
  ...(capabilities.value?.derivedTypes ?? []).map((key) => ({ key })),
]);
const loadError = computed(() => draft.loaded.error.value ?? draft.capabilities.error.value);
const directField = computed(
  () =>
    request.value?.kind === 'field' &&
    entity.value &&
    (request.value.create ||
      (fieldKey.value &&
        readableSourceFields(entity.value, capabilities.value?.envelopeFields)[fieldKey.value])),
);
const directRelation = computed(
  () =>
    request.value?.kind === 'relation' && entity.value && (request.value.create || relation.value),
);
function close() {
  request.value = undefined;
}
async function closeObject(open: boolean) {
  if (!open && (!draft.dirty.value || (await draft.save()))) close();
}
async function persist(bundle: ConfigurationBundle) {
  if (await draft.save(bundle, baseRevision.value, { restoreOnFailure: true })) return true;
  throw draft.saveError.value || new LocalizedError('settingsSaveFailure');
}
async function saveField(
  key: string,
  field: FieldSource,
  label: string,
  options?: { unique?: boolean },
) {
  if (!bundle.value || !entity.value) throw new LocalizedError('objectNotFound');
  if (entity.value.serviceManaged && key !== fieldKey.value)
    throw new LocalizedError('managedFieldReopen');
  await draft.saveField(entity.value.key, key, field, label, locale.value, {
    revision: baseRevision.value,
    layoutField: entity.value.serviceManaged,
    ...options,
  });
}
function created(key: string) {
  close();
  emit('published', key);
}
</script>

<template>
  <FieldTheme size="md" settings>
    <FieldDialog
      v-if="request && bundle && capabilities && entity && directField"
      :open="true"
      :entity="entity"
      :bundle="bundle"
      :types="types.filter((type) => !['relation', 'relation_many'].includes(type.key))"
      :envelope-fields="capabilities.envelopeFields"
      :settings-policy="
        fieldSettingsPolicy(
          capabilities,
          entity.key,
          fieldKey,
          fieldKey ? entity.fields[fieldKey] : undefined,
        )
      "
      :field-key="fieldKey"
      :field-label="
        fieldKey ? bundle.translations[locale]?.entities[entity.key]?.fields[fieldKey] : undefined
      "
      :persist="saveField"
      @update:open="!$event && close()"
    />
    <RelationsEditor
      :protected-relations="capabilities?.protectedRelations"
      :relation-policies="capabilities?.relationSettingsPolicy"
      v-else-if="request && bundle && capabilities && entity && directRelation"
      contextual
      :entity="relation?.entity ?? entity"
      :bundle="bundle"
      :relation-key="relation?.key"
      :context-object-key="request.objectKey"
      :context-field-key="request.key"
      :persist="persist"
      @close="close"
    />
    <UModal
      v-else-if="request"
      :open="true"
      :title="
        request.kind === 'object' && request.create
          ? labels.t('metadataNewObject')
          : labels
              .t('objectSettingsNamed')
              .replace('{name}', () => labels.entity(request?.objectKey ?? ''))
      "
      :ui="{ content: 'top-4 -translate-y-0 max-h-[calc(100dvh-2rem)] sm:max-w-5xl' }"
      @update:open="closeObject"
    >
      <template #body>
        <ErrorState
          v-if="loadError"
          :error="loadError"
          @retry="
            draft.reload();
            draft.capabilities.refetch();
          "
        />
        <LoadingState v-else-if="!bundle || !capabilities" />
        <EntityCreatePage
          v-else-if="request.kind === 'object' && request.create"
          embedded
          :navigation="request.navigation"
          @created="created"
        />
        <template v-else-if="entity && request.kind === 'object'">
          <div class="flex items-center justify-between">
            <ConfigurationSaveStatus />
            <MetadataLifecycleActions
              v-if="entity.persistence !== 'system' && !entity.serviceManaged"
              :target="{ kind: 'object', objectKey: entity.key, key: entity.key }"
              :archived="entity.archived"
              :allow-archive="capabilities.objectSettingsPolicy?.[entity.key]?.archive"
              :allow-delete="capabilities.objectSettingsPolicy?.[entity.key]?.delete"
            />
          </div>
          <EntityEditor
            :key="entity.key"
            :entity="entity"
            :bundle="bundle"
            :types="types"
            :prepare-pipeline="draft.save"
            @change="draft.change"
            @save="draft.save"
            @pipeline-change="draft.reload"
          />
        </template>
        <EmptyState v-else :message="labels.t('settingsNotFound')" />
      </template>
    </UModal>
  </FieldTheme>
</template>
