<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, onMounted, ref, watch } from 'vue';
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
const query = ref('');
const visibleLimit = ref(196);
const entries = ref<readonly IconEntry[]>([]);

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

watch(query, () => {
  visibleLimit.value = 196;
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
    <div class="grid max-h-72 grid-cols-7 gap-1 overflow-y-auto pr-1">
      <UButton
        v-for="entry in visible"
        :key="entry.id"
        type="button"
        color="neutral"
        :variant="entry.id === current ? 'soft' : 'ghost'"
        class="size-10 p-0"
        :aria-label="entry.label"
        :title="entry.id"
        @click="emit('update:modelValue', entry.id)"
      >
        <AppIcon :name="entry.id" :size="19" />
      </UButton>
    </div>
    <div v-if="visible.length < filtered.length" class="mt-2 flex justify-center">
      <UButton color="neutral" variant="ghost" size="sm" @click="visibleLimit += 196">{{
        uiText('loadMore')
      }}</UButton>
    </div>
  </div>
</template>
