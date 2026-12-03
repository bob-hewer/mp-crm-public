import type { FieldDescriptor } from '@core/metadata/contracts';
import { fieldReferenceTarget } from '@core/metadata/field-reference';
import { conditionOperators } from '@core/filters/condition-types';
import type { FieldSource } from './contracts';
import type { CatalogSource } from './catalogs';
import { configuredFieldDescriptor } from '@core/fields/configured-field';

/** Runtime projection used to reuse the canonical field editor while authoring metadata. */
export function sourceFieldDescriptor(
  key: string,
  source: FieldSource,
  catalogs: readonly CatalogSource[] = [],
): FieldDescriptor {
  const reference = source.config?.['optionSource'] as
    { kind?: string; catalogId?: string } | undefined;
  const catalog =
    reference?.kind === 'catalog'
      ? catalogs.find((item) => item.id === reference.catalogId)
      : undefined;
  const descriptor = configuredFieldDescriptor(key || 'defaultValue', {
    ...source,
    config: catalog ? { ...source.config, options: catalog.items } : (source.config ?? {}),
  });
  descriptor.filterOperators = conditionOperators(source.type);
  if (source.storage === 'envelope') {
    descriptor.editability = 'read_only';
    descriptor.configuredEditability = 'read_only';
    descriptor.writable = false;
    descriptor.uiEditable = false;
    descriptor.api.write = false;
    if (fieldReferenceTarget(descriptor))
      descriptor.filterOperators = ['eq', 'ne', 'in', 'not_in', 'is_null', 'is_not_null'];
  }
  return descriptor;
}
