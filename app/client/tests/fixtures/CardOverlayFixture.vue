<script setup lang="ts">
import { computed, provide, ref, watch } from 'vue';
import RecordCardDialog from '@core/records/views/RecordCardDialog.vue';
import RecordCard from '@core/records/views/RecordCard.vue';
import RecordForm from '@core/forms/RecordForm.vue';
import RecordOpeningHost from '@core/records/views/RecordOpeningHost.vue';
import RelatedCardSection from '@core/relations/views/RelatedCardSection.vue';
import { recordCardView } from '@core/records/record-card-view';
import { usePreferences } from '@core/preferences/use-preferences';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import OverlayChildCard from './OverlayChildCard.vue';
import { owner, record, relationWidget, target } from './card-layout-data';
provide(recordCardView, (key) => (key === 'ServiceItem' ? OverlayChildCard : undefined));
const preferences = usePreferences();
const mobile = useMobileLayout();
const draftOpen = ref(false);
const parentOpen = ref(false);
const childOpen = ref(false);
const draftModal = ref(true);
const draftFull = ref(false);
const form = ref<InstanceType<typeof RecordForm>>();
const mounts = ref(0);
watch(form, (value) => {
  if (value) mounts.value++;
});
const presentation = computed(() =>
  mobile.value ? 'mobile' : draftFull.value ? 'full' : 'compact',
);
const parentFilter = ref('Сохранённый фильтр');
const leaving = useUnsavedChanges({
  dirty: () => false,
  busy: () => false,
  save: async () => true,
});
async function replaceOwner() {
  if (await leaving.requestLeave()) parentOpen.value = false;
}
</script>
<template>
  <main class="p-4 space-y-4">
    <h1>Проверка вложенных карточек</h1>
    <button data-open-draft @click="draftOpen = true">Новая запись</button>
    <button data-open-parent @click="parentOpen = true">Родительская карточка</button>
    <button data-replace-owner @click="replaceOwner">Другая запись в фоновой таблице</button>
    <RelatedCardSection :metadata="owner" :record="record" :widget="relationWidget" />
    <RecordCardDialog
      v-if="draftOpen"
      object-key="ServiceItem"
      :full="draftFull"
      :modal="draftModal"
      @close="draftOpen = false"
    >
      <RecordCard
        :presentation="presentation"
        :expanded="draftFull"
        @mode="draftFull = $event"
        @close="draftOpen = false"
      >
        <div class="p-3" data-draft-card>
          <button data-presentation @click="draftModal = !draftModal">Сменить окно</button>
          <button
            data-interface
            @click="preferences.writer.patch({ interfaceMode: mobile ? 'desktop' : 'mobile' })"
          >
            Сменить интерфейс
          </button>
          <output data-form-mounts>{{ mounts }}</output>
          <RecordForm
            ref="form"
            :descriptor="target"
            :presentation="presentation"
            :variant="draftFull ? 'full' : 'standard'"
            external-actions
          />
        </div>
      </RecordCard>
    </RecordCardDialog>
    <RecordCardDialog v-if="parentOpen" object-key="Order" @close="parentOpen = false">
      <RecordCard @close="parentOpen = false" :show-mode="false">
        <div class="p-3" data-parent-card>
          <input v-model="parentFilter" aria-label="Фильтр родителя" />
          <button data-open-linked @click="childOpen = true">Открыть связанную запись</button>
        </div>
        <RecordOpeningHost
          v-if="childOpen"
          object-key="ServiceItem"
          record-id="00000000-0000-4000-8000-000000000010"
          context="relation"
          @close="childOpen = false"
        />
      </RecordCard>
    </RecordCardDialog>
  </main>
</template>
