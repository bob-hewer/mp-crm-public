<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { analyticsFields } from './analytics-field-paths';
import ExpressionSourcePicker from '@core/ui/ExpressionSourcePicker.vue';
import DisplayFieldsPicker from '@core/records/views/DisplayFieldsPicker.vue';
import { computed, inject, reactive, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import { metadataPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import type { LayoutWidget, AnalyticsWidgetConfig } from '@core/layouts/widget-contracts';
import { pipelinesPort } from '@core/pipelines/pipelines-api';
import { pipelineMetricSpecSchema } from './pipeline-metric-contracts';
import { cloneJson } from '@core/value/clone-json';
import { aggregateSupports, aggregateOperations } from '@core/presentation/aggregate';
import DateEditor from '@core/fields/views/DateEditor.vue';
import { configuredFieldDescriptor } from '@core/fields/configured-field';
import { TemporalHandler } from '@core/fields/handlers/temporal-handler';
import ColorPicker from '@core/ui/ColorPicker.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { fieldRuleContext } from '@core/forms/field-rule-context';
import { widgetHeight, widgetSizes } from '@core/layouts/widget-geometry';
import AnalyticsWidget from './AnalyticsWidget.vue';
import { useWidgetPresets } from './use-widget-preset';
const uiText = useUiText();
const props = defineProps<{ modelValue?: LayoutWidget; scopeObject?: string }>();
const emit = defineEmits<{ save: [widget: LayoutWidget]; cancel: [] }>();
const labels = useLabels();
const api = requireInjection(metadataPort);
const pipelineApi = requireInjection(pipelinesPort);
const catalogue = useQuery({
  queryKey: ['metadata', 'catalogue'],
  queryFn: ({ signal }) => api.catalogue(signal),
});
const title = ref(props.modelValue?.title ?? '');
const hideTitle = ref(props.modelValue?.hideTitle ?? false);
const widgetId = props.modelValue?.id ?? `widget-${crypto.randomUUID()}`;
const height = ref(props.modelValue?.height ?? 2);
const recordContext = inject(fieldRuleContext, undefined);
const previewScope = computed(() => {
  const record = recordContext?.record?.value;
  return props.scopeObject && record
    ? { objectKey: props.scopeObject, recordId: record.id }
    : undefined;
});
const config = ref<AnalyticsWidgetConfig>(
  cloneJson(
    props.modelValue?.analytics ?? {
      type: 'metric',
      objectKey: props.scopeObject ?? '',
      aggregate: 'count',
      filters: [],
    },
  ),
);
const periodField = configuredFieldDescriptor('stagePeriod', { type: 'datetime' });
const temporal = new TemporalHandler('datetime');
const periodContext = computed(() => ({
  field: periodField,
  locale: labels.locale.value,
  timeZone: labels.timeZone.value,
}));
const periodInput = reactive({ from: '', to: '' });
const periodError = reactive({ from: '', to: '' });
const periodIncomplete = reactive({ from: false, to: false });
watch(
  () => [config.value.pipelineMetric?.from, config.value.pipelineMetric?.to, labels.timeZone.value],
  () => {
    for (const name of ['from', 'to'] as const) {
      const value = config.value.pipelineMetric?.[name];
      periodInput[name] = value ? temporal.toInput(value, periodContext.value) : '';
      periodError[name] = '';
    }
  },
  { immediate: true },
);
const metadata = computed(() =>
  catalogue.data.value?.objects.find((item) => item.key === config.value.objectKey),
);
const source = computed(() => (config.value.pipelineMetric ? 'pipeline' : 'records'));
const presets = useWidgetPresets(metadata, () => true);
const pipelines = useQuery({
  queryKey: computed(() => ['pipelines', config.value.objectKey]),
  queryFn: ({ signal }) => pipelineApi.list(config.value.objectKey, signal),
  enabled: computed(() => source.value === 'pipeline' && Boolean(metadata.value)),
});
const selectedPipeline = computed(() =>
  pipelines.data.value?.pipelines.find(
    (pipeline) => pipeline.id === config.value.pipelineMetric?.pipelineId,
  ),
);
watch([pipelines.data, source], ([value]) => {
  if (
    config.value.pipelineMetric &&
    !config.value.pipelineMetric.pipelineId &&
    value?.pipelines.length
  )
    config.value.pipelineMetric.pipelineId = (
      value.pipelines.find((pipeline) => pipeline.isDefault) ?? value.pipelines[0]!
    ).id;
});
watch(
  () => config.value.type,
  (value) => {
    if (!['metric', 'chart'].includes(value)) delete config.value.pipelineMetric;
  },
);
function changeSource(value: string) {
  if (value === 'pipeline')
    config.value.pipelineMetric = { operation: 'stage_duration_avg', pipelineId: '' };
  else delete config.value.pipelineMetric;
}
const objects = computed(() =>
  (catalogue.data.value?.objects ?? [])
    .filter((item) => item.actions['read'])
    .map((item) => ({ value: item.key, label: labels.entity(item.key, true) })),
);
const analyticsChoices = computed(() =>
  metadata.value
    ? analyticsFields(metadata.value, catalogue.data.value?.objects ?? [], labels.field)
    : [],
);
const measures = computed(() =>
  analyticsChoices.value.filter(
    ({ field }) =>
      aggregateSupports(config.value.aggregate ?? 'count', field.resultType) &&
      field.storage !== 'virtual',
  ),
);
watch(
  () => config.value.aggregate,
  () => {
    if (
      metadata.value &&
      config.value.field &&
      !measures.value.some((item) => item.value === config.value.field)
    )
      delete config.value.field;
  },
);
const grouping = computed(() =>
  analyticsChoices.value.filter(
    ({ field }) =>
      ![
        'relation',
        'relation_many',
        'rich_text',
        'document',
        'image',
        'file',
        'multi_enum',
      ].includes(field.type) && field.storage !== 'virtual',
  ),
);
const relations = computed(
  () =>
    metadata.value?.relations
      .filter((relation) => relation.relatedObjects.includes(props.scopeObject ?? ''))
      .map((relation) => ({
        value: relation.field,
        label: labels.field(config.value.objectKey, relation.field),
      })) ?? [],
);
const valid = computed(
  () =>
    !periodError.from &&
    !periodError.to &&
    !periodIncomplete.from &&
    !periodIncomplete.to &&
    metadata.value &&
    (!props.scopeObject ||
      props.scopeObject === config.value.objectKey ||
      config.value.relationField) &&
    (!props.scopeObject ||
      config.value.type !== 'activity' ||
      props.scopeObject === config.value.objectKey) &&
    (config.value.pipelineMetric
      ? pipelineMetricSpecSchema.safeParse(config.value.pipelineMetric).success
      : (config.value.aggregate ?? 'count') === 'count' ||
        measures.value.some((item) => item.value === config.value.field)) &&
    (config.value.type !== 'chart' || config.value.pipelineMetric || config.value.groupBy),
);
function objectChanged(value: string) {
  const pipeline = Boolean(config.value.pipelineMetric);
  config.value = {
    type: config.value.type,
    objectKey: value,
    aggregate: 'count',
    filters: [],
    ...(pipeline
      ? { pipelineMetric: { operation: 'stage_duration_avg' as const, pipelineId: '' } }
      : {}),
  };
}
function bound(name: 'from' | 'to', value: string | boolean) {
  if (!config.value.pipelineMetric) return;
  periodInput[name] = String(value);
  periodError[name] = '';
  if (!value) delete config.value.pipelineMetric[name];
  else
    try {
      config.value.pipelineMetric[name] = temporal.fromInput(value, periodContext.value);
    } catch {
      periodError[name] = labels.t('invalidDate');
    }
}
const preview = computed<LayoutWidget>(() => ({
  ...(props.modelValue ?? {
    id: widgetId,
    kind: 'analytics' as const,
    x: 0,
    y: 0,
    width: config.value.type === 'metric' ? 4 : 6,
    height: height.value,
  }),
  title: title.value,
  hideTitle: hideTitle.value,
  height: height.value,
  analytics: cloneJson(config.value),
}));
function save() {
  if (!valid.value) return;
  emit('save', cloneJson(preview.value));
}
</script>
<template>
  <div class="analytics-settings">
    <div class="grid min-w-0 gap-3">
      <ErrorState
        v-if="catalogue.error.value"
        :error="catalogue.error.value"
        @retry="catalogue.refetch()"
      />
      <label class="grid gap-1 text-sm"
        >{{ uiText('label') }}<UInput v-model="title" :placeholder="uiText('analyticsWidgetName')"
      /></label>
      <UCheckbox v-model="hideTitle" :label="uiText('analyticsHideHeading')" />
      <label v-if="config.type === 'metric'" class="grid gap-1 text-sm"
        >{{ uiText('analyticsValueAlignment')
        }}<USelect
          v-model="config.alignment"
          :items="[
            { value: 'left', label: uiText('analyticsAlignLeft') },
            { value: 'center', label: uiText('analyticsCenter') },
            { value: 'right', label: uiText('analyticsAlignRight') },
          ]"
          :placeholder="uiText('analyticsAlignLeft')"
          :aria-label="uiText('analyticsValueAlignment')"
      /></label>
      <label class="grid gap-1 text-sm"
        >{{ uiText('analyticsWidget')
        }}<USelect
          v-model="config.type"
          :items="[
            { value: 'metric', label: uiText('analyticsCounter') },
            { value: 'chart', label: uiText('analyticsChart') },
            { value: 'records', label: uiText('recordsRecordsTable') },
            { value: 'activity', label: uiText('changeFeed') },
          ]"
      /></label>
      <label class="grid gap-1 text-sm"
        >{{ uiText('object')
        }}<USelect
          :model-value="config.objectKey"
          :items="objects"
          @update:model-value="objectChanged(String($event))"
      /></label>
      <template v-if="config.type === 'metric' || config.type === 'chart'">
        <label class="grid gap-1 text-sm"
          >{{ uiText('analyticsMetricSource')
          }}<USelect
            :model-value="source"
            :items="[
              { value: 'records', label: uiText('analyticsRecordFields') },
              { value: 'pipeline', label: uiText('analyticsPipelineHistory') },
            ]"
            @update:model-value="changeSource(String($event))"
        /></label>
        <template v-if="config.pipelineMetric">
          <label class="grid gap-1 text-sm"
            >{{ uiText('analyticsPipeline')
            }}<USelect
              v-model="config.pipelineMetric.pipelineId"
              :items="
                pipelines.data.value?.pipelines.map((pipeline) => ({
                  value: pipeline.id,
                  label: pipeline.name,
                })) ?? []
              "
          /></label>
          <label class="grid gap-1 text-sm"
            >{{ uiText('analyticsMetric')
            }}<USelect
              v-model="config.pipelineMetric.operation"
              :items="[
                { value: 'stage_duration_avg', label: uiText('analyticsAverageTimeInStage') },
                { value: 'stage_duration_total', label: uiText('analyticsTotalTimeInStage') },
                { value: 'transition_count', label: uiText('analyticsTransitionCount') },
              ]"
          /></label>
          <label class="grid gap-1 text-sm"
            >{{ uiText('analyticsStage')
            }}<USelect
              :model-value="config.pipelineMetric.stageId ?? 'all'"
              :items="[
                { value: 'all', label: uiText('analyticsAllStages') },
                ...(selectedPipeline?.stages.map((stage) => ({
                  value: stage.id,
                  label: stage.label,
                })) ?? []),
              ]"
              @update:model-value="
                if ($event === 'all') delete config.pipelineMetric!.stageId;
                else config.pipelineMetric!.stageId = String($event);
              "
          /></label>
          <div v-for="name in ['from', 'to'] as const" :key="name" class="grid gap-1 text-sm">
            <label :for="`stage-period-${name}`">{{
              name === 'from'
                ? uiText('analyticsStageEntryFrom')
                : uiText('analyticsStageEntryBeforeExclusive')
            }}</label>
            <DateEditor
              :id="`stage-period-${name}`"
              :label="
                name === 'from'
                  ? uiText('analyticsStageEntryFrom')
                  : uiText('analyticsStageEntryBeforeExclusive')
              "
              :field="periodField"
              :input="periodInput[name]"
              @change="bound(name, $event)"
              @incomplete="periodIncomplete[name] = $event"
            />
            <ErrorState v-if="periodError[name]" :error="periodError[name]" />
          </div>
          <p class="text-xs text-muted">
            {{ uiText('analyticsTheFullDurationOfEachEntryIn') }}
          </p>
          <ErrorState
            v-if="pipelines.error.value"
            :error="pipelines.error.value"
            @retry="pipelines.refetch()"
          />
          <p
            v-else-if="!pipelines.isFetching.value && !pipelines.data.value?.pipelines.length"
            class="text-sm text-muted"
          >
            {{ uiText('analyticsThisObjectDoesNotHaveAPipeline') }}
          </p>
        </template>
        <template v-else>
          <label class="grid gap-1 text-sm"
            >{{ uiText('analyticsMetric')
            }}<USelect v-model="config.aggregate" :items="aggregateOperations"
          /></label>
          <label v-if="config.aggregate !== 'count'" class="grid gap-1 text-sm"
            >{{ uiText('field')
            }}<ExpressionSourcePicker
              v-model="config.field"
              :items="measures"
              :placeholder="uiText('field')"
          /></label>
        </template>
      </template>
      <div v-if="config.type === 'metric'" class="flex items-center gap-2 text-sm">
        <span>{{ uiText('analyticsTextColor') }}</span
        ><ColorPicker
          :model-value="config.textColor"
          :label="uiText('analyticsCounterTextColor')"
          @update:model-value="config.textColor = $event"
        />
        <UButton
          v-if="config.textColor"
          color="neutral"
          variant="ghost"
          size="xs"
          @click="delete config.textColor"
          >{{ uiText('default') }}</UButton
        >
      </div>
      <label class="grid gap-1 text-sm"
        >{{ uiText('analyticsHeight')
        }}<USelect
          v-model="height"
          :items="widgetSizes(preview).map((value) => ({ value, label: `${value}U` }))"
          :aria-label="uiText('analyticsAnalyticsWidgetHeight')"
      /></label>
      <template v-if="config.type === 'chart'">
        <label v-if="!config.pipelineMetric" class="grid gap-1 text-sm"
          >{{ uiText('analyticsGroupBy')
          }}<ExpressionSourcePicker
            v-model="config.groupBy"
            :items="grouping"
            :placeholder="uiText('analyticsGroupBy')"
        /></label>
        <label class="grid gap-1 text-sm"
          >{{ uiText('analyticsChart')
          }}<USelect
            v-model="config.chart"
            :aria-label="uiText('analyticsChartType')"
            :items="[
              { value: 'bar', label: uiText('analyticsHorizontalBars') },
              { value: 'column', label: uiText('analyticsVerticalBars') },
              { value: 'donut', label: uiText('analyticsDoughnut') },
              { value: 'line', label: uiText('analyticsLine') },
            ]"
        /></label>
      </template>
      <label v-if="config.type === 'chart'" class="grid gap-1 text-sm"
        >{{ uiText('analyticsLegend') }}
        <USelect
          :model-value="config.legend ?? 'hover'"
          :items="[
            { value: 'hover', label: uiText('analyticsOnHover') },
            { value: 'below', label: uiText('analyticsBelowChart') },
          ]"
          :aria-label="uiText('analyticsChartLegend')"
          @update:model-value="config.legend = $event as 'hover' | 'below'"
        />
      </label>
      <label v-if="scopeObject && scopeObject !== config.objectKey" class="grid gap-1 text-sm"
        >{{ uiText('analyticsRelationToCurrentRecord')
        }}<USelect v-model="config.relationField" :items="relations"
      /></label>
      <section v-if="config.type === 'records' && metadata" class="grid gap-1">
        <h3 class="text-sm">{{ uiText('analyticsColumns') }}</h3>
        <DisplayFieldsPicker
          :metadata="metadata"
          table
          with-related
          include-rich-text
          :model-value="config.columns ?? []"
          @update:model-value="config.columns = $event"
        />
      </section>
      <label
        v-if="presets.data.value?.items.length && !(scopeObject && config.type === 'activity')"
        class="grid gap-1 text-sm"
      >
        {{ uiText('analyticsSmartFilter') }}
        <USelect
          :model-value="config.presetId ?? 'none'"
          :items="[
            { value: 'none', label: uiText('analyticsNoPreset') },
            ...presets.data.value.items.map((p) => ({ value: p.id, label: p.name })),
          ]"
          @update:model-value="config.presetId = $event === 'none' ? undefined : $event"
        />
      </label>
      <FilterBuilder
        v-if="metadata && !(scopeObject && config.type === 'activity')"
        :metadata="metadata"
        :model-value="config.filters ?? []"
        @update:model-value="config.filters = $event"
      />
      <p v-if="scopeObject" class="text-xs text-muted">
        {{ uiText('analyticsDataIsLimitedToTheCurrentRecord') }}
      </p>
      <div class="flex gap-2">
        <UButton :disabled="!valid" @click="save">{{ uiText('apply') }}</UButton
        ><UButton color="neutral" variant="ghost" @click="emit('cancel')">{{
          uiText('cancel')
        }}</UButton>
      </div>
    </div>
    <aside class="analytics-settings__preview" :aria-label="uiText('analyticsWidgetPreview')">
      <h4 class="mb-3 text-sm font-medium">{{ uiText('preview') }}</h4>
      <div class="data-surface overflow-hidden" :style="{ height: `${widgetHeight(height)}px` }">
        <AnalyticsWidget
          v-if="valid && (!scopeObject || previewScope)"
          :widget="preview"
          :scope="previewScope"
        />
        <p v-else class="p-4 text-sm text-muted">
          {{
            scopeObject && !previewScope
              ? uiText('analyticsOpenARecordToPreviewItIn')
              : uiText('analyticsSelectASourceAndMetric')
          }}
        </p>
      </div>
    </aside>
  </div>
</template>
<style scoped>
.analytics-settings {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
  align-items: start;
  gap: 24px;
}
.analytics-settings__preview {
  position: sticky;
  top: 0;
  min-width: 0;
}
</style>
