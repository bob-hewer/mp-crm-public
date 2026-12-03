<script setup lang="ts">
import { computed } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { useLabels } from '@core/i18n/use-labels';
const props = defineProps<{
  offset: number;
  limit: number;
  total?: number;
  hasMore?: boolean;
  busy?: boolean;
  pageSizes?: readonly number[];
}>();
const emit = defineEmits<{
  change: [offset: number];
  'update:limit': [limit: number];
}>();
const { t } = useLabels();
const currentPage = computed(() => Math.floor(props.offset / props.limit) + 1);
const pageCount = computed(() =>
  props.total === undefined
    ? currentPage.value + (props.hasMore ? 1 : 0)
    : Math.max(1, Math.ceil(props.total / props.limit)),
);
const pages = computed(() => {
  const count = pageCount.value;
  const current = currentPage.value;
  const visible = new Set([1, count]);
  for (let page = Math.max(1, current - 1); page <= Math.min(count, current + 1); page++)
    visible.add(page);
  if (current <= 3) for (let page = 1; page <= Math.min(count, 4); page++) visible.add(page);
  if (current >= count - 2)
    for (let page = Math.max(1, count - 3); page <= count; page++) visible.add(page);
  const result: (number | string)[] = [];
  for (const page of [...visible].sort((left, right) => left - right)) {
    const previous = result.at(-1);
    if (typeof previous === 'number' && page - previous > 1) result.push(`gap-${page}`);
    result.push(page);
  }
  return result;
});
function changeLimit(value: unknown) {
  const size = Number(value);
  if (props.pageSizes?.includes(size) && size !== props.limit) emit('update:limit', size);
}
</script>
<template>
  <footer class="pagination-bar">
    <div class="pagination-bar__summary">
      <span v-if="pageSizes?.length">{{ t('showPerPage') }}</span>
      <USelect
        v-if="pageSizes?.length"
        :model-value="limit"
        :items="[...pageSizes]"
        :aria-label="t('showPerPage')"
        :disabled="busy"
        size="sm"
        class="pagination-bar__size"
        @update:model-value="changeLimit"
      />
      <span class="pagination-bar__total">{{
        total === undefined ? `${offset + 1}…` : `${t('total')}: ${total}`
      }}</span>
    </div>
    <nav class="pagination-bar__pages" :aria-label="t('pagination')">
      <UButton
        color="neutral"
        variant="ghost"
        size="sm"
        icon="i-tabler-chevron-left"
        :aria-label="t('previous')"
        :disabled="offset === 0 || busy"
        @click="emit('change', Math.max(0, offset - limit))"
      />
      <template v-for="page in pages" :key="page">
        <UButton
          v-if="typeof page === 'number'"
          color="neutral"
          :variant="page === currentPage ? 'soft' : 'ghost'"
          size="sm"
          :aria-label="`${t('page')} ${page}`"
          :aria-current="page === currentPage ? 'page' : undefined"
          :disabled="busy"
          @click="page !== currentPage && emit('change', (page - 1) * limit)"
          >{{ page }}</UButton
        >
        <span v-else class="pagination-bar__ellipsis" aria-hidden="true">…</span>
      </template>
      <UButton
        color="neutral"
        variant="ghost"
        size="sm"
        icon="i-tabler-chevron-right"
        :aria-label="t('next')"
        :disabled="busy || (total === undefined ? !hasMore : offset + limit >= total)"
        @click="emit('change', offset + limit)"
      />
    </nav>
  </footer>
</template>
<style scoped>
.pagination-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding-block: 10px;
  color: var(--muted);
  font-size: 13px;
}
.pagination-bar__summary,
.pagination-bar__pages {
  display: flex;
  align-items: center;
  gap: 4px;
}
.pagination-bar__summary {
  gap: 8px;
}
.pagination-bar__size {
  min-width: 72px;
}
.pagination-bar__total {
  margin-left: 4px;
}
.pagination-bar__pages :deep(button),
.pagination-bar__ellipsis {
  min-width: 28px;
  justify-content: center;
  text-align: center;
}
</style>
