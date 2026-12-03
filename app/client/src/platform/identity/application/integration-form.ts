import type { ObjectDescriptor } from '@core/metadata/contracts';
import { commandForm } from '@core/forms/command-form';

export function integrationForm(source: ObjectDescriptor): ObjectDescriptor {
  const fields = source.fields
    .filter((field) => field.key === 'displayName' || field.type === 'image')
    .map((field) => ({
      ...field,
      required: field.type !== 'image',
      ...(field.type === 'image'
        ? { editability: 'read_only' as const, writable: false, uiEditable: false }
        : {}),
    }));
  return commandForm({ ...source, fields });
}
