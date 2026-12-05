import { translateUi } from '@core/i18n/ui-text';
import { LocalizedError } from '@core/i18n/localized-error';
import Papa from 'papaparse';
import type { CellValue } from 'exceljs-community';

export type ExchangeCell = string | number | boolean | null;
export interface ExchangeSheet {
  headers: string[];
  rows: ExchangeCell[][];
}

function table(matrix: ExchangeCell[][]): ExchangeSheet {
  const [first, ...rows] = matrix;
  if (!first?.length) throw new LocalizedError('recordsTheFileHasNoHeaderRow');
  const headers = first.map((value) => String(value ?? '').trim());
  if (headers.some((value) => !value)) throw new LocalizedError('recordsEachColumnMustHaveAHeader');
  for (const [index, row] of rows.entries()) {
    if (row.length > headers.length)
      throw new LocalizedError('recordsRowValue1HasMoreValuesThanHeaders', {
        value1: String(index + 2),
      });
    while (row.length < headers.length) row.push(null);
  }
  return { headers, rows };
}

function excelValue(value: CellValue): ExchangeCell {
  if (value == null) return null;
  if (typeof value !== 'object') return value;
  // Excel serial dates represent local wall time. The import applies the CRM time zone.
  if (value instanceof Date) return value.toISOString().slice(0, -1);
  if ('richText' in value) return value.richText.map((item) => item.text).join('');
  if ('hyperlink' in value) return value.text;
  if ('result' in value && value.result !== undefined) return excelValue(value.result);
  throw new LocalizedError('recordsAnExcelCellContainsAnErrorOr');
}

export async function readExchangeFile(file: File): Promise<ExchangeSheet> {
  const data = await file.arrayBuffer();
  const bytes = new Uint8Array(data);
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const { Workbook } = (await import('exceljs-community')).default;
    const book = new Workbook();
    await book.xlsx.load(data);
    const sheet = book.worksheets[0];
    if (!sheet) throw new LocalizedError('recordsTheExcelWorkbookHasNoWorksheets');
    const matrix: ExchangeCell[][] = [];
    sheet.eachRow((row) => {
      const values = Array.from({ length: row.cellCount }, (_, index) =>
        excelValue(row.getCell(index + 1).value),
      );
      while (values.length && values.at(-1) == null) values.pop();
      if (values.length) matrix.push(values);
    });
    return table(matrix);
  }
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    source = new TextDecoder('windows-1251').decode(bytes);
  }
  if (source.includes('\0')) throw new LocalizedError('recordsSelectACSVOrXLSXFile');
  const parsed = Papa.parse<string[]>(source, {
    skipEmptyLines: true,
    delimitersToGuess: [';', ',', '\t'],
  });
  const problem = parsed.errors.find((error) => error.code !== 'UndetectableDelimiter');
  if (problem) throw new LocalizedError('recordsInvalidCsv');
  return table(parsed.data);
}

export async function encodeExchangeFile(
  sheet: ExchangeSheet,
  format: 'csv' | 'xlsx',
  encoding: 'utf-8' | 'windows-1251',
): Promise<Blob> {
  if (format === 'xlsx') {
    const { Workbook } = (await import('exceljs-community')).default;
    const book = new Workbook();
    book.addWorksheet(translateUi('recordsData')).addRows([sheet.headers, ...sheet.rows]);
    return new Blob([await book.xlsx.writeBuffer()], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  }
  const csv = Papa.unparse([sheet.headers, ...sheet.rows], {
    delimiter: ';',
    newline: '\r\n',
    escapeFormulae: true,
  });
  const type = `text/csv;charset=${encoding}`;
  if (encoding === 'utf-8') return new Blob(['\ufeff', csv], { type });
  const decoder = new TextDecoder('windows-1251');
  const alphabet = new Map(
    Array.from({ length: 256 }, (_, byte) => [decoder.decode(Uint8Array.of(byte)), byte] as const),
  );
  const result = new Uint8Array(csv.length);
  for (let index = 0; index < csv.length; index++) {
    const byte = alphabet.get(csv[index]!);
    if (byte === undefined)
      throw new LocalizedError('recordsSomeCharactersCannotBeEncodedInWindows');
    result[index] = byte;
  }
  return new Blob([result], { type });
}

export async function writeExchangeFile(
  sheet: ExchangeSheet,
  format: 'csv' | 'xlsx',
  encoding: 'utf-8' | 'windows-1251',
  filename: string,
) {
  const url = URL.createObjectURL(await encodeExchangeFile(sheet, format, encoding));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${filename}.${format}`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
