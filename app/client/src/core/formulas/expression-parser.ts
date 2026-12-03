import { LocalizedError } from '@core/i18n/localized-error';
const precedence: Readonly<Record<string, number>> = {
  '??': 1,
  '||': 2,
  '&&': 3,
  '==': 4,
  '!=': 4,
  '<': 5,
  '<=': 5,
  '>': 5,
  '>=': 5,
  '.': 6,
  '+': 6,
  '-': 6,
  '*': 7,
  '/': 7,
  '%': 7,
};

export const formulaFunctions: Readonly<Record<string, readonly [number, number]>> = {
  elapsedSeconds: [1, 1],
  dateValue: [1, 1],
  datetimeValue: [1, 1],
  durationValue: [1, 1],
  concat: [1, Infinity],
  lower: [1, 1],
  upper: [1, 1],
  trim: [1, 1],
  length: [1, 1],
  coalesce: [1, Infinity],
  abs: [1, 1],
  round: [1, 2],
  floor: [1, 1],
  ceil: [1, 1],
  min: [1, Infinity],
  max: [1, Infinity],
  contains: [2, 2],
  startsWith: [2, 2],
  endsWith: [2, 2],
  left: [2, 2],
  right: [2, 2],
};

const reserved = new Set(['let', 'const', 'if', 'else', 'return', 'true', 'false', 'null']);

/** A tight dot between names belongs to the field path. Other dots join expressions. */
export function formulaToken(source: string, offset: number, token: string): string {
  return token === '.' &&
    /[a-zA-Z0-9_]/.test(source.charAt(offset - 1)) &&
    /[a-zA-Z_]/.test(source.charAt(offset + 1))
    ? '.path'
    : token;
}

export interface FormulaOperation {
  kind: 'literal' | 'reference' | 'array' | 'call' | 'unary' | 'binary' | 'conditional';
  token: string;
  arity: number;
}
export interface ExpressionCompiler {
  emit(operation: FormulaOperation): void;
  functions: Readonly<Record<string, readonly [number, number]>>;
}

/** Mirrors the bounded server grammar for immediate authoring feedback; publication remains authoritative. */
export function parseFormula(source: string, compiler?: ExpressionCompiler): readonly string[] {
  if (!source.trim() || source.length > 4096) throw new LocalizedError('formulaExpressionLength');
  const tokens: string[] = [];
  const pattern =
    /\s+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\d+(?:\.\d+)?|[a-zA-Z_][a-zA-Z0-9_]*|\?\?|&&|\|\||==|!=|<=|>=|[+*/%<>!?:(),[\]{};=.-]/gy;
  let offset = 0;
  while (offset < source.length) {
    pattern.lastIndex = offset;
    const match = pattern.exec(source);
    if (!match) throw new LocalizedError('formulaInvalidToken', { value1: String(offset + 1) });
    offset = pattern.lastIndex;
    if (match[0].trim()) tokens.push(formulaToken(source, match.index, match[0]));
    if (tokens.length > 512) throw new LocalizedError('formulaTokenLimit');
  }

  let cursor = 0;
  const dependencies = new Set<string>();
  let locals = new Map<string, boolean>();
  const take = () => tokens[cursor++];
  const expect = (token: string) => {
    if (take() !== token) throw new LocalizedError('formulaExpectedToken', { value1: token });
  };
  const identifier = (value: string | undefined): value is string =>
    Boolean(value && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) && !reserved.has(value));

  const expression = (minimum = 0, depth = 0): void => {
    if (depth > 32) throw new LocalizedError('formulaExpressionDepth');
    const token = take();
    if (token === '(') {
      expression(0, depth + 1);
      expect(')');
    } else if (token === '!' || token === '-' || token === '+') {
      expression(8, depth + 1);
      compiler?.emit({ kind: 'unary', token, arity: 1 });
    } else if (token === '[') {
      let count = 0;
      if (tokens[cursor] !== ']')
        do {
          expression(0, depth + 1);
          count++;
        } while (tokens[cursor] === ',' && take());
      expect(']');
      compiler?.emit({ kind: 'array', token, arity: count });
    } else if (token && /^\d/.test(token)) {
      compiler?.emit({ kind: 'literal', token, arity: 0 });
    } else if (token?.startsWith('"') || token?.startsWith("'")) {
      compiler?.emit({ kind: 'literal', token, arity: 0 });
      const content = token.slice(1, -1);
      for (const escape of content.matchAll(/\\(?:u[0-9a-f]{4}|.)|./gis)) {
        const value = escape[0];
        if (/^\\u[0-9a-fA-F]{4}$/.test(value)) {
          const code = Number.parseInt(value.slice(2), 16);
          if (code >= 0xd800 && code <= 0xdfff) throw new LocalizedError('formulaSurrogateEscape');
        } else if (value.startsWith('\\') && !/^\\[nrtbf\\"'/]$/.test(value)) {
          throw new LocalizedError('formulaInvalidEscape');
        } else if (value.charCodeAt(0) < 32) throw new LocalizedError('formulaUnescapedControl');
      }
    } else if (token === 'true' || token === 'false' || token === 'null') {
      compiler?.emit({ kind: 'literal', token, arity: 0 });
    } else if (identifier(token) && !token.startsWith('__')) {
      if (tokens[cursor] === '(') {
        const functions = compiler?.functions ?? formulaFunctions;
        const limits = Object.hasOwn(functions, token) ? functions[token] : undefined;
        if (!limits) throw new LocalizedError('formulaUnknownFunction', { value1: token });
        take();
        let count = 0;
        if (tokens[cursor] !== ')')
          do {
            expression(0, depth + 1);
            count += 1;
          } while (tokens[cursor] === ',' && take());
        expect(')');
        if (count < limits[0] || count > limits[1])
          throw new LocalizedError('formulaArgumentCount', { value1: token });
        compiler?.emit({ kind: 'call', token, arity: count });
      } else {
        let key = token;
        while (tokens[cursor] === '.path') {
          take();
          const segment = take();
          if (!identifier(segment) || locals.has(token))
            throw new LocalizedError('formulaInvalidFieldPath');
          key += `.${segment}`;
          if (key.split('.').length > 3) throw new LocalizedError('formulaFieldPathDepth');
        }
        if (!locals.has(key)) dependencies.add(key);
        compiler?.emit({ kind: 'reference', token: key, arity: 0 });
      }
    } else throw new LocalizedError('formulaExpectedExpression');

    while (cursor < tokens.length) {
      const operator = tokens[cursor]!;
      const level = precedence[operator];
      if (level === undefined || level < minimum) break;
      take();
      expression(level + 1, depth + 1);
      compiler?.emit({ kind: 'binary', token: operator, arity: 2 });
    }
    if (minimum === 0 && tokens[cursor] === '?') {
      take();
      expression(0, depth + 1);
      expect(':');
      expression(0, depth + 1);
      compiler?.emit({ kind: 'conditional', token: '?', arity: 3 });
    }
  };

  const statement = (depth = 0): void => {
    if (depth > 32) throw new LocalizedError('formulaStatementDepth');
    const block = () => {
      expect('{');
      const outer = locals;
      locals = new Map(outer);
      while (cursor < tokens.length && tokens[cursor] !== '}') {
        if (tokens[cursor] === ';') take();
        else statement(depth + 1);
      }
      expect('}');
      locals = outer;
    };
    const token = tokens[cursor];
    if (token === 'if') {
      take();
      expect('(');
      expression();
      expect(')');
      block();
      if (tokens[cursor] === 'else') {
        take();
        if (tokens[cursor] === 'if') statement(depth + 1);
        else block();
      }
      return;
    }
    if (token === 'let' || token === 'const') {
      take();
      const key = take();
      if (!identifier(key) || locals.has(key) || Object.hasOwn(formulaFunctions, key))
        throw new LocalizedError('formulaInvalidLocalVariable');
      expect('=');
      expression();
      locals.set(key, token === 'const');
    } else if (token && tokens[cursor + 1] === '=') {
      take();
      take();
      if (!locals.has(token) || locals.get(token))
        throw new LocalizedError('formulaAssignmentTarget');
      expression();
    } else {
      if (token === 'return') take();
      expression();
    }
    if (tokens[cursor] === ';') take();
    else if (cursor < tokens.length && tokens[cursor] !== '}')
      throw new LocalizedError('formulaExpectedSeparator');
  };

  if (compiler) {
    expression();
    if (cursor !== tokens.length) throw new LocalizedError('formulaExpectedSingleExpression');
    return [...dependencies];
  }
  let hasStatement = false;
  while (cursor < tokens.length) {
    if (tokens[cursor] === ';') take();
    else {
      statement();
      hasStatement = true;
    }
  }
  if (!hasStatement) throw new LocalizedError('formulaExpectedExpression');
  if (dependencies.size > 48) throw new LocalizedError('formulaDependencyLimit');
  return [...dependencies];
}
