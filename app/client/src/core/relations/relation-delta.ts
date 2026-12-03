import { z } from 'zod';

const reference = z.union([
  z.uuid(),
  z.object({ objectKey: z.string(), recordId: z.uuid() }).strict(),
]);
const deltaSchema = z.object({ add: z.array(reference), remove: z.array(reference) }).strict();
export type RelationDelta = z.infer<typeof deltaSchema>;
const identity = (value: z.infer<typeof reference>) =>
  typeof value === 'string' ? value : `${value.objectKey}:${value.recordId}`;

export function relationDelta(before: unknown, after: unknown): RelationDelta | undefined {
  const previous = z.array(reference).safeParse(before);
  const next = z.array(reference).safeParse(after);
  if (!previous.success || !next.success) return undefined;
  const prior = new Set(previous.data.map(identity));
  const selected = new Set(next.data.map(identity));
  return {
    add: next.data.filter((item) => !prior.has(identity(item))),
    remove: previous.data.filter((item) => !selected.has(identity(item))),
  };
}

export function inverseRelationDelta(value: unknown): RelationDelta | undefined {
  const parsed = deltaSchema.safeParse(value);
  return parsed.success ? { add: parsed.data.remove, remove: parsed.data.add } : undefined;
}

export function applyRelationDelta(before: unknown, value: unknown): unknown[] | undefined {
  const previous = z.array(reference).safeParse(before);
  const parsed = deltaSchema.safeParse(value);
  if (!previous.success || !parsed.success) return undefined;
  const removed = new Set(parsed.data.remove.map(identity));
  const items = new Map(
    previous.data
      .filter((item) => !removed.has(identity(item)))
      .map((item) => [identity(item), item]),
  );
  for (const item of parsed.data.add) items.set(identity(item), item);
  return [...items.values()];
}
