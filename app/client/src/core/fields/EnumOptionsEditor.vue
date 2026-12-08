<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { useSortableList } from '@core/ui/use-sortable-list';
import { computed, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import UTextarea from '@nuxt/ui/components/Textarea.vue';
import { enumOptions, type EnumOption } from '@core/fields/handlers/enum-handler';
import AppIcon from '@core/ui/AppIcon.vue';
import ColorPicker from '@core/ui/ColorPicker.vue';
import AppearancePicker from '@core/ui/AppearancePicker.vue';
import OptionPill from '@core/ui/OptionPill.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    config: Record<string, unknown>;
    mode?: 'local' | 'catalog';
    showCustomOptions?: boolean;
    readOnly?: boolean;
    stableKeys?: boolean;
    publishedKeys?: readonly string[];
  }>(),
  { mode: 'local', showCustomOptions: true, stableKeys: true },
);
const emit = defineEmits<{ change: [config: Record<string, unknown>] }>();
const options = computed(() => enumOptions(props.config));
const optionIds = ref<string[]>([]);
const rows = computed(() =>
  options.value.map((option, index) => ({ option, id: optionIds.value[index]! })),
);
const list = ref<HTMLElement>();
const sortable = useSortableList({
  list,
  order: () => optionIds.value,
  change: (order) => {
    const byId = new Map(optionIds.value.map((id, index) => [id, options.value[index]!]));
    save(
      order.map((id) => byId.get(id)!),
      order,
    );
  },
  disabled: () => Boolean(props.readOnly),
  threshold: 4,
});
const draftKey = ref('');
const draftLabel = ref('');
const draftColor = ref('#64748b');
const expanded = ref<string>();
const stableIds = new Map<string, string>();
function itemId(item: EnumOption) {
  const existing = item.id ?? stableIds.get(item.key);
  if (existing) return existing;
  const id = crypto.randomUUID();
  stableIds.set(item.key, id);
  return id;
}

watch(
  () => options.value.length,
  (length) => {
    while (optionIds.value.length < length) optionIds.value.push(crypto.randomUUID());
    optionIds.value.splice(length);
  },
  { immediate: true },
);

const duplicateKeys = computed(() => {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const option of options.value) {
    if (seen.has(option.key)) duplicates.add(option.key);
    seen.add(option.key);
  }
  return duplicates;
});

function save(next: EnumOption[], nextIds = optionIds.value) {
  if (props.readOnly) return;
  if (nextIds !== optionIds.value) optionIds.value = [...nextIds];
  emit('change', {
    ...props.config,
    options: next.map((item, order) => ({
      ...item,
      id: itemId(item),
      key: item.key,
      label: item.label,
      order,
      active: item.active !== false,
      color: /^#[0-9a-f]{6}$/i.test(item.color ?? '') ? item.color : '#64748b',
    })),
    ...(props.showCustomOptions && props.mode === 'local'
      ? { allowCustomOptions: props.config['allowCustomOptions'] === true }
      : {}),
  });
}

function customOptions(value: boolean) {
  if (props.readOnly) return;
  emit('change', { ...props.config, allowCustomOptions: value });
}

function update(index: number, patch: Partial<EnumOption>) {
  if (props.stableKeys && Object.hasOwn(patch, 'key')) return;
  save(options.value.map((item, position) => (position === index ? { ...item, ...patch } : item)));
}

function remove(index: number) {
  const option = options.value[index];
  if (!option || !props.publishedKeys || props.publishedKeys.includes(option.key)) return;
  if (expanded.value === option.key) expanded.value = undefined;
  save(
    options.value.filter((_, n) => n !== index),
    optionIds.value.filter((_, n) => n !== index),
  );
}

function keyboardMove(index: number, event: KeyboardEvent) {
  if (props.readOnly) return;
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  event.preventDefault();
  sortable.move(index, index + (event.key === 'ArrowUp' ? -1 : 1));
}

function addDraft() {
  const enteredKey = draftKey.value.trim();
  const enteredLabel = draftLabel.value.trim();
  const key = enteredKey || enteredLabel;
  const label = enteredLabel || enteredKey;
  if (!key || options.value.length >= 500 || options.value.some((item) => item.key === key)) return;
  if (props.mode === 'catalog' && !/^[a-z][a-z0-9_]{0,62}$/.test(key)) return;
  save([
    ...options.value,
    { id: crypto.randomUUID(), key, label, color: draftColor.value, active: true },
  ]);
  draftKey.value = '';
  draftLabel.value = '';
  draftColor.value = '#64748b';
}
</script>

<template>
  <fieldset class="enum-options-editor field-shell">
    <legend class="text-sm font-medium">{{ uiText('fieldsOptions') }}</legend>

    <div class="enum-options-editor__viewport">
      <div
        class="enum-options-editor__columns enum-options-editor__head text-xs font-medium text-muted"
        aria-hidden="true"
      >
        <span class="col-start-3">{{ uiText('key') }}</span>
        <span>{{ uiText('value') }}</span>
        <span>{{ uiText('preview') }}</span>
      </div>
      <div v-if="rows.length" ref="list" class="enum-options-editor__list">
        <TransitionGroup name="sortable-list">
          <div
            v-for="({ option, id }, index) in rows"
            :key="id"
            :ref="(element) => sortable.bind(id, element)"
            class="enum-options-editor__columns enum-options-editor__row"
            :data-enum-option-id="id"
          >
            <UButton
              type="button"
              color="neutral"
              variant="ghost"
              size="xs"
              class="enum-option-handle"
              :aria-label="uiText('fieldsMoveOptionValue1', index + 1)"
              :title="uiText('fieldsDragOrUseTheUpAndDown')"
              :disabled="readOnly"
              data-sortable-handle
              @keydown="keyboardMove(index, $event)"
            >
              <AppIcon name="grip-vertical" :size="16" />
            </UButton>

            <ColorPicker
              :model-value="option.color ?? '#64748b'"
              :label="uiText('fieldsColorOfOptionValue1', index + 1)"
              :disabled="readOnly"
              @update:model-value="update(index, { color: $event })"
            />
            <FieldErrorTooltip
              v-slot="{ invalid, describedBy }"
              :error="
                duplicateKeys.has(option.key) ? uiText('fieldsOptionKeysMustBeUnique') : undefined
              "
            >
              <UInput
                :model-value="option.key"
                :readonly="stableKeys"
                :disabled="readOnly"
                :title="stableKeys ? uiText('fieldsTheKeyStaysTheSameWhenRenamed') : undefined"
                maxlength="63"
                :aria-invalid="invalid || undefined"
                :aria-describedby="describedBy"
                :aria-label="uiText('fieldsKeyOfOptionValue1', index + 1)"
                @update:model-value="update(index, { key: String($event) })"
              />
            </FieldErrorTooltip>
            <UInput
              :model-value="option.label"
              :disabled="readOnly"
              maxlength="120"
              :aria-label="uiText('fieldsValueOfOptionValue1', index + 1)"
              @update:model-value="update(index, { label: String($event) })"
            />
            <OptionPill
              :label="option.label || option.key || uiText('fieldsOption')"
              :color="option.color"
              :icon="option.icon"
              :description="option.description"
              class="min-w-0 max-w-full justify-self-start"
              :class="{ 'opacity-50': option.active === false }"
            />
            <div class="flex items-center justify-end">
              <UButton
                color="neutral"
                variant="ghost"
                size="xs"
                :aria-label="uiText('fieldsSettingsForOptionValue1', index + 1)"
                :aria-expanded="expanded === option.key"
                @click="expanded = expanded === option.key ? undefined : option.key"
              >
                <AppIcon name="adjustments-horizontal" :size="15" />
              </UButton>
              <UButton
                v-if="publishedKeys && !publishedKeys.includes(option.key)"
                type="button"
                color="neutral"
                variant="ghost"
                size="xs"
                icon="i-tabler-trash"
                :disabled="readOnly"
                :aria-label="uiText('fieldsDeleteOption', option.label || option.key)"
                @click="remove(index)"
              />
              <UButton
                v-else
                type="button"
                color="neutral"
                variant="ghost"
                size="xs"
                :disabled="readOnly"
                :aria-label="
                  uiText(
                    option.active === false ? 'activateNamedOption' : 'deactivateNamedOption',
                    index + 1,
                  )
                "
                :title="
                  option.active === false
                    ? uiText('fieldsAllowNewSelectionsAgain')
                    : uiText('fieldsKeepInExistingRecordsAndExcludeFrom')
                "
                @click="update(index, { active: option.active === false })"
              >
                <AppIcon :name="option.active === false ? 'archive-off' : 'archive'" :size="15" />
              </UButton>
            </div>
            <div
              v-if="expanded === option.key"
              class="col-span-full grid gap-3 rounded-md bg-muted/30 p-3 sm:grid-cols-[auto_1fr]"
              :aria-label="uiText('fieldsDetailsForOptionValue1', index + 1)"
            >
              <AppearancePicker
                :icon="option.icon ?? 'tag'"
                :color="option.color"
                :disabled="readOnly"
                @update:icon="update(index, { icon: $event })"
                @update:color="update(index, { color: $event })"
              />
              <UTextarea
                :model-value="option.description ?? ''"
                :disabled="readOnly"
                :rows="2"
                maxlength="1000"
                :aria-label="uiText('fieldsDescriptionOfOptionValue1', index + 1)"
                :placeholder="uiText('fieldsOptionDescription')"
                @update:model-value="update(index, { description: String($event) })"
              />
              <span class="col-span-full text-xs text-muted">{{
                option.active === false
                  ? uiText('fieldsInactiveVisibleInSavedRecordsAndFilters')
                  : uiText('fieldsActiveAvailableForNewSelections')
              }}</span>
            </div>
          </div>
        </TransitionGroup>
      </div>

      <div
        v-if="!readOnly && options.length < 500"
        class="enum-options-editor__columns enum-options-editor__row enum-options-editor__draft"
        @keydown.enter.prevent="addDraft"
      >
        <ColorPicker
          class="col-start-2"
          v-model="draftColor"
          :label="uiText('fieldsNewOptionColor')"
        />
        <UInput
          v-model="draftKey"
          maxlength="63"
          :aria-label="uiText('fieldsNewOptionKey')"
          :placeholder="uiText('key')"
        />
        <UInput
          v-model="draftLabel"
          :aria-label="uiText('fieldsNewOptionValue')"
          :placeholder="uiText('fieldsValueEnter')"
          maxlength="120"
        />
        <OptionPill
          v-if="draftLabel.trim() || draftKey.trim()"
          class="min-w-0 max-w-full justify-self-start"
          :label="draftLabel.trim() || draftKey.trim()"
          :color="draftColor"
        />
        <UButton
          type="button"
          color="neutral"
          variant="ghost"
          size="xs"
          :disabled="
            (!draftKey.trim() && !draftLabel.trim()) ||
            (mode === 'catalog' &&
              !/^[a-z][a-z0-9_]{0,62}$/.test(draftKey.trim() || draftLabel.trim())) ||
            options.some((item) => item.key === (draftKey.trim() || draftLabel.trim()))
          "
          class="col-start-6 justify-self-end"
          :aria-label="uiText('fieldsAddOption')"
          @click="addDraft"
        >
          <AppIcon name="plus" :size="15" />
        </UButton>
      </div>
    </div>

    <UCheckbox
      v-if="showCustomOptions && mode === 'local'"
      :disabled="readOnly"
      :model-value="config['allowCustomOptions'] === true"
      :label="uiText('fieldsAllowUsersToAddOptions')"
      @update:model-value="customOptions($event === true)"
    />
  </fieldset>
</template>
<style scoped>
.enum-options-editor {
  --enum-handle-gutter: 0px;
  width: 100%;
  grid-column: 1 / -1;
  max-width: 640px;
  min-width: 0;
  gap: 10px;
}
/* The modal already provides this gutter; the color column starts 5px inside the form. */
.field-settings-body .enum-options-editor {
  --enum-handle-gutter: 10px;
}
.enum-options-editor__list {
  display: flex;
  flex-direction: column;
  gap: inherit;
}
.enum-options-editor__viewport {
  overflow-x: auto;
  margin-inline-start: calc(-1 * var(--enum-handle-gutter));
  min-width: 0;
}
.enum-options-editor__columns {
  display: grid;
  grid-template-columns: var(--enum-handle-gutter) 32px minmax(0, 1fr) minmax(0, 1.15fr) minmax(
      0,
      1fr
    ) 56px;
  align-items: center;
  column-gap: 5px;
  min-width: 28rem;
  padding: 2px 5px 2px 0;
}
.enum-options-editor__columns :deep(.settings-field) {
  width: 100%;
  min-width: 0;
  max-width: 100%;
}
.enum-options-editor__row {
  margin-block: 4px;
  row-gap: 6px;
}
@media (hover: hover) {
  .enum-options-editor__row:not(:hover, :focus-within) .enum-option-handle {
    opacity: 0;
  }
}
.enum-options-editor__draft {
  padding-top: 8px;
  border-top: 1px solid var(--line);
}
.enum-option-handle {
  position: relative;
  z-index: 1;
  justify-self: start;
  justify-content: center;
  width: 15px;
  padding-inline: 0;
  cursor: grab;
  touch-action: none;
}
</style>
