<script setup lang="ts">
import { ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import RecordCardDialog from '@core/records/views/RecordCardDialog.vue';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import { migrateRecordLayout } from '@core/layouts/widget-layout';
import CardOverlayCollection from './CardOverlayCollection.vue';
import { owner } from './card-layout-data';
const opened = ref(false);
const layout = migrateRecordLayout(
  {
    formatVersion: 4,
    entity: 'Order',
    kind: 'detail',
    main: { id: 'main', kind: 'group', x: 0, y: 0, width: 12, height: 1, children: [] },
    tabs: [
      {
        id: 'details',
        title: 'Коллекция',
        widgets: [
          { id: 'overlay-items', kind: 'field', field: 'items', x: 0, y: 0, width: 12, height: 1 },
        ],
      },
    ],
    startTab: 'details',
  },
  [],
  owner.fields,
);
</script>
<template>
  <UButton data-collection-modal @click="opened = true">Карточка с коллекцией</UButton>
  <RecordCardDialog
    v-if="opened"
    object-key="Order"
    :prevent-dismiss="true"
    @close="opened = false"
  >
    <div data-collection-parent class="record-workspace bg-muted">
      <UButton data-collection-parent-close @click="opened = false"
        >Закрыть родительскую карточку</UButton
      >
      <LayoutRenderer
        :layout="layout"
        :fields="owner.fields"
        object-key="Order"
        variant="standard"
        presentation="compact"
        reveal-section="details"
      >
        <template #default><CardOverlayCollection /></template>
      </LayoutRenderer>
    </div>
  </RecordCardDialog>
</template>
