<script setup lang="ts">
import { provide } from 'vue';
import { useViewActivity, viewActivity } from './view-activity';
const props = defineProps<{ active: boolean }>();
const parent = useViewActivity();
provide(viewActivity, () => parent() && props.active);
</script>
<template><slot /></template>
