<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { sectionHasTitle } from '@core/layouts/widget-layout';
import { computed } from 'vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import { useLabels } from '@core/i18n/use-labels';
import { taskObjectKey } from '@core/routing/routes';
import RecordCard from './RecordCard.vue';
const uiText = useUiText();
const props = defineProps<{
  objectKey: string;
  metadata?: ObjectDescriptor;
  layout?: LayoutDocument;
  presentation: 'full' | 'compact' | 'mobile';
  back?: boolean;
}>();
const emit = defineEmits<{ mode: [full: boolean]; back: []; close: [] }>();
const labels = useLabels();
const image = computed(() =>
  props.metadata?.fields.find((field) => field.type === 'image' && field.api.read),
);
const sectionTitle = computed(() =>
  sectionHasTitle(
    props.layout,
    props.metadata?.titleField,
    props.presentation === 'full' ? 'full' : 'standard',
  ),
);
const fields = computed(() =>
  (props.metadata?.fields ?? []).filter(
    (field) =>
      field.api.read &&
      (sectionTitle.value || field.key !== props.metadata?.titleField) &&
      field.type !== 'image',
  ),
);
</script>

<template>
  <RecordCard
    class="record-workspace-skeleton"
    :presentation="presentation"
    aria-busy="true"
    :aria-label="uiText('recordsLoadingRecordCard')"
    :expanded="presentation === 'full'"
    :show-mode="presentation !== 'mobile' && objectKey !== taskObjectKey"
    :closable="presentation !== 'mobile'"
    :back="back"
    @mode="emit('mode', $event)"
    @back="emit('back')"
    @close="emit('close')"
  >
    <LayoutRenderer
      v-if="metadata && layout"
      :layout="layout"
      :fields="fields"
      :object-key="objectKey"
      :presentation="presentation"
    >
      <template #image>
        <RecordFieldShell v-if="image" class="record-image-field" aria-hidden="true">
          <div class="record-control">
            <div
              class="record-image record-image--large record-skeleton-image record-skeleton-shape"
              :class="{ 'record-image--cover': image.config['mode'] === 'cover' }"
            />
          </div>
        </RecordFieldShell>
      </template>
      <template #title>
        <div class="record-workspace-heading" aria-hidden="true">
          <RecordFieldShell class="record-title-field">
            <div class="record-skeleton-title record-skeleton-shape" />
          </RecordFieldShell>
        </div>
      </template>
      <template #default="{ field }">
        <RecordFieldShell class="record-skeleton-field" :data-skeleton-field="field.key">
          <div class="record-field-heading text-sm font-medium">
            {{ labels.field(objectKey, field.key) }}
          </div>
          <div class="record-control" aria-hidden="true">
            <div class="record-skeleton-value record-skeleton-shape" />
          </div>
        </RecordFieldShell>
      </template>
      <template #relation>
        <div class="record-skeleton-relation record-skeleton-shape" aria-hidden="true" />
      </template>
    </LayoutRenderer>
    <div v-else class="record-skeleton-main">
      <RecordFieldShell v-if="image" class="record-image-field" aria-hidden="true">
        <div class="record-control">
          <div
            class="record-image record-image--large record-skeleton-image record-skeleton-shape"
            :class="{ 'record-image--cover': image.config['mode'] === 'cover' }"
          />
        </div>
      </RecordFieldShell>
      <div class="record-skeleton-title record-skeleton-shape" aria-hidden="true" />
      <LoadingState />
    </div>
  </RecordCard>
</template>

<style scoped>
.record-skeleton-shape {
  background: var(--ui-bg-accented);
  border-radius: 6px;
  animation: record-skeleton-pulse 1.5s ease-in-out infinite;
}
.record-skeleton-main {
  display: grid;
  align-content: start;
  gap: 20px;
  padding: 24px;
}
.record-skeleton-title {
  width: min(75%, 280px);
  height: var(--summary-title-height, 40px);
}
.record-skeleton-image {
  display: inline-flex;
  flex-shrink: 0;
  width: 96px;
  height: 96px;
  border-radius: 50%;
}
.record-skeleton-image.record-image--cover {
  width: 100%;
  height: auto;
  aspect-ratio: 1;
  border-radius: 6px;
}
.record-skeleton-value {
  height: 16px;
  width: 68%;
  margin: 8px 10px;
}
.record-skeleton-relation {
  height: 180px;
}
@keyframes record-skeleton-pulse {
  50% {
    opacity: 0.45;
  }
}
@media (prefers-reduced-motion: reduce) {
  .record-skeleton-shape {
    animation: none;
  }
}
</style>
