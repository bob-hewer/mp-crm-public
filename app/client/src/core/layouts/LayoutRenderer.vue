<script setup lang="ts">
import RecordSectionSummary from '@core/records/views/RecordSectionSummary.vue';
import { computed, inject, ref } from 'vue';
import WidgetLayout from './WidgetLayout.vue';
import CardLayout from './CardLayout.vue';
import type { CardVariant } from './card-layout';
import { cardTitleLayout } from './widget-layout';
import type { LayoutWidget } from './widget-contracts';
import type { LayoutDocument, LayoutBlock } from './contracts';
import { columnLimit } from './contracts';
import {
  layoutDescriptors,
  reconcileLayout,
  defaultCardLayout,
  defaultLayoutFields,
  documentFieldLayout,
} from './record-layout';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { useLabels } from '@core/i18n/use-labels';
import { fieldRuleContext } from '@core/forms/field-rule-context';
import { fieldRuleState } from '@core/filters/field-rules';
const props = defineProps<{
  layout?: LayoutDocument;
  fields: readonly FieldDescriptor[];
  objectKey: string;
  titleField?: string | null;
  presentation?: 'full' | 'compact' | 'mobile';
  variant?: CardVariant;
  revealSection?: string;
  customize?: boolean;
  collapsibleGroups?: boolean;
  sectionCounts?: Readonly<Record<string, number | undefined>>;
  selected?: string;
  revealFields?: string[];
  concealedFields?: string[];
}>();
const emit = defineEmits<{
  'section-open': [id: string];
  'visible-sections': [ids: string[]];
  change: [layout: LayoutDocument];
  select: [id: string];
}>();
const { t } = useLabels();
const folded = ref(new Set<string>());
const ruleContext = inject(fieldRuleContext, undefined);
const hiddenFields = computed(
  () =>
    new Set(
      props.customize
        ? (props.concealedFields ?? [])
        : props.fields
            .filter(
              (field) =>
                props.concealedFields?.includes(field.key) ||
                (!props.revealFields?.includes(field.key) &&
                  !fieldRuleState(
                    field,
                    ruleContext?.values.value ?? {},
                    ruleContext?.fields.value ?? props.fields,
                  ).visible),
            )
            .map((field) => field.key),
    ),
);
const byKey = computed(
  () => new Map(layoutDescriptors(props.fields).map((field) => [field.key, field])),
);
const defaultFields = computed(() => defaultLayoutFields(props.fields));
const resolved = computed(() =>
  documentFieldLayout(
    reconcileLayout(
      props.layout ?? defaultCardLayout(props.objectKey, 'detail', defaultFields.value),
      defaultFields.value
        .filter((field) => field.required || field.rules?.required)
        .map((field) => field.key),
    ),
    props.fields.filter((field) => field.type === 'rich_text').map((field) => field.key),
  ),
);
const sidebar = computed(() =>
  (resolved.value.sidebar ?? []).filter((key) => byKey.value.has(key)),
);
const blocks = computed<LayoutBlock[]>(() =>
  (
    resolved.value.blocks ?? [
      {
        key: 'flat',
        rows: (resolved.value.fields ?? []).map((key) => ({
          key,
          columns: [{ key, fields: [key] }],
        })),
      },
    ]
  )
    .map((block) => ({
      ...block,
      rows: block.rows
        .map((row) => ({
          ...row,
          columns: row.columns
            .map((column) => ({
              ...column,
              fields: column.fields.filter((key) => byKey.value.has(key)),
            }))
            .filter((column) => column.fields.length),
        }))
        .filter((row) => row.columns.length),
    }))
    .filter((block) => block.rows.length),
);
function legacyPlacement(key: string): { field: FieldDescriptor; widget?: LayoutWidget } {
  const field = byKey.value.get(key);
  if (!field) throw new Error('Layout field is unavailable');
  return { field };
}
</script>
<template>
  <component
    :is="resolved.formatVersion === 5 ? CardLayout : WidgetLayout"
    v-if="resolved.formatVersion === 4 || resolved.formatVersion === 5"
    :layout="cardTitleLayout(resolved, titleField)"
    :collapsible-groups="collapsibleGroups"
    :section-counts="sectionCounts"
    :fields="fields"
    :object-key="objectKey"
    :presentation="presentation"
    :variant="variant"
    :reveal-section="revealSection"
    :customize="customize"
    :selected="selected"
    :hidden-fields="hiddenFields"
    :reveal-fields="revealFields"
    @section-open="emit('section-open', $event)"
    @visible-sections="emit('visible-sections', $event)"
    @change="emit('change', $event)"
    @select="emit('select', $event)"
  >
    <template #default="scope"><slot v-bind="scope" /></template>
    <template #schedule><slot name="schedule" /></template>
    <template #image><slot name="image" /></template>
    <template #title><slot name="title" /></template>
    <template #main-footer><slot name="main-footer" /></template>
    <template #body-footer="scope"><slot name="body-footer" v-bind="scope" /></template>
    <template #actions><slot name="actions" /></template>
    <template #relation="scope"
      ><slot
        name="relation"
        :widget="scope.widget"
        :height="'height' in scope ? scope.height : undefined"
    /></template>
    <template #analytics="scope"><slot name="analytics" v-bind="scope" /></template>
    <template
      v-for="name in Object.keys($slots).filter((name) => name.startsWith('section-'))"
      #[name]="scope"
      ><slot :name="name" v-bind="scope"
    /></template>
  </component>
  <div v-else class="record-layout" :data-kind="resolved.kind">
    <div
      class="record-layout__panels"
      :class="{ 'record-layout__panels--sidebar': sidebar.length }"
    >
      <div class="record-layout__main">
        <slot name="schedule" />
        <slot name="image" />
        <slot name="title" />
        <section v-for="block in blocks" :key="block.key" class="space-y-2">
          <h2 v-if="block.title || block.titleKey" class="text-base font-semibold">
            <RecordSectionSummary
              v-if="collapsibleGroups"
              :expanded="!folded.has(block.key)"
              @click="folded.has(block.key) ? folded.delete(block.key) : folded.add(block.key)"
            >
              {{ block.titleKey ? t(block.titleKey) : block.title }}</RecordSectionSummary
            ><template v-else>{{ block.titleKey ? t(block.titleKey) : block.title }}</template>
          </h2>
          <div
            v-for="row in block.rows"
            v-show="!collapsibleGroups || !folded.has(block.key)"
            :key="row.key"
            class="record-layout-row"
            :data-columns="row.columns.length"
            :data-limit="columnLimit(resolved.kind)"
            :style="{ '--columns': row.columns.length }"
          >
            <div
              v-for="column in row.columns"
              :key="column.key"
              class="grid content-start gap-2 min-w-0"
            >
              <div v-for="key in column.fields" :key="key" v-show="!hiddenFields.has(key)">
                <slot v-bind="legacyPlacement(key)" />
              </div>
            </div>
          </div>
        </section>
      </div>
      <aside v-if="sidebar.length" class="record-layout__sidebar" :aria-label="t('recordSidebar')">
        <h2 class="text-base font-semibold">{{ t('recordSidebar') }}</h2>
        <div v-for="key in sidebar" :key="key" v-show="!hiddenFields.has(key)" class="min-w-0">
          <slot v-bind="legacyPlacement(key)" />
        </div>
      </aside>
    </div>
    <slot name="main-footer" />
  </div>
</template>
