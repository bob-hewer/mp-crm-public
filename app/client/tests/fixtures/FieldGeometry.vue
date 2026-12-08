<script setup lang="ts">
import { nextTick, ref, computed, provide, watch, type Ref } from 'vue';
import { useLayoutEditorMode } from '@core/shell/use-layout-editor-mode';
import LayoutEditorActions from '@platform/configuration/views/LayoutEditorActions.vue';
import UApp from '@nuxt/ui/components/App.vue';
import UInputTags from '@nuxt/ui/components/InputTags.vue';
import RecordForm from '@core/forms/RecordForm.vue';
import RecordDraftScope from '@core/forms/RecordDraftScope.vue';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import RecordField from '@core/records/views/RecordField.vue';
import RelationField from '@core/relations/views/RelationField.vue';
import CalendarScheduleFields from '@core/presentation/calendar/CalendarScheduleFields.vue';
import DurationEditor from '@core/fields/views/DurationEditor.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import { updateCardVariant } from '@core/layouts/card-layout';
import { migrateRecordLayout } from '@core/layouts/widget-layout';
import RecordLayoutAuthoring from '@platform/configuration/views/RecordLayoutAuthoring.vue';
import {
  widgetAuthoringControls,
  type WidgetAuthoringControls,
} from '@core/layouts/widget-drag-context';
const props = defineProps<{
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  layout: LayoutDocument;
  requests: Ref<string[]>;
}>();
const rulesEnabled = ref(false);
const readOnly = ref(false);
const booleanDisplay = ref<'select' | 'checkbox' | 'switch'>('select');
const scheduleDemo = ref(false);
const chipsDemo = ref(false);
const daysDemo = ref(false);
const daysInput = ref<string | boolean>('86400');
const metadata = computed(() => ({
  ...props.metadata,
  actions: readOnly.value ? { ...props.metadata.actions, update: false } : props.metadata.actions,
  fields: props.metadata.fields.map((source) => {
    const field =
      source.key === 'allDay'
        ? {
            ...source,
            required: booleanDisplay.value !== 'select',
            config: {
              displayMode: booleanDisplay.value,
              nullable: booleanDisplay.value === 'select',
            },
          }
        : source;
    return readOnly.value
      ? { ...field, uiEditable: false, inlineEditable: false, writable: false }
      : field.key === 'duration' && rulesEnabled.value
        ? {
            ...field,
            rules: {
              visible: [{ field: 'name', op: 'eq' as const, value: 'Stable text' }],
              editable: [{ field: 'name', op: 'eq' as const, value: 'Stable text' }],
            },
          }
        : field;
  }),
}));
const current = ref<LayoutDocument>(
  new URLSearchParams(location.search).has('legacy-sections')
    ? {
        formatVersion: 4,
        entity: props.metadata.key,
        kind: 'detail',
        main: { id: 'legacy-main', kind: 'group', x: 0, y: 0, width: 12, height: 1, children: [] },
        startTab: 'legacy-0',
        tabs: ['First', 'Second', 'Third'].map((title, index) => ({
          id: `legacy-${index}`,
          title,
          widgets: [],
        })),
      }
    : migrateRecordLayout(props.layout, [], props.metadata.fields),
);
const editing = ref(false);
const customize = ref(false);
const authoring = useLayoutEditorMode();
watch(authoring, (active) => {
  customize.value = active;
});
const authoringTools = ref<WidgetAuthoringControls>();
const projection = ref<'full' | 'compact' | 'mobile'>('full');
const activeSection = ref<string>();
const selected = ref<string>();
provide(widgetAuthoringControls, {
  addWidget: (region, kind) => {
    selected.value = undefined;
    authoringTools.value?.addWidget(region, kind);
  },
  createField: (id) => {
    selected.value = id;
    authoringTools.value?.createField?.(id);
  },
  chooseSectionFields: (id) => authoringTools.value?.chooseSectionFields?.(id),
  addFields: (id, choose) => {
    selected.value = id;
    void nextTick(() => authoringTools.value?.addFields?.(id, choose));
  },
  renameTab: (id, title) => authoringTools.value?.renameTab?.(id, title),
  addTab: () => authoringTools.value?.addTab(),
  reorderTab: (id, before) => authoringTools.value?.reorderTab(id, before),
  removeWidget: (id) => authoringTools.value?.removeWidget?.(id),
  removeTab: (id) => authoringTools.value?.removeTab?.(id),
  editField: (key) => authoringTools.value?.editField?.(key),
});
const narrow = ref(false);
const count = ref(2);
const form = ref<InstanceType<typeof RecordForm>>();
function geometryLayout() {
  const fields = ['name', 'status', 'duration', 'notes', 'strings'];
  const heights = [0.5, 1, 2, 3, 4];
  let y = 0;
  current.value = updateCardVariant(
    current.value,
    {
      ...current.value,
      main: {
        ...current.value.main!,
        children: [
          {
            id: 'geometry-primary-url',
            kind: 'field',
            field: 'urls',
            collectionStyle: chipsDemo.value ? 'chips' : undefined,
            x: 0,
            y: 0,
            width: 12,
            height: 0.5,
          },
        ],
      },
      tabs: [
        {
          id: 'geometry-tab',
          title: 'Geometry',
          widgets: [
            ...fields.map((field, index) => {
              const widget = {
                id: `geometry-${index}`,
                kind: 'field' as const,
                field,
                x: 0,
                y,
                width: 6,
                height: heights[index]!,
              };
              y += widget.height;
              return widget;
            }),
            {
              id: 'geometry-group',
              kind: 'group',
              title: 'Shared fields',
              x: 6,
              y: 0,
              width: 6,
              height: 2,
              labelWidth: 160,
              children: ['allDay', 'start', 'end', 'total', 'assignee'].map((field, index) => ({
                id: `group-field-${index}`,
                kind: 'field',
                field,
                x: 0,
                y: index,
                width: 12,
                height: 1,
              })),
            },
          ],
        },
      ],
      startTab: 'geometry-tab',
    },
    'standard',
  );
  activeSection.value = 'geometry-tab';
}
function manySections() {
  const sections = current.value.tabs ?? [];
  const first = sections[0];
  const moved = ['notes', 'strings'].map((key) =>
    first?.widgets.find((widget) => widget.field === key),
  );
  current.value = updateCardVariant(
    current.value,
    {
      ...current.value,
      tabs: [
        ...sections.map((section) =>
          section === first
            ? { ...section, widgets: section.widgets.filter((widget) => !moved.includes(widget)) }
            : section,
        ),
        ...Array.from({ length: 15 }, (_, index) => ({
          id: `extra-${index}`,
          title: `Длинная секция ${index + 1}`,
          widgets: moved[index] ? [moved[index]] : [],
        })),
      ],
    },
    'standard',
  );
}
const record = computed(() => ({
  ...props.record,
  values: {
    ...props.record.values,
    strings: Array.from({ length: count.value }, (_, index) => `Element ${index + 1}`),
  },
}));
</script>
<template>
  <UApp>
    <main class="page page--wide">
      <div class="flex flex-wrap gap-4">
        <button id="chips-demo" @click="chipsDemo = true">Relation chips</button>
        <UInputTags v-if="chipsDemo" id="library-tags" :model-value="['Contact 1']" size="sm" />
        <button id="schedule-demo" @click="scheduleDemo = true">Schedule inputs</button>
        <CalendarScheduleFields
          v-if="scheduleDemo"
          id="schedule-fields"
          :metadata="metadata"
          :record="{
            ...record,
            values: { ...record.values, start: null, end: null, allDay: false },
          }"
          :disabled="false"
          :spec="{
            enabled: true,
            defaultView: 'week',
            startField: 'start',
            endField: 'end',
            allDayField: 'allDay',
          }"
        />
        <button id="geometry-layout" @click="geometryLayout">Exact widget geometry</button>
        <button id="days-duration-toggle" @click="daysDemo = !daysDemo">Days duration</button>
        <button
          id="projected-layout"
          @click="
            current = {
              ...current,
              revision: 'runtime-layout-revision',
              policyRevision: 17,
              legacyLayouts: current.legacyLayouts?.map((layout) => ({
                ...layout,
                revision: 'runtime-legacy-revision',
                policyRevision: 17,
              })),
            }
          "
        >
          Projected layout revisions
        </button>
        <button id="read-only-fields" @click="readOnly = !readOnly">Read-only fields</button>
        <button id="toggle-mode" @click="editing = !editing">
          {{ editing ? 'View' : 'Edit' }}
        </button>
        <button id="toggle-customize" @click="customize = !customize">Configure</button>
        <button id="boolean-checkbox" @click="booleanDisplay = 'checkbox'">Boolean checkbox</button>
        <button id="boolean-switch" @click="booleanDisplay = 'switch'">Boolean switch</button>
        <button
          id="authoring"
          @click="
            authoring = true;
            customize = true;
          "
        >
          Layout authoring
        </button>
        <button id="projection" @click="projection = projection === 'full' ? 'compact' : 'full'">
          Full/compact
        </button>
        <button id="mobile" @click="projection = 'mobile'">Mobile</button>
        <button
          id="narrow"
          @click="
            narrow = !narrow;
            projection = 'compact';
          "
        >
          Narrow compact
        </button>
        <button id="empty" @click="count = 0">Empty collection</button>
        <button id="many" @click="count = 30">Many elements</button>
        <button id="validate" @click="form?.collect()">Validate</button>
        <button id="field-rules" @click="rulesEnabled = !rulesEnabled">Field rules</button>
        <button id="many-tabs" @click="manySections">Many sections</button>
      </div>
      <section v-if="daysDemo" id="days-duration" class="w-80">
        <DurationEditor
          :field="metadata.fields.find((field) => field.key === 'duration')!"
          :input="daysInput"
          label="Days duration"
          all-day
          quiet
          @change="daysInput = $event"
        />
      </section>
      <LayoutEditorActions v-if="authoring" />
      <RecordLayoutAuthoring
        v-if="authoring"
        style="position: static; transform: none; margin-top: 12px"
        ref="authoringTools"
        :metadata="metadata"
        v-model:layout="current"
        v-model:active-section="activeSection"
        :selected="selected"
        @close="
          authoring = false;
          customize = false;
        "
      />
      <section
        :style="{ marginTop: '16px', width: narrow && projection !== 'full' ? '400px' : undefined }"
      >
        <RecordForm
          v-if="editing"
          ref="form"
          :descriptor="metadata"
          :record="record"
          :original="record.values"
          :layout="current"
          external-actions
          :presentation="projection"
          :reveal-section="activeSection"
          @section-open="activeSection = $event"
          :customize="customize"
          :selected="selected"
          @layout="current = $event"
          @select-widget="selected = $event"
        />
        <RecordDraftScope v-else :metadata="metadata" :record="record">
          <LayoutRenderer
            :layout="current"
            :fields="metadata.fields"
            :object-key="metadata.key"
            :presentation="projection"
            :reveal-section="activeSection"
            @section-open="activeSection = $event"
            :customize="customize"
            :selected="selected"
            @change="current = $event"
            @select="selected = $event"
          >
            <template #default="{ field }">
              <RelationField
                v-if="['relation', 'relation_many'].includes(field.type)"
                :record="record"
                :metadata="metadata"
                :field-key="field.key"
                :chips="chipsDemo && field.key === 'items'"
                :disabled="customize"
              />
              <RecordField
                v-else
                :field="field"
                :record="record"
                :metadata="metadata"
                :disabled="customize"
              />
            </template>
          </LayoutRenderer>
        </RecordDraftScope>
      </section>
      <pre style="white-space: pre-wrap; overflow-wrap: anywhere" aria-label="Authoring layout">{{
        JSON.stringify(current)
      }}</pre>
      <pre
        style="white-space: pre-wrap; overflow-wrap: anywhere"
        aria-label="Configuration requests"
        >{{ JSON.stringify(requests.value) }}</pre>
    </main>
  </UApp>
</template>
