import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import { translateUi } from '@core/i18n/ui-text';

/** A fixed projection of User metadata, never persisted as an editable record layout. */
export function userCardLayout(metadata: ObjectDescriptor, access = false): LayoutDocument {
  const primary = ['username', 'email', 'isSystemAdministrator', '$createdAt', 'blockedAt'].filter(
    (key) => key === '$createdAt' || metadata.fields.some((field) => field.key === key),
  );
  const fields = metadata.fields.filter(
    (field) =>
      field.key !== metadata.titleField &&
      field.type !== 'image' &&
      !primary.includes(field.key) &&
      field.key !== 'credentialVersion',
  );
  function children(keys: string[], prefix: string): LayoutWidget[] {
    return keys.map((field, index) => ({
      id: `${prefix}-${index}`,
      kind: 'field',
      field,
      x: 0,
      y: index,
      width: 12,
      height: 1,
    }));
  }
  return {
    formatVersion: 4,
    entity: 'User',
    kind: 'detail',
    main: {
      id: 'user-main',
      kind: 'group',
      x: 0,
      y: 0,
      width: 12,
      height: primary.length + 2,
      labelWidth: 140,
      children: children(primary, 'user-primary'),
    },
    tabs: [
      ...(fields.length || !access
        ? [
            {
              id: 'user-details',
              title: translateUi('recordsData'),
              widgets: fields.length
                ? [
                    {
                      id: 'user-fields',
                      kind: 'group' as const,
                      x: 0,
                      y: 0,
                      width: 12,
                      height: Math.max(2, fields.length),
                      children: children(
                        fields.map((field) => field.key),
                        'user-field',
                      ),
                    },
                  ]
                : [],
            },
          ]
        : []),
      ...(access ? [{ id: 'user-access', title: translateUi('metaAccess'), widgets: [] }] : []),
    ],
    startTab: fields.length || !access ? 'user-details' : 'user-access',
  };
}
