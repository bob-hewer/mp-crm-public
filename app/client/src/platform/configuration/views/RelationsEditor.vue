<script setup lang="ts">
import { LocalizedError } from '@core/i18n/localized-error';
import { useDraftUnloadGuard } from '@core/forms/use-draft-unload-guard';
import { isPolymorphicRelation } from '@core/metadata/contracts';
import { computed, reactive, ref, watch, onMounted, useId } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import RelatedViewSettings from './RelatedViewSettings.vue';
import { relatedView, setRelatedView } from '../application/related-layout';
import type { RelationView } from '@core/layouts/widget-contracts';
import type {
  ConfigurationBundle,
  EntitySource,
  RelationSource,
  FieldSettingsPolicy,
} from '../application/contracts';
import {
  addRelation,
  updateRelation,
  copyEntityTranslation,
} from '../application/source-operations';
import {
  canAddInverseRelationField,
  inverseRelationEndpoint,
  inverseRelationEndpoints,
  relationEndpointRows,
  relationMany,
  relationSideKey,
  uniqueRelationField,
  uniqueRelationKey,
  type RelationEndpointRow,
} from '../application/relation-authoring';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import AppIcon from '@core/ui/AppIcon.vue';
import EmptyState from '@core/ui/EmptyState.vue';
import MetadataLifecycleActions from './MetadataLifecycleActions.vue';

const props = defineProps<{
  relationPolicies?: Record<string, Record<string, FieldSettingsPolicy>>;
  protectedRelations?: Record<string, string[]>;
  contextual?: boolean;
  relationKey?: string;
  contextObjectKey?: string;
  contextFieldKey?: string;
  persist?: (bundle: ConfigurationBundle) => Promise<boolean>;
  bundle: ConfigurationBundle;
  entity: EntitySource;
}>();
const emit = defineEmits<{ change: [value: ConfigurationBundle]; close: [] }>();
const labels = useLabels();
const notices = useNotifications();
const creating = ref(false);
const editing = ref(false);
const saving = ref(false);
useDraftUnloadGuard(() => creating.value);
const formId = useId();
onMounted(() => {
  if (!props.contextual) return;
  if (!props.relationKey) return openCreate();
  const rows = relationEndpointRows(
    props.bundle,
    props.contextObjectKey ?? props.entity.key,
  ).filter((row) => row.ownerKey === props.entity.key && row.key === props.relationKey);
  const row =
    rows.find(
      (item) => item.field === props.contextFieldKey || item.sideKey === props.contextFieldKey,
    ) ?? rows[0];
  if (row) edit(row);
});
watch(creating, (open) => {
  if (!open && props.contextual) emit('close');
});
const archivedTab = ref(false);
const ownerKey = ref(props.entity.key);
const owner = computed(() =>
  props.bundle.entities.find((entity) => entity.key === ownerKey.value)!,
);
const reverseObjectKey = ref<string>();
const original = ref<RelationSource>();
const originalInverseKey = ref('');
const target = ref<string>();
const selectedInverse = ref<string>();
const kind = ref<RelationSource['kind']>('many_to_one');
const allowed = ref<string[]>([]);
type SideText = 'key' | 'field' | 'label';
interface RelationSideDraft {
  key: string;
  field: string;
  label: string;
  allowCreate: boolean;
  view: RelationView | undefined;
  edited: Set<SideText>;
}
function emptySide(): RelationSideDraft {
  return { key: '', field: '', label: '', allowCreate: true, view: undefined, edited: new Set() };
}
const source = reactive(emptySide());
const inverses = reactive<Record<string, RelationSideDraft>>({});
const emptyInverse = reactive(emptySide());
const polymorphic = computed(() => isPolymorphicRelation(kind.value));
const inverseObjectKey = computed(() => (polymorphic.value ? selectedInverse.value : target.value));
const inverse = computed(() => inverses[inverseObjectKey.value ?? ''] ?? emptyInverse);
const reversed = computed(() => Boolean(reverseObjectKey.value));
const leftSide = computed(() => (reversed.value ? inverse.value : source));
const rightSide = computed(() => (reversed.value ? source : inverse.value));
const leftObjectKey = computed(() => (reversed.value ? inverseObjectKey.value : ownerKey.value));
const rightObjectKey = computed(() => (reversed.value ? ownerKey.value : inverseObjectKey.value));
const sourceCollection = computed(() => relationMany(kind.value));
const inverseCollection = computed(() => relationMany(kind.value, true));
const targetEntity = computed(() =>
  props.bundle.entities.find((entity) => entity.key === inverseObjectKey.value),
);
const inverseFieldAllowed = computed(() =>
  canAddInverseRelationField(targetEntity.value, kind.value),
);
const originalInverse = computed(() =>
  original.value && inverseObjectKey.value
    ? inverseRelationEndpoint(original.value, inverseObjectKey.value)
    : undefined,
);
const inverseFieldLocked = computed(
  () => Boolean(originalInverse.value?.field) || !inverseFieldAllowed.value,
);
const inverseKeyLocked = computed(() => editing.value);
const leftCollection = computed(() =>
  reversed.value ? inverseCollection.value : sourceCollection.value,
);
const rightCollection = computed(() =>
  reversed.value ? sourceCollection.value : inverseCollection.value,
);
const displayedKind = computed(() => {
  if (!reversed.value) return kind.value;
  if (kind.value === 'many_to_one') return 'one_to_many';
  if (kind.value === 'one_to_many') return 'many_to_one';
  return kind.value;
});
const kindItems = computed<{ value: RelationSource['kind']; label: string }[]>(() => [
  { value: 'one_to_one', label: labels.t('oneToOne') },
  { value: 'one_to_many', label: labels.t('oneToMany') },
  { value: 'many_to_one', label: labels.t('manyToOne') },
  { value: 'many_to_many', label: labels.t('manyToMany') },
  { value: 'polymorphic_to_one', label: labels.t('polymorphicToOne') },
  { value: 'polymorphic_to_many', label: labels.t('polymorphicToMany') },
]);
const entityItems = computed(() =>
  props.bundle.entities
    .filter((entity) => !entity.archived && !entity.deleted)
    .map((entity) => ({ value: entity.key, label: labels.entity(entity.key, true) })),
);
const allowedItems = computed(() =>
  entityItems.value.map((item) => ({
    ...item,
    disabled: Boolean(original.value?.targetEndpoints?.[item.value]),
  })),
);
const inverseItems = computed(() =>
  allowed.value.map((value) => ({ value, label: objectLabel(value) })),
);
const relations = computed(() =>
  relationEndpointRows(props.bundle, props.entity.key).filter(
    (row) =>
      rowPolicy(row)?.visible !== false && Boolean(row.relation.archived) === archivedTab.value,
  ),
);

function setSide(side: RelationSideDraft, property: SideText, value: unknown) {
  side[property] = String(value ?? '');
  side.edited.add(property);
  refreshDefaults();
}
function ensureInverse(objectKey: string) {
  if (inverses[objectKey]) return inverses[objectKey]!;
  const side = emptySide();
  const endpoint = original.value ? inverseRelationEndpoint(original.value, objectKey) : undefined;
  if (endpoint) {
    side.key = endpoint.key ?? endpoint.field ?? '';
    side.field = endpoint.field ?? '';
    side.label = fieldLabel(objectKey, endpoint.field);
    side.allowCreate =
      props.bundle.entities.find((entity) => entity.key === objectKey)?.fields[side.field]
        ?.config?.['allowCreate'] !== false;
    side.view = endpoint.field ? relatedView(props.bundle, objectKey, endpoint.field) : undefined;
    if (side.key) side.edited.add('key');
    if (side.field) {
      side.edited.add('field');
      side.edited.add('label');
    }
  }
  inverses[objectKey] = side;
  return inverses[objectKey]!;
}
function relatedCaption(key: string, many: boolean): string {
  const caption = labels.entity(key, many);
  return caption === key
    ? labels.t(many ? 'relationsRelatedRecords' : 'relationsRelatedObject')
    : caption;
}
function refreshDefaults() {
  if (!creating.value) return;
  const targets = polymorphic.value ? allowed.value : target.value ? [target.value] : [];
  if (polymorphic.value && !targets.includes(selectedInverse.value ?? ''))
    selectedInverse.value = targets[0];
  targets.forEach(ensureInverse);
  const related = targets[0];
  const sourceKey = related ? relationSideKey(related, sourceCollection.value) : '';
  const self = targets.includes(ownerKey.value) ? inverses[ownerKey.value] : undefined;
  if (!editing.value) {
    if (!source.edited.has('key'))
      source.key = sourceKey
        ? uniqueRelationKey(
            props.bundle,
            ownerKey.value,
            sourceKey,
            self?.edited.has('key') ? [self.key] : [],
          )
        : '';
    if (!source.edited.has('field'))
      source.field = sourceKey
        ? uniqueRelationField(owner.value, sourceKey, self?.edited.has('field') ? [self.field] : [])
        : '';
    if (!source.edited.has('label'))
      source.label = related ? relatedCaption(related, sourceCollection.value) : '';
  }
  for (const objectKey of targets) {
    const side = ensureInverse(objectKey);
    const entity = props.bundle.entities.find((item) => item.key === objectKey);
    const inverseKey = relationSideKey(ownerKey.value, inverseCollection.value);
    if (!side.edited.has('key'))
      side.key = uniqueRelationKey(
        props.bundle,
        objectKey,
        inverseKey,
        objectKey === ownerKey.value ? [source.key] : [],
      );
    if (!side.edited.has('field'))
      side.field =
        entity &&
        canAddInverseRelationField(entity, kind.value) &&
        (!editing.value || polymorphic.value)
          ? uniqueRelationField(
              entity,
              inverseKey,
              objectKey === ownerKey.value ? [source.field] : [],
            )
          : '';
    if (!side.edited.has('label'))
      side.label = relatedCaption(ownerKey.value, inverseCollection.value);
  }
}
watch([target, kind, allowed, labels.locale], refreshDefaults);
function changeAllowed(value: string[]) {
  if (Object.keys(original.value?.targetEndpoints ?? {}).some((key) => !value.includes(key))) {
    notices.error(labels.t('cannotExcludeInverse'));
    return;
  }
  allowed.value = value;
}
function addInverseField() {
  if (!inverseFieldAllowed.value || !targetEntity.value) return;
  inverse.value.field = uniqueRelationField(
    targetEntity.value,
    relationSideKey(ownerKey.value, inverseCollection.value),
    inverseObjectKey.value === ownerKey.value ? [source.field] : [],
  );
  inverse.value.edited.add('field');
  if (!inverse.value.edited.has('label'))
    inverse.value.label = relatedCaption(ownerKey.value, inverseCollection.value);
}
function rowPolicy(row: RelationEndpointRow) {
  return props.relationPolicies?.[row.ownerKey]?.[row.key];
}
const activePolicy = computed(() =>
  editing.value ? props.relationPolicies?.[ownerKey.value]?.[source.key] : undefined,
);
function locked(row: RelationEndpointRow) {
  return rowPolicy(row)
    ? rowPolicy(row)?.editor === false
    : row.owner.serviceManaged ||
        props.protectedRelations?.[row.ownerKey]?.includes(row.key) === true;
}
function lifecycleDisabled(row: RelationEndpointRow) {
  return (
    (!rowPolicy(row) && locked(row)) ||
    [row.owner.access?.ownerField, row.owner.access?.groupField].includes(
      row.relation.sourceField,
    ) ||
    inverseRelationEndpoints(row.relation).some((endpoint) => {
      const target = props.bundle.entities.find((entity) => entity.key === endpoint.objectKey);
      return [target?.access?.ownerField, target?.access?.groupField].includes(endpoint.field);
    })
  );
}
function rowLabel(row: RelationEndpointRow) {
  return row.field
    ? fieldLabel(row.objectKey, row.field)
    : relatedCaption(row.relatedObjects[0] ?? row.ownerKey, row.many);
}

function kindLabel(value: RelationSource['kind']): string {
  return kindItems.value.find((item) => item.value === value)?.label ?? value;
}
function objectLabel(key: string | undefined): string {
  return key ? labels.entity(key, true) : '';
}
function fieldLabel(objectKey: string, fieldKey: string | undefined): string {
  return fieldKey ? labels.field(objectKey, fieldKey) : '';
}
function reset() {
  editing.value = false;
  ownerKey.value = props.entity.key;
  reverseObjectKey.value = undefined;
  original.value = undefined;
  originalInverseKey.value = '';
  Object.assign(source, emptySide());
  Object.assign(emptyInverse, emptySide());
  Object.keys(inverses).forEach((key) => delete inverses[key]);
  target.value = undefined;
  selectedInverse.value = undefined;
  kind.value = 'many_to_one';
  allowed.value = [];
}
function openCreate() {
  reset();
  creating.value = true;
  refreshDefaults();
}
function edit(row: RelationEndpointRow) {
  if (locked(row)) return;
  reset();
  editing.value = true;
  ownerKey.value = row.ownerKey;
  reverseObjectKey.value = row.reverse ? row.objectKey : undefined;
  original.value = row.relation;
  source.key = row.key;
  source.field = row.relation.sourceField;
  source.label = fieldLabel(row.ownerKey, source.field);
  source.allowCreate = row.owner.fields[source.field]?.config?.['allowCreate'] !== false;
  source.view = relatedView(props.bundle, row.ownerKey, source.field);
  kind.value = row.relation.kind;
  target.value = row.relation.target;
  allowed.value = [...(row.relation.allowedTargets ?? [])];
  selectedInverse.value = row.reverse ? row.objectKey : allowed.value[0];
  creating.value = true;
  refreshDefaults();
  originalInverseKey.value = inverse.value.key;
}
async function add() {
  if (saving.value) return;
  saving.value = true;
  try {
    if (polymorphic.value && !allowed.value.length)
      throw new LocalizedError('chooseRelationTarget');
    const generation = original.value?.inverseGeneration ?? 'auto';
    const targetEndpoints =
      generation === 'none'
        ? (original.value?.targetEndpoints ?? {})
        : Object.fromEntries(
            allowed.value.map((objectKey) => {
              const side = inverses[objectKey];
              if (!side?.key || !side.field)
                throw new Error(
                  labels.t('relationKeysForObject').replace('{name}', () => objectLabel(objectKey)),
                );
              return [objectKey, { key: side.key, field: side.field }];
            }),
          );
    const endpoints = polymorphic.value
      ? {
          allowedTargets: [...allowed.value],
          ...(Object.keys(targetEndpoints).length ? { targetEndpoints } : {}),
          ...(generation === 'none' ? { inverseGeneration: 'none' as const } : {}),
        }
      : {
          ...(inverse.value.key ? { targetKey: inverse.value.key } : {}),
          ...(inverse.value.field ? { targetField: inverse.value.field } : {}),
        };
    const definition: RelationSource = {
      kind: kind.value,
      sourceField: source.field,
      ...(!polymorphic.value ? { target: target.value } : {}),
      ...endpoints,
    };
    let bundle = editing.value
      ? updateRelation(
          props.bundle,
          ownerKey.value,
          source.key,
          polymorphic.value
            ? endpoints
            : {
                ...(inverse.value.key !== originalInverseKey.value
                  ? { targetKey: inverse.value.key || undefined }
                  : {}),
                ...(inverse.value.field && !original.value?.targetField
                  ? { targetField: inverse.value.field }
                  : {}),
              },
        )
      : addRelation(props.bundle, ownerKey.value, source.key, definition);
    const entity = bundle.entities.find((item) => item.key === ownerKey.value)!;
    const relation = entity.relations![source.key]!;
    const sides = [
      {
        objectKey: ownerKey.value,
        field: relation.sourceField,
        side: source,
        many: sourceCollection.value,
      },
      ...inverseRelationEndpoints(relation).map((endpoint) => ({
        ...endpoint,
        side: inverses[endpoint.objectKey]!,
        many: inverseCollection.value,
      })),
    ];
    const localeKey =
      Object.keys(bundle.translations).find(
        (item) => item === labels.locale.value || item === labels.locale.value.split('-')[0],
      ) ?? labels.locale.value;
    for (const endpoint of sides) {
      const field = bundle.entities.find((item) => item.key === endpoint.objectKey)!.fields[
        endpoint.field
      ]!;
      if ((field.config?.['allowCreate'] !== false) !== endpoint.side.allowCreate)
        field.config = { ...field.config, allowCreate: endpoint.side.allowCreate };
      if (endpoint.side.label.trim()) {
        bundle = copyEntityTranslation(bundle, localeKey, endpoint.objectKey);
        bundle.translations[localeKey]!.entities[endpoint.objectKey]!.fields[endpoint.field] =
          endpoint.side.label.trim();
      }
      if (endpoint.many)
        bundle = setRelatedView(
          bundle,
          endpoint.objectKey,
          endpoint.field,
          endpoint.side.view,
          endpoint.side.label || endpoint.field,
        );
    }
    if (props.persist) {
      if (!(await props.persist(bundle))) return;
    } else emit('change', bundle);
    creating.value = false;
    reset();
  } catch (error) {
    notices.error(error);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <section v-if="!contextual" class="data-surface fields-surface">
    <div class="section-heading table-section-heading">
      <div class="flex gap-2">
        <UButton
          :variant="archivedTab ? 'ghost' : 'soft'"
          color="neutral"
          @click="archivedTab = false"
          >{{ labels.t('relate') }}</UButton
        ><UButton
          :variant="archivedTab ? 'soft' : 'ghost'"
          color="neutral"
          @click="archivedTab = true"
          >{{ labels.t('archiveTab') }}</UButton
        >
      </div>
      <UButton color="neutral" variant="outline" size="sm" @click="openCreate">
        <AppIcon name="plus" :size="16" />
        {{ labels.t('link') }}
      </UButton>
    </div>

    <div v-if="relations.length" class="table-scroll">
      <table>
        <thead>
          <tr>
            <th>{{ labels.t('fieldType_relation') }}</th>
            <th>{{ labels.t('relationKey') }}</th>
            <th>{{ labels.t('field') }}</th>
            <th>{{ labels.t('type') }}</th>
            <th>{{ labels.t('backupLinkedRecords') }}</th>
            <th>{{ labels.t('targetField') }}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in relations"
            :key="row.id"
            :class="{ 'archived-row': row.relation.archived }"
          >
            <td>
              <UButton color="neutral" variant="link" :disabled="locked(row)" @click="edit(row)">{{
                rowLabel(row)
              }}</UButton>
            </td>
            <td>
              <code>{{ row.sideKey }}</code>
            </td>
            <td>
              <code v-if="row.field">{{ row.field }}</code
              ><span v-else class="text-muted">{{ labels.t('noField') }}</span>
            </td>
            <td>{{ kindLabel(row.kind) }}</td>
            <td>
              {{ row.relatedObjects.map(objectLabel).join(', ') }}
            </td>
            <td>
              <template v-if="row.otherField && row.relatedObjects.length === 1">
                <span class="relation-reference">
                  {{ fieldLabel(row.relatedObjects[0]!, row.otherField) }}
                  <code>{{ row.otherField }}</code>
                </span>
              </template>
              <template v-else></template>
            </td>
            <td class="table-action">
              <MetadataLifecycleActions
                :target="{ kind: 'relation', objectKey: row.ownerKey, key: row.key }"
                :archived="row.relation.archived"
                :allow-archive="rowPolicy(row)?.archive"
                :allow-delete="rowPolicy(row)?.delete"
                :disabled="lifecycleDisabled(row)"
              />
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <EmptyState
      v-else
      :message="archivedTab ? labels.t('noArchivedRelations') : labels.t('noRelationsYet')"
    >
      <p v-if="!archivedTab" class="text-sm text-muted">
        {{ labels.t('addRelationHint') }}
      </p>
      <UButton v-if="!archivedTab" @click="openCreate">{{ labels.t('link') }}</UButton>
    </EmptyState>
  </section>

  <UModal
    v-model:open="creating"
    :title="editing ? labels.t('configureRelation') : labels.t('link')"
    :ui="{ content: 'sm:max-w-6xl' }"
  >
    <template #body>
      <form :id="formId" class="grid items-start gap-6 lg:grid-cols-3" @submit.prevent="add">
        <fieldset class="min-w-0">
          <legend class="mb-4 text-sm font-semibold">{{ objectLabel(leftObjectKey) }}</legend>
          <div class="settings-grid">
            <label class="field">
              <span>{{ labels.t('relationKey') }}</span>
              <UInput
                :model-value="leftSide.key"
                :disabled="!!activePolicy || (reversed ? inverseKeyLocked : editing)"
                :required="!reversed"
                @update:model-value="setSide(leftSide, 'key', $event)"
              />
            </label>
            <label class="field">
              <span>{{ labels.t('fieldKey') }}</span>
              <UInput
                :model-value="leftSide.field"
                :disabled="!!activePolicy || (reversed ? inverseFieldLocked : editing)"
                :required="!reversed"
                @update:model-value="setSide(leftSide, 'field', $event)"
              />
            </label>
            <UButton
              v-if="reversed && !inverse.field && inverseFieldAllowed"
              color="neutral"
              variant="outline"
              size="sm"
              @click="addInverseField"
            >
              <AppIcon name="plus" :size="16" />{{ labels.t('addField') }}
            </UButton>
            <p v-if="reversed && !inverse.field && !inverseFieldAllowed" class="text-sm text-muted">
              {{ labels.t('inverseFieldUnavailable') }}
            </p>
            <label class="field">
              <span>{{ labels.t('fieldName') }}</span>
              <UInput
                :model-value="leftSide.label"
                :disabled="!leftSide.field"
                @update:model-value="setSide(leftSide, 'label', $event)"
              />
            </label>
            <UCheckbox
              v-model="leftSide.allowCreate"
              :disabled="!leftSide.field || !!activePolicy"
              :label="labels.t('allowRelatedRecordCreation')"
            />
            <div
              v-if="rightObjectKey && leftSide.field && leftCollection"
              class="grid min-w-0 gap-3"
            >
              <UCheckbox
                :label="
                  labels.t('showInCardSection').replace('{name}', () => objectLabel(leftObjectKey))
                "
                :model-value="Boolean(leftSide.view)"
                @update:model-value="
                  leftSide.view = $event === true ? { views: ['table'], allowAdd: true } : undefined
                "
              />
              <RelatedViewSettings
                v-if="leftSide.view"
                v-model="leftSide.view"
                :object-key="rightObjectKey"
              />
            </div>
          </div>
        </fieldset>

        <div class="settings-grid min-w-0">
          <div class="field">
            <span :id="`${formId}-kind-label`">{{ labels.t('relationKind') }}</span>
            <USelect
              :model-value="displayedKind"
              :disabled="editing"
              :items="kindItems"
              :aria-labelledby="`${formId}-kind-label`"
              @update:model-value="kind = $event"
            />
          </div>
          <div v-if="!isPolymorphicRelation(kind)" class="field">
            <span :id="`${formId}-target-label`">{{ labels.t('metadataTargetObject') }}</span>
            <USelect
              :model-value="rightObjectKey"
              :disabled="editing"
              :items="entityItems"
              :placeholder="labels.t('choose')"
              :aria-labelledby="`${formId}-target-label`"
              required
              @update:model-value="target = $event"
            />
          </div>
          <div v-else class="field">
            <span :id="`${formId}-allowed-label`">{{ labels.t('allowedTargets') }}</span>
            <USelect
              :model-value="allowed"
              :disabled="activePolicy && !activePolicy.allowedPaths.includes('allowedTargets')"
              multiple
              :items="allowedItems"
              @update:model-value="changeAllowed($event)"
              :placeholder="labels.t('choose')"
              :aria-labelledby="`${formId}-allowed-label`"
            />
          </div>
          <div v-if="polymorphic && allowed.length" class="field">
            <span :id="`${formId}-inverse-label`">{{ labels.t('inverseSide') }}</span>
            <USelect
              v-model="selectedInverse"
              :items="inverseItems"
              :aria-labelledby="`${formId}-inverse-label`"
            />
            <p class="text-sm text-muted">{{ labels.t('inverseSideHint') }}</p>
          </div>
        </div>

        <fieldset class="min-w-0">
          <legend class="mb-4 text-sm font-semibold">
            {{ objectLabel(rightObjectKey) || labels.t('inverseSide') }}
          </legend>
          <div class="settings-grid">
            <label class="field">
              <span>{{ labels.t('relationKey') }}</span>
              <UInput
                :model-value="rightSide.key"
                :disabled="!!activePolicy || (reversed ? editing : inverseKeyLocked)"
                :required="reversed"
                @update:model-value="setSide(rightSide, 'key', $event)"
              />
            </label>
            <label class="field">
              <span>{{ labels.t('fieldKey') }}</span>
              <UInput
                :model-value="rightSide.field"
                :disabled="!!activePolicy || (reversed ? editing : inverseFieldLocked)"
                :required="reversed"
                @update:model-value="setSide(rightSide, 'field', $event)"
              />
            </label>
            <UButton
              v-if="!reversed && !inverse.field && inverseFieldAllowed"
              color="neutral"
              variant="outline"
              size="sm"
              @click="addInverseField"
            >
              <AppIcon name="plus" :size="16" />{{ labels.t('addField') }}
            </UButton>
            <p
              v-if="!reversed && target && !inverse.field && !inverseFieldAllowed"
              class="text-sm text-muted"
            >
              {{ labels.t('inverseFieldUnavailable') }}
            </p>
            <label class="field">
              <span>{{ labels.t('fieldName') }}</span>
              <UInput
                :model-value="rightSide.label"
                :disabled="!rightSide.field"
                @update:model-value="setSide(rightSide, 'label', $event)"
              />
            </label>
            <UCheckbox
              v-model="rightSide.allowCreate"
              :disabled="!rightObjectKey || !rightSide.field"
              :label="labels.t('allowRelatedRecordCreation')"
            />
            <div
              v-if="rightObjectKey && rightSide.field && rightCollection"
              class="grid min-w-0 gap-3"
            >
              <UCheckbox
                :label="
                  labels.t('showInCardSection').replace('{name}', () => objectLabel(rightObjectKey))
                "
                :model-value="Boolean(rightSide.view)"
                @update:model-value="
                  rightSide.view =
                    $event === true ? { views: ['table'], allowAdd: true } : undefined
                "
              />
              <RelatedViewSettings
                v-if="rightSide.view"
                v-model="rightSide.view"
                :object-key="leftObjectKey!"
              />
            </div>
          </div>
        </fieldset>
      </form>
    </template>
    <template #footer>
      <div class="ml-auto flex gap-2">
        <UButton color="neutral" variant="outline" @click="creating = false">
          {{ labels.t('cancel') }}
        </UButton>
        <UButton type="submit" :form="formId" :loading="saving">{{
          editing ? labels.t('save') : labels.t('link')
        }}</UButton>
      </div>
    </template>
  </UModal>
</template>
