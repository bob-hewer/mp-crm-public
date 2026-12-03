<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch, useTemplateRef } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { useRouter } from 'vue-router';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import type { Filter } from '@core/records/contracts';
import { requireInjection } from '@core/runtime/injection';
import { fieldsPort, recordsPort, metadataPort } from '@core/runtime/ports';
import { useObject } from '@core/records/use-record-queries';
import { useViewActivity } from '@core/runtime/view-activity';
import RecordTable from '@core/records/views/RecordTable.vue';
import RelatedDisplayProjection from '@core/relations/views/RelatedDisplayProjection.vue';
import { layoutFields } from '@core/layouts/contracts';
import RecordFeed from '@core/collaboration/RecordFeed.vue';
import PaginationBar from '@core/ui/PaginationBar.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useLabels } from '@core/i18n/use-labels';
import { recordOpenRoute } from '@core/routing/routes';
import { metricFilterRoute } from '@core/filters/metric-filter-route';
import MetricValue from './MetricValue.vue';
import { analyticsFields } from './analytics-field-paths';
import AnalyticsChart from './AnalyticsChart.vue';
import { aggregateResultField } from '@core/presentation/aggregate';
import type { AggregateOperation } from '@core/presentation/aggregate';
import { configuredFieldDescriptor } from '@core/fields/configured-field';
import { TemporalHandler } from '@core/fields/handlers/temporal-handler';
import { dynamicRefreshInterval } from '@core/filters/live-condition';
import { useWidgetPresets } from './use-widget-preset';
const uiText = useUiText();
const props = defineProps<{
  widget: LayoutWidget;
  scope?: { objectKey: string; recordId: string };
}>();
const emit = defineEmits<{ open: [objectKey: string, recordId: string] }>();
const api = requireInjection(recordsPort);
const metadataApi = requireInjection(metadataPort);
const fields = requireInjection(fieldsPort);
const active = useViewActivity();
const router = useRouter();
const labels = useLabels();
const config = computed(() => props.widget.analytics);
const key = computed(() => config.value?.objectKey ?? '');
const metadata = useObject(key);
const relatedCatalogue = useQuery({
  queryKey: ['metadata', 'catalogue'],
  enabled: computed(
    () =>
      active() && [config.value?.field, config.value?.groupBy].some((path) => path?.includes('.')),
  ),
  queryFn: ({ signal }) => metadataApi.catalogue(signal),
});
const descriptors = computed(() => {
  const source = metadata.data.value;
  return new Map(
    (source
      ? analyticsFields(source, relatedCatalogue.data.value?.objects ?? [], labels.field)
      : []
    ).map((item) => [item.value, item.field]),
  );
});
function descriptor(path?: string) {
  return path ? descriptors.value.get(path) : undefined;
}
const presets = useWidgetPresets(metadata.data, () => Boolean(config.value?.presetId));
const preset = computed(() =>
  presets.data.value?.items.find((p) => p.id === config.value?.presetId),
);
const baseFilters = computed(() => [
  ...(config.value?.filters ?? []),
  ...(preset.value?.filters ?? []),
]);
const offset = ref(0);
const filters = computed<Filter[]>(() => [
  ...baseFilters.value,
  ...(props.scope && config.value?.relationField
    ? [{ field: config.value.relationField, op: 'has' as const, value: props.scope }]
    : []),
]);
const scopeError = computed(
  () =>
    props.scope &&
    config.value?.type !== 'activity' &&
    !config.value?.relationField &&
    key.value !== props.scope.objectKey,
);
const ready = computed(
  () =>
    active() &&
    Boolean(metadata.data.value) &&
    !scopeError.value &&
    (!config.value?.presetId || !!preset.value),
);
const refreshInterval = computed(() =>
  dynamicRefreshInterval(filters.value, metadata.data.value?.fields),
);
const request = computed(() => ({
  aggregate: config.value?.aggregate ?? 'count',
  field: (config.value?.aggregate ?? 'count') === 'count' ? undefined : config.value?.field,
  groupBy: config.value?.type === 'chart' ? config.value.groupBy : undefined,
  filters: baseFilters.value,
  scope: props.scope ? { ...props.scope, relationField: config.value?.relationField } : undefined,
}));
const aggregate = useQuery({
  queryKey: computed(() => ['records', key.value, 'aggregate', request.value]),
  queryFn: ({ signal }) => api.aggregate(key.value, request.value, signal),
  refetchInterval: refreshInterval,
  enabled: computed(
    () =>
      ready.value &&
      !config.value?.pipelineMetric &&
      ['metric', 'chart'].includes(config.value?.type ?? ''),
  ),
});
const pipelineRequest = computed(() =>
  config.value?.pipelineMetric
    ? {
        ...config.value.pipelineMetric,
        groupByStage: config.value.type === 'chart',
        filters: request.value.filters,
        scope: request.value.scope,
      }
    : undefined,
);
const pipelineMetric = useQuery({
  queryKey: computed(() => ['records', key.value, 'pipeline-metric', pipelineRequest.value]),
  queryFn: ({ signal }) => api.pipelineMetric(key.value, pipelineRequest.value!, signal),
  enabled: computed(
    () =>
      ready.value &&
      Boolean(pipelineRequest.value) &&
      ['metric', 'chart'].includes(config.value?.type ?? ''),
  ),
  refetchInterval: (query) =>
    refreshInterval.value ||
    (config.value?.pipelineMetric?.operation !== 'transition_count' &&
    query.state.data?.items.some((item) => item.openVisits > 0)
      ? 60_000
      : false),
});
const page = useQuery({
  queryKey: computed(() => [
    'records',
    key.value,
    'widget-table',
    filters.value,
    offset.value,
    props.scope,
  ]),
  queryFn: async ({ signal }) => {
    if (props.scope && !config.value?.relationField) {
      const result = await api.aggregate(
        key.value,
        { aggregate: 'count', filters: filters.value, scope: props.scope },
        signal,
      );
      const matches = result.items[0]?.value === '1';
      const items = matches ? [await api.get(key.value, props.scope.recordId, signal)] : [];
      return {
        items,
        total: items.length,
        layout: await metadataApi.layout(key.value, 'list', signal),
      };
    }
    return api.page(key.value, { limit: 20, offset: offset.value, filters: filters.value }, signal);
  },
  enabled: computed(() => ready.value && config.value?.type === 'records'),
  refetchInterval: refreshInterval,
});
const displayKeys = computed(
  () => config.value?.columns ?? (page.data.value ? layoutFields(page.data.value.layout) : []),
);
const relatedProjection =
  useTemplateRef<InstanceType<typeof RelatedDisplayProjection>>('relatedProjection');
const activity = useQuery({
  queryKey: computed(() => ['records', key.value, 'widget-activity', filters.value]),
  queryFn: ({ signal }) => api.activity(key.value, filters.value, signal),
  enabled: computed(() => ready.value && config.value?.type === 'activity' && !props.scope),
  refetchInterval: refreshInterval,
});
watch(filters, () => {
  offset.value = 0;
});
const rows = computed(() => {
  if (!config.value?.pipelineMetric) return aggregate.data.value?.items ?? [];
  const data = pipelineMetric.data.value;
  return [...(data?.items ?? [])].sort(
    (a, b) =>
      (data?.stageOrder.indexOf(a.group ?? '') ?? -1) -
      (data?.stageOrder.indexOf(b.group ?? '') ?? -1),
  );
});
const operation = computed<AggregateOperation>(() => {
  const metric = config.value?.pipelineMetric;
  if (!metric) return config.value?.aggregate ?? 'count';
  return metric.operation === 'transition_count'
    ? 'count'
    : metric.operation === 'stage_duration_avg'
      ? 'avg'
      : 'sum';
});
const resultField = computed(() =>
  config.value?.pipelineMetric
    ? configuredFieldDescriptor('pipelineMetric', {
        type: operation.value === 'count' ? 'integer' : 'duration',
      })
    : descriptor(config.value?.field),
);
const snapshotField = configuredFieldDescriptor('snapshot', { type: 'datetime' });
const temporal = new TemporalHandler('datetime');
const drawable = computed(() =>
  rows.value.every((row) => row.value === null || Number.isFinite(Number(row.value))),
);
const negative = computed(() => rows.value.some((row) => Number(row.value) < 0));
function valueText(value: string | null | undefined) {
  if (value == null) return translateUi('analyticsNoData');
  const field = aggregateResultField(operation.value, resultField.value);
  return field
    ? fields.resolve(field).handler.format(value, {
        field,
        locale: labels.locale.value,
        timeZone: labels.timeZone.value,
      })
    : String(value);
}
const chartItems = computed(() =>
  rows.value.map((row) => ({
    label: groupLabel(row.group),
    value: row.value === null ? null : Number(row.value),
    text: valueText(row.value),
  })),
);
function groupLabel(value: string | null) {
  if (value === null) return translateUi('filterEmpty');
  if (config.value?.pipelineMetric) return pipelineMetric.data.value?.stageLabels[value] ?? value;
  const field = descriptor(config.value?.groupBy);
  if (!field) return value;
  return fields
    .resolve(field)
    .handler.format(field.resultType === 'boolean' ? value.toLowerCase() === 'true' : value, {
      field,
      objectKey: config.value?.objectKey,
      locale: labels.locale.value,
      timeZone: labels.timeZone.value,
    });
}
const canDrill = computed(
  () =>
    ready.value &&
    !presets.error.value &&
    !config.value?.pipelineMetric &&
    (config.value?.type !== 'chart' || descriptor(config.value.groupBy)?.query.filter === true) &&
    (!props.scope || !!config.value?.relationField),
);
function drill(index?: number) {
  if (!canDrill.value) return;
  const conditions = [...filters.value];
  let title = props.widget.title || labels.entity(key.value);
  if (index !== undefined) {
    const row = rows.value[index],
      field = config.value?.groupBy;
    if (!row || !field) return;
    const type = descriptor(field)?.resultType;
    const value =
      type === 'boolean'
        ? row.group === 'true'
        : type === 'integer' || type === 'duration'
          ? Number(row.group)
          : row.group;
    const [relationKey, child] = field.split('.');
    const relatedGroup =
      child &&
      metadata.data.value?.relations.some(
        (item) => item.field === relationKey && item.cardinality === 'many',
      )
        ? { relatedGroup: true as const }
        : {};
    conditions.push(
      row.group === null
        ? { field, op: 'is_null', ...relatedGroup }
        : { field, op: 'eq', value, ...relatedGroup },
    );
    title += ' · ' + groupLabel(row.group);
  }
  void router.push(metricFilterRoute(key.value, title, conditions));
}
function open(id: string) {
  emit('open', key.value, id);
  if (!props.scope) void router.push(recordOpenRoute(key.value, id));
}
const error = computed(
  () =>
    metadata.error.value ??
    (config.value?.presetId && (!preset.value || presets.error.value)
      ? (presets.error.value ??
        (presets.data.value
          ? new Error(translateUi('analyticsSmartFilterNoLongerAvailable'))
          : undefined))
      : undefined) ??
    (config.value?.type === 'records'
      ? page.error.value
      : config.value?.type === 'activity'
        ? activity.error.value
        : config.value?.pipelineMetric
          ? pipelineMetric.error.value
          : aggregate.error.value),
);
function retry() {
  if (config.value?.presetId) void presets.refetch();
  void metadata.refetch();
  if (config.value?.type === 'records') void page.refetch();
  else if (config.value?.type === 'activity' && !props.scope) void activity.refetch();
  else if (config.value?.pipelineMetric) void pipelineMetric.refetch();
  else if (config.value?.type !== 'activity') void aggregate.refetch();
}
function dateTime(value: string) {
  return temporal.format(value, {
    field: snapshotField,
    locale: labels.locale.value,
    timeZone: labels.timeZone.value,
  });
}
</script>
<template>
  <section
    class="analytics-widget"
    :class="{
      'analytics-widget--short': widget.height === 0.5 && !widget.hideTitle,
      'analytics-widget--records': config?.type === 'records',
    }"
  >
    <h3 v-if="!widget.hideTitle" class="text-sm font-semibold">
      {{ widget.title || (key ? labels.entity(key) : uiText('analyticsWidget')) }}
    </h3>
    <ErrorState v-if="error" :error="error" @retry="retry" />
    <p v-else-if="!config || scopeError" class="text-sm text-muted">
      {{ uiText('analyticsSourceUnavailableCheckTheObjectAndRelation') }}
    </p>
    <p
      v-else-if="
        !metadata.data.value ||
        (config.presetId && !preset) ||
        (aggregate.isFetching.value && !aggregate.data.value) ||
        (pipelineMetric.isFetching.value && !pipelineMetric.data.value) ||
        (page.isFetching.value && !page.data.value) ||
        (activity.isFetching.value && !activity.data.value)
      "
      class="text-sm text-muted"
    >
      {{ uiText('loading') }}
    </p>
    <div
      v-else-if="config.type === 'metric'"
      class="analytics-widget__metric"
      :style="{ color: config.textColor, textAlign: config.alignment ?? 'left' }"
    >
      <button
        v-if="canDrill"
        class="w-full cursor-pointer text-inherit"
        :aria-label="uiText('analyticsOpenRecords') + (widget.title || labels.entity(key))"
        @click="drill()"
      >
        <MetricValue :text="valueText(rows[0]?.value)" :alignment="config.alignment" />
      </button>
      <MetricValue v-else :text="valueText(rows[0]?.value)" :alignment="config.alignment" />
    </div>
    <template v-else-if="config.type === 'chart'">
      <p v-if="!rows.length" class="text-sm text-muted">{{ uiText('analyticsNoData') }}</p>
      <template v-else-if="!drawable || (config.chart === 'donut' && negative)">
        <p class="text-sm text-muted">
          {{ uiText('analyticsTheseValuesCannotBeDisplayedWithThis') }}
        </p>
        <ul class="analytics-widget__values">
          <li v-for="item in chartItems" :key="item.label">{{ item.label }}: {{ item.text }}</li>
        </ul>
      </template>
      <AnalyticsChart
        v-else
        @select="drill"
        :interactive="canDrill"
        :items="chartItems"
        :chart="config.chart"
        :legend="config.legend"
      />
      <p v-if="aggregate.data.value?.truncated" class="text-xs text-muted">
        {{ uiText('analyticsShowingTheFirst100GroupsNarrowYour') }}
      </p>
    </template>
    <template v-else-if="config.type === 'records' && page.data.value && metadata.data.value">
      <RelatedDisplayProjection
        v-if="displayKeys.some((key) => key.includes('.'))"
        ref="relatedProjection"
        :metadata="metadata.data.value"
        :rows="page.data.value.items"
        :keys="displayKeys"
        :active="active()"
      />
      <RecordTable
        class="analytics-widget__table"
        :metadata="metadata.data.value"
        :records="page.data.value.items"
        :layout="page.data.value.layout"
        :column-keys="displayKeys"
        :related-fields="relatedProjection?.fields"
        :related-records="relatedProjection?.records"
        :sortable="false"
        @open="open"
      />
      <PaginationBar
        class="analytics-widget__pagination"
        v-if="!scope || config.relationField"
        :total="page.data.value.total"
        :limit="20"
        :offset="offset"
        @change="offset = $event"
      />
    </template>
    <RecordFeed
      v-else-if="config.type === 'activity' && scope && metadata.data.value"
      :object-key="scope.objectKey"
      :record-id="scope.recordId"
      :metadata="metadata.data.value"
    />
    <template v-else-if="config.type === 'activity'">
      <p v-if="!activity.data.value?.items.length" class="text-sm text-muted">
        {{ uiText('analyticsNoVisibleChangesInTheLast50') }}
      </p>
      <button
        v-for="entry in activity.data.value?.items"
        :key="entry.id"
        type="button"
        class="analytics-activity"
        @click="open(entry.recordId)"
      >
        <time>{{ dateTime(entry.createdAt) }}</time
        ><span>{{ entry.fields.map((field) => labels.field(key, field)).join(', ') }}</span>
      </button>
    </template>
    <div
      v-if="
        config?.type === 'chart' && config.pipelineMetric && pipelineMetric.data.value && !error
      "
      class="text-xs text-muted"
    >
      <p v-if="!pipelineMetric.data.value.historyAvailable">
        {{ uiText('analyticsHistoryIsNotAvailableYetEarlierDurations') }}
      </p>
      <template v-else>
        <p>
          {{
            pipelineMetric.data.value.unit === 'seconds'
              ? uiText('seconds')
              : uiText('automationsTransitions')
          }}
          · {{ rows.reduce((count, row) => count + row.rows, 0) }}
          {{ uiText('analyticsObservationsAcross') }}
          {{ dateTime(pipelineMetric.data.value.snapshot) }}
        </p>
        <p v-if="!pipelineMetric.data.value.historyComplete">
          {{ uiText('analyticsHistoryIsIncompleteOnlyObservedEventsAre') }}
        </p>
        <p v-if="pipelineMetric.data.value.baselineRecords">
          {{ pipelineMetric.data.value.baselineRecords }}
          {{ uiText('analyticsRecordsHaveBeenTrackedSinceThePipeline') }}
          <span v-if="pipelineMetric.data.value.unit === 'seconds'">{{
            uiText('analyticsIncompleteIntervalsAreExcludedFromTheTotal')
          }}</span>
        </p>
        <p v-if="pipelineMetric.data.value.recordCount > pipelineMetric.data.value.trackedRecords">
          {{ uiText('analyticsFor') }}
          {{ pipelineMetric.data.value.recordCount - pipelineMetric.data.value.trackedRecords }}
          {{ uiText('analyticsRecordsNoHistoryIsAvailable') }}
        </p>
      </template>
    </div>
  </section>
</template>
<style scoped>
.analytics-widget {
  height: 100%;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow: auto;
  padding: 12px;
}
.analytics-widget--short {
  flex-direction: row;
  align-items: center;
  padding: 4px 8px;
  gap: 8px;
}
.analytics-widget--records {
  padding: 4px 0;
  overflow: hidden;
}
.analytics-widget__table {
  flex: 0 1 auto;
  min-width: 0;
  min-height: 0;
}
.analytics-widget__pagination {
  flex: none;
  padding-block: 0;
}
.analytics-widget--short > h3 {
  flex: 0 1 45%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.analytics-widget--short .analytics-widget__metric {
  flex: 1;
  min-width: 0;
  align-self: stretch;
}
.analytics-widget__metric {
  position: relative;
  flex: 1;
  min-height: 0;
  min-width: 0;
}
.analytics-widget__metric :deep(svg) {
  position: absolute;
  inset: 0;
}
.analytics-widget > h3 {
  flex: none;
}
.analytics-widget__values {
  overflow: auto;
}
.analytics-activity {
  display: grid;
  grid-template-columns: auto 1fr;
  text-align: left;
  gap: 12px;
  border-bottom: 1px solid var(--ui-border);
  padding: 8px 0;
  font-size: 12px;
}
</style>
