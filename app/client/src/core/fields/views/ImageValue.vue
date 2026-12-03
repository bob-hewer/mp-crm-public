<script setup lang="ts">
import { computed, inject } from 'vue';
import ImageContent from './ImageContent.vue';
import { imageSchema, imageTitle, initials, imageColor } from '../image';
const props = withDefaults(
  defineProps<{
    value: unknown;
    objectKey?: string;
    title?: string;
    size?: 64 | 128 | 256 | 1024;
    cover?: boolean;
    large?: boolean;
  }>(),
  { size: 64 },
);
const contextualTitle = inject(imageTitle, undefined);
const title = computed(() => props.title ?? contextualTitle?.value ?? '?');
const parsed = computed(() => imageSchema.safeParse(props.value));
const id = computed(() =>
  parsed.value.success
    ? parsed.value.data.variants[String(props.size) as '64' | '128' | '256' | '1024']
    : undefined,
);
</script>
<template>
  <span
    class="record-image"
    :class="{ 'record-image--cover': cover, 'record-image--large': large }"
    :style="{ '--image-color': imageColor(title) }"
    role="img"
    :aria-label="title"
  >
    <ImageContent v-if="objectKey && id" :object-key="objectKey" :file-id="id">
      <span>{{ initials(title) }}</span>
    </ImageContent>
    <span v-else>{{ initials(title) }}</span>
  </span>
</template>
<style scoped>
.record-image {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  color: var(--image-color);
  background: color-mix(in srgb, var(--image-color) 13%, var(--background));
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 600;
}
:global([data-theme='dark']) .record-image {
  color: color-mix(in srgb, var(--image-color) 65%, white);
  background: color-mix(in srgb, var(--image-color) 22%, var(--background));
}
.record-image img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.record-image--large {
  width: 96px;
  height: 96px;
  font-size: 30px;
}
.record-image--cover {
  width: 100%;
  height: auto;
  aspect-ratio: 1;
  border-radius: 6px;
  font-size: clamp(30px, 6vw, 72px);
}
</style>
