import { Temporal } from 'temporal-polyfill';
import { LocalizedError } from '@core/i18n/localized-error';
import { formulaFunctions, parseFormula } from './expression-parser';
import { FormulaNumber as Numeric } from './formula-number';

export class FormulaDate {
  readonly ordinal: bigint;
  constructor(
    readonly raw: string,
    readonly kind: 'date' | 'datetime',
  ) {
    if (kind === 'date') {
      const day = Temporal.PlainDate.from(raw);
      if (day.toString() !== raw) invalid();
      this.ordinal = day.toZonedDateTime('UTC').epochNanoseconds;
    } else this.ordinal = Temporal.Instant.from(raw).epochNanoseconds;
  }
}
type Value = string | boolean | Numeric | FormulaDate | null | Value[];
type Read = (key: string) => Value;
type Resolve = (read: Read) => Value;
function invalid(): never {
  throw new TypeError('Invalid expression operand');
}
const number = (v: Value): Numeric => (v instanceof Numeric ? v : invalid());
const zero = new Numeric(0n);
export const versionedConditionFunctions = ['abs', 'ABS', 'concat', 'coalesce', 'IF'];
const versionedConditionOperators = new Set(['+', '-', '*', '.', '??', '==', '!=', '&&', '||']);
function unsupportedCondition(): never {
  throw new LocalizedError('filtersVersionedOperationUnavailable');
}
const text = (v: Value): string => (typeof v === 'string' && v.length <= 100_000 ? v : invalid());
const whole = (v: Value): number => {
  const n = number(v);
  return n.denominator === 1n && n.numerator >= 0n ? Number(n.numerator) : invalid();
};
function binary(op: string, a: Value, b: Value, strictArithmetic: boolean): Value {
  if (['==', '!='].includes(op)) {
    const same =
      a instanceof FormulaDate && b instanceof FormulaDate
        ? a.kind === b.kind && a.ordinal === b.ordinal
        : a instanceof Numeric && b instanceof Numeric
          ? a.compare(b) === 0
          : a === b;
    return op === '==' ? same : !same;
  }
  if (a === null || b === null) {
    if (!strictArithmetic) return null;
    if (op === '.' || (op === '+' && (typeof a === 'string' || typeof b === 'string'))) {
      a ??= '';
      b ??= '';
    } else if (['+', '-', '*', '/', '%'].includes(op)) {
      a ??= zero;
      b ??= zero;
    } else return null;
  }
  if (op === '.' || (op === '+' && typeof a === 'string')) return text(text(a) + text(b));
  if (['<', '<=', '>', '>='].includes(op)) {
    const c =
      a instanceof FormulaDate && b instanceof FormulaDate && a.kind === b.kind
        ? a.ordinal < b.ordinal
          ? -1
          : a.ordinal > b.ordinal
            ? 1
            : 0
        : a instanceof Numeric
          ? a.compare(number(b))
          : text(a) < text(b)
            ? -1
            : text(a) > text(b)
              ? 1
              : 0;
    return op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
  }
  const result = number(a).calculate(op, number(b));
  if (result === null && strictArithmetic) throw new RangeError('Division by zero');
  return result;
}
function call(op: string, args: Value[], strictArithmetic: boolean): Value {
  const a = args[0]!,
    b = args[1]!;
  if (op === 'string')
    return Array.isArray(a)
      ? invalid()
      : a === null
        ? ''
        : a instanceof FormulaDate
          ? a.raw
          : String(a);
  if (op === 'array') return Array.isArray(a) ? a : invalid();
  if (op === 'concat' && strictArithmetic) args = args.map((value) => value ?? '');
  if (args.includes(null)) return null;
  switch (op) {
    case 'number':
      return a instanceof Numeric ? a : Numeric.parse(text(a));
    case 'dateValue':
    case 'datetimeValue':
      return new FormulaDate(text(a), op === 'dateValue' ? 'date' : 'datetime');
    case 'durationValue':
      return whole(a) <= 315576000 ? number(a) : invalid();
    case 'upper':
      return text(a).toUpperCase();
    case 'lower':
      return text(a).toLowerCase();
    case 'trim':
      return text(a).trim();
    case 'concat':
      return text(args.map(text).join(''));
    case 'length':
      return Numeric.parse(Array.isArray(a) ? a.length : Array.from(text(a)).length);
    case 'contains':
      return text(a).includes(text(b));
    case 'startsWith':
      return text(a).startsWith(text(b));
    case 'endsWith':
      return text(a).endsWith(text(b));
    case 'left':
      return Array.from(text(a)).slice(0, whole(b)).join('');
    case 'right':
      return whole(b) ? Array.from(text(a)).slice(-whole(b)).join('') : '';
    case 'round':
      return number(a).round(args.length > 1 ? whole(b) : 0);
    case 'min':
    case 'max':
      return args
        .map(number)
        .reduce((x, y) => ((op === 'min' ? x.compare(y) <= 0 : x.compare(y) >= 0) ? x : y));
    case 'abs':
    case 'floor':
    case 'ceil': {
      const n = number(a),
        p = n.numerator,
        d = n.denominator;
      if (op === 'abs') return new Numeric(p < 0n ? -p : p, d);
      return new Numeric(
        p / d + (p % d && (op === 'floor' ? p < 0n : p > 0n) ? (p < 0n ? -1n : 1n) : 0n),
      );
    }
    default:
      return invalid();
  }
}
function literal(token: string): Value {
  if (/^\d/.test(token)) return Numeric.parse(token);
  if (token === 'true' || token === 'false') return token === 'true';
  if (token === 'null') return null;
  return token
    .slice(1, -1)
    .replace(/\\(u[0-9a-f]{4}|.)/gi, (_, c: string) =>
      c[0] === 'u'
        ? String.fromCharCode(parseInt(c.slice(1), 16))
        : ({ r: '\r', n: '\n', t: '\t', b: '\b', f: '\f' }[c] ?? c),
    );
}
export function compileLocalExpression(
  source: string,
  scope: 'condition' | 'record' = 'condition',
  strictArithmetic = false,
) {
  const stack: Resolve[] = [];
  const keys = new Set<string>();
  const versionedCondition = strictArithmetic && scope === 'condition';
  function reference(path: string): Resolve {
    const key =
      scope === 'record'
        ? /^[a-z][A-Za-z0-9]{0,62}$/.exec(path)?.[0]
        : /^currentRecord\.values\.([a-z][A-Za-z0-9]{0,62})$/.exec(path)?.[1];
    if (!key) return invalid();
    keys.add(key);
    return (read) => read(key);
  }
  parseFormula(source, {
    functions: {
      ...formulaFunctions,
      ...(scope === 'condition' ? { ABS: [1, 1], IF: [3, 3] } : {}),
      ref: [1, 1],
      number: [1, 1],
      string: [1, 1],
      array: [1, 1],
    },
    emit({ kind, token, arity }) {
      if (
        versionedCondition &&
        (kind === 'array' ||
          (kind === 'binary' && !versionedConditionOperators.has(token)) ||
          (kind === 'call' && token !== 'ref' && !versionedConditionFunctions.includes(token)))
      )
        unsupportedCondition();
      const args = stack.splice(stack.length - arity, arity);
      const left = args[0]!,
        right = args[1]!;
      switch (kind) {
        case 'reference':
          stack.push(reference(token));
          break;
        case 'literal': {
          const v = literal(token);
          if (
            versionedCondition &&
            (v instanceof Numeric
              ? v.denominator !== 1n || v.numerator > 9223372036854775807n
              : typeof v === 'string' && v.includes('\0'))
          )
            unsupportedCondition();
          stack.push(() => v);
          break;
        }
        case 'array':
          stack.push((read) => args.map((a) => a(read)));
          break;
        case 'conditional':
          stack.push((read) => (left(read) === true ? right(read) : args[2]!(read)));
          break;
        case 'call':
          if (token === 'elapsedSeconds') invalid();
          if (token === 'IF')
            stack.push((read) => (left(read) === true ? right(read) : args[2]!(read)));
          else if (token === 'ref') stack.push(reference(text(left(invalid))));
          else if (token === 'coalesce')
            stack.push((read) => {
              for (const arg of args) {
                const v = arg(read);
                if (v !== null) return v;
              }
              return null;
            });
          else
            stack.push((read) =>
              call(
                token === 'ABS' ? 'abs' : token,
                args.map((a) => a(read)),
                strictArithmetic,
              ),
            );
          break;
        case 'unary':
          stack.push((read) => {
            const v = left(read);
            if (v === null) return strictArithmetic && token !== '!' ? zero : null;
            if (token === '!') return !v;
            return token === '+'
              ? number(v)
              : new Numeric(-number(v).numerator, number(v).denominator);
          });
          break;
        case 'binary':
          stack.push((read) => {
            const a = left(read);
            if (token === '??') return a ?? right(read);
            if (token === '&&') return a === true && right(read) === true;
            if (token === '||') return a === true || right(read) === true;
            return binary(token, a, right(read), strictArithmetic);
          });
      }
    },
  });
  if (keys.size > 16 || stack.length !== 1) invalid();
  return { keys, evaluate: stack[0]! };
}
