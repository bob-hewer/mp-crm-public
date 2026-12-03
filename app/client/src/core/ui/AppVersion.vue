<script setup lang="ts">
import { appVersion } from '@core/runtime/app-version';
</script>

<template>
  <span class="block text-[10px] font-normal tracking-wide text-muted-foreground">{{
    appVersion
  }}</span>
</template>
