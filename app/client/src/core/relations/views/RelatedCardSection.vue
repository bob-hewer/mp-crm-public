<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import RelatedWidgetHeader from './RelatedWidgetHeader.vue';
import { useLabels } from '@core/i18n/use-labels';
import type { LayoutWidget, RelationView } from '@core/layouts/widget-contracts';
import type { CardVariant } from '@core/layouts/card-layout';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import RelationSection from './RelationSection.vue';
import RelatedViewWidget from './RelatedViewWidget.vue';
import WidgetSurface from '@core/layouts/WidgetSurface.vue';
import { provideRecordCreationPanel } from '@core/records/use-record-creation-panel';
import { recordOpeningView } from '@core/records/record-card-view';
import RetainedContent from '@core/ui/RetainedContent.vue';
import { provideOverlayScope } from '@core/ui/overlay-scope';
const RecordOpeningHost = inject(recordOpeningView, undefined);
const creation = provideRecordCreationPanel();
const props = defineProps<{
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  widget?: LayoutWidget;
  fieldKey?: string;
  customize?: boolean;
  variant?: CardVariant;
  height?: number;
}>();
const emit = defineEmits<{
  settings: [];
  open: [objectKey: string, recordId: string];
  'update:view': [view: RelationView];
}>();
const dialog = ref(false);
const { suspended } = provideOverlayScope(dialog);
const retained = ref<InstanceType<typeof RetainedContent>>();
const destination = ref<HTMLElement>();
watch(suspended, () => retained.value?.prepareMove(), { flush: 'sync' });
const opened = ref<{ objectKey: string; recordId: string }>();
const table = computed(
  () =>
    props.widget?.kind === 'relation' && (props.widget.miniTable?.display ?? 'table') === 'table',
);
const widget = computed<LayoutWidget>(() => ({
  id: 'related-' + props.fieldKey,
  field: props.fieldKey,
  kind: 'relation',
  x: 0,
  y: 0,
  width: 12,
  height: 2,
  ...props.widget,
  view: props.widget?.view ?? { views: ['table', 'kanban', 'calendar'] },
}));
const relation = computed(() =>
  props.metadata.relations.find((r) => r.field === widget.value.field),
);
const tags = computed(
  () => widget.value.miniTable?.display === 'tags' || widget.value.collectionStyle === 'chips',
);
const labels = useLabels();
function open(key: string, id: string) {
  opened.value = { objectKey: key, recordId: id };
}
</script>
<template>
  <section v-if="relation" class="min-w-0 space-y-1">
    <RelatedViewWidget
      v-if="table"
      :metadata="metadata"
      :record="record"
      :widget="widget"
      :variant="variant"
      :height="height"
      :customize="customize"
      mini
      @expand="dialog = true"
      @open="(key, id) => emit('open', key, id)"
    >
      <template #mini-actions>
        <RelationSection
          :record="record"
          :metadata="metadata"
          :relation="relation"
          compact
          trigger-only
          :disabled="!!record.deletedAt || widget.view?.allowAdd === false"
        />
      </template>
    </RelatedViewWidget>
    <component
      :is="props.widget?.kind === 'relation' ? WidgetSurface : 'div'"
      v-else
      v-bind="
        props.widget?.kind === 'relation'
          ? { widgetId: widget.id, maxRows: 5, matchHeight: tags ? undefined : height, customize }
          : {}
      "
      class="min-w-0"
    >
      <RelatedWidgetHeader
        :widget="widget"
        :field-label="labels.field(metadata.key, relation.field)"
        @expand="dialog = true"
      />
      <RelationSection
        :record="record"
        :metadata="metadata"
        :relation="relation"
        :chips="tags"
        hide-label
        :disabled="!!record.deletedAt || widget.view?.allowAdd === false"
      />
    </component>
    <UModal
      v-model:open="dialog"
      :modal="!suspended"
      :dismissible="!suspended"
      :close="!suspended"
      :title="labels.field(metadata.key, relation.field)"
      :ui="{
        content: 'w-[96vw] max-w-none sm:max-w-none h-[92dvh]',
        body: 'flex min-w-0 min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden',
      }"
    >
      <template #body>
        <div
          ref="destination"
          class="related-card-projection flex min-w-0 min-h-0 flex-1 flex-col"
        />
      </template>
    </UModal>
    <RetainedContent
      v-if="dialog"
      ref="retained"
      :destination="destination"
      :restore-focus="!suspended"
      :inert="suspended"
    >
      <RelatedViewWidget
        :metadata="metadata"
        :record="record"
        :widget="widget"
        :customize="customize"
        @settings="
          dialog = false;
          emit('settings');
        "
        @update:view="emit('update:view', $event)"
        @open="open"
      />
    </RetainedContent>
    <RecordOpeningHost
      v-if="opened"
      :object-key="opened.objectKey"
      :record-id="opened.recordId"
      context="relatedView"
      @close="opened = undefined"
    />
    <RecordOpeningHost
      v-for="draft in creation.drafts.value"
      :key="draft.id"
      :object-key="draft.objectKey"
      :values="draft.values"
      :option-key="draft.option"
      :filters="draft.filters"
      :related="draft.context === 'relation'"
      :context="dialog ? 'relatedView' : 'relation'"
      @created="creation.finish(draft.id, $event)"
      @cancel="creation.finish(draft.id)"
      @close="creation.finish(draft.id)"
    />
  </section>
</template>
<style scoped>
.related-card-projection {
  display: contents;
}
</style>
