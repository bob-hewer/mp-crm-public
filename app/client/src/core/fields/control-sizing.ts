import type { FieldDescriptor } from '@core/metadata/contracts';
import { datePattern } from './temporal-format';

export function dateSegmentCharacters(token: string): number {
  if (token === 'yyyy') return 4;
  if (token === 'mmm') return 5;
  if (token === 'mmmm') return 12;
  return 2;
}
export function dateControlWidth(pattern: string, required: boolean): string {
  const tokens = [...pattern.matchAll(/yyyy|mmmm|mmm|mm|dd|HH/g)];
  const characters = tokens.reduce((sum, token) => sum + dateSegmentCharacters(token[0]), 0);
  const literals = pattern.replace(/yyyy|mmmm|mmm|mm|dd|HH/g, '').length;
  return `calc(${characters}ch + ${literals * 5 + 18 + 32 + (required ? 0 : 32)}px)`;
}
export function knownControlWidth(field: FieldDescriptor): string | undefined {
  if (field.resultType === 'date' || field.resultType === 'datetime')
    return dateControlWidth(datePattern(field.config, field.resultType === 'date'), field.required);
  if (field.resultType === 'duration') return `calc(8ch + ${field.required ? 100 : 132}px)`;
  if (field.resultType === 'boolean') return '96px';
  return undefined;
}
