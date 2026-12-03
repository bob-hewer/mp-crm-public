<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import { ref } from 'vue';
import PanelWidthHandle from '@core/ui/PanelWidthHandle.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import AppIcon from '@core/ui/AppIcon.vue';
const uiText = useUiText();
defineProps<{ title: string; label: string; count?: number; keepMounted?: boolean }>();
const open = defineModel<boolean>('open', { default: false });
const width = ref(240);
const target = ref<HTMLElement>();
defineExpose({ bounds: () => target.value?.getBoundingClientRect() });
</script>
<template>
  <div
    ref="target"
    class="relative flex min-h-0 max-w-[45%] shrink-0"
    :style="{ width: open ? width + 'px' : '2.25rem' }"
  >
    <button
      v-if="!open"
      type="button"
      class="flex w-full flex-col items-center gap-2 rounded-md border border-border bg-muted/30 py-2 text-sm"
      :aria-expanded="false"
      :aria-label="uiText('presentationExpand') + label"
      @click="open = true"
    >
      <AppIcon name="layout-sidebar-right-expand" class="size-4" />
      <span class="[writing-mode:vertical-rl]">{{ title }}</span>
      <span class="text-xs text-muted">{{ count }}</span>
    </button>
    <aside
      v-if="open || keepMounted"
      v-show="open"
      class="flex min-h-0 w-full flex-col rounded-md border border-border bg-muted/30"
    >
      <div class="flex items-center justify-between p-2">
        <strong class="text-sm">{{ title }}</strong>
        <UButton
          icon="i-tabler-layout-sidebar-left-collapse"
          :aria-label="uiText('presentationCollapse') + label"
          variant="ghost"
          color="neutral"
          size="xs"
          @click="open = false"
        />
      </div>
      <slot />
      <PanelWidthHandle
        v-model="width"
        :min="144"
        :max="640"
        :label="uiText('presentationPanelWidth') + label"
      />
    </aside>
  </div>
</template>
