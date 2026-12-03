<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import { useLabels } from '@core/i18n/use-labels';
import RecordSectionSummary from './RecordSectionSummary.vue';

interface FieldChoice {
  key: string;
  label: string;
  section?: { key: string; label: string };
  localLabel?: string;
}
const props = defineProps<{
  fields: readonly FieldChoice[];
  selected: readonly string[];
  currentObject?: string;
  minimum?: number;
}>();
const emit = defineEmits<{ toggle: [key: string]; select: [keys: string[]] }>();
const labels = useLabels();
const search = ref('');
const initialSelection = new Set(props.selected);
const expanded = ref(new Map<string, boolean>());
const searchExpanded = ref(new Map<string, boolean>());
const needle = computed(() => search.value.trim().toLocaleLowerCase());
watch(needle, () => searchExpanded.value.clear());
const activeExpansion = computed(() => (needle.value ? searchExpanded.value : expanded.value));
function matches(field: FieldChoice) {
  return [field.key, field.label].some((value) => value.toLocaleLowerCase().includes(needle.value));
}
const sections = computed(() => {
  const groups = new Map<string, { key: string; label: string; fields: FieldChoice[] }>();
  groups.set('', {
    key: '',
    label: props.currentObject || labels.t('fieldPickerCurrent'),
    fields: [],
  });
  for (const field of props.fields) {
    const section = props.currentObject === undefined ? undefined : field.section;
    const key = section?.key ?? '';
    if (!groups.has(key)) groups.set(key, { key, label: section!.label, fields: [] });
    groups.get(key)!.fields.push(field);
  }
  return [...groups.values()]
    .map((group) => {
      const filtered = group.fields.filter(matches);
      const open =
        activeExpansion.value.get(group.key) ??
        (Boolean(needle.value) ||
          !group.key ||
          group.fields.some((f) => initialSelection.has(f.key)));
      const selectedCount = group.fields.filter((field) =>
        props.selected.includes(field.key),
      ).length;
      return {
        ...group,
        filtered,
        open,
        checked:
          selectedCount === 0
            ? false
            : selectedCount === group.fields.length
              ? true
              : ('indeterminate' as const),
      };
    })
    .filter((group) => group.filtered.length);
});
function selectSection(fields: FieldChoice[], checked: boolean) {
  const keys = new Set(fields.map((field) => field.key));
  emit(
    'select',
    checked
      ? [...new Set([...props.selected, ...keys])]
      : props.selected.filter((key) => !keys.has(key)),
  );
}
</script>

<template>
  <div class="space-y-2">
    <UInput
      v-model="search"
      class="w-full"
      icon="i-tabler-search"
      :placeholder="labels.t('fieldPickerSearch')"
      :aria-label="labels.t('fieldPickerSearch')"
    />
    <div :class="currentObject === undefined ? 'max-h-64 overflow-auto' : 'min-w-0'">
      <section v-for="group in sections" :key="group.key">
        <div
          v-if="currentObject !== undefined"
          class="flex items-center gap-2 border-t border-default"
        >
          <RecordSectionSummary
            :expanded="group.open"
            @click="activeExpansion.set(group.key, !group.open)"
            >{{ group.label }}</RecordSectionSummary
          >
          <UCheckbox
            v-if="group.open"
            class="shrink-0"
            :label="labels.t('fieldPickerSelectAll')"
            :aria-label="labels.t('fieldPickerSelectAll') + ' — ' + group.label"
            :disabled="
              group.checked === true && selected.length - group.fields.length < (minimum ?? 0)
            "
            :model-value="group.checked"
            @update:model-value="selectSection(group.fields, group.checked !== true)"
          />
        </div>
        <div
          v-if="currentObject === undefined || group.open"
          :class="
            currentObject === undefined
              ? 'space-y-1'
              : 'grid max-w-[684px] grid-cols-[repeat(auto-fill,min(100%,220px))] gap-x-3 pb-2'
          "
        >
          <UCheckbox
            v-for="field in group.filtered"
            :key="field.key"
            class="min-w-0 p-1"
            :label="currentObject === undefined ? field.label : (field.localLabel ?? field.label)"
            :disabled="selected.includes(field.key) && selected.length <= (minimum ?? 0)"
            :model-value="selected.includes(field.key)"
            @update:model-value="emit('toggle', field.key)"
          />
        </div>
      </section>
      <p v-if="!sections.length" class="text-sm text-muted">{{ labels.t('fieldPickerEmpty') }}</p>
    </div>
  </div>
</template>
