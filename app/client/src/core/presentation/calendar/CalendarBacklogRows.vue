<script lang="ts">
export type CalendarBacklogRow = {
  id: string;
  title: string;
  parent?: string;
  color?: string;
  minutes?: number;
  disabled?: boolean;
};
export type CalendarBacklogGroup = {
  key: string;
  label: string;
  color?: string;
  rows: CalendarBacklogRow[];
};
</script>
<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import { computed, ref } from 'vue';
import AppIcon from '@core/ui/AppIcon.vue';
const uiText = useUiText();
const props = defineProps<{ groups: CalendarBacklogGroup[]; draggable: boolean }>();
const emit = defineEmits<{ open: [id: string] }>();
const collapsed = ref(new Set<string>()),
  collapsedTasks = ref(new Set<string>());
const visibleGroups = computed(() => {
  return [...props.groups]
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((group) => {
      const ids = new Set(group.rows.map((r) => r.id));
      const children = new Map<string | undefined, CalendarBacklogRow[]>();
      for (const row of group.rows) {
        const parent = row.parent && ids.has(row.parent) ? row.parent : undefined;
        children.set(parent, [...(children.get(parent) ?? []), row]);
      }
      const rows: (CalendarBacklogRow & { depth: number; hasChildren: boolean })[] = [];
      const seen = new Set<string>();
      const visit = (row: CalendarBacklogRow, depth: number, visible = true) => {
        if (seen.has(row.id)) return;
        seen.add(row.id);
        const nested = children.get(row.id) ?? [];
        if (visible) rows.push({ ...row, depth, hasChildren: nested.length > 0 });
        for (const child of nested)
          visit(child, depth + 1, visible && !collapsedTasks.value.has(row.id));
      };
      for (const row of children.get(undefined) ?? []) visit(row, 0);
      for (const row of group.rows) if (!seen.has(row.id)) visit(row, 0);
      return { ...group, rows, total: group.rows.length };
    });
});
</script>
<template>
  <section v-for="group in visibleGroups" :key="group.key" class="mb-1">
    <button
      type="button"
      class="flex w-full items-center gap-1 rounded px-1 py-1 text-left text-xs font-medium"
      :aria-expanded="!collapsed.has(group.key)"
      @click="collapsed.has(group.key) ? collapsed.delete(group.key) : collapsed.add(group.key)"
    >
      <AppIcon
        :name="collapsed.has(group.key) ? 'chevron-right' : 'chevron-down'"
        class="size-3 shrink-0"
      />
      <span class="truncate">{{ group.label }}</span
      ><span class="ml-auto text-muted">{{ group.total }}</span>
    </button>
    <template v-if="!collapsed.has(group.key)">
      <div
        v-for="row in group.rows"
        :key="row.id"
        class="calendar-backlog-row my-px flex h-6 items-center rounded"
        :style="{
          '--task-color': row.color ?? group.color ?? 'var(--brand)',
          marginInlineStart: row.depth * 14 + 'px',
        }"
      >
        <button
          v-if="row.hasChildren"
          type="button"
          class="grid h-full w-5 shrink-0 place-items-center"
          :aria-expanded="!collapsedTasks.has(row.id)"
          :aria-label="
            (collapsedTasks.has(row.id)
              ? uiText('presentationExpandLabel')
              : uiText('presentationCollapseLabel')) +
            uiText('presentationSubtasks') +
            row.title
          "
          @click="
            collapsedTasks.has(row.id) ? collapsedTasks.delete(row.id) : collapsedTasks.add(row.id)
          "
        >
          <AppIcon
            :name="collapsedTasks.has(row.id) ? 'chevron-right' : 'chevron-down'"
            class="size-3"
          />
        </button>
        <button
          type="button"
          :data-calendar-task="row.id"
          :data-minutes="row.minutes"
          :data-color="row.color ?? group.color ?? 'var(--brand)'"
          :disabled="row.disabled"
          class="h-full min-w-0 flex-1 truncate px-1.5 text-left text-sm"
          :class="{ 'cursor-grab': draggable && row.minutes }"
          @click="emit('open', row.id)"
        >
          {{ row.title }}
        </button>
      </div>
    </template>
  </section>
</template>
<style scoped>
.calendar-backlog-row {
  background: color-mix(in srgb, var(--task-color) 16%, var(--surface));
}
</style>
