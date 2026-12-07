import type { DropdownMenuItem } from '@nuxt/ui';
import type { TranslateUi } from '@core/i18n/message-runtime';

export type ExpressionMenuItem = DropdownMenuItem & {
  label: string;
  source?: string;
  children?: ExpressionMenuItem[];
};

export function sourceMenuItems<T extends { label: string; value: string }>(
  sources: readonly T[],
  select: (source: T) => void,
): ExpressionMenuItem[] {
  const items: ExpressionMenuItem[] = [];
  for (const source of sources) {
    const labels = source.label.split(/\s+→\s+/);
    const label = labels.pop()!;
    let level = items;
    for (const parent of labels) {
      let group = level.find((item) => item.children && item.label === parent);
      if (!group) {
        group = { label: parent, children: [] };
        level.push(group);
      }
      level = group.children!;
    }
    level.push({ label, source: source.value, onSelect: () => select(source) });
  }
  return items;
}

export function searchMenuItems(items: ExpressionMenuItem[], search: string): ExpressionMenuItem[] {
  const query = search.trim().toLocaleLowerCase();
  if (!query) return items;
  function matches(level: ExpressionMenuItem[], path: string): ExpressionMenuItem[] {
    return level.flatMap((item) => {
      const label = path ? `${path} → ${item.label}` : item.label;
      if (item.children) return matches(item.children, label);
      return `${label} ${item.source ?? ''}`.toLocaleLowerCase().includes(query)
        ? [{ ...item, label }]
        : [];
    });
  }
  return matches(items, '');
}

const categories = [
  [
    'expressionFunctionsMath',
    'ABS ACOS ACOSH ASIN ASINH ATAN ATAN2 ATANH CEIL CEILING CEILING.MATH COS COSH DEGREES EVEN EXP FACT FACTDOUBLE FLOOR FLOOR.MATH GCD INT LCM LN LOG LOG10 MOD MROUND ODD PI POWER PRODUCT QUOTIENT RADIANS ROUND ROUNDDOWN ROUNDUP SIGN SIN SINH SQRT SUM SUMSQ TAN TANH TRUNC',
  ],
  ['expressionFunctionsStatistics', 'AVERAGE COUNT COUNTA COUNTBLANK MAX MEDIAN MIN'],
  ['expressionFunctionsFinance', 'DDB FV IPMT NPER NPV PMT PPMT PV RATE SLN SYD'],
  [
    'expressionFunctionsDates',
    'DATE DATETIMEVALUE DATEVALUE DAY DAYS DURATIONVALUE EDATE ELAPSEDSECONDS EOMONTH HOUR ISOWEEKNUM MINUTE MONTH NETWORKDAYS SECOND WEEKDAY WEEKNUM WORKDAY YEAR',
  ],
  [
    'expressionFunctionsText',
    'CHAR CLEAN CODE CONCAT CONCATENATE CONTAINS DOLLAR ENDSWITH EXACT FIND FIXED LEFT LEN LENGTH LOWER MID PROPER REPLACE REPT RIGHT SEARCH STARTSWITH SUBSTITUTE T TEXT TEXTJOIN TRIM UNICHAR UNICODE UPPER',
  ],
  ['expressionFunctionsLogic', 'AND COALESCE FALSE IF IFERROR IFNA NOT OR TRUE XOR'],
  [
    'expressionFunctionsValues',
    'ARRAY ISBLANK ISERR ISERROR ISLOGICAL ISNA ISNONTEXT ISNUMBER ISTEXT NUMBER STRING VALUE',
  ],
] as const;
const functionCategory = new Map(
  categories.flatMap(([label, names]) => names.split(' ').map((name) => [name, label] as const)),
);

export function functionLabel(name: string): string {
  return `${name.toUpperCase()}(…)`;
}

export function functionMenuItems(
  functions: readonly string[],
  label: TranslateUi,
  select: (name: string) => void,
): ExpressionMenuItem[] {
  const groups = new Map<string, string[]>();
  for (const name of functions) {
    const category = functionCategory.get(name.toUpperCase()) ?? 'expressionFunctionsOther';
    const names = groups.get(category);
    if (names) names.push(name);
    else groups.set(category, [name]);
  }
  return [...categories.map(([key]) => key), 'expressionFunctionsOther' as const].flatMap((key) => {
    const names = groups.get(key);
    return names
      ? [
          {
            label: label(key),
            children: names.map((name) => ({
              label: functionLabel(name),
              onSelect: () => select(name),
            })),
          },
        ]
      : [];
  });
}
