<script setup lang="ts">
import { nextTick, computed, provide, ref } from 'vue';
import BoardTabs from '@core/layouts/BoardTabs.vue';
import UApp from '@nuxt/ui/components/App.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import RecordForm from '@core/forms/RecordForm.vue';
import RecordWorkspace from '@core/records/views/RecordWorkspace.vue';
import LayoutEditorActions from '@platform/configuration/views/LayoutEditorActions.vue';
import { useLayoutEditorMode } from '@core/shell/use-layout-editor-mode';
import CardCollectionOverlayFixture from './CardCollectionOverlayFixture.vue';
import RelatedViewWidget from '@core/relations/views/RelatedViewWidget.vue';
import RelatedCardSection from '@core/relations/views/RelatedCardSection.vue';
import RecordLayoutAuthoring from '@platform/configuration/views/RecordLayoutAuthoring.vue';
import {
  widgetAuthoringControls,
  type WidgetAuthoringControls,
} from '@core/layouts/widget-drag-context';
import { configurationPort } from '@platform/configuration/ports';
import { requireInjection } from '@core/runtime/injection';
import { invalidateConfiguration } from '@core/query/invalidation';
import { useQueryClient } from '@tanstack/vue-query';
import { selectCardVariant, updateCardVariant, type CardVariant } from '@core/layouts/card-layout';
import { initialLayout, owner, record, relationWidget } from './card-layout-data';
const boardFixture = new URLSearchParams(location.search).has('boardTabs');
const boardTabs = ref(['First', 'Second', 'Third']);
const boardItems = computed(() => boardTabs.value.map((id) => ({ id, label: id })));
const boardTab = ref('First');
const boardControls: WidgetAuthoringControls = {
  addWidget() {},
  addTab() {},
  removeWidget() {},
  reorderTab(id, before) {
    const next = boardTabs.value.filter((tab) => tab !== id);
    const index = before === undefined ? -1 : next.indexOf(before);
    next.splice(index < 0 ? next.length : index, 0, id);
    boardTabs.value = next;
  },
};
const configuration = requireInjection(configurationPort);
const workspacePage = new URLSearchParams(location.search).get('variant') !== 'standard';
const workspaceFixture = new URLSearchParams(location.search).has('workspace');
const workspaceEditing = useLayoutEditorMode();
const cache = useQueryClient();
const layout = ref(structuredClone(initialLayout));
const variant = ref<CardVariant>('standard');
const customize = ref(false);
const selected = ref<string>();
const activeSection = ref('details');
const authoring = ref<WidgetAuthoringControls>();
const form = ref<InstanceType<typeof RecordForm>>();
const result = ref('');
const width = ref(640);
const pending = ref(false);
const error = ref('');
const relationChips = ref(false);
const configuredField = ref('');
const canonical = computed(() => JSON.stringify(layout.value));
provide(widgetAuthoringControls, {
  addWidget: (region, kind) => {
    selected.value = undefined;
    authoring.value?.addWidget(region, kind);
  },
  addTab: () => authoring.value?.addTab(),
  renameTab: (id, title) => authoring.value?.renameTab?.(id, title),
  reorderTab: (id, before) => authoring.value?.reorderTab(id, before),
  chooseSectionFields: (id) => authoring.value?.chooseSectionFields?.(id),
  addFields: (id, choose) => {
    selected.value = id;
    void nextTick(() => authoring.value?.addFields?.(id, choose));
  },
  removeWidget: (id) => authoring.value?.removeWidget?.(id),
  removeTab: (id) => authoring.value?.removeTab?.(id),
  createField: (id) => authoring.value?.createField?.(id),
  editField: (key) => {
    configuredField.value = key;
    authoring.value?.editField?.(key);
  },
});
function prepareDragCases() {
  variant.value = 'full';
  width.value = 1280;
  const current = selectCardVariant(layout.value, 'full');
  current.main!.children![0]!.height = 0.5;
  if (new URLSearchParams(location.search).has('phone')) {
    current.tabs![1]!.widgets[0]!.children!.push({
      id: 'phone',
      kind: 'field',
      field: 'phone',
      x: 0,
      y: 5,
      width: 12,
      height: 0.5,
      labelPosition: 'left',
    });
  }
  current.tabs![0]!.rows!.push({ id: 'empty-row', widgetIds: [] });
  current.tabs![1]!.widgets.push({
    id: 'other-group',
    kind: 'group',
    title: 'Другая группа',
    x: 0,
    y: 1,
    width: 12,
    height: 1,
    widthUnits: 4,
    children: [],
  });
  current.tabs![1]!.rows!.push({ id: 'other-group-row', widgetIds: ['other-group'] });
  current.cardTabs!.push({ id: 'third-tab', title: 'Ещё', sectionIds: [], services: [] });
  layout.value = updateCardVariant(layout.value, current, 'full');
}
function toggleVariant() {
  variant.value = variant.value === 'standard' ? 'full' : 'standard';
  width.value = variant.value === 'standard' ? 640 : 1280;
}
async function publish() {
  const current = configuration.draft.session.value;
  if (!current) return;
  pending.value = true;
  try {
    const plan = await configuration.api.plan(current.snapshot);
    const result = await configuration.api.publish(
      current.snapshot,
      plan.baseRevision,
      plan.sourceDigest,
    );
    configuration.draft.replace(result.revision, result.bundle ?? current.snapshot);
    await invalidateConfiguration(cache);
  } catch (cause) {
    error.value = String(cause);
  } finally {
    pending.value = false;
  }
}
</script>
<template>
  <UApp>
    <main v-if="boardFixture" class="p-4" data-board-sort-fixture>
      <BoardTabs
        v-model="boardTab"
        :items="boardItems"
        :editable-ids="boardTabs"
        :authoring-controls="boardControls"
        customize
      />
      <output>{{ boardTabs.join(',') }}</output>
    </main>
    <main v-else-if="workspaceFixture" class="p-4" style="width: 1280px; max-width: 100%">
      <LayoutEditorActions v-if="workspaceEditing" />
      <RecordWorkspace :object-key="owner.key" :record-id="record.id" :page="workspacePage" />
    </main>
    <main v-else class="p-4 space-y-3">
      <h1 class="text-lg">Редактор макетов карточки</h1>
      <div class="flex gap-2">
        <UButton data-layout-edit @click="customize = !customize">{{
          customize ? 'Просмотр' : 'Редактировать'
        }}</UButton>
        <UButton data-layout-variant @click="toggleVariant">{{
          variant === 'standard' ? 'Полная' : 'Стандартная'
        }}</UButton>
        <UButton data-layout-narrow @click="width = 480">480 px</UButton>
        <UButton data-layout-drag-cases @click="prepareDragCases">Проверка переносов</UButton>
        <UButton data-layout-save @click="result = JSON.stringify(form?.collect() ?? null)"
          >Собрать поля</UButton
        >
        <UButton data-layout-publish :loading="pending" @click="publish">Сохранить макет</UButton>
        <UButton
          data-layout-empty
          @click="
            layout = {
              ...layout,
              tabs: [{ id: 'details', widgets: [], rows: [] }],
              startTab: 'details',
              cardTabs: [
                { id: 'main-tab', titleKey: 'main', sectionIds: ['details'], services: [] },
              ],
              startCardTab: 'main-tab',
            }
          "
          >Пустая карточка</UButton
        >
      </div>
      <p v-if="error" role="alert">{{ error }}</p>
      <div class="flex gap-4 items-start">
        <div
          data-layout-card
          class="record-workspace record-workspace--crm rounded-lg bg-muted"
          :style="{ width: `${width}px`, maxWidth: '100%', flex: '0 0 auto' }"
        >
          <RecordForm
            ref="form"
            card-kind="crm"
            external-actions
            :descriptor="owner"
            :original="record.values"
            :record="record"
            :layout="layout"
            :variant="variant"
            :presentation="variant === 'full' ? 'full' : 'compact'"
            :customize="customize"
            :selected="selected"
            :reveal-section="activeSection"
            @layout="layout = $event"
            @select-widget="selected = $event"
          >
            <template #relation="{ widget, height }"
              ><RelatedViewWidget
                :metadata="owner"
                :record="record"
                :widget="widget"
                :variant="variant"
                :height="height"
                :customize="customize"
                mini
            /></template>
            <template #main-footer><div data-tags>Теги карточки</div></template>
            <template #body-footer="{ services }"
              ><div data-service-sections>{{ services.join(', ') }}</div></template
            >
          </RecordForm>
          <div data-comments>Комментарии вне вкладок</div>
        </div>
        <RecordLayoutAuthoring
          v-if="customize"
          ref="authoring"
          :metadata="owner"
          :layout="layout"
          :variant="variant"
          :selected="selected"
          v-model:active-section="activeSection"
          @update:layout="layout = $event"
        />
      </div>
      <section data-second-widget style="width: 640px; max-width: 100%" class="bg-muted p-2">
        <RelatedViewWidget
          :metadata="owner"
          :record="record"
          :widget="{ ...relationWidget, id: 'project-services' }"
          variant="full"
          mini
        />
      </section>
      <section
        data-relation-list
        class="record-workspace card-layout-v5 bg-muted"
        style="width: 640px; max-width: 100%"
      >
        <UButton data-relation-chips @click="relationChips = !relationChips"
          >Списком / метками</UButton
        >
        <RelatedCardSection
          :metadata="owner"
          :record="record"
          :widget="{
            ...relationWidget,
            id: 'services-list',
            miniTable: { display: 'list' },
            collectionStyle: relationChips ? 'chips' : undefined,
            view: { ...relationWidget.view, views: ['table'], allowAdd: relationChips },
          }"
          variant="standard"
        />
      </section>
      <CardCollectionOverlayFixture />
      <pre data-form-result>{{ result }}</pre>
      <pre hidden data-layout-source>{{ canonical }}</pre>
      <output hidden data-configured-field>{{ configuredField }}</output>
    </main>
  </UApp>
</template>
