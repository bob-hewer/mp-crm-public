<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, nextTick, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import type { Preferences } from '@core/preferences/contracts';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { metadataPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { usePreferences } from '@core/preferences/use-preferences';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import CalendarRecordDialog from '@core/records/views/CalendarRecordDialog.vue';
import RecordViewToolbar from '@core/records/views/RecordViewToolbar.vue';
import type { Filter, RecordValues } from '@core/records/contracts';
import type { CalendarSpec, ObjectDescriptor } from '@core/metadata/contracts';
import RecordCalendar from './RecordCalendar.vue';
import CalendarMappingEditor from './CalendarMappingEditor.vue';
import CalendarSettingsEditor from './CalendarSettingsEditor.vue';
import { emptyGlobalCalendar, type GlobalCalendarPreferences } from './global-calendar-preferences';
import { calendarMetadata, type CalendarSource } from './calendar-source';
import { calendarCreateValues } from './event-projection';
import type { CalendarState } from './calendar-state';
const uiText = useUiText();
const api = requireInjection(metadataPort);
const preferences = usePreferences();
const labels = useLabels();
const notices = useNotifications();
const openedRecord = ref<{ objectKey: string; recordId: string }>();
const catalogue = useQuery({
  queryKey: ['metadata', 'catalogue'],
  queryFn: ({ signal }) => api.catalogue(signal),
  staleTime: Infinity,
});
const objects = computed(
  () => catalogue.data.value?.objects.filter((object) => object.actions['read']) ?? [],
);
const settings = computed(() => preferences.values.value.calendar ?? emptyGlobalCalendar);
const effectiveObjects = computed(() => [
  ...settings.value.objects.filter(
    (selection) =>
      objects.value.find((object) => object.key === selection.objectKey)?.ui.globalCalendar ===
      undefined,
  ),
  ...objects.value
    .filter((object) => object.ui.globalCalendar && object.ui.recordViews.calendar.enabled)
    .map((object) => ({ objectKey: object.key, mapping: undefined })),
]);
const search = ref('');
const filters = ref<Record<string, Filter[]>>({});
const filterObject = ref('');
const sources = computed<CalendarSource[]>(() =>
  effectiveObjects.value.flatMap((selection) => {
    const metadata = objects.value.find((object) => object.key === selection.objectKey);
    if (!metadata) return [];
    const published = metadata.ui.recordViews.calendar;
    const spec = selection.mapping?.enabled
      ? selection.mapping
      : published.enabled
        ? published
        : undefined;
    return spec
      ? [
          {
            metadata:
              metadata.key === 'Booking'
                ? { ...metadata, actions: { ...metadata.actions, create: false, update: false } }
                : metadata,
            spec,
            mapping: selection.mapping?.enabled ? selection.mapping : undefined,
            filters: filters.value[metadata.key] ?? [],
            search: search.value,
          },
        ]
      : [];
  }),
);
const filterSource = computed(
  () =>
    sources.value.find((source) => source.metadata.key === filterObject.value) ?? sources.value[0],
);
const canvasSpec = computed<CalendarSpec | undefined>(
  () =>
    sources.value[0] && {
      ...sources.value[0].spec,
      defaultView: settings.value.defaultView,
      startHour: settings.value.startHour,
      endHour: settings.value.endHour,
    },
);
const calendar = ref<InstanceType<typeof RecordCalendar>>();
const calendarState = ref<CalendarState>({
  view: settings.value.defaultView,
  title: '',
  todayVisible: false,
});
const settingsOpen = ref(false);
const draft = ref<GlobalCalendarPreferences>(structuredClone(emptyGlobalCalendar));
const saving = ref(false);
const settingsError = ref<unknown>();
const settingsBaseline = ref<Preferences>();
const displayReady = ref(false);
const mappingReady = ref<Record<string, boolean>>({});
const selectionItems = computed(() =>
  sources.value.map((source) => ({
    value: source.metadata.key,
    label: labels.entity(source.metadata.key, true),
  })),
);
function editSettings() {
  mappingReady.value = {};
  settingsBaseline.value = preferences.values.value;
  draft.value = JSON.parse(JSON.stringify(settings.value)) as GlobalCalendarPreferences;
  draft.value.objects = draft.value.objects.filter(
    (item) =>
      objects.value.find((object) => object.key === item.objectKey)?.ui.globalCalendar ===
      undefined,
  );
  settingsError.value = undefined;
  settingsOpen.value = true;
}
function selected(key: string) {
  return draft.value.objects.find((object) => object.objectKey === key);
}
function toggle(object: ObjectDescriptor, enabled: boolean) {
  draft.value.objects = draft.value.objects.filter((item) => item.objectKey !== object.key);
  if (enabled) draft.value.objects.push({ objectKey: object.key });
}
function setMapping(key: string, mapping: CalendarSpec) {
  const source = selected(key);
  if (source) source.mapping = mapping;
}
const valid = computed(
  () =>
    displayReady.value &&
    draft.value.objects.every((item) => {
      const object = objects.value.find((object) => object.key === item.objectKey);
      return (
        object &&
        (item.mapping?.enabled || !object.ui.recordViews.calendar.enabled
          ? mappingReady.value[item.objectKey] === true
          : true)
      );
    }),
);
async function save(value: GlobalCalendarPreferences, baseline = preferences.data.value?.values) {
  const current = preferences.data.value;
  if (!current || saving.value) return;
  saving.value = true;
  settingsError.value = undefined;
  try {
    preferences.writer.patch({ calendar: value }, baseline);
    if (!(await preferences.writer.flush())) {
      settingsError.value = preferences.writer.error.value;
      return;
    }
    settingsOpen.value = false;
  } catch (error) {
    settingsError.value = error;
    await preferences.refetch();
    notices.error(error);
  } finally {
    saving.value = false;
  }
}
function resizeAllDay(height: number | undefined) {
  const value = { ...settings.value };
  if (height === undefined) delete value.allDayHeight;
  else value.allDayHeight = height;
  void save(value);
}
const createSelection = ref<{ start?: string; endExclusive?: string; allDay: boolean }>();
const creating = ref<{ objectKey: string; values: RecordValues; filters: Filter[] }>();
const pendingCreate = ref<{ objectKey: string; values: RecordValues; filters: Filter[] }>();
const createMenuOpen = ref(false);
const createOpen = computed({
  get: () => Boolean(creating.value),
  set: (value: boolean) => {
    if (!value) {
      createSelection.value = undefined;
      creating.value = undefined;
    }
  },
});
const creatable = computed(() =>
  sources.value.filter((source) => source.metadata.actions['create']),
);
const createItems = computed(() =>
  creatable.value.map((source) => ({
    label: labels.entity(source.metadata.key),
    onSelect: () => chooseCreate(source.metadata.key),
  })),
);
async function restoreCreateFocus(event: Event) {
  const target = pendingCreate.value;
  if (!target) return;
  event.preventDefault();
  pendingCreate.value = undefined;
  // Let the closing menu release its focus scope before opening the record dialog.
  await nextTick();
  creating.value = target;
}
function prepareCreate() {
  createSelection.value = { allDay: false };
}
function startCreate(start?: string, endExclusive?: string, allDay = false) {
  if (!creatable.value.length) return;
  createSelection.value = { start, endExclusive, allDay };
  createMenuOpen.value = true;
}
function chooseCreate(objectKey: string) {
  const source = creatable.value.find((item) => item.metadata.key === objectKey);
  const selection = createSelection.value;
  if (!source || !selection) return;
  pendingCreate.value = {
    objectKey: source.metadata.key,
    filters: filters.value[source.metadata.key] ?? [],
    values: selection.start
      ? calendarCreateValues(
          calendarMetadata(source),
          source.spec,
          selection.start,
          selection.endExclusive,
          selection.allDay,
          labels.timeZone.value,
        )
      : {},
  };
  createMenuOpen.value = false;
  createSelection.value = undefined;
}
</script>
<template>
  <main class="page page--wide object-list-page object-list-page--calendar global-calendar-page">
    <PageHeader :title="uiText('calendar')">
      <RecordViewToolbar
        v-if="filterSource"
        :metadata="calendarMetadata(filterSource)"
        v-model:search="search"
        :filters="filters[filterSource.metadata.key] ?? []"
        view="calendar"
        :views="[]"
        :record-actions="false"
        :can-create="Boolean(creatable.length)"
        :create-menu-items="createItems"
        v-model:create-menu-open="createMenuOpen"
        :calendar-state="calendarState"
        @update:filters="filters[filterSource.metadata.key] = $event"
        @create="prepareCreate"
        @create-menu-close="restoreCreateFocus"
        @calendar-navigate="calendar?.navigate($event)"
        @calendar-view="calendar?.selectView($event)"
      >
        <template #settings>
          <USelect
            v-if="selectionItems.length > 1"
            size="sm"
            :model-value="filterSource.metadata.key"
            :items="selectionItems"
            :aria-label="uiText('presentationObjectToFilter')"
            @update:model-value="filterObject = String($event)"
          />
          <UButton
            size="sm"
            color="neutral"
            variant="ghost"
            icon="i-tabler-dots-vertical"
            :aria-label="uiText('calendarSettings')"
            @click="editSettings"
          />
        </template>
      </RecordViewToolbar>
    </PageHeader>
    <ErrorState
      v-if="catalogue.error.value || preferences.error.value"
      :error="catalogue.error.value || preferences.error.value"
      @retry="
        catalogue.refetch();
        preferences.refetch();
      "
    />
    <LoadingState v-else-if="!catalogue.data.value || !preferences.data.value" />
    <div v-else-if="!sources.length" class="m-auto text-center space-y-3">
      <p class="text-muted">{{ uiText('presentationSelectTheObjectsWhoseEventsYouWant') }}</p>
      <UButton icon="i-tabler-calendar-plus" @click="editSettings">{{
        uiText('presentationConfigureCalendar')
      }}</UButton>
    </div>
    <div v-else-if="sources[0] && canvasSpec" class="global-calendar-surface">
      <RecordCalendar
        show-unscheduled
        ref="calendar"
        :metadata="sources[0].metadata"
        :spec="canvasSpec"
        :filters="[]"
        :sources="sources"
        :color-by-object="settings.colorByObject"
        :all-day-height="settings.allDayHeight"
        @state="calendarState = $event"
        @open-object="(objectKey, recordId) => (openedRecord = { objectKey, recordId })"
        @create-selection="startCreate"
        @resize-all-day="resizeAllDay"
      />
    </div>
    <UModal
      v-model:open="settingsOpen"
      :title="uiText('calendarSettings')"
      :ui="{ content: 'sm:max-w-3xl' }"
    >
      <template #body>
        <ErrorState
          v-if="settingsError"
          :error="settingsError"
          @retry="save(draft, settingsBaseline)"
        />
        <CalendarSettingsEditor
          class="mb-4"
          :model-value="draft"
          :mappings="false"
          @change="Object.assign(draft, $event)"
          @valid="displayReady = $event"
        />
        <UCheckbox
          v-model="draft.colorByObject"
          :label="uiText('presentationUseObjectColorsForEvents')"
          class="mb-4"
        />
        <div class="space-y-3">
          <section
            v-for="object in objects.filter((item) => item.ui.globalCalendar !== false)"
            :key="object.key"
            class="rounded-lg border border-default p-3 space-y-3"
          >
            <UCheckbox
              :model-value="object.ui.globalCalendar === true || Boolean(selected(object.key))"
              :disabled="object.ui.globalCalendar === true"
              :label="labels.entity(object.key, true)"
              @update:model-value="toggle(object, Boolean($event))"
            />
            <template v-if="selected(object.key)">
              <p
                v-if="object.ui.recordViews.calendar.enabled && !selected(object.key)?.mapping"
                class="text-sm text-muted"
              >
                {{ uiText('presentationTheObjectSCalendarSettingsAreUsed') }}
              </p>
              <CalendarMappingEditor
                v-else
                :metadata="object"
                :color-by-object="draft.colorByObject"
                :model-value="
                  selected(object.key)?.mapping?.enabled
                    ? (selected(object.key)?.mapping as CalendarSpec)
                    : undefined
                "
                @update:model-value="setMapping(object.key, $event)"
                @valid="mappingReady[object.key] = $event"
              />
            </template>
          </section>
        </div>
      </template>
      <template #footer
        ><div class="flex justify-end w-full gap-2">
          <UButton color="neutral" variant="ghost" @click="settingsOpen = false">{{
            uiText('cancel')
          }}</UButton
          ><UButton
            :disabled="!valid || !preferences.data.value"
            :loading="saving"
            @click="save(draft, settingsBaseline)"
            >{{ uiText('save') }}</UButton
          >
        </div></template
      >
    </UModal>
    <CalendarRecordDialog
      v-if="openedRecord"
      v-bind="openedRecord"
      @close="openedRecord = undefined"
    />
    <CalendarRecordDialog v-if="creating" v-bind="creating" @close="createOpen = false" />
  </main>
</template>
<style scoped>
.global-calendar-page {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.global-calendar-page :deep(.page-actions) {
  flex: none;
  min-height: 36px;
  margin-bottom: 0;
}
.global-calendar-surface {
  flex: 1;
  min-height: 0;
  margin-right: var(--records-view-gap, 10px);
}
</style>
