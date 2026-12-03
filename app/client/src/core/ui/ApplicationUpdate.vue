<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { onMounted, onUnmounted, ref } from 'vue';
import { reloadForClientUpdate } from '@core/forms/use-draft-unload-guard';
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
const uiText = useUiText();
const updated = ref(false);
const initial = document.querySelector<HTMLMetaElement>('meta[name="mp-crm-revision"]')?.content;
let timer: ReturnType<typeof setInterval> | undefined;
let checking = false;
const controller = new AbortController();

async function check() {
  if (!initial || checking || updated.value || document.hidden) return;
  checking = true;
  try {
    const response = await fetch('/client-revision.json', {
      cache: 'no-store',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    });
    if (!response.ok) return;
    const stamp = await response.json();
    if (typeof stamp.revision === 'string' && stamp.revision !== initial) updated.value = true;
  } catch {
    // An offline client keeps its current view until a deployment is confirmed.
  } finally {
    checking = false;
  }
}
onMounted(() => {
  timer = setInterval(check, 15000);
  document.addEventListener('visibilitychange', check);
  window.addEventListener('online', check);
  window.addEventListener('focus', check);
  window.addEventListener('pageshow', check);
  void check();
});
onUnmounted(() => {
  controller.abort();
  clearInterval(timer);
  document.removeEventListener('visibilitychange', check);
  window.removeEventListener('online', check);
  window.removeEventListener('focus', check);
  window.removeEventListener('pageshow', check);
});
</script>
<template>
  <UModal
    :open="updated"
    :dismissible="false"
    :close="false"
    :title="uiText('uiApplicationUpdated')"
    :description="uiText('uiReloadThePageToContinueUsingThe')"
  >
    <template #footer
      ><UButton :label="uiText('reload')" @click="reloadForClientUpdate"
    /></template>
  </UModal>
</template>
