<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import CreateKanbanStage from './CreateKanbanStage.vue';
import ColumnRuleMenu from '@core/pipelines/ColumnRuleMenu.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import { enumOptions } from '@core/fields/handlers/enum-handler';
import { orderedKanbanOptions } from '@core/presentation/kanban/column-options';
import { sourceFieldDescriptor } from '../application/source-field-descriptor';
import type { ConfigurationBundle, EntitySource } from '../application/contracts';
import { useLayoutPointerDrag } from '../application/use-layout-pointer-drag';
const uiText = useUiText();
const props = defineProps<{
  entity: EntitySource;
  bundle: ConfigurationBundle;
  columnPosition?: { anchor: string; side: 'left' | 'right' };
  addOnly?: boolean;
  inFlight?: boolean;
  preparePipeline?: () => Promise<boolean>;
}>();
const emit = defineEmits<{ change: [bundle: ConfigurationBundle]; pipelineChange: [] }>();
const spec = computed(() => {
  const raw = props.entity.ui?.recordViews?.kanban;
  return raw &&
    typeof raw === 'object' &&
    'enabled' in raw &&
    raw.enabled === true &&
    'statusField' in raw &&
    typeof raw.statusField === 'string'
    ? { ...raw, statusField: raw.statusField }
    : undefined;
});
const options = computed(() => {
  const key = spec.value?.statusField;
  const field = key && props.entity.fields[key];
  return key && field
    ? enumOptions(sourceFieldDescriptor(key, field, props.bundle.catalogs).config)
    : [];
});
const columns = computed(() => {
  const raw = spec.value;
  return orderedKanbanOptions(
    options.value,
    raw && 'columnOptions' in raw && Array.isArray(raw.columnOptions)
      ? raw.columnOptions
      : undefined,
  );
});
const managed = computed(
  () => props.entity.fields[spec.value?.statusField ?? '']?.config?.['pipelineRole'] === 'status',
);
const available = computed(() =>
  options.value.filter((option) => !columns.value.some((item) => item.key === option.key)),
);
const selected = ref<string>();
const label = ref('');
const status = computed(() => props.entity.fields[spec.value?.statusField ?? '']);
const catalogRef = computed(
  () => status.value?.config?.['optionSource'] as { kind?: string; catalogId?: string } | undefined,
);
const catalog = computed(() =>
  props.bundle.catalogs?.find((c) => c.id === catalogRef.value?.catalogId),
);
function insert(key: string) {
  const keys = columns.value.map((column) => column.key);
  const anchor = props.columnPosition;
  const index = anchor ? keys.indexOf(anchor.anchor) : -1;
  keys.splice(index < 0 ? keys.length : index + Number(anchor?.side === 'right'), 0, key);
  return keys;
}
function addOption() {
  if (props.inFlight) return;
  const field = status.value;
  if (!spec.value || !field || !label.value.trim() || managed.value) return;
  const item = {
    id: crypto.randomUUID(),
    key: 'stage_' + crypto.randomUUID().replaceAll('-', '').slice(0, 12),
    label: label.value.trim(),
    order: options.value.length,
    active: true,
    color: '#64748b',
  };
  const keys = insert(item.key);
  const entity = props.entity;
  if (catalogRef.value?.kind === 'catalog') {
    if (props.bundle.formatVersion === 1 || !catalog.value?.active || catalog.value.owner) return;
    save(keys, entity, {
      ...props.bundle,
      catalogs: props.bundle.catalogs.map((c) =>
        c.id === catalog.value!.id ? { ...c, items: [...c.items, item] } : c,
      ),
    });
  } else {
    const raw = field.config?.['options'];
    save(keys, {
      ...entity,
      fields: {
        ...entity.fields,
        [spec.value.statusField]: {
          ...field,
          config: { ...field.config, options: [...(Array.isArray(raw) ? raw : []), item] },
        },
      },
    });
  }
  label.value = '';
}
function save(keys: string[], entity = props.entity, bundle = props.bundle) {
  const ui = {
    ...entity.ui,
    recordViews: { ...entity.ui?.recordViews, kanban: { ...spec.value, columnOptions: keys } },
  };
  emit('change', {
    ...bundle,
    entities: bundle.entities.map((item) => (item.key === entity.key ? { ...entity, ui } : item)),
  });
}
function move(key: string, before?: string) {
  if (key === before) return;
  const keys = columns.value.map((item) => item.key).filter((item) => item !== key);
  const index = before ? keys.indexOf(before) : -1;
  keys.splice(index < 0 ? keys.length : index, 0, key);
  save(keys);
}
const drag = useLayoutPointerDrag({
  disabled: () => false,
  accepts: (_, target) => target.kind === 'list',
  apply: (key, target) => {
    if (target.kind === 'list') move(key, target.before);
  },
});
</script>

<template>
  <section
    v-if="spec"
    class="space-y-2 rounded border border-default p-3"
    @pointerdown.stop="drag.pointerdown"
    @pointermove.stop="drag.pointermove"
    @pointerup.stop="drag.pointerup"
    @pointercancel.stop="drag.pointercancel"
    @lostpointercapture.stop="drag.lostpointercapture"
    @keydown.stop="drag.keydown"
  >
    <h2 v-if="!addOnly" class="font-semibold">{{ uiText('settingsKanbanColumns') }}</h2>
    <span class="sr-only" aria-live="polite" data-layout-drag-status />
    <div v-if="!addOnly" data-layout-drop="list" tabindex="-1">
      <div
        v-for="(column, index) in columns"
        :key="column.key"
        class="flex items-center gap-2 py-1"
        role="group"
        tabindex="0"
        :aria-label="uiText('settingsDragColumnValue1', column.label)"
        :data-layout-drag-field="column.key"
        :data-layout-drag-label="column.label"
        data-layout-drop="list"
        :data-layout-before="column.key"
      >
        <AppIcon name="grip-vertical" :size="16" /><span class="flex-1">{{ column.label }}</span>
        <ColumnRuleMenu
          v-if="managed"
          :object-key="entity.key"
          :status-field="spec.statusField"
          :option-key="column.key"
          :label="column.label"
          :prepare="preparePipeline"
          @saved="emit('pipelineChange')"
        />
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-tabler-arrow-up"
          :disabled="index === 0"
          :aria-label="uiText('settingsMoveValue1Up', column.label)"
          @click="move(column.key, columns[index - 1]?.key)"
        />
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-tabler-arrow-down"
          :disabled="index === columns.length - 1"
          :aria-label="uiText('settingsMoveValue1Down', column.label)"
          @click="move(column.key, columns[index + 2]?.key)"
        />
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-tabler-eye-off"
          :aria-label="uiText('settingsHideColumnValue1', column.label)"
          @click="save(columns.filter((item) => item.key !== column.key).map((item) => item.key))"
        />
      </div>
    </div>
    <div v-if="available.length" class="flex gap-2">
      <USelect
        v-model="selected"
        :items="available.map((option) => ({ value: option.key, label: option.label }))"
        :placeholder="uiText('recordsSelectStage')"
        :aria-label="uiText('settingsColumnStage')"
      />
      <UButton
        :disabled="inFlight || !selected"
        size="sm"
        icon="i-tabler-plus"
        @click="
          selected && save(insert(selected));
          selected = undefined;
        "
        >{{ uiText('addColumn') }}</UButton
      >
    </div>
    <form
      v-if="!managed && (catalogRef?.kind !== 'catalog' || (catalog?.active && !catalog.owner))"
      class="flex items-end gap-2"
      @submit.prevent="addOption"
    >
      <label class="grid gap-1 text-sm"
        >{{
          catalog
            ? uiText('settingsNewCatalogOption') + catalog.label + '»'
            : uiText('settingsNewColumnName')
        }}<UInput v-model="label" maxlength="120"
      /></label>
      <UButton
        type="submit"
        :disabled="inFlight || !label.trim() || options.length >= 500"
        icon="i-tabler-plus"
        size="sm"
        >{{ uiText('addColumn') }}</UButton
      >
    </form>
    <CreateKanbanStage
      v-if="managed"
      :object-key="entity.key"
      :status-field="spec.statusField"
      :prepare="preparePipeline"
      :column-position="columnPosition"
      @saved="emit('pipelineChange')"
    />
  </section>
</template>
