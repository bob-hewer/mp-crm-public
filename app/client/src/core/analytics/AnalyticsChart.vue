<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    items: { label: string; value: number | null; text: string }[];
    chart?: 'bar' | 'column' | 'line' | 'donut';
    legend?: 'hover' | 'below';
    interactive?: boolean;
  }>(),
  { chart: 'bar', legend: 'hover' },
);
const emit = defineEmits<{ select: [index: number] }>();
const plot = ref<HTMLElement>();
const width = ref(300);
const height = ref(160);
let observer: ResizeObserver | undefined;
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (!entry) return;
    width.value = Math.max(1, entry.contentRect.width);
    height.value = Math.max(1, entry.contentRect.height);
  });
  if (plot.value) observer.observe(plot.value);
});
onBeforeUnmount(() => observer?.disconnect());
const selected = ref<number>();
const tooltip = ref<HTMLElement>();
const anchor = ref({ x: 0, y: 0 });
const tooltipSize = ref({ width: 0, height: 0 });
let tooltipObserver: ResizeObserver | undefined;
onMounted(() => {
  tooltipObserver = new ResizeObserver(([entry]) => {
    if (entry)
      tooltipSize.value = { width: entry.target.clientWidth, height: entry.target.clientHeight };
  });
  if (tooltip.value) tooltipObserver.observe(tooltip.value);
});
onBeforeUnmount(() => tooltipObserver?.disconnect());
function point(event: PointerEvent, index: number) {
  const bounds = plot.value?.getBoundingClientRect();
  if (!bounds) return;
  selected.value = index;
  anchor.value = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
}
function focus(event: FocusEvent, index: number) {
  const bounds = plot.value?.getBoundingClientRect();
  const target = event.currentTarget as SVGGraphicsElement;
  if (!target.matches(':focus-visible')) return;
  const item = target.getBoundingClientRect();
  if (!bounds) return;
  selected.value = index;
  anchor.value = { x: item.left + item.width / 2 - bounds.left, y: item.top - bounds.top };
}
const tooltipPosition = computed(() => {
  const gap = 12;
  const { x, y } = anchor.value;
  const { width: w, height: h } = tooltipSize.value;
  return {
    left: `${Math.max(4, Math.min(x + gap + w > width.value ? x - w - gap : x + gap, width.value - w - 4))}px`,
    top: `${Math.max(4, Math.min(y + gap + h > height.value ? y - h - gap : y + gap, height.value - h - 4))}px`,
  };
});
const active = computed(() => props.items[selected.value ?? -1]);
const colors = ['#6366f1', '#06b6d4', '#f59e0b', '#10b981', '#ec4899', '#8b5cf6'];
const color = (index: number) => colors[index % colors.length];
const minimum = computed(() => Math.min(0, ...props.items.map((item) => item.value ?? 0)));
const maximum = computed(() => Math.max(0, ...props.items.map((item) => item.value ?? 0)));
const range = computed(() => maximum.value - minimum.value || 1);
const pad = computed(() => Math.min(6, width.value / 10, height.value / 10));
const plotWidth = computed(() => width.value - 2 * pad.value);
const plotHeight = computed(() => height.value - 2 * pad.value);
const x = (value: number) => pad.value + ((value - minimum.value) / range.value) * plotWidth.value;
const y = (value: number) => pad.value + ((maximum.value - value) / range.value) * plotHeight.value;
const points = computed(() =>
  props.items.map((item, index) => ({
    x: pad.value + ((index + 0.5) / props.items.length) * plotWidth.value,
    y: y(item.value ?? 0),
  })),
);
const lines = computed(() => {
  const paths: string[][] = [[]];
  props.items.forEach((item, index) => {
    if (item.value === null) paths.push([]);
    else paths.at(-1)!.push(`${points.value[index]!.x},${points.value[index]!.y}`);
  });
  return paths.filter((path) => path.length).map((path) => path.join(' '));
});
const radius = computed(() => Math.max(0, Math.min(plotWidth.value, plotHeight.value) / 2));
const slices = computed(() => {
  const sum = props.items.reduce((total, item) => total + Math.max(0, item.value ?? 0), 0);
  let offset = 0;
  return props.items.map((item) => {
    const length = sum ? (Math.max(0, item.value ?? 0) / sum) * 100 : 0;
    const slice = { length, offset };
    offset += length;
    return slice;
  });
});
const title = computed(
  () =>
    ({
      bar: translateUi('analyticsHorizontalBarChart'),
      column: translateUi('analyticsVerticalBarChart'),
      line: translateUi('analyticsLineChart'),
      donut: translateUi('analyticsDoughnutChart'),
    })[props.chart],
);
</script>
<template>
  <div class="analytics-chart">
    <div ref="plot" class="analytics-chart__plot">
      <svg
        :viewBox="`0 0 ${width} ${height}`"
        :role="interactive ? 'group' : 'img'"
        :aria-label="title"
      >
        <template v-if="chart === 'line'">
          <line :x1="pad" :x2="width - pad" :y1="y(0)" :y2="y(0)" class="chart-axis" />
          <polyline
            v-for="(line, index) in lines"
            :key="index"
            :points="line"
            fill="none"
            stroke="var(--ui-primary)"
            stroke-width="2"
          />
        </template>
        <line
          v-if="chart === 'bar'"
          :x1="x(0)"
          :x2="x(0)"
          :y1="pad"
          :y2="height - pad"
          class="chart-axis"
        />
        <line
          v-if="chart === 'column'"
          :x1="pad"
          :x2="width - pad"
          :y1="y(0)"
          :y2="y(0)"
          class="chart-axis"
        />
        <g
          v-for="(item, index) in items"
          :key="index"
          tabindex="0"
          :role="interactive ? 'button' : undefined"
          :aria-label="`${item.label}: ${item.text}`"
          @pointerenter="point($event, index)"
          @pointermove="point($event, index)"
          @pointerleave="selected = undefined"
          @click="emit('select', index)"
          @keydown.enter.prevent="emit('select', index)"
          @keydown.space.prevent="emit('select', index)"
          @focus="focus($event, index)"
          @blur="selected = undefined"
        >
          <rect
            v-if="chart === 'bar'"
            :x="Math.min(x(0), x(item.value ?? 0))"
            :y="pad + ((index + 0.15) / items.length) * plotHeight"
            :width="Math.max(item.value === null ? 0 : 1, Math.abs(x(item.value ?? 0) - x(0)))"
            :height="(plotHeight / items.length) * 0.7"
            :fill="color(index)"
          />
          <rect
            v-else-if="chart === 'column'"
            :x="pad + ((index + 0.15) / items.length) * plotWidth"
            :y="Math.min(y(0), y(item.value ?? 0))"
            :width="(plotWidth / items.length) * 0.7"
            :height="Math.max(item.value === null ? 0 : 1, Math.abs(y(item.value ?? 0) - y(0)))"
            :fill="color(index)"
          />
          <circle
            v-else-if="chart === 'line' && item.value !== null"
            :cx="points[index]!.x"
            :cy="points[index]!.y"
            :r="Math.min(4, pad)"
            :fill="color(index)"
          />
          <circle
            v-else-if="chart === 'donut' && slices[index]!.length"
            :cx="width / 2"
            :cy="height / 2"
            :r="radius * 0.72"
            fill="none"
            :stroke="color(index)"
            :stroke-width="radius * 0.5"
            pathLength="100"
            :stroke-dasharray="`${slices[index]!.length} ${100 - slices[index]!.length}`"
            :stroke-dashoffset="-slices[index]!.offset"
            :transform="`rotate(-90 ${width / 2} ${height / 2})`"
          />
        </g>
      </svg>
      <div
        ref="tooltip"
        v-show="legend === 'hover' && active"
        class="analytics-chart__tooltip"
        role="tooltip"
        :style="tooltipPosition"
      >
        <span>{{ active?.label }}</span
        ><strong>{{ active?.text }}</strong>
      </div>
    </div>
    <ul
      v-if="legend === 'below'"
      class="analytics-chart__legend"
      :aria-label="uiText('analyticsLegend')"
    >
      <li v-for="(item, index) in items" :key="index">
        <i :style="{ background: color(index) }" />
        <span>{{ item.label }}</span
        ><strong>{{ item.text }}</strong>
      </li>
    </ul>
  </div>
</template>
<style scoped>
.analytics-chart {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  gap: 6px;
}
.analytics-chart__plot {
  position: relative;
  flex: 1;
  min-height: 0;
  min-width: 0;
}
svg {
  display: block;
  width: 100%;
  height: 100%;
  position: absolute;
  inset: 0;
}
.chart-axis {
  stroke: var(--ui-border);
  stroke-width: 1;
}
g:focus {
  outline: none;
  filter: brightness(0.85);
}
.analytics-chart__tooltip {
  position: absolute;
  max-width: calc(100% - 8px);
  display: grid;
  padding: 6px 10px;
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--ink);
  font-size: 12px;
  box-shadow: var(--shadow-sm);
  z-index: 1;
  pointer-events: none;
  overflow-wrap: anywhere;
}
.analytics-chart__legend {
  flex: 0 1 auto;
  max-height: 35%;
  overflow: auto;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  padding: 0;
  margin: 0;
  list-style: none;
  font-size: 12px;
}
.analytics-chart__legend li {
  display: flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
}
.analytics-chart__legend span {
  overflow-wrap: anywhere;
}
.analytics-chart__legend i {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  flex: none;
}
</style>
