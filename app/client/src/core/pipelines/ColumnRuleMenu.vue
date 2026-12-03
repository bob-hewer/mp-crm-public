<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';

import { computed, inject, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu, { type DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import { columnRules, type ColumnRule, type ColumnRuleSource } from './column-rules';
import { pipelinesPort } from './pipelines-api';
import { sessionPort } from '@core/runtime/ports';
import { useSession } from '@core/auth/use-session';
import ColumnRuleDialog from './ColumnRuleDialog.vue';
const uiText = useUiText();

const props = withDefaults(
  defineProps<{
    objectKey: string;
    optionKey: string;
    label: string;
    statusField: string;
    configure?: () => void;
    insertColumn?: (side: 'left' | 'right') => void;
    rulesEnabled?: boolean;
    prepare?: () => Promise<boolean>;
    loadRules?: () => Promise<ColumnRuleSource>;
  }>(),
  { rulesEnabled: true },
);
const emit = defineEmits<{ saved: [] }>();
const session = inject(sessionPort, undefined) ? useSession() : undefined;
const api = inject(pipelinesPort, undefined);
const rule = ref<ColumnRule | 'properties' | 'wip'>();
const showRules = computed(
  () =>
    props.rulesEnabled !== false &&
    !!(props.loadRules || (api && session?.administrativeAccess('settings', 'update'))),
);
const ruleIcons: Record<ColumnRule, string> = {
  transitions: 'i-tabler-route',
  requiredFields: 'i-tabler-list-check',
  exitRequiredFields: 'i-tabler-checklist',
  workflowIds: 'i-tabler-login',
  exitWorkflowIds: 'i-tabler-logout',
};
function ruleItem(key: ColumnRule): DropdownMenuItem {
  return {
    label: columnRules[key],
    icon: ruleIcons[key],
    onSelect: () => {
      rule.value = key;
    },
  };
}
const items = computed<DropdownMenuItem[][]>(() => {
  const groups: DropdownMenuItem[][] = [];
  const settings: DropdownMenuItem[] = [];
  if (props.configure)
    settings.push({
      label: translateUi('pipelinesColumnSettings'),
      icon: 'i-tabler-adjustments',
      onSelect: props.configure,
    });
  if (showRules.value && !props.loadRules)
    settings.push({
      label: translateUi('pipelinesStageProperties'),
      icon: 'i-tabler-tag',
      onSelect: () => {
        rule.value = 'properties';
      },
    });
  if (showRules.value)
    settings.push({
      label: translateUi('pipelinesWIPLimit'),
      icon: 'i-tabler-gauge',
      onSelect: () => {
        rule.value = 'wip';
      },
    });
  if (settings.length) groups.push(settings);
  if (showRules.value)
    groups.push(
      [ruleItem('transitions'), ruleItem('requiredFields'), ruleItem('exitRequiredFields')],
      [ruleItem('workflowIds'), ruleItem('exitWorkflowIds')],
    );
  if (props.insertColumn)
    groups.push([
      {
        label: translateUi('pipelinesAddColumnToTheLeft'),
        icon: 'i-tabler-column-insert-left',
        onSelect: () => props.insertColumn?.('left'),
      },
      {
        label: translateUi('pipelinesAddColumnToTheRight'),
        icon: 'i-tabler-column-insert-right',
        onSelect: () => props.insertColumn?.('right'),
      },
    ]);
  return groups;
});
</script>
<template>
  <UDropdownMenu v-if="items.length" :items="items">
    <UButton
      variant="ghost"
      color="neutral"
      size="xs"
      icon="i-tabler-dots-vertical"
      :aria-label="uiText('pipelinesColumnSettingsLabel') + label"
    />
  </UDropdownMenu>
  <ColumnRuleDialog
    v-if="rule"
    :object-key="objectKey"
    :option-key="optionKey"
    :status-field="statusField"
    :label="label"
    :prepare="prepare"
    :load-rules="loadRules"
    :rule="rule"
    @close="rule = undefined"
    @saved="emit('saved')"
  />
</template>
