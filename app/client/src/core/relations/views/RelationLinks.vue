<script setup lang="ts">
import OptionPill from '@core/ui/OptionPill.vue';
import { tagColor, tagObjectKey } from '@core/records/tags';
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import RecordReferenceTags from '@core/ui/RecordReferenceTags.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import ULink from '@nuxt/ui/components/Link.vue';
import UUser from '@nuxt/ui/components/User.vue';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import { fieldFocusClasses, type FieldSize } from '@core/fields/field-theme';
import ImageValue from '@core/fields/views/ImageValue.vue';
import { recordTitle } from '@core/records/record-title';
import { recordOpenRoute } from '@core/routing/routes';
import { publishedReferenceRoute, referenceTagColor } from '../relation-values';
function referenceRoute(item: RecordEnvelope) {
  if (item.referencePresentation) return publishedReferenceRoute(item);
  return item.referenceReadable !== false &&
    (props.metadata[item.objectKey]?.persistence === 'physical' || item.objectKey === 'User')
    ? item.objectKey === 'User'
      ? { name: 'user-detail', params: { userId: item.id } }
      : recordOpenRoute(item.objectKey, item.id)
    : undefined;
}
const props = withDefaults(
  defineProps<{
    items: readonly RecordEnvelope[];
    metadata: Record<string, ObjectDescriptor | undefined>;
    inline?: boolean;
    lines?: number;
    control?: boolean;
    chips?: boolean;
    total?: number;
    size?: FieldSize;
  }>(),
  { size: 'sm' },
);
const preview = inject(collectionPreviewContext, undefined);
const rows = computed(() =>
  props.items.map((item) => {
    const metadata = props.metadata[item.objectKey];
    const title = recordTitle(item, metadata?.titleField);
    const to = referenceRoute(item);
    const user = item.objectKey === 'User';
    const imageAvailable = item.referencePresentation
      ? item.referencePresentation.hasImage
      : metadata?.fields.some((field) => field.type === 'image');
    return {
      item,
      to,
      title,
      color: metadata?.ui.color,
      hasAvatar: !props.chips && (user || Boolean(to && imageAvailable)),
    };
  }),
);
const tagOptions = computed(() =>
  rows.value.map(({ item, title, to, color }) => ({
    id: `${item.objectKey}:${item.id}`,
    label: title,
    to,
    color: referenceTagColor(item, color),
  })),
);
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
  <RecordReferenceTags
    v-if="chips"
    disabled
    variant="none"
    :size="size"
    :model-value="tagOptions"
    class="w-full min-w-0"
  >
    <template #item-text="{ item }">
      <ULink v-if="item.to" raw :to="item.to">{{ item.label }}</ULink>
      <template v-else>{{ item.label }}</template>
    </template>
  </RecordReferenceTags>
  <div
    v-else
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
    :data-collection-preview="control ? '' : undefined"
    :data-collection-total="total"
    :data-quiet="control ? 'true' : undefined"
  >
    <div
      v-for="({ item, to, title, hasAvatar, color }, index) in rows"
      :key="`${item.objectKey}:${item.id}`"
      :class="control ? 'w-full' : 'contents'"
      :data-collection-row="control ? '' : undefined"
      v-show="!control || preview?.limit.value === undefined || index < preview.limit.value"
    >
      <div
        data-relation-link
        class="min-w-0 max-w-full"
        :class="control ? 'w-full' : 'inline-flex w-fit shrink-0 items-center'"
        :style="{
          visibility: index >= visibleCount ? 'hidden' : undefined,
          '--relation-color': color,
        }"
        :aria-hidden="index >= visibleCount || undefined"
      >
        <OptionPill v-if="item.objectKey === tagObjectKey" :label="title" :color="tagColor(item)" />
        <UUser
          v-else-if="hasAvatar"
          :name="title"
          :size="size"
          :ui="{ wrapper: 'min-w-0', name: 'truncate' }"
        >
          <template #avatar>
            <ImageValue
              :reference-size="size"
              :value="to ? item.values['recordImage'] : undefined"
              :object-key="item.objectKey"
              :title="title"
              aria-hidden="true"
            />
          </template>
          <template v-if="to" #name>
            <ULink
              :to="to"
              :tabindex="index >= visibleCount ? -1 : undefined"
              class="record-table-link field-link text-primary"
              raw
              >{{ title }}</ULink
            >
          </template>
        </UUser>
        <UFieldGroup v-else-if="control" :size="size" class="w-full">
          <UInput
            :model-value="title"
            :aria-label="title"
            variant="none"
            disabled
            class="min-w-0 grow"
            :ui="{ base: fieldFocusClasses.dormant }"
          />
          <UButton
            v-if="to"
            :to="to"
            :aria-label="title"
            :tabindex="index >= visibleCount ? -1 : undefined"
            color="neutral"
            variant="link"
            icon="i-tabler-external-link"
          />
        </UFieldGroup>
        <ULink
          v-else-if="to"
          :to="to"
          :tabindex="index >= visibleCount ? -1 : undefined"
          class="record-table-link field-link min-w-0 truncate font-medium text-primary"
          raw
        >
          {{ title }}
        </ULink>
        <span v-else class="truncate font-medium">{{ title }}</span>
      </div>
    </div>
    <UInput
      v-if="control && !items.length"
      model-value=""
      :size="size"
      variant="none"
      disabled
      class="w-full"
      :ui="{ base: fieldFocusClasses.dormant }"
    />
  </div>
</template>
