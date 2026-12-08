<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, onMounted, ref, useTemplateRef, watch } from 'vue';
import { ScrollAreaRoot, ScrollAreaScrollbar, ScrollAreaThumb, ScrollAreaViewport } from 'reka-ui';
import UButton from '@nuxt/ui/components/Button.vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import AppIcon from './AppIcon.vue';
import { loadIconCatalogue, normalizeIconId, type IconEntry } from './icon-catalogue';
const uiText = useUiText();
const props = withDefaults(defineProps<{ modelValue?: string; autofocus?: boolean }>(), {
  modelValue: 'object',
  autofocus: false,
});
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const pageSize = 196;
const prefetchDistance = 88;
const query = ref('');
const visibleLimit = ref(pageSize);
const entries = ref<readonly IconEntry[]>([]);
const viewport = useTemplateRef<InstanceType<typeof ScrollAreaViewport>>('viewport');

const current = computed(() => normalizeIconId(props.modelValue));
const normalizedQuery = computed(() => query.value.trim().toLocaleLowerCase('ru'));
const filtered = computed(() => {
  const value = normalizedQuery.value;
  if (!value) return entries.value;
  return entries.value.filter((entry) =>
    `${entry.id} ${entry.label} ${entry.aliases}`.toLocaleLowerCase('ru').includes(value),
  );
});
const visible = computed(() => filtered.value.slice(0, visibleLimit.value));

function showNextPage() {
  const scroll = viewport.value?.viewportElement;
  if (!scroll || scroll.scrollTop <= 0 || visible.value.length === filtered.value.length) return;
  if (scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= prefetchDistance)
    visibleLimit.value += pageSize;
}

watch(normalizedQuery, () => {
  visibleLimit.value = pageSize;
  const scroll = viewport.value?.viewportElement;
  if (scroll) scroll.scrollTop = 0;
});
onMounted(async () => {
  entries.value = await loadIconCatalogue();
});
</script>

<template>
  <div>
    <LocalSearch
      :autofocus="autofocus"
      v-model="query"
      :placeholder="uiText('uiSearchIcons')"
      class="mb-3"
    />
    <ScrollAreaRoot type="scroll">
      <ScrollAreaViewport
        ref="viewport"
        class="max-h-72"
        role="region"
        :aria-label="uiText('uiIcon')"
        @scroll.passive="showNextPage"
      >
        <div class="grid grid-cols-7 justify-items-center gap-1 pr-2">
          <UButton
            v-for="entry in visible"
            :key="entry.id"
            type="button"
            color="neutral"
            :variant="entry.id === current ? 'soft' : 'ghost'"
            class="size-10 items-center justify-center p-0"
            :aria-label="entry.label"
            :title="entry.id"
            @click="emit('update:modelValue', entry.id)"
          >
            <AppIcon :name="entry.id" :size="19" />
          </UButton>
        </div>
      </ScrollAreaViewport>
      <ScrollAreaScrollbar orientation="vertical" class="w-2 touch-none">
        <ScrollAreaThumb class="w-full rounded-full bg-neutral-400" />
      </ScrollAreaScrollbar>
    </ScrollAreaRoot>
  </div>
</template>
