<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { LocalizedError } from '@core/i18n/localized-error';
import { computed, inject, ref, shallowRef } from 'vue';
import { routerKey } from 'vue-router';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import KanbanLayoutColumns from './KanbanLayoutColumns.vue';
import type { ConfigurationBundle, EntitySource, FieldSource } from '../application/contracts';
import { readableSourceFields } from '../application/source-field-catalogue';
import type { LayoutDocument } from '@core/layouts/contracts';
import { layoutFields } from '@core/layouts/contracts';
import { emptyLayout } from '../application/layout-editing';
import { useLabels } from '@core/i18n/use-labels';
import { recordsPort } from '@core/runtime/ports';
import { routeNames } from '@core/routing/routes';
import {
  useLayoutPointerDrag,
  type LayoutDropTarget,
} from '../application/use-layout-pointer-drag';
const uiText = useUiText();
const props = defineProps<{
  bundle: ConfigurationBundle;
  entity: EntitySource;
  envelopeFields?: Readonly<Record<string, FieldSource>>;
  preparePipeline?: () => Promise<boolean>;
}>();
const emit = defineEmits<{
  change: [bundle: ConfigurationBundle];
  pipelineChange: [];
  editField: [
    key?: string,
    placement?: (bundle: ConfigurationBundle, key: string) => ConfigurationBundle,
  ];
}>();
const records = inject(recordsPort, undefined);
const router = inject(routerKey, undefined);
const labels = useLabels();
const kind = ref<'list' | 'kanban'>('list');
const query = ref('');
const error = shallowRef<unknown>();
const opening = ref(false);
const preview = ref<{ field: string; before?: string }>();
const saved = computed(() =>
  props.bundle.layouts.find((item) => item.entity === props.entity.key && item.kind === kind.value),
);
const layout = computed(() => saved.value ?? emptyLayout(props.entity.key, kind.value));
const sourceFields = computed(() => readableSourceFields(props.entity, props.envelopeFields));
const fields = computed(() =>
  layoutFields(layout.value).filter((key) => sourceFields.value[key]?.type !== 'rich_text'),
);
const displayed = computed(() => {
  const current = preview.value;
  if (!current) return fields.value;
  const result = fields.value.filter((field) => field !== current.field);
  const before = current.before ? result.indexOf(current.before) : -1;
  result.splice(before < 0 ? result.length : before, 0, current.field);
  return result;
});
const palette = computed(() =>
  Object.entries(sourceFields.value)
    .filter(
      ([key, field]) =>
        !field.archived &&
        field.type !== 'rich_text' &&
        !fields.value.includes(key) &&
        labels
          .field(props.entity.key, key)
          .toLocaleLowerCase()
          .includes(query.value.toLocaleLowerCase()),
    )
    .map(([key]) => key),
);
function placedLayout(keys: string[], source: ConfigurationBundle = props.bundle) {
  const copy = { ...source };
  const value: LayoutDocument =
    kind.value === 'kanban'
      ? { formatVersion: 3, entity: props.entity.key, kind: 'kanban', fields: keys }
      : {
          formatVersion: 3,
          entity: props.entity.key,
          kind: 'list',
          blocks: [
            {
              key: 'list',
              rows: [{ key: 'listRow', columns: [{ key: 'listColumn', fields: keys }] }],
            },
          ],
        };
  copy.layouts = [
    ...copy.layouts.filter((item) => item.entity !== props.entity.key || item.kind !== kind.value),
    value,
  ];
  return copy;
}
function save(keys: string[]) {
  emit('change', placedLayout(keys));
}
function createField() {
  emit('editField', undefined, (bundle, key) =>
    bundle.entities.find((item) => item.key === props.entity.key)?.fields[key]?.type === 'rich_text'
      ? bundle
      : placedLayout([...fields.value, key], bundle),
  );
}
function place(field: string, before?: string) {
  if (sourceFields.value[field]?.type === 'rich_text') return;
  const keys = fields.value.filter((key) => key !== field);
  const index = before ? keys.indexOf(before) : -1;
  keys.splice(index < 0 ? keys.length : index, 0, field);
  save(keys);
}
function remove(field: string) {
  if (kind.value !== 'kanban' || fields.value.length > 1)
    save(fields.value.filter((key) => key !== field));
}
function apply(field: string, target: LayoutDropTarget) {
  if (target.kind === 'remove') remove(field);
  if (target.kind === 'list') place(field, target.before);
}
const drag = useLayoutPointerDrag({
  disabled: () => false,
  apply,
  accepts: (field, target) =>
    target.kind === 'list' ||
    (target.kind === 'remove' &&
      fields.value.includes(field) &&
      (kind.value !== 'kanban' || fields.value.length > 1)),
  preview: (field, target) => {
    preview.value = target?.kind === 'list' ? { field, before: target.before } : undefined;
  },
  cancel: () => {
    preview.value = undefined;
  },
});
async function openCard() {
  if (!records || !router || opening.value) return;
  opening.value = true;
  error.value = undefined;
  try {
    const page = await records.page(props.entity.key, { offset: 0, limit: 1, filters: [] });
    const first = page.items[0];
    if (!first) {
      error.value = new LocalizedError('settingsNoRecordsAvailableCreateARecordAnd');
      return;
    }
    await router.push({
      name: routeNames.recordDetail,
      params: { objectKey: props.entity.key, recordId: first.id },
      query: { customize: '1' },
    });
  } catch (cause) {
    error.value = cause;
  } finally {
    opening.value = false;
  }
}
function reset() {
  const copy = { ...props.bundle };
  copy.layouts = copy.layouts.filter(
    (item) => item.entity !== props.entity.key || item.kind !== kind.value,
  );
  emit('change', copy);
}
</script>
<template>
  <div class="mb-4 flex flex-wrap items-center gap-3">
    <UButton icon="i-tabler-layout-dashboard" :loading="opening" @click="openCard">{{
      uiText('settingsConfigureCardLayout')
    }}</UButton>
    <span class="text-sm text-muted">{{
      uiText('settingsStandardAndFullCardsHaveSeparateLayouts')
    }}</span>
    <ErrorState v-if="error" :error="error" @retry="openCard" />
  </div>
  <fieldset
    class="layout-editor border-0 p-0 m-0 min-w-0"
    :aria-label="uiText('settingsLayoutEditor')"
    @pointerdown="drag.pointerdown"
    @pointermove="drag.pointermove"
    @pointerup="drag.pointerup"
    @pointercancel="drag.pointercancel"
    @lostpointercapture="drag.lostpointercapture"
    @keydown="drag.keydown"
  >
    <span class="sr-only" aria-live="polite" data-layout-drag-status />
    <nav class="layout-editor__kinds" :aria-label="uiText('settingsLayoutType')">
      <UButton
        color="neutral"
        :variant="kind === 'list' ? 'soft' : 'ghost'"
        @click="kind = 'list'"
        >{{ uiText('table') }}</UButton
      >
      <UButton
        color="neutral"
        :variant="kind === 'kanban' ? 'soft' : 'ghost'"
        @click="kind = 'kanban'"
        >{{ uiText('kanbanLayout') }}</UButton
      >
    </nav>
    <KanbanLayoutColumns
      :prepare-pipeline="preparePipeline"
      @pipeline-change="emit('pipelineChange')"
      v-if="kind === 'kanban'"
      :entity="entity"
      :bundle="bundle"
      @change="emit('change', $event)"
    />
    <div class="layout-editor__workspace">
      <header class="layout-editor__header">
        <h2>
          {{ kind === 'list' ? uiText('settingsTableFields') : uiText('settingsKanbanCardFields') }}
        </h2>
        <UButton v-if="saved" color="neutral" variant="ghost" @click="reset">{{
          uiText('settingsUseAutomaticLayout')
        }}</UButton>
      </header>
      <div class="layout-list" data-layout-drop="list" tabindex="-1">
        <div
          v-for="field in displayed"
          :key="field"
          class="layout-field"
          role="group"
          tabindex="0"
          :aria-label="uiText('settingsDragFieldValue1', labels.field(entity.key, field))"
          :data-layout-drag-field="field"
          :data-layout-drag-label="labels.field(entity.key, field)"
          data-layout-drop="list"
          :data-layout-before="field"
        >
          <AppIcon name="grip-vertical" :size="16" /><strong>{{
            labels.field(entity.key, field)
          }}</strong>
          <UDropdownMenu
            :items="[
              {
                label: uiText('layoutsFieldSettings'),
                icon: 'i-tabler-settings',
                onSelect: () => emit('editField', field),
              },
              {
                label: uiText('settingsRemoveFromLayout'),
                icon: 'i-tabler-x',
                disabled: kind === 'kanban' && fields.length <= 1,
                onSelect: () => remove(field),
              },
            ]"
            ><UButton
              color="neutral"
              variant="ghost"
              icon="i-tabler-dots"
              :aria-label="uiText('settingsMenuForFieldValue1', field)"
          /></UDropdownMenu>
        </div>
      </div>
      <aside class="layout-backlog">
        <UButton icon="i-tabler-square-plus" @click="createField">{{
          uiText('settingsCreateField')
        }}</UButton>
        <LocalSearch
          v-model="query"
          :placeholder="uiText('settingsFindField')"
          :aria-label="uiText('settingsFindField')"
        />
        <div class="layout-backlog__fields">
          <div
            v-for="field in palette"
            :key="field"
            class="layout-field"
            role="group"
            tabindex="0"
            :data-layout-drag-field="field"
            :data-layout-drag-label="labels.field(entity.key, field)"
          >
            <AppIcon name="grip-vertical" :size="16" /><span>{{
              labels.field(entity.key, field)
            }}</span
            ><UButton
              color="neutral"
              variant="ghost"
              icon="i-tabler-plus"
              :aria-label="uiText('fieldsAddValue1', field)"
              @click="place(field)"
            />
          </div>
        </div>
        <div data-layout-drop="remove" tabindex="0" class="layout-remove-zone">
          {{ uiText('settingsRemoveFromLayout') }}
        </div>
      </aside>
    </div>
  </fieldset>
</template>
