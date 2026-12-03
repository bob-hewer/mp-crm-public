import type { FieldDescriptor } from './contracts';

/** Envelope identities have scalar storage while using the ordinary reference picker. */
export function fieldReferenceTarget(
  field: Pick<FieldDescriptor, 'storage' | 'config'>,
): string | undefined {
  const target = field.config['referenceTarget'];
  return field.storage === 'envelope' && typeof target === 'string' ? target : undefined;
}
