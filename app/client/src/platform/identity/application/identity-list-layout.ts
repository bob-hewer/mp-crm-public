import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { IdentityKind } from './identity-api';

export function identityListLayout(kind: IdentityKind, metadata: ObjectDescriptor): LayoutDocument {
  const keys =
    kind === 'users'
      ? ['username', 'email', 'blockedAt', 'isSystemAdministrator', '$createdAt']
      : ['description', 'disabled'];
  const fields = keys.filter(
    (key) => key === '$createdAt' || metadata.fields.some((field) => field.key === key),
  );
  return {
    formatVersion: 2,
    entity: metadata.key,
    kind: 'list',
    blocks: [{ key: 'main', rows: [{ key: 'row', columns: [{ key: 'column', fields }] }] }],
  };
}
