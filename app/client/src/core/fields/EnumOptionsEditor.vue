<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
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
  }>(),
  { mode: 'local', showCustomOptions: true, stableKeys: true },
);
const emit = defineEmits<{ change: [config: Record<string, unknown>] }>();
const options = computed(() => enumOptions(props.config));
const preview = ref<EnumOption[] | null>(null);
const displayedOptions = computed(() => preview.value ?? options.value);
const draggedIndex = ref<number>();
const optionIds = ref<string[]>([]);
const previewIds = ref<string[] | null>(null);
const displayedIds = computed(() => previewIds.value ?? optionIds.value);
const root = ref<HTMLElement>();
let pointerId: number | undefined;
let originY = 0;
const dragActive = ref(false);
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
  optionIds.value = [...nextIds];
  preview.value = null;
  previewIds.value = null;
  draggedIndex.value = undefined;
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

function move(index: number, target: number) {
  if (target < 0 || target >= options.value.length || target === index) return;
  const next = options.value.map((item) => ({ ...item }));
  const [item] = next.splice(index, 1);
  if (!item) return;
  next.splice(target, 0, item);
  save(next);
}

function startDrag(index: number, event: PointerEvent) {
  if (props.readOnly) return;
  if (event.button !== 0 || !event.isPrimary) return;
  preview.value = options.value.map((item) => ({ ...item }));
  previewIds.value = [...optionIds.value];
  draggedIndex.value = index;
  pointerId = event.pointerId;
  originY = event.clientY;
  dragActive.value = false;
  root.value?.setPointerCapture(event.pointerId);
}

function reorderBefore(beforeId?: string) {
  const source = draggedIndex.value;
  const next = preview.value;
  const ids = previewIds.value;
  if (source === undefined || !next || !ids) return;
  const sourceId = ids[source];
  if (!sourceId || sourceId === beforeId) return;
  const [item] = next.splice(source, 1);
  const [id] = ids.splice(source, 1);
  if (!item || !id) return;
  const target = beforeId ? ids.indexOf(beforeId) : ids.length;
  const index = target < 0 ? ids.length : target;
  next.splice(index, 0, item);
  ids.splice(index, 0, id);
  draggedIndex.value = index;
}

function pointermove(event: PointerEvent) {
  if (pointerId !== event.pointerId || draggedIndex.value === undefined) return;
  if (!dragActive.value && Math.abs(event.clientY - originY) < 4) return;
  dragActive.value = true;
  event.preventDefault();
  const rows = [...(root.value?.querySelectorAll<HTMLElement>('[data-enum-option-id]') ?? [])];
  const sourceId = previewIds.value?.[draggedIndex.value];
  const before = rows
    .filter((row) => row.dataset.enumOptionId !== sourceId)
    .find((row) => event.clientY < row.getBoundingClientRect().top + row.offsetHeight / 2)
    ?.dataset.enumOptionId;
  reorderBefore(before);
}

function finishDrag(event: PointerEvent) {
  if (pointerId !== event.pointerId) return;
  const next = preview.value;
  const ids = previewIds.value;
  const accepted = dragActive.value && next && ids;
  cancelDrag();
  if (accepted) save(next, ids);
}

function cancelDrag() {
  if (pointerId !== undefined && root.value?.hasPointerCapture(pointerId))
    root.value.releasePointerCapture(pointerId);
  preview.value = null;
  previewIds.value = null;
  draggedIndex.value = undefined;
  pointerId = undefined;
  dragActive.value = false;
}

function keyboardMove(index: number, event: KeyboardEvent) {
  if (props.readOnly) return;
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  event.preventDefault();
  move(index, index + (event.key === 'ArrowUp' ? -1 : 1));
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
  <div
    ref="root"
    class="enum-options-editor field-shell"
    @pointermove="pointermove"
    @pointerup="finishDrag"
    @pointercancel="cancelDrag"
    @lostpointercapture="cancelDrag"
  >
    <label>{{ uiText('fieldsOptions') }}</label>

    <div class="enum-options-editor__heading" aria-hidden="true">
      <span />
      <span>{{ uiText('key') }}</span>
      <span>{{ uiText('value') }}</span>
      <span>{{ uiText('color') }}</span>
      <span>{{ uiText('preview') }}</span>
      <span />
    </div>

    <TransitionGroup name="sortable-list">
      <div
        v-for="(option, index) in displayedOptions"
        :key="displayedIds[index]"
        class="enum-options-editor__row"
        :class="{ 'sortable-drag-source': draggedIndex === index && dragActive }"
        :data-enum-option-id="displayedIds[index]"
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
          @pointerdown="startDrag(index, $event)"
          @keydown="keyboardMove(index, $event)"
        >
          <AppIcon name="grip-vertical" :size="16" />
        </UButton>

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
        <ColorPicker
          :model-value="option.color ?? '#64748b'"
          :label="uiText('fieldsColorOfOptionValue1', index + 1)"
          :disabled="readOnly"
          @update:model-value="update(index, { color: $event })"
        />
        <OptionPill
          :label="option.label || option.key || uiText('fieldsOption')"
          :color="option.color"
          :icon="option.icon"
          :description="option.description"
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

    <div
      v-if="!readOnly && options.length < 500"
      class="enum-options-editor__row enum-options-editor__draft"
      @keydown.enter.prevent="addDraft"
    >
      <span />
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
      <ColorPicker v-model="draftColor" :label="uiText('fieldsNewOptionColor')" />
      <span />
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
        :aria-label="uiText('fieldsAddOption')"
        @click="addDraft"
      >
        <AppIcon name="plus" :size="15" />
      </UButton>
    </div>

    <UCheckbox
      v-if="showCustomOptions && mode === 'local'"
      :disabled="readOnly"
      :model-value="config['allowCustomOptions'] === true"
      :label="uiText('fieldsAllowUsersToAddOptions')"
      @update:model-value="customOptions($event === true)"
    />
  </div>
</template>
<style scoped>
.enum-options-editor {
  container-type: inline-size;
  grid-column: 1 / -1;
  max-width: 760px;
  min-width: 0;
  gap: 10px;
}
.enum-options-editor__row,
.enum-options-editor__heading {
  display: grid;
  grid-template-columns: 24px minmax(0, 1fr) minmax(0, 1.5fr) 42px minmax(0, 1fr) 64px;
  align-items: center;
  gap: 8px;
}
.enum-options-editor__heading {
  color: var(--muted);
  font-size: 11px;
}
.enum-options-editor__row {
  margin-block: 6px;
}
.enum-options-editor__row > * {
  min-width: 0;
}
.enum-options-editor__draft {
  padding-top: 8px;
  border-top: 1px solid var(--line);
}
.enum-option-handle {
  cursor: grab;
  touch-action: none;
}
@container (max-width: 560px) {
  .enum-options-editor__row,
  .enum-options-editor__heading {
    grid-template-columns: 24px minmax(0, 1fr) minmax(0, 1.5fr) 42px 64px;
  }
  .enum-options-editor__row > .option-pill,
  .enum-options-editor__draft > span:nth-child(5),
  .enum-options-editor__heading > span:nth-child(5) {
    display: none;
  }
}
@media (max-width: 640px) {
  .enum-options-editor__row,
  .enum-options-editor__heading {
    grid-template-columns: 24px minmax(0, 1fr) minmax(0, 1.5fr) 42px 64px;
  }
  .enum-options-editor__row > .option-pill,
  .enum-options-editor__draft > span:nth-child(5),
  .enum-options-editor__heading > span:nth-child(5) {
    display: none;
  }
}
</style>
