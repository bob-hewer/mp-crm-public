import { expect, it } from 'vitest';
import { encodeExchangeFile, readExchangeFile } from '@core/records/record-exchange-file';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';

const sheet = {
  headers: ['Имя', 'Примечание'],
  rows: [
    ['Артист', 'Кавычки ";", новая\nстрока'],
    ['Бета', 'Ёж'],
    ['+7999', '@ник'],
    ["'+123", '=SUM(A1)'],
  ],
};
it('round trips XLSX without altering values', async () => {
  const blob = await encodeExchangeFile(sheet, 'xlsx', 'utf-8');
  expect(await readExchangeFile(new File([blob], 'данные'))).toEqual(sheet);
});

it.each(['utf-8', 'windows-1251'] as const)(
  'protects formula-like CSV exports in %s',
  async (encoding) => {
    const blob = await encodeExchangeFile(sheet, 'csv', encoding);
    expect(await readExchangeFile(new File([blob], 'данные.csv'))).toEqual({
      headers: sheet.headers,
      rows: [...sheet.rows.slice(0, 2), ["'+7999", "'@ник"], ["'+123", "'=SUM(A1)"]],
    });
  },
);

it('keeps literal apostrophes from a third-party CSV', async () => {
  const file = new File(["Name;Value\r\nRow;'+123\r\nRow;''@name"], 'external.csv');
  expect(await readExchangeFile(file)).toEqual({
    headers: ['Name', 'Value'],
    rows: [
      ['Row', "'+123"],
      ['Row', "''@name"],
    ],
  });
});
it('reports unrepresentable characters in Windows-1251', async () => {
  await expect(
    encodeExchangeFile({ headers: ['Имя'], rows: [['🎵']] }, 'csv', 'windows-1251').catch(
      publicErrorDescription,
    ),
  ).resolves.toContain('UTF-8');
});
