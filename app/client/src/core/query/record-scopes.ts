import type { Query, QueryKey } from '@tanstack/vue-query';
import { analyzeExpression } from '@core/formulas/binding-expression';
import { expressionProgramText, expressionSource } from '@core/formulas/expression-source';

export type RecordScopes = Record<string, readonly string[] | null>;

function relatedExpression(source: unknown): boolean {
  const parsed = expressionSource.safeParse(source);
  if (!parsed.success) return false;
  const root = 'currentRecord.values.';
  try {
    return analyzeExpression(expressionProgramText(parsed.data)).dependencies.some(
      (path) => path.startsWith(root) && path.slice(root.length).includes('.'),
    );
  } catch {
    // Until the server resolves a query we have no proof of its scope.
    return true;
  }
}

/** Reads addressed to one source record, distinct from collection dependencies. */
export function recordQueryOwnedBy(key: QueryKey, objectKey: string, recordId: string): boolean {
  if (key[0] !== 'records') return false;
  if (key[1] === 'authors') return key[2] === objectKey && key[3] === recordId;
  if (['relation', 'relation-candidates', 'candidates'].includes(String(key[1]))) {
    const address = key[2] as { anchor?: { objectKey?: unknown; recordId?: unknown } } | undefined;
    return address?.anchor?.objectKey === objectKey && address.anchor.recordId === recordId;
  }
  if (key[1] !== objectKey) return false;
  if (['one', 'changes', 'pipeline'].includes(String(key[2]))) return key[3] === recordId;
  return (
    key[2] === recordId && ['comments', 'feed', 'attachments', 'relations'].includes(String(key[3]))
  );
}

/** Undefined dependencies retain the safe all-object subscription. */
export function recordQueryObjects(key: QueryKey, data: unknown): Set<string> | undefined {
  const objects = new Set<string>();
  let broad = false;
  const add = (value: unknown) => {
    if (typeof value === 'string') objects.add(value);
  };
  const address = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    const row = value as Record<string, unknown>;
    const anchor = row['anchor'] as { objectKey?: unknown } | undefined;
    const descriptor = row['descriptor'] as { relatedObjects?: unknown } | undefined;
    add(anchor?.objectKey);
    if (Array.isArray(descriptor?.relatedObjects)) descriptor.relatedObjects.forEach(add);
  };
  if (key[0] !== 'records') return objects;
  if (key[1] === 'authors') {
    add(key[2]);
    add('User');
  } else if (key[1] === 'relation-previews') {
    const descriptor = key[2] as { relatedObjects?: unknown } | undefined;
    if (Array.isArray(descriptor?.relatedObjects)) descriptor.relatedObjects.forEach(add);
    if (Array.isArray(key[3]))
      for (const row of key[3] as { objectKey?: unknown }[]) add(row.objectKey);
  } else if (key[1] === 'relation-labels') {
    if (Array.isArray(key[2]))
      for (const row of key[2] as { objectKey?: unknown }[]) add(row.objectKey);
  } else if (['relation', 'relation-candidates', 'candidates'].includes(String(key[1])))
    address(key[2]);
  else {
    add(key[1]);
    if (key[3] === 'relations') add(key[6]);
    if (key[2] === 'task-list-locations' && Array.isArray(key[4])) key[4].forEach(add);
  }
  function operands(value: unknown): void {
    if (Array.isArray(value)) {
      value.forEach(operands);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const row = value as Record<string, unknown>;
    if (typeof row['$field'] === 'string' && row['$field'].includes('.')) {
      if (row['$object'] === undefined) broad = true;
      else add(row['$object']);
    }
    if (relatedExpression(row['$expr'])) broad = true;
    Object.values(row).forEach(operands);
  }
  function projected(value: unknown): void {
    if (Array.isArray(value)) {
      value.forEach(projected);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const row = value as Record<string, unknown>;
    if (typeof row['id'] === 'string') add(row['objectKey']);
    if (Array.isArray(row['dependencies'])) row['dependencies'].forEach(add);
    const previews = row['relationPreviews'];
    if (previews && typeof previews === 'object') Object.values(previews).forEach(projected);
    for (const name of ['items', 'pages', 'events', 'records', 'presentationRules'])
      projected(row[name]);
  }
  operands(key);
  projected(data);
  return broad ||
    objects.size === 0 ||
    [...objects].some((key) => !/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(key))
    ? undefined
    : objects;
}

const queryObjects = new WeakMap<
  Query,
  {
    data: unknown;
    key: QueryKey;
    objects: Set<string> | undefined;
  }
>();

/** Derived index only; Query owns the data and replacement invalidates the index. */
export function queryObjectsAffected(query: Query, scopes: RecordScopes): boolean {
  let indexed = queryObjects.get(query);
  if (!indexed || indexed.data !== query.state.data || indexed.key !== query.queryKey) {
    indexed = {
      data: query.state.data,
      key: query.queryKey,
      objects: recordQueryObjects(query.queryKey, query.state.data),
    };
    queryObjects.set(query, indexed);
  }
  return (
    indexed.objects === undefined || Object.keys(scopes).some((key) => indexed.objects!.has(key))
  );
}

export function mergeRecordScopes(a: RecordScopes, b: RecordScopes): RecordScopes {
  const result = { ...a };
  for (const [key, ids] of Object.entries(b)) {
    const previous = result[key];
    result[key] =
      previous === null || ids === null ? null : [...new Set([...(previous ?? []), ...ids])];
  }
  return result;
}

export function recordsAffected(
  key: QueryKey,
  scopes: RecordScopes,
  relations: RecordScopes = scopes,
): boolean {
  const inScope = (scope: RecordScopes, object: unknown, id?: unknown): boolean =>
    typeof object === 'string' &&
    Object.hasOwn(scope, object) &&
    (id === undefined ||
      scope[object] === null ||
      (typeof id === 'string' && !!scope[object]?.includes(id)));
  const changed = (object: unknown, id?: unknown) => inScope(scopes, object, id);
  const membershipChanged = (object: unknown, id?: unknown) => inScope(relations, object, id);
  const addressChanged = (value: unknown, membership = false): boolean => {
    if (!value || typeof value !== 'object') return false;
    const address = value as Record<string, unknown>;
    const anchor = address['anchor'] as { objectKey?: unknown; recordId?: unknown } | undefined;
    const descriptor = address['descriptor'] as { relatedObjects?: unknown } | undefined;
    return (
      (membership ? membershipChanged : changed)(anchor?.objectKey, anchor?.recordId) ||
      (Array.isArray(descriptor?.relatedObjects) &&
        descriptor.relatedObjects.some((object) => changed(object)))
    );
  };
  if (key[0] !== 'records') return false;
  if (key[1] === 'authors') return changed(key[2], key[3]) || changed('User');
  if (key[1] === 'relation-previews') {
    const descriptor = key[2] as { relatedObjects?: unknown } | undefined;
    return (
      (Array.isArray(descriptor?.relatedObjects) &&
        descriptor.relatedObjects.some((object) => changed(object))) ||
      (Array.isArray(key[3]) &&
        key[3].some((row: { objectKey: string; recordId: string }) =>
          membershipChanged(row.objectKey, row.recordId),
        ))
    );
  }
  if (key[1] === 'relation-labels') {
    return (
      Array.isArray(key[2]) &&
      key[2].some((reference: unknown) => {
        if (!reference || typeof reference !== 'object') return false;
        const row = reference as Record<string, unknown>;
        return changed(row['objectKey'], row['recordId']);
      })
    );
  }
  if (key[1] === 'relation') return addressChanged(key[2], true);
  if (key[1] === 'relation-candidates' || key[1] === 'candidates') return addressChanged(key[2]);
  if (key[2] === 'one' || key[2] === 'changes') return changed(key[1], key[3]);
  if (key[3] === 'relations') return membershipChanged(key[1], key[2]) || changed(key[6]);
  if (key[2] === 'task-list-locations')
    return (
      (Array.isArray(key[3]) &&
        key[3].some((id: unknown) => changed(key[1], id) || membershipChanged(key[1], id))) ||
      (Array.isArray(key[4]) && key[4].some((object: unknown) => changed(object)))
    );
  // Object pages, kanban aggregates, calendar windows and candidate lists may
  // change membership/count even when the changed record was not in their cache.
  return changed(key[1]);
}

/** Dynamic RHS sources can change selection or colors without changing the root row. */
export function conditionDependenciesAffected(
  key: QueryKey,
  data: unknown,
  scopes: RecordScopes,
): boolean {
  const changed = (object: unknown) => typeof object === 'string' && Object.hasOwn(scopes, object);
  function operand(value: unknown): boolean {
    if (Array.isArray(value)) return (value as unknown[]).some(operand);
    if (!value || typeof value !== 'object') return false;
    const row = value as Record<string, unknown>;
    if (relatedExpression(row['$expr'])) return Object.keys(scopes).length > 0;
    if (typeof row['$field'] === 'string' && row['$field'].includes('.'))
      return row['$object'] === undefined
        ? Object.keys(scopes).length > 0
        : changed(row['$object']);
    return Object.values(row).some(operand);
  }
  function projected(value: unknown): boolean {
    if (Array.isArray(value)) return (value as unknown[]).some(projected);
    if (!value || typeof value !== 'object') return false;
    const row = value as Record<string, unknown>;
    if (Array.isArray(row['dependencies']) && (row['dependencies'] as unknown[]).some(changed))
      return true;
    const previews = row['relationPreviews'];
    if (previews && typeof previews === 'object' && Object.values(previews).some(projected))
      return true;
    return ['items', 'pages', 'events', 'records', 'presentationRules'].some((name) =>
      projected(row[name]),
    );
  }
  return key[0] === 'records' && (operand(key) || projected(data));
}
