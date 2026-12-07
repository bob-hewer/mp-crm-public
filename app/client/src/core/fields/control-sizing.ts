import type { FieldDescriptor } from '@core/metadata/contracts';
import { datePattern, datePatternParts } from './temporal-format';

export function dateSegmentCharacters(token: string): number {
  if (token === 'yyyy') return 4;
  if (token === 'mmm') return 5;
  if (token === 'mmmm') return 12;
  return 2;
}
export function dateControlWidth(pattern: string, required: boolean): string {
  let characters = 0;
  let literals = 0;
  for (const part of datePatternParts(pattern)) {
    if (part.part === 'literal') literals += part.value.length;
    else characters += dateSegmentCharacters(part.token);
  }
  return `calc(${characters}ch + ${literals * 5 + 18 + 32 + (required ? 0 : 32)}px)`;
}
export function knownControlWidth(field: FieldDescriptor): string | undefined {
  if (field.resultType === 'date' || field.resultType === 'datetime')
    return dateControlWidth(datePattern(field.config, field.resultType === 'date'), field.required);
  if (field.resultType === 'duration') return `calc(8ch + ${field.required ? 100 : 132}px)`;
  if (field.resultType === 'boolean') return '96px';
  return undefined;
}
