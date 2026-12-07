<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import ExpressionSourceList from '@core/ui/ExpressionSourceList.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UTextarea from '@nuxt/ui/components/Textarea.vue';
import ExpressionTagList from './ExpressionTagList.vue';
import { templateParts } from '@core/formulas/binding-expression';
type EditorSource = { value: string; label: string; insertion?: string };
type BindingTag = { id: string; kind: 'text' | 'formula'; value: string; source: string };
const uiText = useUiText();
const props = defineProps<{
  modelValue: string;
  choices: readonly EditorSource[];
  functions?: readonly string[];
  preview?: string;
  raw?: boolean;
  tagged?: boolean;
  allowTemplateText?: boolean;
  label: string;
  placeholder?: string;
  error?: string;
}>();
const emit = defineEmits<{ 'update:modelValue': [string] }>();
const area = ref<HTMLTextAreaElement>();
const previewLabel = ref<HTMLSpanElement>();
const focused = ref(false);
const preview = computed(() => props.preview ?? props.modelValue);
const sourceOpen = ref(false);
const search = ref('');
const caret = ref({ start: 0, end: props.modelValue.length });
const completionOpen = ref(false);
const query = ref('');
const tokenStart = ref(0);
const selected = ref(0);
const id = useId();
const opened = computed(() => sourceOpen.value || completionOpen.value);
const tags = computed<BindingTag[]>(() => {
  if (!props.tagged || !props.modelValue) return [];
  if (props.raw)
    return [{ id: '0', kind: 'formula', value: props.modelValue, source: props.modelValue }];
  try {
    return templateParts(props.modelValue).map((part, index) => {
      const id = String(index);
      if ('text' in part) return { id, kind: 'text', value: part.text, source: part.text };
      const text = props.allowTemplateText ? stringLiteral(part.expression) : undefined;
      return text === undefined
        ? { id, kind: 'formula', value: part.expression, source: part.source }
        : { id, kind: 'text', value: text, source: part.source };
    });
  } catch {
    return [];
  }
});
const showTags = computed(() => !focused.value && tags.value.length > 0);
const editing = ref<BindingTag>();
const tagKinds = computed(() => [
  { value: 'text', label: uiText('expressionTag_text') },
  { value: 'formula', label: uiText('expressionTag_formula') },
]);

function tagLabel(tag: BindingTag) {
  const choice = props.choices.find((item) => (item.insertion ?? item.value) === tag.value);
  return choice?.label ?? (tag.value || uiText('expressionTag_formula'));
}
function stringLiteral(expression: string): string | undefined {
  if (!expression.startsWith('"')) return;
  try {
    const literal: unknown = JSON.parse(expression);
    return typeof literal === 'string' ? literal : undefined;
  } catch {
    return;
  }
}
function writeTags(items: BindingTag[]) {
  emit('update:modelValue', items.map((tag) => tag.source).join(''));
}
function reorderTags(ids: string[]) {
  const byId = new Map(tags.value.map((tag) => [tag.id, tag]));
  writeTags(ids.flatMap((id) => byId.get(id) ?? []));
}
function editTag(tag?: BindingTag) {
  close(false);
  editing.value = tag ? { ...tag } : { id: 'new', kind: 'text', value: '', source: '' };
}
function saveTag() {
  const tag = editing.value;
  if (!tag) return;
  const expression = tag.kind === 'text' ? JSON.stringify(tag.value) : tag.value;
  const source = props.raw ? expression : `{{ ${expression} }}`;
  if (tag.id === 'new') writeTags([...tags.value, { ...tag, source }]);
  else writeTags(tags.value.map((item) => (item.id === tag.id ? { ...tag, source } : item)));
  editing.value = undefined;
}
let observer: ResizeObserver | undefined;
let resizeFrame = 0;
function resize() {
  if (!area.value) return;
  area.value.style.height = 'auto';
  area.value.style.height = showTags.value
    ? ''
    : `${Math.max(area.value.scrollHeight, previewLabel.value?.scrollHeight ?? 0)}px`;
}
watch([() => props.modelValue, focused, preview, showTags], () => void nextTick(resize));
onMounted(() => {
  resize();
  if (typeof ResizeObserver === 'undefined' || !area.value) return;
  let width = area.value.clientWidth;
  observer = new ResizeObserver((entries) => {
    const next = entries[0]?.contentRect.width;
    if (next !== undefined && next !== width) {
      width = next;
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(resize);
    }
  });
  observer.observe(area.value);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  cancelAnimationFrame(resizeFrame);
});
const suggestions = computed(() =>
  [
    ...props.choices.map((item) => ({
      value: item.insertion ?? item.value,
      label: item.label,
      path: item.value,
      back: 0,
    })),
    ...(props.functions ?? []).map((name) => ({
      value: `${name}()`,
      label: `${name}(…)`,
      path: name,
      back: 1,
    })),
  ]
    .filter((item) =>
      `${item.label} ${item.path}`.toLocaleLowerCase().includes(query.value.toLocaleLowerCase()),
    )
    .slice(0, 30),
);

function saveCaret() {
  if (area.value) caret.value = { start: area.value.selectionStart, end: area.value.selectionEnd };
}
function focus(selectAll = false) {
  area.value?.focus();
  if (selectAll) area.value?.setSelectionRange(0, props.modelValue.length);
  saveCaret();
}
defineExpose({ focus });
function close(open: boolean) {
  if (!open) {
    sourceOpen.value = false;
    completionOpen.value = false;
  }
}
function openSources() {
  if (document.activeElement === area.value) saveCaret();
  else if (showTags.value && props.allowTemplateText)
    caret.value = { start: props.modelValue.length, end: props.modelValue.length };
  const closing = sourceOpen.value;
  sourceOpen.value = !sourceOpen.value;
  completionOpen.value = false;
  search.value = '';
  if (closing) void nextTick(() => focus());
}
const content = {
  align: 'start' as const,
  sideOffset: 5,
  onOpenAutoFocus: (event: Event) => {
    if (completionOpen.value) event.preventDefault();
  },
  onCloseAutoFocus: (event: Event) => {
    event.preventDefault();
  },
  onEscapeKeyDown: () => {
    void nextTick(() => focus());
  },
  onInteractOutside: (event: Event) => {
    if (
      event.target instanceof Node &&
      area.value?.closest('.workflow-expression')?.contains(event.target)
    )
      event.preventDefault();
  },
};
function insideExpression(position: number) {
  const before = props.modelValue.slice(0, position);
  return props.raw || before.lastIndexOf('{{') > before.lastIndexOf('}}');
}
async function insert(value: string, start: number, end: number, back = 0) {
  const next = props.modelValue.slice(0, start) + value + props.modelValue.slice(end);
  emit('update:modelValue', next);
  completionOpen.value = false;
  sourceOpen.value = false;
  await nextTick();
  const position = start + value.length - back;
  area.value?.focus();
  area.value?.setSelectionRange(position, position);
  saveCaret();
}
function insertSource(source: EditorSource) {
  const expression = source.insertion ?? source.value;
  void insert(
    insideExpression(caret.value.start) ? expression : `{{ ${expression} }}`,
    caret.value.start,
    caret.value.end,
  );
}
function refreshCompletion(explicit = false) {
  saveCaret();
  const before = props.modelValue.slice(0, caret.value.start);
  query.value = before.match(/[A-Za-z_][A-Za-z0-9_.]*$/)?.[0] ?? '';
  tokenStart.value = caret.value.start - query.value.length;
  selected.value = 0;
  completionOpen.value =
    insideExpression(caret.value.start) &&
    (explicit || !!query.value) &&
    suggestions.value.length > 0;
}
function input(event: Event) {
  if (!(event.target instanceof HTMLTextAreaElement)) return;
  sourceOpen.value = false;
  emit('update:modelValue', event.target.value);
  void nextTick(() => {
    resize();
    refreshCompletion();
  });
}
function choose(index: number) {
  const suggestion = suggestions.value[index];
  if (suggestion) void insert(suggestion.value, tokenStart.value, caret.value.end, suggestion.back);
}
function keydown(event: KeyboardEvent) {
  sourceOpen.value = false;
  if ((event.ctrlKey || event.metaKey) && event.code === 'Space') {
    event.preventDefault();
    refreshCompletion(true);
    return;
  }
  if (!completionOpen.value) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    completionOpen.value = false;
  } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
    event.preventDefault();
    selected.value =
      (selected.value + (event.key === 'ArrowDown' ? 1 : suggestions.value.length - 1)) %
      suggestions.value.length;
  } else if (['Enter', 'Tab'].includes(event.key)) {
    event.preventDefault();
    choose(selected.value);
  }
}
</script>

<template>
  <div class="workflow-expression min-w-0">
    <UPopover
      :open="opened"
      :content="content"
      :ui="{ content: 'w-96 max-w-[calc(100vw-2rem)]' }"
      @update:open="close"
    >
      <template #anchor>
        <div class="flex min-w-0 items-start">
          <div class="relative min-w-0 grow">
            <div v-if="showTags" class="flex items-start gap-1 px-2 py-1">
              <ExpressionTagList
                class="grow"
                :tags="tags"
                :label="tagLabel"
                @edit="editTag"
                @remove="writeTags(tags.filter((tag) => tag.id !== $event.id))"
                @reorder="reorderTags"
              />
              <UButton
                size="xs"
                color="neutral"
                variant="ghost"
                icon="i-tabler-pencil"
                :aria-label="uiText('expressionEditSource')"
                @click="focus()"
              />
            </div>
            <span
              ref="previewLabel"
              data-expression-preview
              v-if="!showTags && !focused && preview !== modelValue"
              aria-hidden="true"
              class="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-2.5 py-1.5 text-sm leading-5 text-highlighted"
              >{{ preview }}</span
            >
            <textarea
              ref="area"
              :value="modelValue"
              :class="{
                'text-transparent!': !focused && preview !== modelValue,
                'pointer-events-none absolute inset-0 opacity-0': showTags,
              }"
              @focus="focused = true"
              @blur="focused = false"
              :placeholder="placeholder"
              :aria-label="uiText('automationsValue1ExpressionText', label)"
              :aria-invalid="!!error"
              :aria-describedby="`${id}-hint`"
              :aria-controls="completionOpen ? `${id}-suggestions` : undefined"
              :aria-activedescendant="completionOpen ? `${id}-suggestion-${selected}` : undefined"
              aria-autocomplete="list"
              rows="1"
              spellcheck="false"
              maxlength="16000"
              class="workflow-expression-input block w-full min-w-0 resize-none overflow-hidden border-0 bg-transparent px-2.5 py-1.5 font-mono text-sm leading-5 text-highlighted outline-none"
              @input="input"
              @keydown="keydown"
              @select="saveCaret"
              @click="
                sourceOpen = false;
                saveCaret();
              "
              @keyup="saveCaret"
            />
          </div>
          <UButton
            type="button"
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-tabler-list-search"
            class="h-8 w-8 shrink-0 justify-center rounded-none p-0"
            :aria-label="uiText('automationsValue1InsertField', label)"
            :aria-expanded="sourceOpen"
            :title="uiText('automationsInsertFieldCtrlSpace')"
            @mousedown.prevent
            @click="openSources"
          />
        </div>
      </template>
      <template #content>
        <section
          v-if="sourceOpen"
          class="grid gap-2 p-2"
          :aria-label="uiText('automationsAvailableFields')"
        >
          <UInput
            v-model="search"
            :aria-label="uiText('automationsSearchFieldsOrResults')"
            :placeholder="uiText('automationsFindAFieldOrStep')"
            icon="i-tabler-search"
            class="w-full"
          />
          <slot name="context" :search="search" />
          <UButton
            v-if="tagged && allowTemplateText && !raw"
            color="neutral"
            variant="ghost"
            icon="i-tabler-typography"
            @click="editTag()"
            >{{ uiText('expressionTag_text') }}</UButton
          >
          <ExpressionSourceList :items="choices" :search="search" @select="insertSource" />
          <p class="border-t border-default pt-2 text-xs text-muted">
            {{ uiText('automationsPressCtrlSpaceForExpressionSuggestions') }}
          </p>
        </section>
        <div
          v-else-if="completionOpen"
          :id="`${id}-suggestions`"
          role="listbox"
          :aria-label="uiText('automationsExpressionSuggestions')"
          class="max-h-56 overflow-auto p-1"
        >
          <button
            v-for="(item, index) in suggestions"
            :id="`${id}-suggestion-${index}`"
            :key="item.path"
            type="button"
            role="option"
            :aria-selected="index === selected"
            class="flex w-full flex-col rounded px-2 py-1.5 text-left"
            :class="index === selected ? 'bg-elevated' : ''"
            @mousedown.prevent
            @click="choose(index)"
          >
            <span class="text-sm">{{ item.label }}</span
            ><code class="break-all text-xs text-muted">{{ item.value }}</code>
          </button>
        </div>
      </template>
    </UPopover>
    <UModal
      v-if="tagged"
      :open="Boolean(editing)"
      :title="uiText('expressionEditTag')"
      @update:open="
        (value) => {
          if (!value) editing = undefined;
        }
      "
    >
      <template #body>
        <div v-if="editing" class="grid gap-3">
          <label v-if="allowTemplateText && !raw" class="grid gap-1 text-sm">
            {{ uiText('type') }}
            <USelect v-model="editing.kind" :items="tagKinds" />
          </label>
          <UTextarea
            v-if="editing.kind === 'text'"
            v-model="editing.value"
            :aria-label="uiText('expressionTag_text')"
          />
          <ExpressionInput
            v-else
            v-model="editing.value"
            raw
            :choices="choices"
            :functions="functions"
            :label="label"
          />
        </div>
      </template>
      <template #footer>
        <UButton color="neutral" variant="outline" @click="editing = undefined">{{
          uiText('cancel')
        }}</UButton>
        <UButton @click="saveTag">{{ uiText('save') }}</UButton>
      </template>
    </UModal>
    <span :id="`${id}-hint`" class="sr-only">
      <code>{{ uiText('automationsExpression') }}</code>
      {{ uiText('automationsPreservesTheResultTypeAddingSurroundingText') }}
    </span>
  </div>
</template>
