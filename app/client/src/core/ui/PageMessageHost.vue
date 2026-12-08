<script setup lang="ts">
import UAlert from '@nuxt/ui/components/Alert.vue';
import { pageMessageDurationMs, pageMessages } from './page-messages';
</script>

<template>
  <Teleport to="body">
    <TransitionGroup
      tag="div"
      class="page-messages pointer-events-none fixed inset-x-0 z-[10001] mx-auto grid w-[calc(100%-1.5rem)] max-w-[640px] gap-2"
      enter-active-class="motion-safe:transition motion-safe:duration-200 motion-safe:ease-out"
      enter-from-class="motion-safe:-translate-y-3 motion-safe:opacity-0"
    >
      <UAlert
        v-for="[id, message] in pageMessages"
        :id="id"
        :key="`${id}-${message.sequence}`"
        class="pointer-events-auto"
        variant="subtle"
        :color="message.color"
        :role="message.color === 'error' || message.color === 'warning' ? 'alert' : 'status'"
        :title="message.title"
        :description="message.description"
        :close="pageMessageDurationMs[message.color] === null"
        @update:open="pageMessages.delete(id)"
      />
    </TransitionGroup>
  </Teleport>
</template>

<style scoped>
.page-messages {
  top: calc(var(--app-header-height, 0px) + 0.75rem);
}
</style>
