import { describe, expect, it } from 'vitest';
import {
  permissionActions,
  visibleScopes,
  constrainPermissions,
} from '@platform/identity/application/permission-options';
import type { Permission } from '@platform/identity/application/access-api';

describe('permission scope hierarchy', () => {
  it('offers only view and edit for fields', () => {
    expect(permissionActions(false, true)).toEqual(['read', 'update']);
  });
  it.each([
    ['denied', ['denied']],
    ['own', ['denied', 'own']],
    ['group', ['denied', 'own', 'group']],
    ['all', ['denied', 'own', 'group', 'all']],
  ] as const)('limits mutations by %s view access', (read, expected) => {
    expect(
      visibleScopes('update', false, false, read, { ownerField: 'owner', groupField: 'group' }),
    ).toEqual(expected);
  });
  it('filters absent ownership and stops field edits when view is denied', () => {
    expect(
      visibleScopes('update', false, false, 'all', { ownerField: null, groupField: null }),
    ).toEqual(['denied', 'all']);
    expect(visibleScopes('update', true, false, 'denied')).toEqual(['denied']);
  });
  it('clamps existing broader grants when view changes', () => {
    const rules: Permission[] = [
      { objectKey: 'Case', fieldKey: null, action: 'read', scope: 'own' },
      { objectKey: 'Case', fieldKey: null, action: 'update', scope: 'all' },
      { objectKey: 'Case', fieldKey: 'secret', action: 'read', scope: 'denied' },
      { objectKey: 'Case', fieldKey: 'secret', action: 'update', scope: 'all' },
    ];
    expect(constrainPermissions(rules).map((r) => r.scope)).toEqual([
      'own',
      'own',
      'denied',
      'denied',
    ]);
  });
});
