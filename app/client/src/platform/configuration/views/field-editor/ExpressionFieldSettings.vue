<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { useUiText } from '@core/i18n/ui-text';
import { formulaFunctions, parseFormula } from '@core/formulas/expression-parser';
import {
  expressionKind as kind,
  expressionDatePart as parts,
  expressionMode as mode,
  expressionTags,
  expressionDate,
  type ExpressionTag as Tag,
} from '@core/formulas/expression-template';
import { compileLocalExpression } from '@core/formulas/local-expression';
import ExpressionInput from '@core/ui/ExpressionInput.vue';
import ExpressionToggle from '@core/ui/ExpressionToggle.vue';
import ExpressionTagList from '@core/ui/ExpressionTagList.vue';

const t = useUiText();
const props = defineProps<{
  config: Record<string, unknown>;
  sources: readonly { value: string; label: string }[];
  disabled?: boolean;
}>();
const emit = defineEmits<{
  change: [config: Record<string, unknown>];
  validity: [valid: boolean];
}>();
const tags = computed(() => expressionTags.safeParse(props.config['tags']).data ?? []);
const editing = ref<Tag>();
const present = ref(false);
const start = computed(() => Number(props.config['start'] ?? 1));
const count = computed(() => tags.value.some((tag) => tag.kind === 'number'));
const maxTags = 48;
const maxDigits = 19;
const tooLong = computed(
  () =>
    tags.value.reduce(
      (length, tag) =>
        length +
        (tag.kind === 'text'
          ? Array.from(tag.text ?? '').length
          : tag.kind === 'number'
            ? (tag.digits ?? 6)
            : 0),
      0,
    ) > 500,
);
const types = kind.options.map((value) => ({ value, label: t(`expressionTag_${value}`) }));
const dates = parts.options.map((value) => ({ value, label: t(`expressionDate_${value}`) }));
const functions = Object.keys(formulaFunctions).filter((name) => name !== 'elapsedSeconds');
const exampleTime = new Date().toISOString();
function sourceLabel(key?: string) {
  return props.sources.find((source) => source.value === key)?.label ?? key ?? '';
}
function label(tag: Tag) {
  if (tag.kind === 'text') return tag.text || t('expressionTag_text');
  if (tag.kind === 'date') return t(`expressionDate_${tag.date ?? 'date'}`);
  if (tag.kind === 'field') return sourceLabel(tag.path);
  if (tag.kind === 'formula') return tag.expression || t('expressionTag_formula');
  return t('expressionTag_number');
}
const preview = computed(() =>
  tags.value
    .map((tag) => {
      if (tag.kind === 'number') return String(start.value).padStart(tag.digits ?? 6, '0');
      if (tag.kind === 'date')
        return expressionDate(
          tag.date ?? 'date',
          exampleTime,
          String(props.config['timeZone'] ?? 'UTC'),
        );
      if (tag.kind === 'text') return tag.text ?? '';
      if (tag.kind === 'formula') {
        try {
          const formula = compileLocalExpression(tag.expression ?? '', 'record');
          if (!formula.keys.size) return String(formula.evaluate(() => null) ?? '');
        } catch {
          /* A related or server-only input needs an actual record. */
        }
      }
      return `‹${label(tag)}›`;
    })
    .join(''),
);
function update(next: Tag[]) {
  emit('change', { ...props.config, tags: next });
}
function insert(tag: Omit<Tag, 'id'>, edit = false) {
  if (tags.value.length >= maxTags) return;
  const item: Tag = { id: crypto.randomUUID(), ...tag };
  if (edit) open(item, false);
  else update([...tags.value, item]);
}
function open(tag: Tag, existing = true) {
  editing.value = { ...tag };
  present.value = existing;
}
function reorder(ids: string[]) {
  const byId = new Map(tags.value.map((tag) => [tag.id, tag]));
  update(ids.flatMap((id) => byId.get(id) ?? []));
}
function changeKind(value: unknown) {
  const parsed = kind.safeParse(value);
  if (editing.value && parsed.success) editing.value = { id: editing.value.id, kind: parsed.data };
}
function updateEditing(part: Partial<Tag>) {
  if (editing.value) editing.value = { ...editing.value, ...part };
}
function valid(tag: Tag) {
  if (tag.kind === 'text')
    return (
      typeof tag.text === 'string' && !tag.text.includes('\0') && Array.from(tag.text).length <= 500
    );
  if (tag.kind === 'number')
    return (
      Number.isInteger(tag.digits ?? 6) && (tag.digits ?? 6) >= 1 && (tag.digits ?? 6) <= maxDigits
    );
  if (tag.kind === 'field') return props.sources.some((source) => source.value === tag.path);
  if (tag.kind !== 'formula') return true;
  try {
    const references = parseFormula(tag.expression ?? '');
    return (
      Boolean(tag.expression?.trim()) &&
      !tag.expression?.includes('elapsedSeconds') &&
      references.every((reference) => props.sources.some((source) => source.value === reference))
    );
  } catch {
    return false;
  }
}
function save() {
  const tag = editing.value;
  if (!tag || !valid(tag)) return;
  update(
    present.value
      ? tags.value.map((item) => (item.id === tag.id ? tag : item))
      : [...tags.value, tag],
  );
  editing.value = undefined;
}
const menu = computed(() => [
  { label: t('expressionTag_text'), onSelect: () => insert({ kind: 'text', text: '' }, true) },
  { label: t('expressionTag_number'), onSelect: () => insert({ kind: 'number', digits: 6 }) },
  ...dates.map((date) => ({
    label: date.label,
    onSelect: () => insert({ kind: 'date', date: date.value }),
  })),
  {
    label: t('expressionRecordFields'),
    disabled: props.sources.length === 0,
    children: props.sources.map((source) => ({
      label: source.label,
      onSelect: () => insert({ kind: 'field', path: source.value, mode: 'copy_once' }),
    })),
  },
  {
    label: t('expressionTag_formula'),
    onSelect: () => insert({ kind: 'formula', expression: '' }, true),
  },
]);
const modes = computed(() => [
  { value: 'copy_once', label: t('settingsCopyOnce') },
  { value: 'sync', label: t('settingsSynchronize') },
  ...((editing.value?.path?.includes('.') ?? false)
    ? [{ value: 'copy_on_relation_change', label: t('settingsCopyWhenTheRelationChanges') }]
    : []),
]);
watch(
  () =>
    tags.value.length > 0 &&
    tags.value.every(valid) &&
    !tooLong.value &&
    Number.isSafeInteger(start.value) &&
    start.value >= 0,
  (ok) => emit('validity', ok),
  { immediate: true },
);
</script>

<template>
  <div class="space-y-3">
    <div class="flex items-start gap-2 rounded-md border border-default p-2">
      <div class="min-w-0 grow">
        <ExpressionTagList
          :tags="tags"
          :label="label"
          :disabled="disabled"
          @edit="open($event)"
          @reorder="reorder"
          @remove="update(tags.filter((tag) => tag.id !== $event.id))"
        />
      </div>
      <UDropdownMenu :items="menu">
        <UButton
          size="xs"
          color="neutral"
          variant="outline"
          icon="i-tabler-plus"
          :disabled="disabled || tags.length >= maxTags"
          >{{ t('expressionInsertTag') }}</UButton
        >
      </UDropdownMenu>
      <ExpressionToggle active disabled :label="t('expressionAlwaysOn')" />
    </div>
    <label v-if="count" class="grid gap-1 text-sm">
      <span>{{ t('fieldConfig_start') }}</span>
      <UInput
        type="number"
        min="0"
        :max="Number.MAX_SAFE_INTEGER"
        :model-value="start"
        @update:model-value="emit('change', { ...config, start: Number($event) })"
      />
    </label>
    <label class="grid gap-1 text-sm">
      <span class="text-muted">{{ t('fieldConfig_preview') }}</span>
      <output class="whitespace-pre-wrap break-words">{{ preview }}</output>
    </label>
    <p v-if="tooLong" class="text-sm text-error" role="alert">{{ t('expressionTooLong') }}</p>
    <UModal
      :open="Boolean(editing)"
      :title="t('expressionEditTag')"
      @update:open="
        (value) => {
          if (!value) editing = undefined;
        }
      "
    >
      <template #body>
        <div v-if="editing" class="grid gap-3">
          <label class="grid gap-1 text-sm"
            ><span>{{ t('type') }}</span>
            <USelect :items="types" :model-value="editing.kind" @update:model-value="changeKind" />
          </label>
          <label v-if="editing.kind === 'text'" class="grid gap-1 text-sm"
            ><span>{{ t('expressionTag_text') }}</span>
            <UInput
              :model-value="editing.text ?? ''"
              @update:model-value="updateEditing({ text: String($event) })"
            />
          </label>
          <label v-else-if="editing.kind === 'number'" class="grid gap-1 text-sm"
            ><span>{{ t('fieldConfig_digits') }}</span>
            <UInput
              type="number"
              min="1"
              :max="maxDigits"
              :model-value="editing.digits ?? 6"
              @update:model-value="updateEditing({ digits: Number($event) })"
            />
          </label>
          <label v-else-if="editing.kind === 'date'" class="grid gap-1 text-sm"
            ><span>{{ t('fieldConfig_format') }}</span>
            <USelect
              :items="dates"
              :model-value="editing.date ?? 'date'"
              @update:model-value="updateEditing({ date: parts.parse($event) })"
            />
          </label>
          <template v-else-if="editing.kind === 'field'">
            <label class="grid gap-1 text-sm"
              ><span>{{ t('field') }}</span>
              <USelect
                :items="[...sources]"
                :model-value="editing.path"
                @update:model-value="updateEditing({ path: String($event), mode: 'copy_once' })"
              />
            </label>
            <label class="grid gap-1 text-sm"
              ><span>{{ t('settingsLookupMode') }}</span>
              <USelect
                :items="modes"
                :model-value="editing.mode ?? 'copy_once'"
                @update:model-value="updateEditing({ mode: mode.parse($event) })"
              />
            </label>
          </template>
          <ExpressionInput
            v-else
            raw
            :model-value="editing.expression ?? ''"
            :choices="sources"
            :functions="functions"
            :label="t('expressionTag_formula')"
            @update:model-value="updateEditing({ expression: $event })"
          />
        </div>
      </template>
      <template #footer>
        <UButton color="neutral" variant="outline" @click="editing = undefined">{{
          t('cancel')
        }}</UButton>
        <UButton :disabled="!editing || !valid(editing)" @click="save">{{ t('save') }}</UButton>
      </template>
    </UModal>
  </div>
</template>
