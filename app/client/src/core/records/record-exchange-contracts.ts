import type { ValidationMessage } from '@core/i18n/localized-error';

export interface ExchangeField {
  key: string;
  label: string;
  type?: string;
  relationTarget?: string;
  userRelation?: boolean;
  required?: boolean;
}
export interface ExportIntent {
  scope: 'all' | 'filtered' | 'selected';
  fields: string[];
  headers: string[];
  format: 'csv' | 'xlsx';
  encoding: 'utf-8' | 'windows-1251';
}
export interface ImportIntent {
  skipAutomations?: boolean;
  timeZone?: string;
  userFallback?: 'system' | 'currentUser' | 'administrator';
  relationFallbacks?: Record<string, RelationFallback>;
  headers: string[];
  rows: (string | number | boolean | null)[][];
  mapping: {
    column: number;
    field: string;
    newField?: { label: string; type: string };
  }[];
}
export interface RelationFallback {
  mode: 'skip' | 'text' | 'reject';
  field?: string;
}

export interface RecordImportPreview {
  rows: number;
  invalidRows: number;
  matches: { matched: number; missing: number; ambiguous: number };
  errors: ValidationMessage[];
  newFields: string[];
}
export const recordExchangeLimits = {
  rows: 10_000,
  columns: 512,
  bodyMiB: 16,
} as const;
