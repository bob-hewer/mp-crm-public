/** Causal metadata stays outside record values and serialized query caches. */
const receipts = new WeakMap<object, readonly string[]>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseCommitIds(value: unknown): readonly string[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length !== 1 ||
    typeof value[0] !== 'string' ||
    !uuid.test(value[0])
  )
    return undefined;
  return Object.freeze([value[0]]);
}

export function rememberResponseCommitIds(value: unknown, header: string | null): void {
  const parsed = header === null ? undefined : parseCommitIds([header]);
  if (parsed && value !== null && typeof value === 'object') receipts.set(value, parsed);
}

export function responseCommitIds(value: unknown): readonly string[] | undefined {
  return value !== null && typeof value === 'object' ? receipts.get(value) : undefined;
}
