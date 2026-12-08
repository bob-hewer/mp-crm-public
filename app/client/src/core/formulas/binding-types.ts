export interface ValueType {
  kind: string;
  objects?: string[];
  many?: boolean;
  polymorphic?: boolean;
  columns?: { key: string; label: string; type: ValueType }[];
}
export interface ReferenceOption {
  value: string;
  label: string;
  type?: ValueType;
}
const arrayElements: Readonly<Record<string, string>> = {
  string_array: 'short_text',
  multi_enum: 'enum',
  multi_url: 'url',
  multi_email: 'email',
  multi_phone: 'phone',
};
export function compatible(source: ValueType | undefined, target: ValueType): boolean {
  if (!source) return false;
  if (target.kind === 'json') return true;
  if (target.kind === 'array')
    return (
      Boolean(source.many) ||
      [
        'array',
        'records',
        'string_array',
        'multi_enum',
        'multi_url',
        'multi_email',
        'multi_phone',
      ].includes(source.kind)
    );
  if (target.many && !source.many && Object.hasOwn(arrayElements, source.kind))
    source = { ...source, kind: arrayElements[source.kind]!, many: true };
  if (Boolean(source.many) !== Boolean(target.many)) return false;
  if (target.kind === 'relation' || target.kind === 'record_id')
    return (
      ['relation', 'record_id'].includes(source.kind) &&
      Boolean(source.many) === Boolean(target.many) &&
      Boolean(source.polymorphic) === Boolean(target.polymorphic) &&
      Boolean(source.objects?.length) &&
      source.objects!.every((key) => target.objects?.includes(key))
    );
  const normalize = (kind: string) =>
    ['short_text', 'long_text', 'text', 'url', 'email', 'phone', 'uuid', 'auto_number'].includes(
      kind,
    )
      ? 'text'
      : ['currency', 'decimal'].includes(kind)
        ? 'decimal'
        : ['multi_email', 'multi_phone'].includes(kind)
          ? 'string_array'
          : kind === 'choice'
            ? 'enum'
            : kind;
  return normalize(source.kind) === normalize(target.kind);
}
