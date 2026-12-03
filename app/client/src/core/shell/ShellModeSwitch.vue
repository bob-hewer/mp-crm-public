<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink, type RouteLocationRaw } from 'vue-router';
import { useLabels } from '@core/i18n/use-labels';
import AppIcon from '@core/ui/AppIcon.vue';

const props = defineProps<{
  active: 'crm' | 'tasks' | 'trash' | 'settings';
  crm?: RouteLocationRaw;
  tasks?: RouteLocationRaw;
  trash?: RouteLocationRaw;
  settings: RouteLocationRaw;
  mobile?: boolean;
}>();
const emit = defineEmits<{ navigate: [] }>();
const labels = useLabels();
const columns = computed(
  () => Number(Boolean(props.crm)) + Number(Boolean(props.tasks)) + Number(Boolean(props.trash)),
);
</script>

<template>
  <nav
    class="shell-mode-switch"
    :class="{ 'shell-mode-switch--mobile': mobile }"
    :style="{ '--mode-columns': Math.max(1, columns) }"
    :aria-label="labels.t('workspaceModes')"
  >
    <RouterLink
      v-if="crm"
      :to="crm"
      class="shell-mode-switch__button shell-mode-switch__button--crm"
      :aria-label="labels.t('crmWorkspace')"
      :title="labels.t('crmWorkspace')"
      :aria-current="active === 'crm' ? 'page' : undefined"
      @click="emit('navigate')"
      ><AppIcon name="building" :size="18"
    /></RouterLink>
    <RouterLink
      v-if="tasks"
      :to="tasks"
      class="shell-mode-switch__button shell-mode-switch__button--tasks"
      :aria-label="labels.t('tasksWorkspace')"
      :title="labels.t('tasksWorkspace')"
      :aria-current="active === 'tasks' ? 'page' : undefined"
      @click="emit('navigate')"
      ><AppIcon name="list-check" :size="18"
    /></RouterLink>
    <RouterLink
      v-if="trash"
      :to="trash"
      class="shell-mode-switch__button shell-mode-switch__button--trash"
      :aria-label="labels.t('trash')"
      :title="labels.t('trash')"
      :aria-current="active === 'trash' ? 'page' : undefined"
      @click="emit('navigate')"
      ><AppIcon name="trash" :size="18"
    /></RouterLink>
    <RouterLink
      :to="settings"
      class="shell-mode-switch__button shell-mode-switch__button--settings"
      :aria-label="labels.t('settings')"
      :title="labels.t('settings')"
      :class="{ 'shell-mode-switch__button--second-row': columns > 0 }"
      :aria-current="active === 'settings' ? 'page' : undefined"
      @click="emit('navigate')"
      ><AppIcon name="settings" :size="18" /><span>{{ labels.t('settings') }}</span></RouterLink
    >
  </nav>
</template>

<style scoped>
.shell-mode-switch {
  display: grid;
  grid-template-columns: repeat(var(--mode-columns), minmax(0, 1fr));
  gap: 0;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface);
}
.shell-mode-switch__button {
  display: flex;
  min-width: 0;
  min-height: 36px;
  align-items: center;
  justify-content: center;
  gap: 7px;
  padding: 7px;
  border-radius: 0;
  color: var(--muted-strong);
  font-size: 13px;
  transition:
    background-color 120ms ease,
    color 120ms ease;
}
.shell-mode-switch__button--crm {
  --mode-color: #3b82f6;
}
.shell-mode-switch__button--tasks {
  --mode-color: #f59e0b;
}
.shell-mode-switch__button--trash {
  --mode-color: #ef4444;
}
.shell-mode-switch__button--settings {
  --mode-color: #71717a;
  grid-column: 1 / -1;
}
.shell-mode-switch__button--second-row {
  border-block-start: 1px solid var(--line);
}
.shell-mode-switch__button + .shell-mode-switch__button:not(.shell-mode-switch__button--settings) {
  border-inline-start: 1px solid var(--line);
}
.shell-mode-switch__button:hover,
.shell-mode-switch__button:focus-visible {
  background: color-mix(in srgb, var(--mode-color) 11%, transparent);
  color: var(--foreground);
}
.shell-mode-switch--mobile {
  grid-template-columns: repeat(calc(var(--mode-columns) + 1), minmax(0, 1fr));
  border-radius: 0;
}
.shell-mode-switch--mobile .shell-mode-switch__button {
  min-height: 40px;
  padding: 4px 12px;
  border-block-start: 0;
}
.shell-mode-switch--mobile .shell-mode-switch__button--settings {
  grid-column: auto;
  border-inline-start: 1px solid var(--line);
}
.shell-mode-switch--mobile .shell-mode-switch__button--settings span {
  display: none;
}
.shell-mode-switch__button[aria-current='page'] {
  background: color-mix(in srgb, var(--mode-color) 24%, transparent);
  color: var(--foreground);
}
.shell-mode-switch__button:focus-visible {
  outline: 2px solid var(--mode-color);
  outline-offset: -3px;
}
</style>
