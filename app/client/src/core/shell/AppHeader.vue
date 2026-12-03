<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, inject, ref, watch, nextTick, onMounted, onBeforeUnmount } from 'vue';
import UBreadcrumb from '@nuxt/ui/components/Breadcrumb.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import NotificationCenter from '@core/ui/NotificationCenter.vue';
import { useCurrentBreadcrumbs } from './breadcrumbs';
import { layoutEditorPort } from '@core/runtime/ports';
import { useShellUi } from './ui-state';
import GlobalSearch from './GlobalSearch.vue';
import UserMenu from './UserMenu.vue';
import { useRouter } from 'vue-router';
import { navigationFeedback } from '@core/routing/navigation-feedback';
const uiText = useUiText();
const emit = defineEmits<{ chat: [] }>();
defineProps<{ layoutEditorAvailable?: boolean; collapsedNavigation?: boolean }>();
const ui = useShellUi();
const editor = inject(layoutEditorPort, undefined);
const feedback = navigationFeedback(useRouter());
const search = ref(false);
const crumbs = useCurrentBreadcrumbs();
const breadcrumbSpace = ref<HTMLElement>();
const compact = ref(false);
let naturalWidth = 0;
function fitBreadcrumbs() {
  const space = breadcrumbSpace.value;
  if (!space) return;
  if (!compact.value) {
    const list = space.querySelector('ol');
    if (!list) return;
    const children = Array.from(list.children);
    naturalWidth =
      children.reduce((width, child) => {
        const label = child.querySelector('[data-slot="linkLabel"]');
        return (
          width +
          child.getBoundingClientRect().width +
          (label ? Math.max(0, label.scrollWidth - label.clientWidth) : 0)
        );
      }, 0) +
      Math.max(0, children.length - 1) * (parseFloat(getComputedStyle(list).columnGap) || 0);
  }
  compact.value = crumbs.value.length > 2 && naturalWidth > space.clientWidth + 1;
}
let breadcrumbObserver: ResizeObserver | undefined;
onMounted(() => {
  breadcrumbObserver = new ResizeObserver(fitBreadcrumbs);
  if (breadcrumbSpace.value) breadcrumbObserver.observe(breadcrumbSpace.value);
  fitBreadcrumbs();
});
onBeforeUnmount(() => breadcrumbObserver?.disconnect());
watch(
  crumbs,
  async () => {
    compact.value = false;
    await nextTick();
    fitBreadcrumbs();
  },
  { immediate: true },
);
const collapsed = computed(() =>
  crumbs.value.slice(1, -1).map(({ label, to, onClick }) => ({ label, to, onClick })),
);
const items = computed(() => {
  const all = crumbs.value;
  return compact.value && all.length > 2
    ? [all[0]!, { slot: 'collapsed' as const, label: '…', children: all.slice(1, -1) }, all.at(-1)!]
    : all;
});
</script>
<template>
  <header class="app-header">
    <UButton
      icon="i-tabler-menu-2"
      :class="{ 'lg:hidden': !collapsedNavigation }"
      color="neutral"
      variant="ghost"
      size="sm"
      :aria-label="uiText('shellOpenMenu')"
      @click="ui.mobileMenu = !ui.mobileMenu"
    />
    <div ref="breadcrumbSpace" class="min-w-0 flex-1 overflow-hidden">
      <UBreadcrumb
        :items="items"
        :aria-label="uiText('shellBreadcrumbs')"
        class="min-w-0 flex-1 overflow-hidden"
        :ui="{
          list: 'flex-nowrap min-w-0',
          item: 'min-w-0',
          link: 'min-w-0 text-sm',
          linkLabel: 'truncate',
        }"
      >
        <template #collapsed
          ><UDropdownMenu :items="collapsed"
            ><UButton
              icon="i-tabler-dots"
              :aria-label="uiText('shellShowPath')"
              size="xs"
              color="neutral"
              variant="ghost" /></UDropdownMenu
        ></template>
      </UBreadcrumb>
    </div>
    <component v-if="ui.layoutEditorMode && editor" :is="editor.actions" />
    <div id="app-header-actions" class="flex shrink-0 items-center gap-1" />
    <div class="flex shrink-0 items-center gap-1">
      <GlobalSearch v-model="search" />
      <UButton
        icon="i-tabler-message-circle"
        color="neutral"
        variant="ghost"
        size="sm"
        :aria-label="uiText('shellOpenChat')"
        @click="emit('chat')"
      />
      <NotificationCenter />
      <UserMenu :layout-editor-available="layoutEditorAvailable" />
    </div>
    <div
      v-if="feedback?.pending.value"
      class="navigation-progress"
      role="progressbar"
      :aria-label="uiText('shellSkipNavigation')"
    >
      <span />
    </div>
  </header>
</template>
<style scoped>
.navigation-progress {
  position: absolute;
  inset-inline: 0;
  bottom: 0;
  height: 2px;
  overflow: hidden;
  pointer-events: none;
}
.navigation-progress > span {
  display: block;
  width: 40%;
  height: 100%;
  background: var(--ui-primary);
  transform: translateX(-100%);
  will-change: transform;
  animation: navigation-progress 1s linear infinite;
}
@keyframes navigation-progress {
  from {
    transform: translateX(-100%);
  }
  to {
    transform: translateX(250%);
  }
}
@media (prefers-reduced-motion: reduce) {
  .navigation-progress > span {
    width: 100%;
    animation: none;
  }
}
</style>
