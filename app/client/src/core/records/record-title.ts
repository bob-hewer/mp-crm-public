import type { RecordEnvelope } from './contracts';
export function recordTitle(record: RecordEnvelope, titleField: string | null | undefined): string {
  if (record.referenceLabel) return record.referenceLabel;
  const value = titleField ? record.values[titleField] : undefined;
  return typeof value === 'string' && value.trim().length > 0 ? value : record.id;
}
