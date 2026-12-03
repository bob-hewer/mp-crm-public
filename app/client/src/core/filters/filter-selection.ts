import type { Filter } from '@core/records/contracts';

export interface ActivePreset {
  id: string;
  name: string;
  filters: Filter[];
}
export interface FilterSelection {
  manual: Filter[];
  active: ActivePreset[];
}
export function togglePreset(
  selection: FilterSelection,
  preset: ActivePreset,
  incremental: boolean,
): FilterSelection {
  if (selection.active.some((item) => item.id === preset.id))
    return { ...selection, active: selection.active.filter((item) => item.id !== preset.id) };
  return {
    manual: incremental ? selection.manual : [],
    active: [...(incremental ? selection.active : []), preset],
  };
}
export function selectionFilters(selection: FilterSelection): Filter[] {
  return [...selection.manual, ...selection.active.flatMap((item) => item.filters)];
}
