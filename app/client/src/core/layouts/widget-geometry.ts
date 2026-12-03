import type { LayoutWidget } from './widget-contracts';

/** Widget spacing adapts to the library's md controls; controls keep their own sizing. */
export const WIDGET_GAP = 8;
export const WIDGET_HALF_UNIT = 46;
export const WIDGET_UNIT_PITCH = 108;
export const WIDGET_INTERNAL_GAP = 4;
export const WIDGET_CONTROL_HEIGHT = 32;
export const WIDGET_FOOTER_HEIGHT = 24;
export const WIDGET_SIZES = [0.5, 1, 2, 3, 4] as const;
export const ANALYTICS_WIDGET_SIZES = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4] as const;
export function widgetHeight(units: number): number {
  return units * WIDGET_UNIT_PITCH - WIDGET_GAP;
}
export function groupCapacity(units: number): number {
  return Math.max(0, 3 * units - 2);
}
export function snapWidgetHeight(units: number, allowInline = false, analytics = false): number {
  if (analytics) return Math.max(0.5, Math.min(4, Math.round(units * 2) / 2));
  return allowInline && units < 0.75 ? 0.5 : Math.max(1, Math.min(4, Math.round(units)));
}
export function stepWidgetHeight(
  units: number,
  direction: number,
  allowInline = false,
  analytics = false,
): number {
  const sizes: readonly number[] = analytics
    ? ANALYTICS_WIDGET_SIZES
    : allowInline
      ? WIDGET_SIZES
      : WIDGET_SIZES.slice(1);
  const current = snapWidgetHeight(units, allowInline, analytics);
  return sizes[Math.max(0, Math.min(sizes.length - 1, sizes.indexOf(current) + direction))]!;
}
export function widgetSizes(widget: LayoutWidget, collection = false): readonly number[] {
  if (widget.kind === 'analytics') return ANALYTICS_WIDGET_SIZES;
  return widget.kind === 'field' && !collection ? WIDGET_SIZES : WIDGET_SIZES.slice(1);
}
