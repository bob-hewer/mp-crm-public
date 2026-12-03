<script setup lang="ts">
import { focusFieldControl } from './focus-field-control';
</script>
<template>
  <div class="field-segments" role="group" @click="focusFieldControl">
    <div class="field-segments__value"><slot /></div>
    <slot name="actions-start" />
  </div>
</template>
