<script setup lang="ts">
import OptionPill from '@core/ui/OptionPill.vue';
import { tagColor, tagObjectKey } from '@core/records/tags';
import { RouterLink } from 'vue-router';
import { inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import UInput from '@nuxt/ui/components/Input.vue';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
const preview = inject(collectionPreviewContext, undefined);
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import ImageValue from '@core/fields/views/ImageValue.vue';
import { recordTitle } from '@core/records/record-title';
import { recordOpenRoute } from '@core/routing/routes';
import { publishedReferenceRoute } from '../relation-values';
function referenceRoute(item: RecordEnvelope) {
  if (item.referencePresentation) return publishedReferenceRoute(item);
  return item.referenceReadable !== false &&
    (props.metadata[item.objectKey]?.persistence === 'physical' || item.objectKey === 'User')
    ? item.objectKey === 'User'
      ? { name: 'user-detail', params: { userId: item.id } }
      : recordOpenRoute(item.objectKey, item.id)
    : undefined;
}
const props = defineProps<{
  items: readonly RecordEnvelope[];
  metadata: Record<string, ObjectDescriptor | undefined>;
  inline?: boolean;
  lines?: number;
  control?: boolean;
  chips?: boolean;
  total?: number;
}>();
const container = ref<HTMLElement>();
const visibleCount = ref(Infinity);
let observer: ResizeObserver | undefined;
function measure() {
  const element = container.value;
  if (!element || !props.inline) {
    visibleCount.value = Infinity;
    return;
  }
  const bounds = element.getBoundingClientRect();
  visibleCount.value = Array.from(element.querySelectorAll('[data-relation-link]')).filter(
    (child) => {
      const rect = child.getBoundingClientRect();
      return rect.right <= bounds.right + 1 && rect.bottom <= bounds.bottom + 1;
    },
  ).length;
}
onMounted(() => {
  observer = new ResizeObserver(measure);
  if (container.value) observer.observe(container.value);
  measure();
});
watch(
  () => [props.items, props.metadata, props.inline, props.lines],
  async () => {
    await nextTick();
    measure();
  },
  { deep: true },
);
onBeforeUnmount(() => observer?.disconnect());
</script>
<template>
  <div
    ref="container"
    :style="
      inline && lines
        ? { maxHeight: `${lines * 24}px`, flexWrap: 'wrap', rowGap: '0px' }
        : undefined
    "
    :class="
      control
        ? 'collection-editor'
        : inline
          ? 'flex items-center gap-3 overflow-hidden whitespace-nowrap min-w-0'
          : 'grid gap-2'
    "
    :data-collection-preview="control || chips ? '' : undefined"
    :data-collection-total="total"
    :data-collection-wrap="chips ? '' : undefined"
    :data-quiet="control ? 'true' : undefined"
  >
    <div
      v-for="(item, index) in items"
      :key="`${item.objectKey}:${item.id}`"
      :class="
        control
          ? 'w-full'
          : chips
            ? 'relation-chip-row inline-flex max-w-full shrink-0'
            : 'contents'
      "
      :data-collection-row="control || chips ? '' : undefined"
      v-show="
        (!control && !chips) || preview?.limit.value === undefined || index < preview.limit.value
      "
    >
      <component
        :is="control ? UInput : 'div'"
        :class="control ? 'field-input-control' : 'contents'"
        :data-quiet="control ? 'true' : undefined"
        :model-value="control ? recordTitle(item, metadata[item.objectKey]?.titleField) : undefined"
        :size="control ? 'md' : undefined"
        :variant="control ? 'none' : undefined"
        :readonly="control || undefined"
        :ui="control ? { base: 'text-transparent' } : undefined"
      >
        <span :class="control ? 'relation-reference-label' : 'contents'">
          <span
            v-if="item.objectKey === tagObjectKey"
            data-relation-link
            class="inline-flex min-w-0 shrink-0"
            :style="{
              visibility: index >= visibleCount ? 'hidden' : undefined,
              '--relation-color': metadata[item.objectKey]?.ui.color,
            }"
            :aria-hidden="index >= visibleCount || undefined"
          >
            <OptionPill
              :label="recordTitle(item, metadata[item.objectKey]?.titleField)"
              :color="tagColor(item)"
            />
          </span>
          <RouterLink
            custom
            v-slot="{ href, navigate }"
            v-else-if="referenceRoute(item)"
            :to="referenceRoute(item)!"
          >
            <span
              data-relation-link
              class="inline-flex w-fit max-w-full shrink-0 items-center gap-2 overflow-hidden"
              :style="{
                visibility: index >= visibleCount ? 'hidden' : undefined,
                '--relation-color': metadata[item.objectKey]?.ui.color,
              }"
              :aria-hidden="index >= visibleCount || undefined"
            >
              <ImageValue
                v-if="
                  !chips &&
                  (item.objectKey === 'User' ||
                    (item.referencePresentation
                      ? item.referencePresentation.hasImage
                      : metadata[item.objectKey]?.fields.some((field) => field.type === 'image')))
                "
                :value="item.values['recordImage']"
                :object-key="item.objectKey"
                :title="recordTitle(item, metadata[item.objectKey]?.titleField)"
              />
              <a
                :href="href"
                @click="navigate"
                :tabindex="index >= visibleCount ? -1 : undefined"
                class="record-table-link field-link min-w-0 truncate font-semibold text-primary"
                >{{ recordTitle(item, metadata[item.objectKey]?.titleField) }}</a
              >
            </span>
          </RouterLink>
          <span
            v-else
            data-relation-link
            class="truncate font-semibold text-foreground"
            :class="inline ? 'shrink-0 max-w-full' : ''"
            :style="{
              visibility: index >= visibleCount ? 'hidden' : undefined,
              '--relation-color': metadata[item.objectKey]?.ui.color,
            }"
            :aria-hidden="index >= visibleCount || undefined"
            ><span
              v-if="!chips && item.objectKey === 'User'"
              class="user-reference-avatar"
              aria-hidden="true"
              >{{
                recordTitle(item, metadata[item.objectKey]?.titleField)
                  .split(/\s+/)
                  .slice(0, 2)
                  .map((part) => part[0])
                  .join('')
                  .toUpperCase()
              }}</span
            >{{ recordTitle(item, metadata[item.objectKey]?.titleField) }}</span
          >
        </span>
      </component>
    </div>
    <UInput
      v-if="control && !items.length"
      model-value=""
      size="md"
      variant="none"
      readonly
      class="field-input-control"
      data-quiet="true"
    />
  </div>
</template>
