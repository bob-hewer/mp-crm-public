import type { ComputedRef, InjectionKey, Ref } from 'vue';
import { inject } from 'vue';
import type { FieldSource } from './contracts';
import type { ControlDraft, DraftInput } from '@core/forms/record-draft';
import type { RollupFilterField } from './rollup-filter';
import type { CatalogSource } from './catalogs';

export interface FieldEditorContext {
  key: Ref<string>;
  label: Ref<string>;
  field: Ref<FieldSource>;
  unique: Ref<boolean>;
  uniqueAvailable: ComputedRef<boolean>;
  fieldKey: ComputedRef<string | undefined>;
  publishedOptionKeys: ComputedRef<readonly string[]>;
  catalogs: ComputedRef<readonly CatalogSource[]>;
  types: readonly { key: string; formula?: boolean }[];
  hasDefault: Ref<boolean>;
  defaultInput: Ref<DraftInput>;
  defaultControls: Ref<ControlDraft | undefined>;
  defaultError: Ref<string>;
  inputErrors: Ref<Partial<Record<'label' | 'key' | 'path' | 'filter' | 'formula', string>>>;
  typeSettingsValid: Ref<boolean>;
  derived: ComputedRef<boolean>;
  computedField: ComputedRef<boolean>;
  formulaAllowed: ComputedRef<boolean>;
  expressionType: Ref<string | undefined>;
  expressionResultLocked: ComputedRef<string | undefined>;
  formulaFields: ComputedRef<readonly { value: string; label: string; type?: string }[]>;
  calculationFilterFields: ComputedRef<readonly RollupFilterField[]>;
  calculationFilterValid: Ref<boolean>;
  calculationPaths: ComputedRef<readonly { value: string; label: string }[]>;
  calculationResultType: ComputedRef<string>;
  calculation: ComputedRef<Record<string, unknown>>;
  presentation: ComputedRef<Record<string, unknown>>;
  t: (key: string) => string;
  canEdit: (path: string) => boolean;
  changedType: (type: string) => void;
  resetDefaultInput: () => void;
  setEditability: (value: unknown) => void;
  setFormula: (enabled: boolean) => void;
  setExpression: (value: string) => void;
  setCalculation: (name: string, value: unknown) => void;
  setPresentation: (name: 'copyable' | 'inlineEditable', value: boolean) => void;
}

export const fieldEditorContext: InjectionKey<FieldEditorContext> = Symbol('fieldEditorContext');

export function useFieldEditorContext(): FieldEditorContext {
  const value = inject(fieldEditorContext);
  if (!value) throw new Error('Field editor context is missing');
  return value;
}
