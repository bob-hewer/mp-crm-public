import type { Component } from 'vue';
import source from '@resources/forms/FieldEditor/composition.json';
import FieldGeneralSettings from '../views/field-editor/FieldGeneralSettings.vue';
import FieldFormulaSettings from '../views/field-editor/FieldFormulaSettings.vue';
import FieldCalculationSettings from '../views/field-editor/FieldCalculationSettings.vue';
import FieldStorageSettings from '../views/field-editor/FieldStorageSettings.vue';
import FieldTypeSettings from '../views/field-editor/FieldTypeSettings.vue';
import FieldDefaultSettings from '../views/field-editor/FieldDefaultSettings.vue';

const registry: Readonly<Record<string, Component>> = {
  general: FieldGeneralSettings,
  formula: FieldFormulaSettings,
  calculation: FieldCalculationSettings,
  storage: FieldStorageSettings,
  typeConfig: FieldTypeSettings,
  defaultValue: FieldDefaultSettings,
};

const compositions: Readonly<Record<string, readonly string[]>> = source;

/** Resource IDs resolve only through this trusted registry; resources never name import paths. */
export function fieldEditorComposition(type: string): readonly Component[] {
  const ids = compositions[type] ?? compositions['default'];
  if (!ids) throw new Error('FieldEditor default composition is missing');
  return ids.map((id) => {
    const component = registry[id];
    if (!component) throw new Error(`Unknown FieldEditor section: ${id}`);
    return component;
  });
}
