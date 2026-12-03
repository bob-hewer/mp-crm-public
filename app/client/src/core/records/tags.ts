import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from './contracts';

export const tagObjectKey = 'Tag';

export function sharedTagRelation(metadata?: ObjectDescriptor) {
  return metadata?.relations.find(
    (relation) => relation.sharedTags && relation.relatedObjects.includes(tagObjectKey),
  );
}

export function tagColor(record: RecordEnvelope) {
  const value = record.referencePresentation?.color ?? record.values['color'];
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
}
