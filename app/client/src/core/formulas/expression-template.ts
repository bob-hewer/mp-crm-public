import { z } from 'zod';
import { Temporal } from 'temporal-polyfill';
import { compileLocalExpression, FormulaDate } from './local-expression';
import { FormulaNumber } from './formula-number';
import {
  compileExcelExpression,
  excelPreviewValue,
  expressionTokenIds,
  inputKind,
  type ExcelEngine,
  type ExcelInput,
} from './excel-expression';
import type { FieldDescriptor } from '@core/metadata/contracts';
import type { RecordValues } from '@core/records/contracts';

export const expressionKind = z.enum(['number', 'text', 'date', 'field', 'formula']);
export const expressionDatePart = z.enum(['year', 'month', 'day', 'time', 'date', 'datetime']);
export const expressionMode = z.enum(['copy_once', 'copy_on_relation_change', 'sync']);
const tag = z.object({
  id: z.string(),
  kind: expressionKind,
  text: z.string().optional(),
  digits: z.number().optional(),
  date: expressionDatePart.optional(),
  path: z.string().optional(),
  mode: expressionMode.optional(),
  expression: z.string().optional(),
});
export type ExpressionTag = z.infer<typeof tag>;
const defaultNumber: ExpressionTag = { id: 'number', kind: 'number', digits: 6 };
export const expressionTags = z.array(tag).max(48).default([defaultNumber]);

export function expressionDate(
  part: z.infer<typeof expressionDatePart>,
  instant: string,
  zone: string,
) {
  const date = Temporal.Instant.from(instant).toZonedDateTimeISO(zone);
  const two = (value: number) => String(value).padStart(2, '0');
  const year = String(date.year).padStart(4, '0');
  const month = two(date.month);
  const day = two(date.day);
  const time = [date.hour, date.minute, date.second].map(two).join(':');
  const calendar = [day, month, year].join('/');
  return { year, month, day, time, date: calendar, datetime: calendar + ' ' + time }[part];
}

function scalarText(value: unknown): string {
  if (value === null) return '';
  if (value instanceof FormulaDate) return value.raw;
  if (value instanceof FormulaNumber || ['string', 'number', 'boolean'].includes(typeof value))
    return String(value);
  throw new TypeError('Expected a scalar expression input');
}

function authoredValue(
  field: FieldDescriptor | undefined,
  values: RecordValues,
  existing: boolean,
) {
  if (!field || field.computed || !field.api.read)
    throw new TypeError('Expression input requires the server');
  if (!Object.hasOwn(values, field.key)) {
    if (!existing) return field.valueSchema?.default ?? null;
    throw new TypeError('Expression input requires the server');
  }
  return values[field.key];
}

export function compileExpressionTemplate(
  output: FieldDescriptor,
  fields: ReadonlyMap<string, FieldDescriptor>,
  existing: boolean,
) {
  const tags = expressionTags.safeParse(output.config['tags']);
  if (!tags.success || typeof output.config['source'] === 'string' || !tags.data.length) return;
  const zone = typeof output.config['timeZone'] === 'string' ? output.config['timeZone'] : 'UTC';
  return (
    values: RecordValues,
    draft: RecordValues,
    number: string | null | undefined,
    copies: Readonly<Record<string, string>>,
    createdAt?: string,
  ) => {
    try {
      const text = tags.data
        .map((part) => {
          if (part.kind === 'text') return part.text ?? '';
          if (part.kind === 'number') {
            const hint = number;
            if (hint == null) throw new TypeError('The number is assigned by the server');
            return hint.padStart(part.digits ?? 6, '0');
          }
          if (part.kind === 'date') {
            if (!createdAt) throw new TypeError('Record time is assigned by the server');
            return expressionDate(part.date ?? 'date', createdAt, zone);
          }
          if (part.kind === 'field') {
            const path = part.path ?? '';
            if (existing && part.mode !== 'sync') {
              const copied = Object.hasOwn(copies, part.id) ? copies[part.id] : undefined;
              if (
                copied === undefined ||
                (part.mode === 'copy_on_relation_change' &&
                  Object.hasOwn(draft, path.split('.')[0]!))
              )
                throw new TypeError('The copied value requires the server');
              return copied;
            }
            return scalarText(authoredValue(fields.get(path), values, existing));
          }
          return scalarText(
            formula(part.expression ?? '').evaluate((key) => {
              const field = fields.get(key);
              const value = authoredValue(field, values, existing);
              if (value === null || typeof value === 'boolean') return value;
              const type = field?.resultType;
              if (['integer', 'decimal', 'currency', 'duration'].includes(type ?? ''))
                return FormulaNumber.parse(scalarText(value));
              if (type === 'date' || type === 'datetime')
                return new FormulaDate(scalarText(value), type);
              if (typeof value !== 'string') throw new TypeError('Expected a scalar formula input');
              return value;
            }),
          );
        })
        .join('');
      return Array.from(text).length <= 500 && !text.includes('\0') ? text : undefined;
    } catch {
      return undefined;
    }
  };
}

const programs = new Map<string, ReturnType<typeof compileLocalExpression>>();
function formula(source: string) {
  const cached = programs.get(source);
  if (cached) return cached;
  const compiled = compileLocalExpression(source, 'record');
  if (programs.size >= 128) programs.delete(programs.keys().next().value!);
  programs.set(source, compiled);
  return compiled;
}

function excelFieldValue(raw: unknown, kind: string): ExcelInput {
  if (raw === null || raw === undefined) return { kind, value: null, text: '' };
  const text = scalarText(raw);
  if (kind === 'number' || kind === 'duration') {
    const value = Number(text);
    if (!Number.isFinite(value)) throw new TypeError('Expected a numeric input');
    return { kind, value: text ? value : null, text };
  }
  if (kind === 'boolean') return { kind, value: text ? text === 'true' : null, text };
  if (kind === 'date' || kind === 'datetime') {
    const value = text ? new Date(text) : null;
    if (value && !Number.isFinite(value.getTime()))
      throw new TypeError('Expected a temporal input');
    return { kind, value, text };
  }
  return { kind, value: text, text };
}

export function previewExcelTemplate(
  engine: ExcelEngine,
  output: FieldDescriptor,
  fields: ReadonlyMap<string, FieldDescriptor>,
  existing: boolean,
  values: RecordValues,
  draft: RecordValues,
  number: string | null | undefined,
  copies: Readonly<Record<string, string>>,
  createdAt: string,
) {
  const source = output.config['source'];
  if (typeof source !== 'string') return;
  const tags = expressionTags.safeParse(output.config['tags']);
  if (!tags.success) return;
  try {
    const active = new Set(expressionTokenIds(source));
    const inputs = new Map<string, ExcelInput>();
    for (const tag of tags.data) {
      if (!active.has(tag.id)) continue;
      if (tag.kind === 'number') {
        const hint = number;
        if (hint == null) return;
        inputs.set(tag.id, {
          kind: 'number',
          value: Number(hint),
          text: hint.padStart(tag.digits ?? 6, '0'),
        });
      } else if (tag.kind === 'date' || tag.kind === 'text') {
        const value =
          tag.kind === 'text'
            ? (tag.text ?? '')
            : expressionDate(
                tag.date ?? 'date',
                createdAt,
                String(output.config['timeZone'] ?? 'UTC'),
              );
        inputs.set(tag.id, { kind: 'string', value, text: value });
      } else if (tag.kind === 'field') {
        const path = tag.path ?? '';
        const field = fields.get(path);
        if (!field) return;
        if (existing && tag.mode !== 'sync') {
          if (
            !Object.hasOwn(copies, tag.id) ||
            (tag.mode === 'copy_on_relation_change' && Object.hasOwn(draft, path.split('.')[0]!))
          )
            return;
          inputs.set(tag.id, excelFieldValue(copies[tag.id], inputKind(field.resultType)));
        } else {
          inputs.set(
            tag.id,
            excelFieldValue(authoredValue(field, values, existing), inputKind(field.resultType)),
          );
        }
      } else {
        return;
      }
    }
    const expression = compileExcelExpression(engine, source, inputs);
    if (expression.type !== output.resultType) return;
    const value = excelPreviewValue(expression.evaluate(), expression.type);
    if (
      expression.type === 'short_text' &&
      typeof value === 'string' &&
      (Array.from(value).length > 500 || value.includes('\0'))
    )
      return;
    return value;
  } catch {
    return undefined;
  }
}
