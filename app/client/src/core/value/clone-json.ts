/** Copy an already JSON-validated source or wire document; do not use for services. */
export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
