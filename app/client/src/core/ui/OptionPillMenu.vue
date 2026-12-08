<script setup lang="ts">
import { translateUi } from '@core/i18n/ui-text';

import { computed, ref, useAttrs, watch } from 'vue';
import OptionTagsMenu from './OptionTagsMenu.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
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
        choose([option.key]);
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
  <OptionTagsMenu
    v-if="multiple"
    v-bind="attrs"
    v-model:open="open"
    :model-value="values"
    :options="options"
    :required="required"
    :disabled="disabled"
    :aria-label="label"
    :placeholder="placeholder"
    @update:open="$event && emit('activate')"
    @update:model-value="choose"
  >
    <template v-if="!required && values.length" #content-top>
      <UButton
        type="button"
        color="neutral"
        variant="ghost"
        icon="i-tabler-x"
        :disabled="disabled"
        @click="choose([])"
        >{{ translateUi('clear') }}</UButton
      >
    </template>
  </OptionTagsMenu>
  <QuietButton
    v-else-if="deferred && !activated"
    v-bind="attrs"
    color="neutral"
    variant="link"
    class="table-enum-trigger pill-menu-trigger"
    :disabled="disabled"
    :aria-label="`${label}: ${selected.map((option) => option.label).join(', ') || placeholder}`"
    aria-haspopup="menu"
    aria-expanded="false"
    @pointerdown="if ($event.button === 0) activate($event);"
    @click="activate"
    @keydown.down="activate"
  >
    <OptionPill
      v-for="option in selected"
      :key="option.key"
      :label="option.label"
      :color="option.color"
      :icon="option.icon"
      :description="option.description"
    />
    <OptionPill v-if="!selected.length" :label="placeholder" />
  </QuietButton>
  <UDropdownMenu v-else v-model:open="open" :items="items" :content="{ align: 'start' }">
    <QuietButton
      v-bind="attrs"
      color="neutral"
      variant="link"
      class="table-enum-trigger pill-menu-trigger"
      :disabled="disabled"
      :aria-label="`${label}: ${selected.map((option) => option.label).join(', ') || placeholder}`"
    >
      <OptionPill
        v-for="option in selected"
        :key="option.key"
        :label="option.label"
        :color="option.color"
        :icon="option.icon"
        :description="option.description"
      />
      <OptionPill v-if="!selected.length" :label="placeholder" />
    </QuietButton>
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
