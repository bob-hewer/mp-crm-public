<script setup lang="ts">
import { useRoute } from 'vue-router';
import { routeNames } from '@core/routing/routes';
import FieldTheme from '@core/fields/FieldTheme.vue';

const route = useRoute();
const compactPages = new Set<string>([
  routeNames.generalSettings,
  routeNames.profile,
  routeNames.preferences,
  routeNames.backup,
  routeNames.catalogs,
  routeNames.metadataSettings,
  routeNames.storage,
  routeNames.localization,
]);
</script>

<template>
  <div
    class="settings-shell"
    :class="{ 'settings-shell--compact': compactPages.has(String(route.name ?? '')) }"
  >
    <div id="settings-content" class="min-w-0">
      <FieldTheme size="md" settings><slot /></FieldTheme>
    </div>
  </div>
</template>

<style scoped>
.settings-shell {
  min-width: 0;
}
#settings-content {
  max-width: 1280px;
}
.settings-shell--compact #settings-content {
  max-width: calc(640px + 2 * var(--app-page-gutter, 0px));
}
#settings-content:has(> .workflow-page) {
  max-width: none;
}
.settings-shell:has(#settings-content > :is(.object-list-page, .workflow-page)),
#settings-content:has(> :is(.object-list-page, .workflow-page)) {
  height: 100%;
  min-height: 0;
}
</style>
