<script setup lang="ts">
import type { ControlProps } from './control-props';
import { useLabels } from '@core/i18n/use-labels';
defineProps<ControlProps>();
const { t } = useLabels();
</script>
<template>
  <span class="text-sm text-warning">{{ t('unsupportedType') }}: {{ field.type }}</span>
</template>
