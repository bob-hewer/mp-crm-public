<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { copyEntities, copyEntityTranslation } from '../application/source-operations';
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import UBadge from '@nuxt/ui/components/Badge.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import RecordOpeningSettings from './RecordOpeningSettings.vue';
import { isGeneratedField } from '@core/fields/generated-field';
import type { RecordOpeningPolicy } from '@core/records/record-opening';
import UTabs from '@nuxt/ui/components/Tabs.vue';
import { cloneJson } from '../application/contracts';
import { scheduleFieldLabelKey, scheduleOf } from '../application/schedule';
import type { ConfigurationBundle, EntitySource, FieldSource } from '../application/contracts';
import { setEntity, setEntityImage, type ImageMode } from '../application/source-operations';
import FieldDialog from './FieldDialog.vue';
import MetadataLifecycleActions from './MetadataLifecycleActions.vue';
import RelationsEditor from './RelationsEditor.vue';
import ViewSettingsEditor from './ViewSettingsEditor.vue';
import PipelineSettings from './PipelineSettings.vue';
import ObjectOwnershipSettings from './ObjectOwnershipSettings.vue';
import TaskPlanningImpact from './TaskPlanningImpact.vue';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import AppearancePicker from '@core/ui/AppearancePicker.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useConfigurationDraft } from '../application/use-configuration-draft';
import { fieldSettingAllowed, fieldSettingsPolicy } from '../application/source-field-catalogue';

const ObjectAccessEditor = defineAsyncComponent(() => import('./ObjectAccessEditor.vue'));

const props = defineProps<{
  entity: EntitySource;
  bundle: ConfigurationBundle;
  types: readonly { key: string; formula?: boolean }[];
  saving?: boolean;
  initialTab?: 'pipelines';
  preparePipeline?: () => Promise<boolean>;
}>();
const emit = defineEmits<{
  change: [bundle: ConfigurationBundle];
  save: [bundle: ConfigurationBundle];
  pipelineChange: [];
}>();
const labels = useLabels();
const draft = useConfigurationDraft();
const { t } = labels;
const tab = ref<string>(props.entity.serviceManaged ? 'general' : (props.initialTab ?? 'general'));
const pipelineVisited = ref(tab.value === 'pipelines');
watch(
  () => props.initialTab,
  (value) => {
    tab.value = props.entity.serviceManaged ? 'general' : (value ?? 'general');
  },
);
watch(tab, (value) => {
  if (value === 'pipelines') pipelineVisited.value = true;
});
const fieldOpen = ref(false);
const archivedFields = ref(false);
const schedule = computed(() => scheduleOf(props.entity));
const calendarEnabled = computed(
  () => (props.entity.ui?.recordViews?.calendar as { enabled?: boolean } | undefined)?.enabled,
);
const envelopeFields = computed(() =>
  Object.fromEntries(
    Object.entries(draft.capabilities.data.value?.envelopeFields ?? {}).filter(
      ([key]) => !props.entity.fields[key] || props.entity.fields[key].storage === 'envelope',
    ),
  ),
);
function settingsPolicy(key: string | undefined) {
  return fieldSettingsPolicy(
    draft.capabilities.data.value,
    props.entity.key,
    key,
    key ? props.entity.fields[key] : undefined,
  );
}
const objectPolicy = computed(
  () => draft.capabilities.data.value?.objectSettingsPolicy?.[props.entity.key],
);
function objectSettingAllowed(path: string) {
  return fieldSettingAllowed(objectPolicy.value, path);
}
function settingAllowed(key: string, path: string) {
  return fieldSettingAllowed(settingsPolicy(key), path);
}
const shownFields = computed(() =>
  Object.entries(props.entity.fields).filter(
    ([key, field]) =>
      !Object.hasOwn(envelopeFields.value, key) &&
      settingsPolicy(key)?.visible !== false &&
      !field.deleted &&
      Boolean(field.archived) === archivedFields.value,
  ),
);
const fieldKey = ref<string>();
const fieldRevision = ref<string>();
const tabItems = computed(() =>
  [
    { value: 'general', label: labels.t('generalSettings') },
    { value: 'fields', label: labels.t('fields') },
    { value: 'relations', label: labels.t('relations') },
    { value: 'access', label: labels.t('metaAccess') },
    { value: 'pipelines', label: labels.t('pipelines') },
  ].filter((item) => !props.entity.serviceManaged || item.value === 'general'),
);
const systemFields = computed(() => [
  ...Object.entries(envelopeFields.value).map(([key, source]) => ({
    key,
    label: fieldLabel(key),
    type:
      source.config?.['referenceTarget'] === 'User'
        ? labels.t('user')
        : labels.t(`fieldType_${source.type}`),
  })),
]);
const activeFields = computed(() =>
  Object.entries(props.entity.fields)
    .filter(([, field]) => !field.archived && field.storage !== 'envelope')
    .map(([key]) => key),
);
const localeKey = computed(() => {
  const exact = labels.locale.value;
  if (props.bundle.translations[exact]) return exact;
  const base = exact.split('-')[0] ?? exact;
  return props.bundle.translations[base] ? base : exact;
});
const translation = computed(
  () => props.bundle.translations[localeKey.value]?.entities[props.entity.key],
);
const singularDraft = ref('');
const pluralDraft = ref('');
watch(
  () =>
    [
      translation.value?.singular ?? labels.entity(props.entity.key),
      translation.value?.plural ?? labels.entity(props.entity.key, true),
    ] as const,
  ([singular, plural]) => {
    singularDraft.value = singular;
    pluralDraft.value = plural;
  },
  { immediate: true },
);

function changed(entity: EntitySource) {
  emit('change', setEntity(props.bundle, entity));
}
function setTitle(title: string) {
  if (!objectSettingAllowed('titleField') || !activeFields.value.includes(title)) return;
  changed({ ...cloneJson(props.entity), titleField: title });
}
function setImage(mode: ImageMode) {
  emit('change', setEntityImage(props.bundle, props.entity.key, mode));
}
function setFeed(value: boolean) {
  if (!objectSettingAllowed('feedEnabled')) return;
  changed({ ...cloneJson(props.entity), feedEnabled: value });
}
function setAppearance(key: 'icon' | 'color', value: string) {
  if (!objectSettingAllowed(`ui.${key}`)) return;
  if (key === 'icon' && !/^[A-Za-z0-9_-]{1,80}$/.test(value)) return;
  if (key === 'color' && !/^#[a-f0-9]{6}$/i.test(value)) return;
  const entity = cloneJson(props.entity);
  entity.ui = { ...entity.ui, [key]: value };
  changed(entity);
}
function setOpening(value: RecordOpeningPolicy) {
  if (!objectSettingAllowed('ui.recordOpening')) return;
  const entity = cloneJson(props.entity);
  entity.ui = { ...entity.ui, recordOpening: value };
  changed(entity);
}
const confirmDisableTasks = ref(false);
function toggleTasks(value: boolean) {
  if (!value && schedule.value?.standalone && props.entity.ui?.taskDeadlineField)
    confirmDisableTasks.value = true;
  else setTasksEnabled(value);
}
function setTasksEnabled(value: boolean) {
  const entity = cloneJson(props.entity);
  entity.ui = { ...entity.ui, tasksEnabled: value };
  changed(entity);
}
function setBookingEnabled(value: boolean) {
  const entity = cloneJson(props.entity);
  entity.ui = { ...entity.ui, bookingEnabled: value };
  changed(entity);
}
const ordinary = computed(
  () =>
    props.entity.persistence !== 'system' &&
    !['Task', 'TaskList', 'TaskListFolder', 'Tag'].includes(props.entity.key),
);
const cardFeatures = [
  { key: 'completed', type: 'boolean', labelKey: 'canComplete' },
  { key: 'priority', type: 'enum', labelKey: 'priority' },
] as const;
function setCardFeature(feature: (typeof cardFeatures)[number], enabled: boolean) {
  const entity = cloneJson(props.entity);
  const existing = entity.fields[feature.key];
  if (existing && !settingAllowed(feature.key, 'archived')) return;
  if (existing && (existing.type !== feature.type || existing.deleted)) return;
  if (existing) existing.archived = !enabled;
  else if (enabled) {
    entity.fields[feature.key] =
      feature.key === 'completed'
        ? { type: 'boolean', defaultValue: false }
        : {
            type: 'enum',
            config: {
              options: [
                { key: 'low', label: labels.t('taskPriorityLow'), color: '#64748b' },
                { key: 'normal', label: labels.t('taskPriorityNormal'), color: '#2563eb' },
                { key: 'high', label: labels.t('taskPriorityHigh'), color: '#c2410c' },
                { key: 'urgent', label: labels.t('taskPriorityUrgent'), color: '#dc2626' },
              ],
            },
          };
  }
  changed(entity);
}
function navigationVisible(value: boolean) {
  const entity = cloneJson(props.entity);
  entity.ui = {
    ...entity.ui,
    navigation: { ...entity.ui?.navigation, visible: value },
  };
  changed(entity);
}
function setTranslation(key: 'singular' | 'plural', value: string) {
  if (!value.trim()) return;
  const bundle = copyEntityTranslation(props.bundle, localeKey.value, props.entity.key);
  const locale = (bundle.translations[localeKey.value] ??= { common: {}, entities: {} });
  const entry = (locale.entities[props.entity.key] ??= { fields: {} });
  entry[key] = value;
  emit('change', bundle);
}
function fieldLabel(key: string): string {
  return (
    translation.value?.fields[key] ??
    labels.field(props.entity.key, key, scheduleFieldLabelKey(props.entity, key))
  );
}
function fieldType(key: string, field: FieldSource): string {
  const relation = Object.values(props.entity.relations ?? {}).find(
    (item) => item.sourceField === key,
  );
  return relation?.target === 'User' ? labels.t('user') : labels.t(`fieldType_${field.type}`);
}
function editField(key?: string) {
  if (settingsPolicy(key)?.editor === false) return;
  fieldKey.value = key;
  fieldRevision.value = draft.revision.value;
  fieldOpen.value = true;
}
function saveField(key: string, field: FieldSource, label: string, options?: { unique?: boolean }) {
  return draft.saveField(props.entity.key, key, field, label, localeKey.value, {
    revision: fieldRevision.value,
    ...options,
  });
}
function toggleRequired(key: string, value: boolean) {
  if (!settingAllowed(key, 'required')) return;
  const bundle = copyEntities(props.bundle, props.entity.key);
  const entity = bundle.entities.find((item) => item.key === props.entity.key);
  const field = entity?.fields[key];
  if (!field || isGeneratedField(field.type)) return;
  field.required = value;
  emit('save', bundle);
}
function toggleInlineEditable(key: string, value: boolean) {
  if (!settingAllowed(key, 'presentation.inlineEditable')) return;
  const bundle = copyEntities(props.bundle, props.entity.key);
  const entity = bundle.entities.find((item) => item.key === props.entity.key);
  const field = entity?.fields[key];
  if (
    !field ||
    field.formula?.enabled ||
    ['lookup', 'rollup'].includes(field.type) ||
    isGeneratedField(field.type)
  )
    return;
  const current = field['presentation'];
  const presentation =
    current && typeof current === 'object' && !Array.isArray(current)
      ? (current as Record<string, unknown>)
      : {};
  field['presentation'] = { ...presentation, inlineEditable: value };
  emit('save', bundle);
}
function inlineEditable(field: FieldSource): boolean {
  const value = field['presentation'];
  return !(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)['inlineEditable'] === false
  );
}
</script>

<template>
  <section>
    <div v-if="entity.persistence === 'system'" class="mb-4">
      <UBadge color="neutral" variant="soft">{{ t('systemObject') }}</UBadge>
    </div>

    <UTabs v-model="tab" :items="tabItems" :content="false" class="entity-editor-tabs mb-5" />

    <div v-if="tab === 'general'" class="settings-form">
      <section class="settings-section">
        <h2>{{ labels.t('metadataGeneralSettings') }}</h2>
        <ObjectOwnershipSettings
          v-if="entity.persistence !== 'system'"
          class="mt-4"
          :entity="entity"
          :bundle="bundle"
          :saving="saving || !objectSettingAllowed('access')"
          @save="emit('save', $event)"
        />
        <UCheckbox
          class="mt-4"
          :model-value="entity.feedEnabled === true"
          :disabled="saving || !objectSettingAllowed('feedEnabled')"
          :label="labels.t('changeFeed')"
          :description="labels.t('changeFeedHelp')"
          @update:model-value="setFeed($event === true)"
        />
        <UFormField
          v-if="entity.persistence !== 'system' && !entity.serviceManaged"
          class="field mt-4"
          :label="labels.t('fieldType_image')"
        >
          <USelect
            :model-value="String(entity.fields['recordImage']?.config?.['mode'] ?? 'none')"
            :items="[
              { value: 'none', label: labels.t('disabledMode') },
              { value: 'avatar', label: labels.t('avatar') },
              { value: 'cover', label: labels.t('cover') },
            ]"
            :aria-label="labels.t('fieldType_image')"
            :disabled="saving"
            @update:model-value="setImage($event as ImageMode)"
          />
        </UFormField>
        <div v-if="!entity.serviceManaged" class="settings-grid settings-grid--two mt-4">
          <UFormField :label="labels.t('label')">
            <UInput
              v-model="singularDraft"
              @update:model-value="setTranslation('singular', String($event))"
            />
          </UFormField>
          <UFormField :label="labels.t('pluralName')">
            <UInput
              v-model="pluralDraft"
              @update:model-value="setTranslation('plural', String($event))"
            />
          </UFormField>
          <UFormField :label="labels.t('key')">
            <UInput :model-value="entity.key" disabled />
          </UFormField>
          <div class="field">
            <span>{{ labels.t('metadataTitleField') }}</span>
            <USelect
              :disabled="!objectSettingAllowed('titleField')"
              :model-value="entity.titleField"
              :items="activeFields.map((key) => ({ value: key, label: fieldLabel(key) }))"
              @update:model-value="setTitle(String($event))"
            />
          </div>
          <div class="field">
            <span>{{ labels.t('iconAndColor') }}</span>
            <fieldset
              :disabled="!objectSettingAllowed('ui.color') && !objectSettingAllowed('ui.icon')"
            >
              <AppearancePicker
                :icon="entity.ui?.icon ?? 'object'"
                :color="entity.ui?.color ?? '#18181b'"
                @update:icon="setAppearance('icon', $event)"
                @update:color="setAppearance('color', $event)"
              />
            </fieldset>
          </div>
          <UCheckbox
            class="checkbox-row"
            :disabled="!objectSettingAllowed('ui.navigation.visible')"
            :model-value="entity.ui?.navigation?.visible ?? true"
            :label="labels.t('showNavigation')"
            @update:model-value="navigationVisible($event === true)"
          />
          <UCheckbox
            v-if="ordinary"
            class="checkbox-row"
            :disabled="!objectSettingAllowed('ui.tasksEnabled')"
            :model-value="entity.ui?.tasksEnabled ?? false"
            :label="labels.t('enableTasks')"
            @update:model-value="toggleTasks($event === true)"
          />
          <UCheckbox
            v-if="ordinary && entity.ui?.tasksEnabled"
            class="checkbox-row"
            :disabled="!objectSettingAllowed('ui.bookingEnabled')"
            :model-value="entity.ui?.bookingEnabled ?? false"
            :label="labels.t('enableTaskBooking')"
            @update:model-value="setBookingEnabled($event === true)"
          />
          <template v-if="ordinary">
            <UCheckbox
              v-for="feature in cardFeatures"
              :key="feature.key"
              class="checkbox-row"
              :label="labels.t(feature.labelKey)"
              :model-value="
                entity.fields[feature.key]?.type === feature.type &&
                !entity.fields[feature.key]?.archived &&
                !entity.fields[feature.key]?.deleted
              "
              :disabled="
                Boolean(
                  entity.fields[feature.key] &&
                  (entity.fields[feature.key]?.type !== feature.type ||
                    entity.fields[feature.key]?.deleted ||
                    !settingAllowed(feature.key, 'archived') ||
                    entity.titleField === feature.key),
                )
              "
              @update:model-value="setCardFeature(feature, $event === true)"
            />
          </template>
        </div>

        <fieldset :disabled="!objectSettingAllowed('ui.recordOpening')">
          <RecordOpeningSettings
            class="mt-4"
            :model-value="entity.ui?.recordOpening"
            @update:model-value="setOpening"
          />
        </fieldset>
        <fieldset v-if="!entity.serviceManaged" :disabled="!objectSettingAllowed('ui.recordViews')">
          <ViewSettingsEditor
            class="mt-5"
            :entity="entity"
            :bundle="bundle"
            :envelope-fields="envelopeFields"
            @change="changed"
          />
        </fieldset>
      </section>
    </div>

    <section v-else-if="tab === 'fields'" class="data-surface fields-surface">
      <div class="section-heading table-section-heading">
        <div class="flex gap-2">
          <UButton
            color="neutral"
            :variant="archivedFields ? 'ghost' : 'soft'"
            @click="archivedFields = false"
            >{{ labels.t('fields') }}</UButton
          ><UButton
            color="neutral"
            :variant="archivedFields ? 'soft' : 'ghost'"
            @click="archivedFields = true"
            >{{ labels.t('archiveTab') }}</UButton
          >
        </div>
        <UButton color="neutral" variant="outline" size="sm" @click="editField()">
          <AppIcon name="plus" :size="16" />{{ labels.t('addField') }}
        </UButton>
      </div>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>{{ labels.t('label') }}</th>
              <th>{{ t('key') }}</th>
              <th>{{ t('type') }}</th>
              <th>{{ labels.t('requiredField') }}</th>
              <th>{{ labels.t('inlineEditing') }}</th>
              <th>{{ t('state') }}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr v-if="calendarEnabled && !archivedFields">
              <td>
                <strong>{{ labels.t('recordSchedule') }}</strong>
              </td>
              <td colspan="5">{{ labels.t('scheduleDescription') }}</td>
              <td />
            </tr>
            <tr
              v-for="field in archivedFields ? [] : systemFields"
              :key="field.key"
              class="system-row"
            >
              <td>
                <UButton
                  v-if="
                    Object.hasOwn(envelopeFields, field.key) ||
                    settingsPolicy(field.key)?.allowedPaths.length
                  "
                  color="neutral"
                  variant="link"
                  class="cell-button p-0"
                  @click="editField(field.key)"
                  >{{ field.label }}</UButton
                >
                <strong v-else>{{ field.label }}</strong>
              </td>
              <td>
                <code>{{ field.key }}</code>
              </td>
              <td>{{ field.type }}</td>
              <td>—</td>
              <td>—</td>
              <td>{{ t('system') }}</td>
              <td />
            </tr>
            <tr
              v-for="[key, field] in shownFields"
              :key="key"
              :class="{ 'archived-row': field.archived }"
            >
              <td>
                <UButton
                  color="neutral"
                  variant="link"
                  class="cell-button p-0"
                  :disabled="settingsPolicy(String(key))?.editor === false"
                  @click="editField(String(key))"
                >
                  {{ fieldLabel(String(key)) }}
                </UButton>
              </td>
              <td>
                <code>{{ key }}</code>
              </td>
              <td>{{ fieldType(String(key), field) }}</td>
              <td>
                <UCheckbox
                  v-if="!isGeneratedField(field.type)"
                  :model-value="field.required ?? false"
                  :disabled="
                    saving ||
                    !settingAllowed(String(key), 'required') ||
                    !!field.config?.['pipelineRole'] ||
                    field.archived ||
                    field.formula?.enabled ||
                    ['lookup', 'rollup'].includes(field.type)
                  "
                  :aria-label="
                    labels.t('requiredNamedField').replace('{name}', () => fieldLabel(String(key)))
                  "
                  @update:model-value="toggleRequired(String(key), $event === true)"
                />
              </td>
              <td>
                <UCheckbox
                  v-if="
                    !field.formula?.enabled &&
                    !['lookup', 'rollup'].includes(field.type) &&
                    !isGeneratedField(field.type)
                  "
                  :model-value="
                    !field.formula?.enabled &&
                    !['lookup', 'rollup'].includes(field.type) &&
                    field.editability !== 'read_only' &&
                    inlineEditable(field)
                  "
                  :disabled="
                    saving ||
                    !settingAllowed(String(key), 'presentation.inlineEditable') ||
                    field.archived ||
                    field.formula?.enabled ||
                    ['lookup', 'rollup'].includes(field.type) ||
                    (field.editability ?? 'editable') !== 'editable'
                  "
                  :aria-label="
                    labels
                      .t('inlineEditNamedField')
                      .replace('{name}', () => fieldLabel(String(key)))
                  "
                  @update:model-value="toggleInlineEditable(String(key), $event === true)"
                />
              </td>
              <td>
                <span v-if="field.archived">{{ labels.t('metadataArchived') }}</span>
                <span
                  v-else-if="field.formula?.enabled || ['lookup', 'rollup'].includes(field.type)"
                  >{{ t('formula') }}</span
                >
                <span v-else>{{
                  t(isGeneratedField(field.type) ? 'read_only' : (field.editability ?? 'editable'))
                }}</span>
              </td>
              <td class="table-action">
                <div class="row-actions">
                  <UButton
                    v-if="!field.archived && settingsPolicy(String(key))?.editor !== false"
                    color="neutral"
                    variant="ghost"
                    class="more-button"
                    :aria-label="
                      labels
                        .t('configureNamedResource')
                        .replace('{name}', () => fieldLabel(String(key)))
                    "
                    @click="editField(String(key))"
                  >
                    <AppIcon name="pencil" :size="16" />
                  </UButton>
                  <MetadataLifecycleActions
                    :target="{ kind: 'field', objectKey: entity.key, key: String(key) }"
                    :archived="field.archived"
                    :allow-archive="
                      settingsPolicy(String(key))?.archive ?? !settingsPolicy(String(key))
                    "
                    :allow-delete="
                      settingsPolicy(String(key))?.delete ?? !settingsPolicy(String(key))
                    "
                    :disabled="
                      saving ||
                      Boolean(field.config?.['pipelineRole']) ||
                      entity.persistence === 'system' ||
                      key === entity.titleField ||
                      key === entity.access?.ownerField ||
                      key === entity.access?.groupField
                    "
                  />
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <RelationsEditor
      :protected-relations="draft.capabilities.data.value?.protectedRelations"
      :relation-policies="draft.capabilities.data.value?.relationSettingsPolicy"
      v-else-if="tab === 'relations'"
      :bundle="bundle"
      :entity="entity"
      @change="emit('save', $event)"
    />

    <ObjectAccessEditor
      v-else-if="tab === 'access'"
      :object-key="entity.key"
      :system="entity.persistence === 'system'"
      :owner-field="entity.access?.ownerField"
      :group-field="entity.access?.groupField"
    />

    <PipelineSettings
      v-if="pipelineVisited"
      v-show="tab === 'pipelines'"
      :key="entity.key"
      :entity="entity"
      :prepare="preparePipeline"
      @saved="emit('pipelineChange')"
    />

    <ConfirmDialog
      v-model:open="confirmDisableTasks"
      :title="labels.t('disableTasksPrompt')"
      :confirm-label="labels.t('disableTasks')"
      @confirm="
        confirmDisableTasks = false;
        setTasksEnabled(false);
      "
    >
      <TaskPlanningImpact v-if="confirmDisableTasks" :object-key="entity.key">{{
        labels.t('disableTasksImpact')
      }}</TaskPlanningImpact>
    </ConfirmDialog>
    <FieldDialog
      v-model:open="fieldOpen"
      :field-key="fieldKey"
      :envelope-fields="envelopeFields"
      :settings-policy="settingsPolicy(fieldKey)"
      :field-label="fieldKey ? fieldLabel(fieldKey) : undefined"
      :entity="entity"
      :bundle="bundle"
      :types="types.filter((type) => !['relation', 'relation_many'].includes(type.key))"
      :persist="saveField"
    />
  </section>
</template>
