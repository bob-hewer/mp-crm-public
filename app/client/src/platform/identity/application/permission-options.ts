import type { Permission } from './access-api';
export function permissionActions(system: boolean, field: boolean): Permission['action'][] {
  if (system) return ['read'];
  return field
    ? ['read', 'update']
    : [
        'read',
        'create',
        'update',
        'archive',
        'restore',
        'delete',
        'relate',
        'assign',
        'read_feed',
        'comment',
        'attach',
      ];
}

export const scopeRank: Record<Permission['scope'], number> = {
  denied: 0,
  own: 1,
  group: 2,
  all: 3,
};

export function visibleScopes(
  action: Permission['action'],
  field: boolean,
  system: boolean,
  read: Permission['scope'],
  object?: { ownerField: string | null; groupField: string | null },
): Permission['scope'][] {
  return permissionScopes(action, field, system).filter(
    (scope) =>
      ((action === 'read' && !field) || scopeRank[scope] <= scopeRank[read]) &&
      (!object ||
        ((scope !== 'own' || !!object.ownerField) && (scope !== 'group' || !!object.groupField))),
  );
}

export function readScope(
  rows: readonly Permission[],
  key: string,
  field: string | null,
): Permission['scope'] {
  const objectRead =
    rows.find((r) => r.objectKey === key && r.fieldKey === null && r.action === 'read')?.scope ??
    'denied';
  if (!field) return objectRead;
  if (objectRead === 'denied') return 'denied';
  return (
    rows.find((r) => r.objectKey === key && r.fieldKey === field && r.action === 'read')?.scope ??
    'all'
  );
}

export function constrainPermissions(rows: readonly Permission[]): Permission[] {
  return rows.map((rule) => {
    if ((rule.action === 'read' && !rule.fieldKey) || rule.objectKey.startsWith('$admin.'))
      return { ...rule };
    const read = readScope(rows, rule.objectKey, rule.fieldKey);
    if (scopeRank[rule.scope] <= scopeRank[read]) return { ...rule };
    return { ...rule, scope: rule.fieldKey || rule.action === 'assign' ? 'denied' : read };
  });
}
export function permissionScopes(
  action: Permission['action'],
  field: boolean,
  system: boolean,
): Permission['scope'][] {
  return field || system || action === 'assign'
    ? ['denied', 'all']
    : ['denied', 'own', 'group', 'all'];
}
