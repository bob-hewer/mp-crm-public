<script setup lang="ts">
import { computed, inject, ref, toRef, useId, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import OptionTagsMenu from '@core/ui/OptionTagsMenu.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import { useLabels } from '@core/i18n/use-labels';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { fieldPlacementContext } from '@core/layouts/field-placement-context';
import AppIcon from '@core/ui/AppIcon.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import FieldSegments from '@core/ui/FieldSegments.vue';
import OptionPill from '@core/ui/OptionPill.vue';
import { collectionPreviewContext } from '@core/ui/collection-preview-context';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { useAvailableOptions, type ChoiceOption } from '../use-available-options';
import { useCustomEnumOption } from '../use-custom-enum-option';
import type { ControlProps } from './control-props';

const props = defineProps<ControlProps & { multiple?: boolean; segmented?: boolean }>();
const emit = defineEmits<{ change: [value: string | boolean]; activate: [] }>();
const { t, enumLabel } = useLabels();
const uiText = useUiText();
const placement = inject(fieldPlacementContext, undefined);
const preview = inject(collectionPreviewContext, undefined);
const errorId = useId();
const search = ref('');
const active = ref<string>();
const menuOpen = ref<string>();
const creating = ref(false);
const custom = useCustomEnumOption({
  field: toRef(() => props.field),
  objectKey: toRef(() => props.objectKey),
  modelRevision: toRef(() => props.modelRevision),
});
const choices = useAvailableOptions(props, custom.options);
const size = computed(() => props.size ?? 'md');
const config = computed(() => props.field.config);
const disabled = computed(() => props.disabled || props.readOnly || Boolean(choices.error.value));
const loading = computed(() => choices.pending.value || creating.value);
const blockNew = computed(() => disabled.value || loading.value || props.dormant);
const customError = computed(() =>
  custom.error.value ? publicErrorDescription(custom.error.value) : undefined,
);
const describedBy = computed(() => (customError.value ? errorId : props.describedBy));
const usePills = computed(() =>
  Boolean(props.pills || props.quiet || placement?.value.collectionStyle === 'chips'),
);
const useTags = computed(
  () =>
    props.multiple &&
    (props.segmented || (placement ? placement.value.collectionStyle === 'chips' : usePills.value)),
);
const options = computed(() =>
  choices.options.value.map((option) => ({
    ...option,
    label: enumLabel(props.objectKey, props.field.key, option.key, option.label),
    icon: option.icon ?? props.optionIcon,
    description: option.hint ?? option.description,
    disabled: Boolean(option.disabled || blockNew.value),
  })),
);
const byKey = computed(() => new Map(options.value.map((item) => [item.key, item])));
const values = computed<string[]>(() => {
  if (!props.multiple) return typeof props.input === 'string' && props.input ? [props.input] : [];
  try {
    const source: unknown = JSON.parse(String(props.input));
    return Array.isArray(source)
      ? source.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
});
const visible = computed(() => values.value.slice(0, preview?.limit.value));
const rows = computed(() =>
  props.multiple
    ? [...visible.value, ...(disabled.value && visible.value.length ? [] : [undefined])]
    : [values.value[0]],
);
const searchable = computed(
  () =>
    choices.remote.value ||
    (config.value['optionSource'] as { kind?: string } | undefined)?.kind === 'catalog' ||
    custom.enabled.value,
);
const createItem = computed(() =>
  custom.enabled.value && !blockNew.value && search.value.trim().length <= 120
    ? ('always' as const)
    : false,
);
const canCreateTag = computed(() =>
  Boolean(
    createItem.value &&
    search.value.trim() &&
    !options.value.some((option) => option.label === search.value.trim()),
  ),
);
const searchInput = computed(() => ({
  maxlength: 120,
  placeholder: custom.enabled.value ? t('newOption') : t('search'),
  'aria-invalid': Boolean(customError.value) || undefined,
  'aria-describedby': describedBy.value,
}));
function variant(id: string) {
  if (props.disabled || props.readOnly) return 'none';
  return props.invalid || customError.value || menuOpen.value === id || active.value === id
    ? 'outline'
    : (props.variant ?? (props.quiet ? 'ghost' : 'outline'));
}
function open(value: boolean, id: string) {
  if (value) {
    menuOpen.value = id;
    emit('activate');
  } else if (menuOpen.value === id) {
    menuOpen.value = undefined;
    if (!custom.enabled.value) search.value = '';
  }
}
function itemList(current?: string) {
  return props.multiple
    ? options.value.map((option) => ({
        ...option,
        disabled: option.disabled || (option.key !== current && values.value.includes(option.key)),
      }))
    : options.value;
}
function change(next: string[]) {
  emit('change', props.multiple ? JSON.stringify(next) : (next[0] ?? ''));
}
function selected(value: unknown, current?: string) {
  if (blockNew.value) return;
  if (!props.multiple && (value === undefined || value === null || value === '')) {
    if (!props.field.required) change([]);
    return;
  }
  if (typeof value !== 'string' || byKey.value.get(value)?.disabled !== false) return;
  search.value = '';
  if (!props.multiple) change([value]);
  else if (!values.value.includes(value)) {
    change(
      current
        ? values.value.map((key) => (key === current ? value : key))
        : [...values.value, value],
    );
  }
}
function remove(value: string) {
  if (disabled.value || (props.field.required && values.value.length === 1)) return;
  change(values.value.filter((key) => key !== value));
}
async function create(label: string, current?: string) {
  if (!createItem.value || !label.trim()) return;
  creating.value = true;
  try {
    const option = await custom.add(label);
    if (!option) return;
    if (choices.remote.value) {
      await choices.query.refetch();
      if (!choices.available.value.some((item) => item.key === option.key)) {
        custom.error.value = translateUi('fieldsOptionAddedButUnavailableUnderTheCurrent');
        return;
      }
    }
    const next = props.multiple
      ? current
        ? values.value.map((key) => (key === current ? option.key : key))
        : [...values.value, option.key]
      : [option.key];
    change([...new Set(next)]);
    search.value = '';
    if (!useTags.value) menuOpen.value = undefined;
  } finally {
    creating.value = false;
  }
}
watch(
  () => props.resetKey,
  () => {
    search.value = '';
    menuOpen.value = undefined;
    custom.error.value = '';
  },
);

function lookup(option: string | ChoiceOption) {
  return byKey.value.get(typeof option === 'string' ? option : option.key);
}
</script>

<template>
  <div
    class="grid min-w-0 gap-2"
    :data-collection-preview="multiple ? '' : undefined"
    :data-collection-total="multiple ? values.length : undefined"
    :data-collection-wrap="useTags ? '' : undefined"
  >
    <ErrorState v-if="choices.error.value" :error="choices.error.value" />
    <FieldSegments v-if="substitutionLabel || useTags" :size="size" :invalid="invalid">
      <UInput
        v-if="substitutionLabel"
        :model-value="substitutionLabel"
        variant="none"
        :size="size"
        :ui="{
          base: 'disabled:cursor-default disabled:opacity-100 caret-transparent focus-visible:outline-0',
        }"
        disabled
        :aria-label="label ?? field.key"
        class="w-full"
      />
      <OptionTagsMenu
        v-else
        :id="id"
        :model-value="values"
        :limit="preview?.limit.value"
        :options="options"
        v-model:search-term="search"
        :open="menuOpen === 'tags'"
        :size="size"
        :variant="variant('tags')"
        :disabled="disabled"
        :loading="loading"
        :required="field.required"
        :placeholder="props.placeholder ?? t('choose')"
        :aria-label="label ?? field.key"
        :invalid="invalid || !!customError"
        :aria-invalid="invalid || !!customError || undefined"
        :aria-describedby="describedBy"
        :aria-busy="loading || undefined"
        :maxlength="120"
        class="w-full"
        @focus="active = 'tags'"
        @blur="active = undefined"
        @update:open="open($event, 'tags')"
        @update:model-value="!blockNew && change($event)"
        @unmatched-enter="canCreateTag && create(search)"
      >
        <template v-if="canCreateTag" #content-top>
          <UButton
            type="button"
            color="neutral"
            variant="ghost"
            icon="i-tabler-plus"
            :size="size"
            @click="create(search)"
            >{{ t('newOption') }} {{ search.trim() }}</UButton
          >
        </template>
      </OptionTagsMenu>
      <template v-if="$slots.fx" #fx><slot name="fx" /></template>
    </FieldSegments>
    <template v-else>
      <component
        :is="multiple || $slots.fx ? FieldSegments : 'div'"
        v-for="(key, index) in rows"
        :key="key ?? 'addition'"
        v-bind="multiple || $slots.fx ? { size, invalid } : {}"
        :data-collection-row="multiple && key !== undefined ? '' : undefined"
        :data-collection-addition="multiple && key === undefined ? '' : undefined"
        class="min-w-0"
      >
        <USelectMenu
          :id="index === 0 ? id : `${id ?? errorId}-${index}`"
          role="combobox"
          :items="itemList(key)"
          :model-value="key"
          value-key="key"
          :open="menuOpen === String(index)"
          :search-term="menuOpen === String(index) ? search : ''"
          :search-input="searchable ? searchInput : false"
          :reset-search-term-on-blur="!custom.enabled.value"
          :create-item="createItem"
          :clear="
            !multiple && !field.required && !disabled ? { 'aria-label': t('clear') } : undefined
          "
          :size="size"
          :variant="variant(String(index))"
          :disabled="disabled"
          :loading="loading"
          :placeholder="props.placeholder ?? t('choose')"
          :aria-label="label ?? field.key"
          :aria-invalid="invalid || !!customError || undefined"
          :aria-describedby="describedBy"
          :aria-busy="loading || undefined"
          :color="invalid || customError ? 'error' : 'neutral'"
          :highlight="invalid || Boolean(customError)"
          :ui="
            disabled
              ? { base: 'disabled:cursor-default disabled:opacity-100 focus-visible:outline-0' }
              : undefined
          "
          class="w-full"
          @focusin="active = String(index)"
          @focusout="active = undefined"
          @update:open="open($event, String(index))"
          @update:search-term="menuOpen === String(index) && (search = $event)"
          @update:model-value="selected($event, key)"
          @clear="selected(undefined, key)"
          @create="create($event, key)"
        >
          <template v-if="usePills && key && lookup(key)" #default>
            <span class="inline-flex items-center" :class="size === 'sm' ? 'h-4' : 'h-5'">
              <OptionPill
                :label="lookup(key)!.label"
                :color="lookup(key)!.color"
                :icon="lookup(key)!.icon"
                :description="lookup(key)!.description"
              />
            </span>
          </template>
          <template v-if="!usePills" #item-leading="{ item }">
            <AppIcon v-if="item.icon" :name="item.icon" :size="15" />
          </template>
          <template v-if="usePills" #item-label="{ item }">
            <OptionPill
              :label="item.label"
              :color="item.color"
              :icon="item.icon"
              :description="item.description"
              :size="size"
            />
          </template>
        </USelectMenu>
        <template
          v-if="multiple && key && !disabled && (!field.required || values.length > 1)"
          #actions
        >
          <UButton
            type="button"
            color="neutral"
            :variant="variant(String(index)) === 'outline' ? 'outline' : 'ghost'"
            :size="size"
            class="self-stretch shrink-0"
            icon="i-tabler-x"
            :aria-label="uiText('fieldsRemoveValue1', lookup(key)?.label ?? key)"
            @click="remove(key)"
          />
        </template>
        <template v-if="index === 0 && $slots.fx" #fx><slot name="fx" /></template>
      </component>
    </template>
    <p v-if="customError" :id="errorId" class="text-sm text-error" role="alert">
      {{ customError }}
    </p>
    <p
      v-if="choices.historical.value.length && !choices.pending.value && !choices.error.value"
      class="text-xs text-muted"
      role="status"
    >
      {{
        uiText(
          multiple
            ? 'fieldsPreviouslySavedUnavailableOptionsAreRetainedBut'
            : 'fieldsTheSavedValueIsUnavailableForNew',
        )
      }}
    </p>
  </div>
</template>
