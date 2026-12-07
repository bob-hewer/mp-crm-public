<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import {
  computed,
  inject,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  useTemplateRef,
  watch,
} from 'vue';
import { layoutEditorPort } from '@core/runtime/ports';
import type { Preferences } from '@core/preferences/contracts';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { usePreferences } from '@core/preferences/use-preferences';
import { useLabels } from '@core/i18n/use-labels';
import {
  initialDashboard,
  dashboardSchema,
  type DashboardDocument,
} from '@core/analytics/dashboard-contracts';
import AnalyticsWidget from '@core/analytics/AnalyticsWidget.vue';
import AnalyticsWidgetSettings from '@core/analytics/AnalyticsWidgetSettings.vue';
import { placeDashboardWidget } from '@core/analytics/dashboard-placement';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import WidgetLayout from '@core/layouts/WidgetLayout.vue';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import type { LayoutDocument } from '@core/layouts/contracts';
import { widgetAuthoringControls } from '@core/layouts/widget-drag-context';
import PageHeader from '@core/ui/PageHeader.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
const uiText = useUiText();
const narrowWidth = 720;
const mobile = useMobileLayout();
const widgets = useTemplateRef<HTMLElement>('widgets');
const narrow = ref(false);
const presentation = computed(() => (mobile.value ? 'mobile' : narrow.value ? 'compact' : 'full'));
let sizeObserver: ResizeObserver | undefined;
let resizeFrame = 0;
onMounted(() => {
  const element = widgets.value;
  if (!element) return;
  narrow.value = element.clientWidth <= narrowWidth;
  sizeObserver = new ResizeObserver(([entry]) => {
    if (!entry) return;
    const stacked = entry.contentRect.width <= narrowWidth;
    cancelAnimationFrame(resizeFrame);
    // Changing the projection changes the observed area's height.
    if (stacked !== narrow.value)
      resizeFrame = requestAnimationFrame(() => (narrow.value = stacked));
  });
  sizeObserver.observe(element);
});
onBeforeUnmount(() => {
  sizeObserver?.disconnect();
  cancelAnimationFrame(resizeFrame);
});

const preferences = usePreferences();
const labels = useLabels();
const localDraft = ref<DashboardDocument>();
const editor = inject(layoutEditorPort, undefined);
const globalEditing = computed(() => !!editor?.editing?.() && !!editor.dashboard);
const draft = computed({
  get: () => (globalEditing.value ? editor?.dashboard?.document.value : localDraft.value),
  set(value: DashboardDocument | undefined) {
    if (globalEditing.value && editor?.dashboard) editor.dashboard.document.value = value;
    else localDraft.value = value;
  },
});
const draftBaseline = ref<Preferences>();
const baseline = ref('');
const visible = computed(
  () => draft.value ?? preferences.values.value.dashboard ?? initialDashboard(),
);
const active = ref('');
const tab = computed(
  () =>
    visible.value.tabs.find((tab) => tab.id === active.value) ??
    visible.value.tabs.find((tab) => tab.id === visible.value.startTab) ??
    visible.value.tabs[0]!,
);
const customizing = computed(() => Boolean(draft.value));
const board = computed<LayoutDocument>(() => ({
  formatVersion: 4,
  entity: 'Dashboard',
  kind: 'detail',
  main: { id: 'dashboard-main', kind: 'group', x: 0, y: 0, width: 12, height: 1, children: [] },
  leftWidgets: [],
  tabs: visible.value.tabs,
  startTab: visible.value.startTab,
}));
const saving = ref(false);
const error = ref<unknown>();
const settingsOpen = ref(false);
const edited = ref<LayoutWidget>();
const selected = ref('');
watch(
  [globalEditing, preferences.data, saving],
  ([global, snapshot, isSaving]) => {
    if (global && snapshot && !isSaving && editor?.dashboard) {
      editor.dashboard.begin(
        localDraft.value && draftBaseline.value ? draftBaseline.value : snapshot.values,
        preferences.writer,
        localDraft.value,
      );
      localDraft.value = undefined;
    } else if (!global) settingsOpen.value = false;
  },
  { immediate: true },
);
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
function start() {
  if (!draft.value) {
    draftBaseline.value = preferences.values.value;
    baseline.value = JSON.stringify(visible.value);
    draft.value = clone(visible.value);
  }
  error.value = undefined;
}
async function save(): Promise<boolean> {
  if (!localDraft.value || !preferences.data.value || saving.value) return false;
  saving.value = true;
  error.value = undefined;
  try {
    const dashboard = dashboardSchema.parse({ ...localDraft.value, filters: {} });
    preferences.writer.patch({ dashboard }, draftBaseline.value);
    if (!(await preferences.writer.flush())) {
      error.value = preferences.writer.error.value;
      return false;
    }
    localDraft.value = undefined;
    return true;
  } catch (cause) {
    error.value = cause;
    return false;
  } finally {
    saving.value = false;
  }
}
const leaving = useUnsavedChanges({
  dirty: () => Boolean(localDraft.value && JSON.stringify(localDraft.value) !== baseline.value),
  busy: () => saving.value,
  save,
});
function update(widgets: LayoutWidget[]) {
  if (!draft.value) return;
  draft.value = {
    ...draft.value,
    tabs: draft.value.tabs.map((item) => (item.id === tab.value.id ? { ...item, widgets } : item)),
  };
}
function boardChanged(layout: LayoutDocument) {
  if (draft.value && layout.tabs) draft.value.tabs = layout.tabs;
}
function configure(widget?: LayoutWidget) {
  edited.value = widget;
  settingsOpen.value = true;
}
function accept(widget: LayoutWidget) {
  const existing = tab.value.widgets.find((item) => item.id === widget.id);
  update(
    existing
      ? tab.value.widgets.map((item) => (item.id === widget.id ? widget : item))
      : [
          ...tab.value.widgets,
          { ...widget, y: Math.max(0, ...tab.value.widgets.map((item) => item.y + item.height)) },
        ],
  );
  settingsOpen.value = false;
}
provide(widgetAuthoringControls, {
  placeWidget: placeDashboardWidget,
  addWidget(region) {
    active.value = region;
    configure();
  },
  addTab() {
    if (!draft.value) return;
    const id = `tab-${crypto.randomUUID()}`;
    draft.value.tabs.push({ id, title: uiText('layoutsNewTab'), widgets: [] });
    active.value = id;
  },
  renameTab(id, title) {
    if (draft.value)
      draft.value.tabs = draft.value.tabs.map((tab) =>
        tab.id === id ? { ...tab, title: title.trim() || tab.title } : tab,
      );
  },
  reorderTab(id, before) {
    if (!draft.value || id === before) return;
    const moved = draft.value.tabs.find((tab) => tab.id === id);
    if (!moved) return;
    const rest = draft.value.tabs.filter((tab) => tab.id !== id);
    const index = before ? rest.findIndex((tab) => tab.id === before) : -1;
    rest.splice(index < 0 ? rest.length : index, 0, moved);
    draft.value.tabs = rest;
  },
  startTab(id) {
    if (draft.value) draft.value.startTab = id;
  },
  removeTab(id) {
    if (!draft.value || draft.value.tabs.length <= 1) return;
    draft.value.tabs = draft.value.tabs.filter((tab) => tab.id !== id);
    if (draft.value.startTab === id) draft.value.startTab = draft.value.tabs[0]!.id;
  },
  removeWidget(id) {
    update(tab.value.widgets.filter((widget) => widget.id !== id));
  },
  addFields(id) {
    const widget = tab.value.widgets.find((widget) => widget.id === id);
    if (widget) configure(widget);
  },
});
</script>
<template>
  <div class="page page--dashboard">
    <PageHeader :title="labels.t('home')" />
    <ErrorState
      v-if="error || preferences.error.value"
      :error="error || preferences.error.value"
      @retry="preferences.refetch()"
    />
    <section
      ref="widgets"
      :aria-label="uiText('shellHomePageWidgets')"
      class="dashboard-widgets"
      :inert="globalEditing && editor?.busy()"
    >
      <WidgetLayout
        :layout="board"
        :fields="[]"
        object-key="Dashboard"
        board
        :presentation="presentation"
        :active-tab="tab.id"
        :customize="customizing"
        :selected="selected"
        @select="selected = $event"
        @update:active-tab="active = $event"
        @change="boardChanged"
      >
        <template #tab-actions>
          <template v-if="customizing">
            <UButton
              icon="i-tabler-plus"
              variant="outline"
              :disabled="saving"
              @click="configure()"
              >{{ uiText('analyticsWidget') }}</UButton
            >
            <UButton v-if="!globalEditing" :loading="saving" @click="save">{{
              uiText('save')
            }}</UButton>
            <UButton
              v-if="!globalEditing"
              color="neutral"
              variant="ghost"
              :disabled="saving"
              @click="draft = undefined"
              >{{ uiText('cancel') }}</UButton
            >
          </template>
          <UDropdownMenu
            v-if="!globalEditing"
            :items="[
              {
                label: uiText('shellConfigureWidgets'),
                icon: 'i-tabler-adjustments-horizontal',
                disabled: !preferences.data.value || customizing,
                onSelect: start,
              },
            ]"
          >
            <UButton
              color="neutral"
              variant="ghost"
              icon="i-tabler-dots-vertical"
              :aria-label="uiText('shellWidgetSettings')"
            />
          </UDropdownMenu>
        </template>
        <template #analytics="{ widget }"><AnalyticsWidget :widget="widget" /></template>
      </WidgetLayout>
      <div v-if="!tab.widgets.length" class="empty-inline py-12">
        {{ uiText('shellAddCountersChartsTablesAndAnActivity') }}
      </div>
    </section>
    <UModal
      v-model:open="settingsOpen"
      :title="uiText('widgetSettings')"
      :ui="{ content: 'sm:max-w-6xl' }"
    >
      <template #body
        ><AnalyticsWidgetSettings
          v-if="settingsOpen"
          :model-value="edited"
          @save="accept"
          @cancel="settingsOpen = false"
      /></template>
    </UModal>
    <UnsavedChangesDialog
      :open="leaving.open.value"
      :busy="leaving.saving.value || saving"
      :title="uiText('shellSaveChangesToTheHomePage')"
      @save="leaving.saveAndLeave"
      @discard="leaving.discard"
      @cancel="leaving.cancel"
    />
  </div>
</template>
