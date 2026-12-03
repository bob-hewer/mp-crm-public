import { sameValue } from '@core/records/value-equality';
import { cloneJson } from '@core/value/clone-json';
import { bundleSchema, type ConfigurationBundle } from './contracts';

export interface ConfigurationConflict {
  path: string[];
  local: unknown;
  remote: unknown;
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function identity(value: unknown, collection: string): string | undefined {
  if (!object(value)) return undefined;
  if (
    collection === 'layouts' &&
    typeof value['entity'] === 'string' &&
    typeof value['kind'] === 'string'
  )
    return `${value['entity']}:${value['kind']}`;
  const key = value[collection === 'pipelines' ? 'objectKey' : 'key'];
  return typeof key === 'string' ? key : undefined;
}
/** Three-way merge. Nested ordered collections are atomic; never guess their order. */
export function rebaseConfiguration(
  base: ConfigurationBundle,
  local: ConfigurationBundle,
  remote: ConfigurationBundle,
) {
  const conflicts: ConfigurationConflict[] = [];
  function merge(before: unknown, ours: unknown, theirs: unknown, path: string[]): unknown {
    if (sameValue(ours, before)) return theirs;
    if (sameValue(theirs, before) || sameValue(ours, theirs)) return ours;
    if (object(before) && object(ours) && object(theirs)) {
      const result: Record<string, unknown> = {};
      for (const key of new Set([
        ...Object.keys(before),
        ...Object.keys(ours),
        ...Object.keys(theirs),
      ])) {
        const value = merge(before[key], ours[key], theirs[key], [...path, key]);
        if (value !== undefined) result[key] = value;
      }
      return result;
    }
    if (
      path.length === 1 &&
      ['entities', 'layouts', 'catalogs', 'pipelines'].includes(path[0]!) &&
      Array.isArray(before) &&
      Array.isArray(ours) &&
      Array.isArray(theirs)
    ) {
      const indexed = [before, ours, theirs].map(
        (rows) => new Map(rows.map((row) => [identity(row, path[0]!), row])),
      );
      if (
        indexed.every(
          (items, i) => !items.has(undefined) && items.size === [before, ours, theirs][i]!.length,
        )
      ) {
        const result: unknown[] = [];
        for (const key of new Set([
          ...indexed[2]!.keys(),
          ...indexed[1]!.keys(),
          ...indexed[0]!.keys(),
        ])) {
          const value = merge(indexed[0]!.get(key), indexed[1]!.get(key), indexed[2]!.get(key), [
            ...path,
            key!,
          ]);
          if (value !== undefined) result.push(value);
        }
        return result;
      }
    }
    conflicts.push({ path, local: ours, remote: theirs });
    return ours;
  }
  const bundle = bundleSchema.parse(merge(base, local, remote, []));
  return { bundle, conflicts };
}

export function resolveConfigurationConflict(
  bundle: ConfigurationBundle,
  conflict: ConfigurationConflict,
  side: 'local' | 'remote',
): ConfigurationBundle {
  if (side === 'local') return bundle;
  const next = cloneJson(bundle);
  let owner: unknown = next;
  for (let i = 0; i < conflict.path.length - 1; i++) {
    const key = conflict.path[i]!;
    owner = Array.isArray(owner)
      ? owner.find((value) => identity(value, conflict.path[i - 1]!) === key)
      : object(owner)
        ? owner[key]
        : undefined;
  }
  const key = conflict.path.at(-1)!;
  if (Array.isArray(owner)) {
    const index = owner.findIndex((value) => identity(value, conflict.path.at(-2)!) === key);
    if (conflict.remote === undefined) {
      if (index >= 0) owner.splice(index, 1);
    } else if (index < 0) owner.push(cloneJson(conflict.remote));
    else owner[index] = cloneJson(conflict.remote);
  } else if (object(owner)) {
    if (conflict.remote === undefined) delete owner[key];
    else owner[key] = cloneJson(conflict.remote);
  } else throw new Error('Configuration conflict path no longer exists');
  return bundleSchema.parse(next);
}
