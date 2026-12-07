import { z } from 'zod';

export const versionedExpressionSource = z.strictObject({
  source: z.string(),
  version: z.literal(2),
});
export const expressionSource = z.union([z.string(), versionedExpressionSource]);
export type ExpressionSource = z.infer<typeof expressionSource>;

export function expressionSourceText(value: ExpressionSource): string {
  return typeof value === 'string' ? value : value.source;
}

export function expressionProgramText(value: ExpressionSource): string {
  if (typeof value === 'string') return value;
  const body = value.source.trim();
  return body.startsWith('{{') && body.endsWith('}}') ? body.slice(2, -2).trim() : value.source;
}
