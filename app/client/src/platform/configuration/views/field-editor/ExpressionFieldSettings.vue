<script setup lang="ts">
import { computed, shallowRef, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { useUiText } from '@core/i18n/ui-text';
import {
  compileExcelExpression,
  excelFunctions,
  excelPreviewValue,
  expressionTokenIds,
  inputKind,
  loadExcelExpressionEngine,
  stringTemplate,
  type ExcelInput,
} from '@core/formulas/excel-expression';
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
import type { ExpressionToken } from '@core/ui/expression-token';

const t = useUiText();
const props = defineProps<{
  config: Record<string, unknown>;
  sources: readonly { value: string; label: string; type?: string }[];
  disabled?: boolean;
  lockedResult?: string;
}>();
const emit = defineEmits<{
  change: [config: Record<string, unknown>];
  validity: [valid: boolean];
  resultType: [type: string | undefined];
}>();
const storedTags = computed(() => expressionTags.parse(props.config['tags']));
const registry = shallowRef(new Map<string, Tag>());
watch(
  storedTags,
  (tags) => {
    registry.value = new Map([...registry.value, ...tags.map((tag) => [tag.id, tag] as const)]);
  },
  { immediate: true, flush: 'sync' },
);
const modern = computed(() => typeof props.config['source'] === 'string');
const placeholder = (id: string) => `[@${id}]`;
const source = computed(() =>
  typeof props.config['source'] === 'string'
    ? props.config['source']
    : storedTags.value.map((tag) => placeholder(tag.id)).join(''),
);
const tagIds = computed(() => [...new Set(expressionTokenIds(source.value))]);
const tags = computed(() => tagIds.value.flatMap((id) => registry.value.get(id) ?? []));
const editing = ref<Tag>();
const present = ref(false);
const start = computed(() => Number(props.config['start'] ?? 1));
const count = computed(() => tags.value.some((tag) => tag.kind === 'number'));
const maxTags = 48;
const maxDigits = 19;
const types = computed(() =>
  kind.options
    .filter((value) => value !== 'formula' || editing.value?.kind === 'formula')
    .map((value) => ({ value, label: t(`expressionTag_${value}`) })),
);
const dates = parts.options.map((value) => ({ value, label: t(`expressionDate_${value}`) }));
const exampleTime = new Date().toISOString();
const editor = ref<InstanceType<typeof ExpressionInput>>();
const engine = shallowRef<Awaited<ReturnType<typeof loadExcelExpressionEngine>>>();
const engineFailed = ref(false);
watch(
  modern,
  async (enabled) => {
    if (!enabled || engine.value) return;
    try {
      engine.value = await loadExcelExpressionEngine();
      engineFailed.value = false;
    } catch {
      engineFailed.value = true;
    }
  },
  { immediate: true },
);
function sourceLabel(key?: string) {
  return props.sources.find((source) => source.value === key)?.label ?? key ?? '';
}
function label(tag: Tag) {
  if (tag.kind === 'text') return JSON.stringify(tag.text ?? '');
  if (tag.kind === 'date') return t(`expressionDate_${tag.date ?? 'date'}`);
  if (tag.kind === 'field') return sourceLabel(tag.path);
  if (tag.kind === 'formula') return tag.expression || t('expressionTag_formula');
  return t('expressionTag_number');
}
const tokens = computed(() => {
  const values = registry.value;
  return (value: string): ExpressionToken[] =>
    Array.from(value.matchAll(/\[@([A-Za-z0-9_-]{1,64})\]/g)).flatMap((match) => {
      const tag = values.get(match[1]!);
      return tag
        ? [
            {
              from: match.index,
              to: match.index + match[0].length,
              source: match[0],
              label: label(tag),
              value: tag.id,
            },
          ]
        : [];
    });
});
const choices = computed(() =>
  props.sources.map((item) => ({
    ...item,
    label: `${t('expressionRecordFields')} → ${item.label}`,
  })),
);
const inputs = computed(
  () =>
    new Map<string, ExcelInput>(
      tags.value.map((tag) => {
        const text = label(tag);
        if (tag.kind === 'number')
          return [
            tag.id,
            {
              kind: 'number',
              text: String(start.value).padStart(tag.digits ?? 6, '0'),
              value: start.value,
            },
          ] as const;
        if (tag.kind === 'text')
          return [tag.id, { kind: 'string', text: tag.text ?? '', value: tag.text ?? '' }] as const;
        if (tag.kind === 'date') {
          const date = expressionDate(
            tag.date ?? 'date',
            exampleTime,
            String(props.config['timeZone'] ?? 'UTC'),
          );
          return [tag.id, { kind: 'string', text: date, value: date }] as const;
        }
        if (tag.kind === 'formula') {
          try {
            const formula = compileLocalExpression(tag.expression ?? '', 'record');
            if (!formula.keys.size) {
              const sample = formula.evaluate(() => null);
              const value =
                typeof sample === 'boolean' || typeof sample === 'string' || sample === null
                  ? sample
                  : Number(String(sample));
              return [tag.id, { kind: typeof value, text: String(value ?? ''), value }] as const;
            }
          } catch {
            /* A record-dependent formula has no settings preview. */
          }
        }
        const type = inputKind(props.sources.find((item) => item.value === tag.path)?.type);
        return [
          tag.id,
          { kind: type, text: `‹${text}›`, value: type === 'string' ? `‹${text}›` : null },
        ] as const;
      }),
    ),
);
const textMode = computed(() => stringTemplate(source.value, inputs.value));
const acceptsText = computed(() => !props.lockedResult || props.lockedResult === 'short_text');
const editorChoices = computed(() =>
  acceptsText.value || textMode.value
    ? choices.value
    : choices.value.filter((item) => inputKind(item.type) !== 'string'),
);
const functions = computed(() =>
  modern.value || !storedTags.value.some((tag) => tag.kind === 'formula') ? excelFunctions : [],
);
const compiled = computed(() => {
  if (!modern.value || !engine.value) return undefined;
  try {
    return compileExcelExpression(engine.value, source.value, inputs.value);
  } catch {
    return undefined;
  }
});
watch(
  () => (modern.value ? compiled.value?.type : 'short_text'),
  (value) => emit('resultType', value),
  { immediate: true },
);
const preview = computed(() => {
  if (!modern.value) return [...inputs.value.values()].map(({ text }) => text).join('');
  if (tags.value.some((tag) => tag.kind === 'field') && !textMode.value) return '';
  try {
    const expression = compiled.value;
    if (expression) return String(excelPreviewValue(expression.evaluate(), expression.type) ?? '');
  } catch {
    /* Errors that depend on record values are reported during preview. */
  }
  return '';
});
function remember(tag: Tag) {
  registry.value = new Map(registry.value).set(tag.id, tag);
  return placeholder(tag.id);
}
function changeSource(value: string) {
  const next = [...new Set(expressionTokenIds(value))].flatMap(
    (id) => registry.value.get(id) ?? [],
  );
  emit('change', { ...props.config, source: value, tags: next });
}
function newTag(tag: Omit<Tag, 'id'>) {
  return remember({ id: crypto.randomUUID(), ...tag });
}
function insertTag(tag: Omit<Tag, 'id'>) {
  editor.value?.insertText(newTag(tag));
}
function sourceInsertion(item: { value: string }) {
  return newTag({ kind: 'field', path: item.value, mode: 'copy_once' });
}
function openText() {
  open({ id: crypto.randomUUID(), kind: 'text', text: '' }, false);
}
function open(tag: Tag, existing = true) {
  editing.value = { ...tag };
  present.value = existing;
}
function editToken(token: ExpressionToken) {
  const tag = registry.value.get(token.value ?? '');
  if (tag) open(tag);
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
  if (tag.kind === 'field') return props.sources.some((item) => item.value === tag.path);
  if (tag.kind !== 'formula') return true;
  try {
    return (
      Boolean(tag.expression?.trim()) &&
      !tag.expression?.includes('elapsedSeconds') &&
      parseFormula(tag.expression ?? '').every((reference) =>
        props.sources.some((item) => item.value === reference),
      )
    );
  } catch {
    return false;
  }
}
function save() {
  const tag = editing.value;
  if (!tag || !valid(tag)) return;
  remember(tag);
  if (!present.value) editor.value?.insertText(placeholder(tag.id));
  else if (modern.value) changeSource(source.value);
  else emit('change', { ...props.config, tags: tags.value });
  editing.value = undefined;
}
function showMenuItem(label: string, search: string) {
  return !search.trim() || label.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase());
}
const modes = computed(() => [
  { value: 'copy_once', label: t('settingsCopyOnce') },
  { value: 'sync', label: t('settingsSynchronize') },
  ...((editing.value?.path?.includes('.') ?? false)
    ? [{ value: 'copy_on_relation_change', label: t('settingsCopyWhenTheRelationChanges') }]
    : []),
]);
const sourceError = computed(() =>
  modern.value && (engineFailed.value || (engine.value && !compiled.value))
    ? t('expressionInvalid')
    : undefined,
);
watch(
  () =>
    (modern.value ? Boolean(compiled.value) : tags.value.length > 0) &&
    tags.value.every(valid) &&
    tagIds.value.length === tags.value.length &&
    tags.value.length <= maxTags &&
    Number.isSafeInteger(start.value) &&
    start.value >= 0,
  (ok) => emit('validity', ok),
  { immediate: true },
);
</script>

<template>
  <div class="space-y-3">
    <ExpressionInput
      ref="editor"
      raw
      tagged
      fixed-fx
      :text-template="textMode"
      :fx-label="t('expressionAlwaysOn')"
      :label="t('expression')"
      :model-value="source"
      :choices="editorChoices"
      :functions="functions"
      :custom-tokens="tokens"
      :source-insertion="sourceInsertion"
      :disabled="disabled"
      :max-length="4096"
      :error="sourceError"
      @update:model-value="changeSource"
      @edit-tag="editToken"
    >
      <template #context="{ search, close }">
        <UButton
          v-if="acceptsText && showMenuItem(t('expressionTag_text'), search)"
          color="neutral"
          variant="ghost"
          icon="i-tabler-typography"
          @click="
            close();
            openText();
          "
          >{{ t('expressionTag_text') }}</UButton
        >
        <UButton
          v-if="showMenuItem(t('expressionTag_number'), search)"
          color="neutral"
          variant="ghost"
          icon="i-tabler-hash"
          @click="insertTag({ kind: 'number', digits: 6 })"
          >{{ t('expressionTag_number') }}</UButton
        >
        <details
          v-if="acceptsText && (!search || dates.some(({ label }) => showMenuItem(label, search)))"
          class="text-sm"
        >
          <summary class="cursor-pointer rounded p-2 hover:bg-elevated">
            {{ t('expressionTag_date') }}
          </summary>
          <UButton
            v-for="{ label: date, value } in dates"
            :key="value"
            color="neutral"
            variant="ghost"
            @click="insertTag({ kind: 'date', date: value })"
            >{{ date }}</UButton
          >
        </details>
        <UButton
          v-if="textMode && showMenuItem(t('expressionFormulaBlock'), search)"
          color="neutral"
          variant="ghost"
          icon="i-tabler-braces"
          @click="editor?.insertText('{{  }}', 3)"
          >{{ t('expressionFormulaBlock') }}</UButton
        >
      </template>
    </ExpressionInput>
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
    <p v-if="sourceError" class="text-sm text-error" role="alert">{{ sourceError }}</p>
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
                :items="sources.map(({ value, label }) => ({ value, label }))"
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
            :functions="Object.keys(formulaFunctions).filter((name) => name !== 'elapsedSeconds')"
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
