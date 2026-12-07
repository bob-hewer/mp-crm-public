<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, shallowRef, useTemplateRef } from 'vue';
import UTooltip from '@nuxt/ui/components/Tooltip.vue';
import { useUiText } from '@core/i18n/ui-text';
import type { ChartRenderContext } from '@tanstack/charts';
import { Chart, type ChartPoint } from '@tanstack/charts/vue';
import type { ChartType, ChartItem } from './analytics-chart-data';
import { createAnalyticsChartDefinition, type ChartDatum } from './analytics-chart-definition';

const props = defineProps<{
  items: ChartItem[];
  chart: ChartType;
  hover: boolean;
  interactive: boolean;
}>();
const emit = defineEmits<{ select: [index: number] }>();
const uiText = useUiText();
const title = computed(() =>
  uiText(
    {
      bar: 'analyticsHorizontalBarChart',
      column: 'analyticsVerticalBarChart',
      line: 'analyticsLineChart',
      donut: 'analyticsDoughnutChart',
    }[props.chart],
  ),
);
const plot = useTemplateRef<HTMLElement>('plot');
const size = shallowRef<{ width: number; height: number }>();
let observer: ResizeObserver | undefined;
let frame = 0;
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (!entry) return;
    const width = Math.max(1, entry.contentRect.width);
    const height = Math.max(1, entry.contentRect.height);
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (width !== size.value?.width || height !== size.value.height) {
        size.value = { width, height };
      }
    });
  });
  if (plot.value) observer.observe(plot.value);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  cancelAnimationFrame(frame);
});
const definition = computed(() => {
  if (!size.value) return undefined;
  const { width, height } = size.value;
  return createAnalyticsChartDefinition(
    props.items,
    props.chart,
    props.hover,
    Math.min(6, width / 10, height / 10),
  );
});

const points = shallowRef<ReadonlyMap<number, ChartPoint<ChartDatum>>>(new Map());
const focused = shallowRef<{ index: number; target: HTMLElement }>();
let interaction: ChartRenderContext<ChartDatum>['interaction'] | undefined;
const focusedWithoutMark = computed(() => {
  const index = focused.value?.index;
  return index !== undefined && !points.value.has(index) ? props.items[index] : undefined;
});
function chartRendered(context: ChartRenderContext<ChartDatum>) {
  interaction = context.interaction;
  points.value = new Map(context.scene.points.map((point) => [point.datum.itemIndex, point]));
  if (focused.value) {
    interaction.setControlledFocus(points.value.get(focused.value.index) ?? null);
  }
}
function focus(event: FocusEvent, index: number) {
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement) || !target.matches(':focus-visible')) return;
  focused.value = { index, target };
  interaction?.setControlledFocus(points.value.get(index) ?? null);
}
function blur() {
  focused.value = undefined;
  interaction?.setControlledFocus(null);
}
function select(index: number) {
  if (props.interactive) emit('select', index);
}
function selectPoint(point: ChartPoint<ChartDatum> | null) {
  if (point) select(point.datum.itemIndex);
}
</script>
<template>
  <div
    ref="plot"
    class="analytics-chart-library"
    :class="{ 'analytics-chart-library--interactive': interactive }"
  >
    <Chart
      v-if="size && definition"
      :definition="definition"
      :width="size.width"
      :height="size.height"
      :aria-label="title"
      :on-render="chartRendered"
      :on-select="selectPoint"
    >
      <template #tooltipBody="{ primaryPoint }">
        <div v-if="primaryPoint" class="analytics-chart-tooltip__content">
          <span>{{ primaryPoint.datum.label }}</span>
          <strong>{{ primaryPoint.datum.text }}</strong>
        </div>
      </template>
    </Chart>
    <!-- Source groups remain reachable even when their measures have no drawable mark. -->
    <component
      :is="interactive ? 'button' : 'span'"
      v-for="(item, index) in items"
      :key="index"
      class="analytics-chart-library__target"
      :type="interactive ? 'button' : undefined"
      :role="interactive ? undefined : 'img'"
      tabindex="0"
      :aria-label="`${item.label}: ${item.text}`"
      @focus="focus($event, index)"
      @blur="blur"
      @click="select(index)"
    />
    <UTooltip
      v-if="hover && focusedWithoutMark && focused"
      :reference="focused.target"
      open
      :content="{
        side: 'top',
        ariaLabel: `${focusedWithoutMark.label}: ${focusedWithoutMark.text}`,
      }"
      :ui="{ content: 'h-auto p-0 bg-transparent ring-0 shadow-none' }"
      @update:open="if (!$event) blur();"
    >
      <template #content>
        <div class="analytics-chart-tooltip__content">
          <span>{{ focusedWithoutMark.label }}</span>
          <strong>{{ focusedWithoutMark.text }}</strong>
        </div>
      </template>
    </UTooltip>
  </div>
</template>
<style scoped>
.analytics-chart-library {
  position: absolute;
  inset: 0;
  overflow: hidden;
}
.analytics-chart-library--interactive :deep(svg) {
  cursor: pointer;
}
.analytics-chart-library__target {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  border: 0;
  background: transparent;
  padding: 0;
}
.analytics-chart-library__target:focus-visible {
  outline: 1px solid var(--ui-primary);
  outline-offset: -1px;
}
.analytics-chart-tooltip__content {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  width: max-content;
  max-width: min(24rem, calc(100dvw - 16px), var(--analytics-tooltip-width, 24rem));
  box-sizing: border-box;
  padding: 6px 10px;
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--ink);
  box-shadow: var(--shadow-sm);
  font-size: 12px;
  line-height: 1.4;
  white-space: normal;
  overflow-wrap: anywhere;
  pointer-events: none;
}
</style>
<style>
.analytics-chart-library-tooltip {
  width: max-content;
}
[data-analytics-tooltip-compact] .analytics-chart-tooltip__content {
  grid-template-columns: repeat(2, minmax(0, max-content));
  align-items: baseline;
  column-gap: 6px;
  padding-block: 1px;
}
</style>
