import type { FilterDraft } from './filter-draft';
export interface FilterTreeDraft<TBinding = never> {
  id: string;
  logic: 'and' | 'or';
  children: (FilterDraft<TBinding> | FilterTreeDraft<TBinding>)[];
}
