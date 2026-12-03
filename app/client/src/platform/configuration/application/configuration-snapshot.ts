import { toRaw } from 'vue';

/** Owned immutable JSON branches can be shared between successive configuration edits. */
export class ConfigurationSnapshots {
  private readonly owned = new WeakSet<object>();
  copy<T>(input: T): T {
    if (input === null || typeof input !== 'object') return input;
    const value = toRaw(input);
    if (this.owned.has(value)) return value;
    const result = Array.isArray(value)
      ? Array.from(value, (item: unknown) => this.copy(item === undefined ? null : item))
      : Object.fromEntries(
          Object.entries(value)
            .filter(([, item]) => item !== undefined)
            .map(([key, item]: [string, unknown]) => [key, this.copy(item)]),
        );
    this.owned.add(result);
    return Object.freeze(result) as T;
  }
}
export function sameConfiguration(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (
    !left ||
    !right ||
    typeof left !== 'object' ||
    typeof right !== 'object' ||
    Array.isArray(left) !== Array.isArray(right)
  )
    return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) &&
        sameConfiguration(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key],
        ),
    )
  );
}
