import { expect, it } from 'vitest';
import { objectSchema } from '@core/metadata/contracts';
import { field, object } from './fixtures';

const metadata = object([field(), field('status')]);
const layout = {
  formatVersion: 4,
  entity: metadata.key,
  kind: 'detail',
  left: ['status'],
  startTab: 'center',
  tabs: [{ id: 'center', widgets: [] }],
  revision: 'published-detail',
};

it('preserves an optional exact published detail layout in object metadata', () => {
  expect(objectSchema.parse(metadata).detailLayout).toBeUndefined();
  expect(objectSchema.parse({ ...metadata, detailLayout: layout }).detailLayout).toEqual(layout);
});

it('rejects malformed, wrong-object or wrong-kind embedded layouts', () => {
  for (const invalid of [
    { ...layout, entity: 'Other' },
    { formatVersion: 3, entity: metadata.key, kind: 'list', fields: ['status'] },
    { ...layout, tabs: [] },
  ])
    expect(objectSchema.safeParse({ ...metadata, detailLayout: invalid }).success).toBe(false);
});
