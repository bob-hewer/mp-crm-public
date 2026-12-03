<script setup lang="ts">
import { onBeforeUnmount, provide, ref, watch } from 'vue';
import RecordPanelStack from '@core/records/views/RecordPanelStack.vue';
import RecordCard from '@core/records/views/RecordCard.vue';
import SidePane from '@core/shell/SidePane.vue';
import { useShellUi } from '@core/shell/ui-state';
import { recordCardView } from '@core/records/record-card-view';
import RecordPanelFixtureCard from './RecordPanelFixtureCard.vue';
const full = ref(true);
const opened = ref(true);
const ui = useShellUi();
const host = ref<HTMLElement>();
const createOpen = ref(false);
const createWidth = ref(640);
watch(host, (element) => (ui.panelHost = element));
watch([full, opened], ([expanded, active]) => (ui.panelFull = expanded && active), {
  immediate: true,
});
onBeforeUnmount(() => {
  if (ui.panelHost === host.value) {
    ui.panelHost = undefined;
    ui.panelFull = false;
    ui.chatOpen = false;
  }
});
provide(recordCardView, () => RecordPanelFixtureCard);
</script>
<template>
  <div class="page object-list-page">
    <div
      ref="host"
      class="records-split"
      :class="{ 'records-split--full': full }"
      data-panel-workspace
    >
      <section class="records-split__list p-3" data-background-list>
        <h1>Таблица объектов</h1>
        <button @click="opened = true">Открыть карточку</button>
        <button data-open-create @click="createOpen = true">Создать запись</button>
        <table class="w-full">
          <thead>
            <tr>
              <th>Название</th>
              <th>Статус</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Заказ</td>
              <td>Новый</td>
            </tr>
          </tbody>
        </table>
      </section>
      <RecordPanelStack
        v-if="opened"
        object-key="Contact"
        record-id="root"
        :full="full"
        :suspended="ui.chatOpen || createOpen"
        @mode="full = $event"
        @close="opened = false"
        @close-all="opened = false"
      />
      <SidePane
        v-if="createOpen"
        :active="!ui.chatOpen"
        :width="createWidth"
        label="Создание записи"
        @resize="createWidth = $event"
      >
        <RecordCard :show-mode="false" presentation="compact" @close="createOpen = false">
          <h2>Создание записи</h2>
          <label>Название<input aria-label="Название создаваемой записи" /></label>
        </RecordCard>
      </SidePane>
    </div>
  </div>
</template>
