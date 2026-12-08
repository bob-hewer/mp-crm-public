<script setup lang="ts">
import { computed, inject } from 'vue';
import { createReusableTemplate } from '@vueuse/core';
import UAvatar from '@nuxt/ui/components/Avatar.vue';
import UChatAttachment from '@nuxt/ui/components/ChatAttachment.vue';
import ImageContent from './ImageContent.vue';
import type { FieldSize } from '../field-theme';
import { imageColor, imageSchema, imageTitle, initials } from '../image';
const props = withDefaults(
  defineProps<{
    value: unknown;
    objectKey?: string;
    title?: string;
    size?: 64 | 128 | 256 | 1024;
    cover?: boolean;
    referenceSize?: FieldSize;
    large?: boolean;
  }>(),
  { size: 64 },
);
defineOptions({ inheritAttrs: false });
const contextualTitle = inject(imageTitle, undefined);
const title = computed(() => props.title ?? contextualTitle?.value ?? '?');
const parsed = computed(() => imageSchema.safeParse(props.value));
const id = computed(() =>
  parsed.value.success
    ? parsed.value.data.variants[String(props.size) as '64' | '128' | '256' | '1024']
    : undefined,
);
const [DefineImage, RenderImage] = createReusableTemplate<{ source?: string }>({
  inheritAttrs: false,
});
</script>
<template>
  <DefineImage v-slot="{ source }">
    <UChatAttachment
      v-if="cover && source"
      v-bind="$attrs"
      class="record-image record-image--cover"
      :variant="large ? 'card' : 'thumbnail'"
      :orientation="large ? 'vertical' : 'horizontal'"
      :size="large ? 'sm' : 'xs'"
      :name="title"
      type="image/png"
      :url="source"
      :ui="large ? { root: 'data-[orientation=vertical]:w-full', wrapper: 'sr-only' } : undefined"
    />
    <UAvatar
      v-else
      v-bind="$attrs"
      class="record-image"
      :class="{ 'record-image--large': large }"
      :as="{ img: 'img' }"
      :size="referenceSize ? (referenceSize === 'sm' ? '3xs' : '2xs') : large ? '3xl' : 'sm'"
      :style="{ '--image-color': imageColor(title) }"
      :ui="{
        root: 'bg-[color-mix(in_srgb,var(--image-color)_18%,var(--ui-bg))]',
        fallback: 'text-[color:color-mix(in_srgb,var(--image-color)_66%,var(--ui-text))]',
      }"
      :src="source"
      :alt="title"
      :role="source ? undefined : 'img'"
      :aria-label="source ? undefined : title"
      :text="initials(title)"
    />
  </DefineImage>
  <ImageContent v-if="objectKey && id" :object-key="objectKey" :file-id="id">
    <template #presentation="{ source }"><RenderImage :source="source" /></template>
  </ImageContent>
  <RenderImage v-else />
</template>
