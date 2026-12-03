/** A missing selection follows the enum, while an explicit selection owns its order. */
export function orderedKanbanOptions<T extends { key: string }>(
  options: T[],
  selection: readonly unknown[] | undefined,
): T[] {
  if (!selection) return options;
  const byKey = new Map(options.map((option) => [option.key, option]));
  return selection.flatMap((key) => (typeof key === 'string' ? (byKey.get(key) ?? []) : []));
}
