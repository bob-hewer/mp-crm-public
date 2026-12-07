<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, inject, ref } from 'vue';
import DisplayFieldsPicker from './DisplayFieldsPicker.vue';
import SearchableFieldChecklist from './SearchableFieldChecklist.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import type { DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordPreferences } from '@core/preferences/record-preferences';
import type { RecordView } from '../record-workspace-preferences';
import { useSession } from '@core/auth/use-session';
import { useLabels } from '@core/i18n/use-labels';
import { entitySettingsRoute } from '@core/routing/routes';
import {
  contextConfigurationDialogPort,
  recordViewSettingsPort,
  tableColoringSettingsPort,
  type ContextConfigurationRequest,
} from '@core/runtime/ports';
import ColumnRuleDialog from '@core/pipelines/ColumnRuleDialog.vue';
import SegmentedChoices from '@core/ui/SegmentedChoices.vue';
import { scheduleColumn } from '../record-schedule';
const uiText = useUiText();
const props = defineProps<{
  metadata: ObjectDescriptor;
  view: RecordView;
  preferences: RecordPreferences;
  fields: readonly {
    key: string;
    label?: string;
    section?: { key: string; label: string };
    localLabel?: string;
  }[];
  visibleColumns: readonly string[];
  resizeEnabled: boolean;
  kanbanFields?: string[];
  kanbanColumns?: readonly { key: string; label: string }[];
  local?: boolean;
  layoutEditing?: boolean;
  canConfigure?: boolean;
}>();
const emit = defineEmits<{
  patch: [value: RecordPreferences];
  column: [key: string];
  columns: [keys: string[]];
  resize: [enabled: boolean];
  configure: [];
  displayFields: [];
}>();
const { administrator, administrativeAccess } = useSession();
const labels = useLabels();
const settingsComponent = inject(recordViewSettingsPort, undefined);
const tableColoringDialog = inject(tableColoringSettingsPort, undefined);
const objectDialog = inject(contextConfigurationDialogPort, undefined);
const objectRequest = ref<ContextConfigurationRequest>();
const section = ref<'settings' | 'field' | 'conditions' | 'columns' | 'displayFields'>();
const tableColorMode = computed(() =>
  props.view === 'table' && (section.value === 'field' || section.value === 'conditions')
    ? section.value
    : undefined,
);
const boardWip = ref(false);
const columnPicker = ref(false);
const columnChoices = computed(() =>
  props.fields.map(({ key, label, section, localLabel }) => ({
    section,
    localLabel,
    key,
    label:
      key === scheduleColumn(props.metadata)
        ? labels.t('recordSchedule')
        : (label ?? labels.field(props.metadata.key, key)),
  })),
);
const statusField = computed(() =>
  props.metadata.ui.recordViews.kanban.enabled
    ? props.metadata.ui.recordViews.kanban.statusField
    : undefined,
);
const pipelineStatus = computed(
  () =>
    props.metadata.fields.find((f) => f.key === statusField.value)?.config['pipelineRole'] ===
    'status',
);
const items = computed<DropdownMenuItem[][]>(() => {
  const main: DropdownMenuItem[] = [];
  const editFields =
    props.layoutEditing &&
    (props.local || settingsComponent) &&
    administrativeAccess('settings', 'write');
  if (editFields)
    main.push({
      label: translateUi('recordsVisibleFields'),
      icon: 'i-tabler-columns-3',
      onSelect: () => {
        if (props.local) emit('displayFields');
        else section.value = 'displayFields';
      },
    });
  if (!editFields && (props.view === 'table' || (props.view === 'kanban' && props.kanbanFields)))
    main.push({
      label: translateUi('recordsVisibleFields'),
      icon: 'i-tabler-columns-3',
      onSelect: () => {
        columnPicker.value = true;
      },
    });
  if (props.view === 'table') {
    main.push({
      label: translateUi('recordsFreezeColumns'),
      type: 'checkbox',
      checked: !props.resizeEnabled,
      onUpdateChecked: (checked: boolean) => emit('resize', !checked),
    });
  }
  if (props.view === 'kanban')
    main.push({
      label: translateUi('recordsVisibleColumns'),
      icon: 'i-tabler-columns-3',
      children: (props.kanbanColumns ?? []).map((column) => ({
        label: column.label,
        type: 'checkbox',
        checked: !props.preferences.hiddenKanbanColumns?.includes(column.key),
        onSelect: (event: Event) => event.preventDefault(),
        onUpdateChecked: (checked: boolean) =>
          emit('patch', {
            hiddenKanbanColumns: checked
              ? (props.preferences.hiddenKanbanColumns ?? []).filter((key) => key !== column.key)
              : [...(props.preferences.hiddenKanbanColumns ?? []), column.key],
          }),
      })),
    });
  if (props.view === 'kanban' && settingsComponent && administrativeAccess('settings', 'update'))
    main.push({
      label: translateUi('addColumn'),
      icon: 'i-tabler-plus',
      onSelect: () => {
        section.value = 'columns';
      },
    });
  if (props.view === 'kanban' && pipelineStatus.value && administrativeAccess('settings', 'update'))
    main.push({
      label: translateUi('settingsBoardWIPLimits'),
      icon: 'i-tabler-gauge',
      onSelect: () => {
        boardWip.value = true;
      },
    });
  if (!props.local && administrator.value) {
    if (props.view !== 'table' && settingsComponent)
      main.push({
        label:
          props.view === 'kanban'
            ? translateUi('recordsKanbanSettings')
            : translateUi('calendarSettings'),
        icon: 'i-tabler-adjustments-horizontal',
        onSelect: () => {
          section.value = 'settings';
        },
      });
    if (props.view === 'table' ? tableColoringDialog : settingsComponent)
      main.push({
        label:
          props.view === 'table'
            ? translateUi('recordsColorRows')
            : props.view === 'kanban'
              ? translateUi('recordsColorCards')
              : translateUi('recordsColorEvents'),
        icon: 'i-tabler-palette',
        children: [
          {
            label: translateUi('field'),
            onSelect: () => {
              section.value = 'field';
            },
          },
          {
            label: translateUi('filterOperator'),
            onSelect: () => {
              section.value = 'conditions';
            },
          },
        ],
      });
  }
  return [
    main,
    ...(props.local
      ? props.canConfigure
        ? [
            [
              {
                label: translateUi('recordsToManyRelationSettings'),
                icon: 'i-tabler-adjustments-horizontal',
                onSelect: () => emit('configure'),
              },
            ],
          ]
        : []
      : [
          [
            {
              label: translateUi('recordsConfigureObject'),
              icon: 'i-tabler-settings',
              ...(props.layoutEditing
                ? {
                    disabled: !objectDialog || !administrativeAccess('settings', 'write'),
                    onSelect: () => {
                      objectRequest.value = {
                        kind: 'object',
                        objectKey: props.metadata.key,
                      };
                    },
                  }
                : {
                    to: entitySettingsRoute(props.metadata.key),
                    disabled: !administrator.value,
                  }),
            },
          ],
        ]),
  ];
});
function rowHeight(value: string) {
  if (value === 'small' || value === 'medium' || value === 'large')
    emit('patch', { rowHeight: value });
}
</script>
<template>
  <UDropdownMenu
    :items="items"
    :content="{ align: 'end' }"
    :ui="{ content: 'w-72', item: 'px-3 py-2 text-sm', group: 'p-1' }"
  >
    <UButton
      size="sm"
      color="neutral"
      variant="ghost"
      icon="i-tabler-dots-vertical"
      :aria-label="uiText('recordsViewSettings')"
    />
    <template #content-top="{ sub }"
      ><div v-if="!sub && view === 'table'" class="px-3 pt-3 pb-2">
        <SegmentedChoices
          :model-value="preferences.rowHeight ?? 'small'"
          :label="uiText('recordsRowHeight')"
          :choices="[
            { value: 'small', label: uiText('recordsSmallOneLine'), lines: 1 },
            { value: 'medium', label: uiText('recordsMediumTwoLines'), lines: 2 },
            { value: 'large', label: uiText('recordsLargeFourLines'), lines: 4 },
          ]"
          @update:model-value="rowHeight"
        /></div
    ></template>
  </UDropdownMenu>
  <component
    v-if="objectRequest && objectDialog && layoutEditing"
    :is="objectDialog"
    v-model:request="objectRequest"
  />
  <UModal
    v-if="columnPicker"
    v-model:open="columnPicker"
    :ui="{
      content: 'sm:max-w-[min(46rem,calc(100vw-2rem))] max-h-[calc(100dvh-2rem)]',
      body: 'min-h-0 overflow-y-auto',
    }"
    :title="uiText('recordsVisibleFields')"
  >
    <template #body
      ><DisplayFieldsPicker
        v-if="view === 'kanban' && kanbanFields"
        :metadata="metadata"
        :model-value="kanbanFields"
        with-related
        cards
        @update:model-value="emit('patch', { kanbanFields: $event })" />
      <SearchableFieldChecklist
        v-else
        :current-object="labels.entity(metadata.key)"
        :fields="columnChoices"
        @select="emit('columns', $event)"
        :selected="visibleColumns"
        @toggle="emit('column', $event)"
    /></template>
  </UModal>
  <ColumnRuleDialog
    v-if="boardWip && statusField"
    :object-key="metadata.key"
    :status-field="statusField"
    rule="boardWip"
    :label="uiText('recordsLimitsForTheSelectedStageModel')"
    @close="boardWip = false"
  />
  <component
    :is="tableColoringDialog"
    v-if="tableColorMode && tableColoringDialog"
    :key="metadata.key + ':' + tableColorMode"
    :metadata="metadata"
    :mode="tableColorMode"
    @close="section = undefined"
  />
  <component
    :is="settingsComponent"
    v-else-if="section && settingsComponent"
    :metadata="metadata"
    :view="view"
    :section="section"
    @close="section = undefined"
  />
</template>
