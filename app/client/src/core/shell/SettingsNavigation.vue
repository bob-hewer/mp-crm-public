<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { useSession } from '@core/auth/use-session';
import { routeCapability } from '@core/auth/contracts';
import { requireInjection } from '@core/runtime/injection';
import { menuPort, type MenuContribution } from '@core/runtime/ports';
import { namedRoute, routeNames } from '@core/routing/routes';
import { useLabels } from '@core/i18n/use-labels';
import AppIcon from '@core/ui/AppIcon.vue';

const emit = defineEmits<{ navigate: [] }>();
const session = useSession();
const labels = useLabels();
const route = useRoute();
const router = useRouter();
const contributions = requireInjection(menuPort);
const personal: MenuContribution[] = [
  { to: namedRoute(routeNames.generalSettings), labelKey: 'generalSettings', icon: 'settings' },
  { to: namedRoute(routeNames.profile), labelKey: 'profile', icon: 'user' },
  { to: namedRoute(routeNames.preferences), labelKey: 'preferences', icon: 'palette' },
];
const sections = computed(() => [
  ...personal,
  ...(session.administrator.value
    ? [{ to: namedRoute(routeNames.backup), labelKey: 'backupTitle', icon: 'database' }]
    : []),
  ...contributions.filter(
    (item) =>
      item.admin &&
      session.administrativeAccess(
        routeCapability(
          typeof item.to === 'object' && 'name' in item.to ? item.to.name : undefined,
        ),
      ),
  ),
]);
function active(item: MenuContribution) {
  const path = router.resolve(item.to).path;
  return route.path === path || route.path.startsWith(`${path}/`);
}
</script>

<template>
  <nav class="sidebar-navigation space-y-px" :aria-label="labels.t('settingsSections')">
    <RouterLink
      v-for="item in sections"
      :key="item.labelKey"
      :to="item.to"
      class="sidebar-navigation__row min-h-9 gap-2 px-2 text-[13px]"
      :aria-current="active(item) ? 'page' : undefined"
      @click="emit('navigate')"
    >
      <AppIcon :name="item.icon" :size="17" />
      <span class="min-w-0 truncate">{{ labels.t(item.labelKey) }}</span>
    </RouterLink>
  </nav>
</template>
