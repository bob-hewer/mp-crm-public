<script setup lang="ts">
import { inject, onMounted, onScopeDispose, ref } from 'vue';
import { useUiText } from '@core/i18n/ui-text';
import { appVersion } from '@core/runtime/app-version';
import { sessionPort } from '@core/runtime/ports';

const session = inject(sessionPort);
const t = useUiText();
const controller = new AbortController();
const update = ref<{ latest: string; behind: number }>();

onMounted(async () => {
  try {
    const notice = await session?.api.releaseNotice(controller.signal);
    if (notice?.latest && notice.behind && !controller.signal.aborted) {
      update.value = { latest: notice.latest, behind: notice.behind };
    }
  } catch {
    // Version lookup is optional and leaves the installed version visible.
  }
});
onScopeDispose(() => controller.abort());
</script>

<template>
  <div class="text-[10px] font-normal tracking-wide text-muted-foreground">
    <span class="block">{{ appVersion }}</span>
    <span v-if="update" class="block">
      {{ t('versionUpdateAvailable', update.latest, update.behind) }}
    </span>
  </div>
</template>
