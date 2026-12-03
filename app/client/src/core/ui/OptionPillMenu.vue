<script setup lang="ts">
import { translateUi } from '@core/i18n/ui-text';

import { computed, inject, ref, useAttrs, watch } from 'vue';
import { collectionPreviewContext } from './collection-preview-context';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import type { DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import QuietButton from './QuietButton.vue';
import OptionPill from './OptionPill.vue';

defineOptions({ inheritAttrs: false });
const attrs = useAttrs();
const props = withDefaults(
  defineProps<{
    options: readonly {
      key: string;
      label: string;
      color?: string;
      icon?: string;
      description?: string;
      disabled?: boolean;
      hint?: string;
    }[];
    values: readonly string[];
    label: string;
    placeholder?: string;
    multiple?: boolean;
    required?: boolean;
    disabled?: boolean;
    deferred?: boolean;
    closeOnSelect?: boolean;
    extraItems?: DropdownMenuItem[];
  }>(),
  { placeholder: translateUi('choose'), closeOnSelect: true },
);
const open = defineModel<boolean>('open', { default: false });
const preview = inject(collectionPreviewContext, undefined);
const emit = defineEmits<{ change: [values: string[]]; activate: [] }>();
const activated = ref(false);
watch(
  open,
  (value) => {
    if (value) activated.value = true;
  },
  { immediate: true, flush: 'sync' },
);
function activate(event: Event) {
  if (props.disabled) return;
  event.preventDefault();
  activated.value = true;
  open.value = true;
  emit('activate');
}
const selected = computed(() =>
  props.values.map(
    (key) => props.options.find((option) => option.key === key) ?? { key, label: key },
  ),
);
function choose(values: string[]) {
  if (props.disabled) return;
  emit('change', values);
  if (props.closeOnSelect && !props.multiple) open.value = false;
}
const items = computed(() =>
  [
    props.options.map((option) => ({
      label: option.label,
      colorValue: option.color,
      optionIcon: option.icon,
      description: option.hint ?? option.description,
      slot: 'option' as const,
      class: props.values.includes(option.key) ? 'table-enum-selected' : undefined,
      'aria-current': props.values.includes(option.key) ? ('true' as const) : undefined,
      disabled: props.disabled || option.disabled,
      onSelect: (event: Event) => {
        event.preventDefault();
        if (option.disabled) return;
        const values = props.multiple
          ? props.values.includes(option.key)
            ? props.values.filter((key) => key !== option.key)
            : [...props.values, option.key]
          : [option.key];
        if (props.required && !values.length) return;
        choose(values);
      },
    })),
    [
      ...(!props.required && props.values.length
        ? [
            {
              label: translateUi('clear'),
              icon: 'i-tabler-x',
              disabled: props.disabled,
              onSelect: (event: Event) => {
                event.preventDefault();
                choose([]);
              },
            },
          ]
        : []),
      ...(props.extraItems ?? []),
    ],
  ].filter((group) => group.length),
);
</script>
<template>
  <QuietButton
    v-if="deferred && !activated"
    v-bind="attrs"
    color="neutral"
    variant="link"
    class="table-enum-trigger pill-menu-trigger"
    :data-collection-preview="multiple ? '' : undefined"
    :data-collection-wrap="multiple ? '' : undefined"
    :disabled="disabled"
    :aria-label="`${label}: ${selected.map((option) => option.label).join(', ') || placeholder}`"
    aria-haspopup="menu"
    aria-expanded="false"
    @pointerdown="if ($event.button === 0) activate($event);"
    @click="activate"
    @keydown.down="activate"
  >
    <OptionPill
      v-for="(option, index) in selected"
      :key="option.key"
      :data-collection-row="multiple ? '' : undefined"
      v-show="!multiple || preview?.limit.value === undefined || index < preview.limit.value"
      :label="option.label"
      :color="option.color"
      :icon="option.icon"
      :description="option.description"
    />
    <OptionPill v-if="!selected.length" :label="placeholder" />
  </QuietButton>
  <UDropdownMenu v-else v-model:open="open" :items="items" :content="{ align: 'start' }">
    <UButton
      v-bind="attrs"
      color="neutral"
      variant="link"
      class="table-enum-trigger pill-menu-trigger"
      :data-collection-preview="multiple ? '' : undefined"
      :data-collection-wrap="multiple ? '' : undefined"
      :disabled="disabled"
      :aria-label="`${label}: ${selected.map((option) => option.label).join(', ') || placeholder}`"
    >
      <OptionPill
        v-for="(option, index) in selected"
        :key="option.key"
        :data-collection-row="multiple ? '' : undefined"
        v-show="!multiple || preview?.limit.value === undefined || index < preview.limit.value"
        :label="option.label"
        :color="option.color"
        :icon="option.icon"
        :description="option.description"
      />
      <OptionPill v-if="!selected.length" :label="placeholder" />
    </UButton>
    <template #option-label="{ item }"
      ><OptionPill
        class="table-enum-option"
        :label="item.label ?? ''"
        :color="item.colorValue"
        :icon="item.optionIcon"
        :description="item.description"
    /></template>
  </UDropdownMenu>
</template>
