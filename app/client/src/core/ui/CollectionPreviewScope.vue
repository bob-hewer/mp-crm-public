<script setup lang="ts">
import { inject, onBeforeUnmount, provide, ref, watch } from 'vue';
import { provideOverlayScope } from './overlay-scope';
import { collectionPreviewContext, collectionPreviews } from './collection-preview-context';
const props = defineProps<{ widgetId: string }>();
const previews = inject(collectionPreviews, undefined);
if (previews) {
  const preview = previews(props.widgetId);
  provide(collectionPreviewContext, preview);
  const { suspended } = provideOverlayScope(() => preview.expanded?.value === true);
  const shared = (preview.overlaySuspended ??= ref(false));
  watch(
    suspended,
    (value) => {
      shared.value = value;
    },
    { immediate: true, flush: 'sync' },
  );
  onBeforeUnmount(() => {
    shared.value = false;
  });
}
</script>
<template><slot /></template>
