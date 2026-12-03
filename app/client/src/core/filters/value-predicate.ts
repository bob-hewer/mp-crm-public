import program from './predicate-program.json';
import folding from './unicode-casefold.json';

const operators: Readonly<Record<string, readonly string[]>> = program.operators;
const primitives: Readonly<Record<string, readonly (readonly string[])[]>> = program.values;

export function evaluateGroup<T>(
  logic: keyof typeof program.groups,
  inputs: readonly T[],
  evaluate: (input: T) => boolean | null | undefined,
): boolean | null | undefined {
  const decisive = program.groups[logic];
  let unavailable = false;
  let sqlNull = false;
  for (const input of inputs) {
    const value = evaluate(input);
    if (value === decisive) return decisive;
    unavailable ||= value === undefined;
    sqlNull ||= value === null;
  }
  return unavailable ? undefined : sqlNull ? null : !decisive;
}

function casefold(text: string): string {
  const mapping: Readonly<Record<string, string>> = folding.mapping;
  return Array.from(text, (character) => mapping[character] ?? character.toLowerCase()).join('');
}

/** Execute the shared predicate bytecode against typed local values. */
export function compileValuePredicate<T>(
  operator: string,
  right: readonly T[],
  compare: (left: T, right: T) => number,
  textOperand?: string,
  flags?: { rightNull: boolean; hasNull: boolean },
): (left: T | null) => boolean | null {
  const instructions = operators[operator];
  const branches =
    instructions?.[0] === 'member'
      ? program.membership
      : instructions && primitives[instructions[0]!];
  if (!branches) throw new Error('Unsupported condition operator');
  const needle = textOperand === undefined ? '' : casefold(textOperand);
  return (left) => {
    function read(atom: string): boolean | null {
      switch (atom) {
        case 'always':
        case 'yes':
          return true;
        case 'no':
          return false;
        case 'right_null':
          return flags?.rightNull ?? false;
        case 'has_null':
          return flags?.hasNull ?? false;
        case 'unknown':
          return null;
        case 'left_null':
          return left === null;
        case 'empty':
          return right.length === 0 && !flags?.hasNull;
        case 'member':
          return right.some((item) => compare(left!, item) === 0);
        case 'equal':
          return compare(left!, right[0]!) === 0;
        case 'less':
          return compare(left!, right[0]!) < 0;
        case 'greater':
          return compare(left!, right[0]!) > 0;
        case 'prefix':
          return casefold(String(left)).startsWith(needle);
        case 'suffix':
          return casefold(String(left)).endsWith(needle);
        case 'contains':
          return casefold(String(left)).includes(needle);
        default:
          throw new Error('Unsupported predicate instruction');
      }
    }
    for (const [guard, result] of branches!) {
      if (read(guard!)) {
        const value = read(result!);
        return value === null ? null : instructions![1] === 'not' ? !value : value;
      }
    }
    throw new Error('Predicate has no result');
  };
}
