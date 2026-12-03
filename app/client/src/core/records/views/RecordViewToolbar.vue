<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, useTemplateRef, type FunctionalComponent } from 'vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UBadge from '@nuxt/ui/components/Badge.vue';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import type { DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import type { ActivePreset } from '@core/filters/filter-selection';
import SmartFilterBar from '@core/filters/SmartFilterBar.vue';
import CalendarToolbar from '@core/presentation/calendar/CalendarToolbar.vue';
import type { CalendarState, CalendarView } from '@core/presentation/calendar/calendar-state';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { Filter } from '../contracts';
import type { RecordView } from '../record-workspace-preferences';
import { useLabels } from '@core/i18n/use-labels';
import RecordActionBar from './RecordActionBar.vue';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    metadata: ObjectDescriptor;
    search: string;
    filters: Filter[];
    dynamicFilter?: ActivePreset;
    view: RecordView;
    views?: readonly RecordView[];
    selectedIds?: string[];
    selectionTotal?: number;
    selectingAll?: boolean;
    canCreate?: boolean;
    filterable?: boolean;
    recordActions?: boolean;
    canDelete?: boolean;
    canEditSelection?: boolean;
    canAssignSelection?: boolean;
    creating?: boolean;
    createLabel?: string;
    createMenuItems?: DropdownMenuItem[];
    calendarState?: CalendarState;
  }>(),
  { selectedIds: () => [], filterable: true, recordActions: true },
);
const emit = defineEmits<{
  'update:search': [value: string];
  'update:filters': [value: Filter[]];
  'update:view': [value: RecordView];
  create: [];
  createMenuClose: [event: Event];
  clearSelection: [];
  selectAll: [];
  deleteSelection: [];
  editSelection: [];
  assignSelection: [];
  calendarNavigate: [direction: 'prev' | 'next' | 'today'];
  calendarView: [view: CalendarView];
}>();
const createMenuOpen = defineModel<boolean>('createMenuOpen', { default: false });
const CreateButtonContainer: FunctionalComponent = (_, { slots }) => slots.default?.();
const createContainerProps = computed(() =>
  props.createMenuItems
    ? {
        items: props.createMenuItems,
        open: createMenuOpen.value,
        'onUpdate:open': (value: boolean) => {
          createMenuOpen.value = value;
          if (value) emit('create');
        },
        content: {
          align: 'end' as const,
          onCloseAutoFocus: (event: Event) => emit('createMenuClose', event),
        },
      }
    : {},
);
const labels = useLabels();
const chipsTarget = useTemplateRef<HTMLElement>('chipsTarget');
const choices = computed(() =>
  [
    { value: 'table' as const, icon: 'i-tabler-list' },
    ...(props.metadata.ui.recordViews.kanban.enabled
      ? [{ value: 'kanban' as const, icon: 'i-tabler-columns-3' }]
      : []),
    ...(props.metadata.ui.recordViews.calendar.enabled
      ? [{ value: 'calendar' as const, icon: 'i-tabler-calendar' }]
      : []),
  ].filter((item) => !props.views || props.views.includes(item.value)),
);
</script>
<template>
  <div class="min-w-0 w-full">
    <div class="records-workspace-toolbar">
      <LocalSearch
        size="sm"
        :model-value="search"
        :placeholder="labels.t('search')"
        @update:model-value="emit('update:search', String($event))"
      />
      <SmartFilterBar
        v-if="filterable"
        :chips-target="chipsTarget"
        :metadata="metadata"
        :model-value="filters"
        :dynamic-filter="dynamicFilter"
        @update:model-value="emit('update:filters', $event)"
      />
      <div class="grow flex justify-center min-w-0">
        <span
          v-if="view === 'calendar' && calendarState"
          class="font-semibold truncate calendar-heading"
          aria-live="polite"
          >{{ calendarState.title }}</span
        >
      </div>
      <CalendarToolbar
        v-if="view === 'calendar' && calendarState"
        :view="calendarState.view"
        :today-visible="calendarState.todayVisible"
        @navigate="emit('calendarNavigate', $event)"
        @view="emit('calendarView', $event)"
      />
      <div class="object-list-actions">
        <UFieldGroup v-if="choices.length" size="sm" class="record-view-switcher">
          <UButton
            v-for="item in choices"
            :key="item.value"
            size="sm"
            :icon="item.icon"
            color="neutral"
            :variant="view === item.value ? 'soft' : 'outline'"
            :aria-pressed="view === item.value"
            :aria-label="labels.t(item.value)"
            @click="emit('update:view', item.value)"
          />
        </UFieldGroup>
        <div class="record-view-actions">
          <component
            :is="recordActions ? RecordActionBar : UFieldGroup"
            size="sm"
            v-bind="
              recordActions
                ? {
                    objectKey: metadata.key,
                    surface: 'object',
                    recordIds: selectedIds,
                  }
                : {}
            "
          >
            <component
              v-if="canCreate"
              :is="createMenuItems ? UDropdownMenu : CreateButtonContainer"
              v-bind="createContainerProps"
            >
              <UButton
                size="sm"
                icon="i-tabler-plus"
                :loading="creating"
                @click="!createMenuItems && emit('create')"
                >{{ createLabel ?? labels.t('create') }}</UButton
              >
            </component>
          </component>
          <slot name="settings" />
        </div>
      </div>
    </div>
    <div ref="chipsTarget" />
    <div
      v-if="selectedIds.length"
      role="group"
      :aria-label="uiText('recordsBulkActions')"
      class="record-selection-toolbar mt-2 flex flex-wrap items-center gap-2 rounded-md bg-elevated p-2"
    >
      <RecordActionBar
        v-if="recordActions || canDelete || canEditSelection || canAssignSelection"
        size="sm"
        :object-key="metadata.key"
        surface="selection"
        :inert="selectingAll"
        :aria-busy="selectingAll"
        :record-ids="selectedIds"
        :custom-actions="recordActions"
      >
        <UButton
          v-if="canEditSelection"
          size="sm"
          color="neutral"
          variant="ghost"
          icon="i-tabler-edit"
          @click="emit('editSelection')"
          >{{ uiText('recordsBulkEdit') }}</UButton
        >
        <UButton
          v-if="canAssignSelection"
          size="sm"
          color="neutral"
          variant="ghost"
          icon="i-tabler-user-share"
          @click="emit('assignSelection')"
          >{{ uiText('recordsChangeAssignee') }}</UButton
        >
        <UButton
          v-if="canDelete"
          size="sm"
          color="error"
          variant="ghost"
          icon="i-tabler-trash"
          @click="emit('deleteSelection')"
          >{{ uiText('delete') }}</UButton
        >
      </RecordActionBar>
      <UButton
        v-if="selectionTotal !== undefined && selectionTotal > selectedIds.length"
        size="sm"
        variant="soft"
        icon="i-tabler-checks"
        :loading="selectingAll"
        @click="emit('selectAll')"
        >{{ uiText('recordsSelectAllRecords') }}{{ selectionTotal }})</UButton
      >
      <UBadge size="sm" color="primary" variant="soft" class="record-selection-badge gap-1">
        {{ labels.t('selected') }}: {{ selectedIds.length }}
        <UButton
          color="neutral"
          variant="ghost"
          size="xs"
          class="size-5 p-0"
          icon="i-tabler-x"
          :aria-label="labels.t('clearSelection')"
          @click="emit('clearSelection')"
        />
      </UBadge>
    </div>
  </div>
</template>
<style scoped>
.record-selection-badge {
  height: 28px;
  flex: none;
}
.record-view-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}
</style>
