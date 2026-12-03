<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { useLabels } from '@core/i18n/use-labels';
import { trashRoute, type TrashScope } from '@core/routing/routes';
import AppIcon from '@core/ui/AppIcon.vue';

const props = defineProps<{ scope: TrashScope; crm: boolean; tasks: boolean }>();
const emit = defineEmits<{ navigate: [] }>();
const labels = useLabels();
const sections = computed(() => [
  { scope: 'all' as const, label: labels.t('trashAll'), icon: 'trash' },
  ...(props.crm
    ? [{ scope: 'crm' as const, label: labels.t('crmWorkspace'), icon: 'building' }]
    : []),
  ...(props.tasks
    ? [{ scope: 'tasks' as const, label: labels.t('tasksWorkspace'), icon: 'list-check' }]
    : []),
]);
</script>

<template>
  <nav class="sidebar-navigation space-y-px" :aria-label="labels.t('trash')">
    <RouterLink
      v-for="item in sections"
      :key="item.scope"
      v-slot="{ href, navigate }"
      :to="trashRoute(item.scope)"
      custom
    >
      <a
        :href="href"
        class="sidebar-navigation__row min-h-9 gap-2 px-2 text-[13px]"
        :aria-current="scope === item.scope ? 'page' : undefined"
        @click="
          navigate($event);
          emit('navigate');
        "
        ><AppIcon :name="item.icon" :size="17" /><span>{{ item.label }}</span></a
      >
    </RouterLink>
  </nav>
</template>
