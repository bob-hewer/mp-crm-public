<script setup lang="ts">
import { inject, ref } from 'vue';
import RecordCardDialog from '@core/records/views/RecordCardDialog.vue';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
const preview = inject(collectionPreviewContext);
const child = ref(false);
const values = ref(Array.from({ length: 80 }, (_, index) => `Строка ${index + 1}`));
const childDraft = ref('');
</script>
<template>
  <div>
    <button
      v-if="preview?.expanded?.value"
      data-collection-child-open
      type="button"
      style="position: sticky; top: 0; background: white; z-index: 2"
      @click="child = true"
    >
      Дочерняя карточка
    </button>
    <div data-collection-preview>
      <div
        v-for="(_, index) in values"
        v-show="preview?.limit.value === undefined || index < preview.limit.value"
        :key="index"
        data-collection-row
        style="height: 32px"
      >
        <input
          v-model="values[index]"
          :aria-label="`Значение коллекции ${index + 1}`"
          style="height: 28px"
        />
      </div>
    </div>
  </div>
  <RecordCardDialog
    v-if="child"
    object-key="ServiceItem"
    :modal="false"
    :prevent-dismiss="true"
    @close="child = false"
  >
    <div data-collection-child class="bg-muted p-4">
      <input v-model="childDraft" aria-label="Черновик дочерней карточки" />
      <button type="button" data-collection-child-close @click="child = false">
        Закрыть дочернюю карточку
      </button>
    </div>
  </RecordCardDialog>
</template>
