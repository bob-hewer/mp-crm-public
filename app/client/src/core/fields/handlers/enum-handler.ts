import type { FieldContext, FieldHandler } from '../contracts';
import { FieldInputError } from '../contracts';
import { systemOptionLabel } from '@core/i18n/option-labels';
import { fieldTextForLocale } from '@core/i18n/ui-text';
export interface EnumOption {
  id?: string;
  key: string;
  label: string;
  order?: number;
  active?: boolean;
  color?: string;
  icon?: string;
  description?: string;
}
export function enumOptions(config: Record<string, unknown>): EnumOption[] {
  if (!Array.isArray(config['options'])) return [];
  return config['options'].flatMap((item: unknown) => {
    if (typeof item === 'string') return [{ key: item, label: item }];
    if (!item || typeof item !== 'object' || !('key' in item) || typeof item.key !== 'string')
      return [];
    return [
      {
        key: item.key,
        label: 'label' in item && typeof item.label === 'string' ? item.label : item.key,
        ...('id' in item && typeof item.id === 'string' ? { id: item.id } : {}),
        ...('order' in item && typeof item.order === 'number' ? { order: item.order } : {}),
        ...('active' in item && typeof item.active === 'boolean' ? { active: item.active } : {}),
        ...('color' in item && typeof item.color === 'string' && /^#[0-9a-f]{6}$/i.test(item.color)
          ? { color: item.color }
          : {}),
        ...('icon' in item && typeof item.icon === 'string' ? { icon: item.icon } : {}),
        ...('description' in item && typeof item.description === 'string'
          ? { description: item.description }
          : {}),
      },
    ];
  });
}
export class EnumHandler implements FieldHandler {
  toInput(value: unknown): string {
    return typeof value === 'string' ? value : '';
  }
  fromInput(value: string | boolean, context: FieldContext): string {
    if (
      typeof value !== 'string' ||
      !enumOptions(context.field.config).some((option) => option.key === value)
    )
      throw new FieldInputError('invalidOption');
    return value;
  }
  format(value: unknown, context: FieldContext): string {
    if (typeof value !== 'string') return '';
    const option = enumOptions(context.field.config).find((item) => item.key === value);
    if (!option) return value;
    return systemOptionLabel(context.objectKey, context.field.key, value, option.label, (key) =>
      fieldTextForLocale(context.locale, key),
    );
  }
}
