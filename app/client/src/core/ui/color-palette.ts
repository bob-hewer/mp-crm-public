export const colorPalette = [
  [
    '#fee2e2',
    '#ffedd5',
    '#fef9c3',
    '#ecfccb',
    '#dcfce7',
    '#ccfbf1',
    '#cffafe',
    '#e0f2fe',
    '#dbeafe',
    '#e0e7ff',
    '#f3e8ff',
    '#e4e4e7',
  ],
  [
    '#fca5a5',
    '#fdba74',
    '#fde047',
    '#bef264',
    '#86efac',
    '#5eead4',
    '#67e8f9',
    '#7dd3fc',
    '#93c5fd',
    '#a5b4fc',
    '#d8b4fe',
    '#a1a1aa',
  ],
  [
    '#fb2c36',
    '#f97316',
    '#efb100',
    '#84cc16',
    '#00c950',
    '#14b8a6',
    '#00cddd',
    '#0ea5e9',
    '#3b82f6',
    '#6366f1',
    '#a855f7',
    '#52525b',
  ],
  [
    '#9f0712',
    '#9a3412',
    '#894b00',
    '#3f6212',
    '#016630',
    '#115e59',
    '#155e75',
    '#075985',
    '#1e40af',
    '#3730a3',
    '#6b21a8',
    '#000000',
  ],
].flat();

export function colorForeground(hex: string): string {
  const values = hex
    .replace('#', '')
    .match(/../g)
    ?.map((value) => parseInt(value, 16) / 255) ?? [0, 0, 0];
  const luminance = values.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return luminance[0]! * 0.2126 + luminance[1]! * 0.7152 + luminance[2]! * 0.0722 > 0.179
    ? '#09090b'
    : '#ffffff';
}

export function mixHex(foreground: string, background: string, weight: number): string {
  const parse = (value: string) =>
    value
      .replace('#', '')
      .match(/../g)
      ?.map((part) => parseInt(part, 16)) ?? [0, 0, 0];
  const front = parse(foreground);
  const back = parse(background);
  const ratio = Math.min(1, Math.max(0, weight));
  return `#${front
    .map((value, index) =>
      Math.round(value * ratio + back[index]! * (1 - ratio))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}
