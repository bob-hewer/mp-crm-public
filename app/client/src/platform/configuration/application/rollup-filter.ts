import { parseFormula } from '@core/formulas/expression-parser';

export interface RollupFilterField {
  value: string;
  label: string;
  type: string;
  config?: Record<string, unknown>;
  many?: boolean;
}
export interface RollupCondition {
  field: string;
  operator: string;
  value: string;
  kind: 'string' | 'number' | 'boolean' | 'null' | 'date' | 'datetime' | 'duration' | 'array';
}
export interface RollupGroup {
  logic: 'and' | 'or';
  children: RollupNode[];
}
export type RollupNode = RollupCondition | RollupGroup;

export function newRollupCondition(field: RollupFilterField): RollupCondition {
  const kind =
    field.type === 'date' || field.type === 'datetime' || field.type === 'duration'
      ? field.type
      : ['string_array', 'multi_enum', 'multi_url', 'multi_email', 'multi_phone'].includes(
            field.type,
          )
        ? 'array'
        : ['integer', 'decimal', 'currency'].includes(field.type)
          ? 'number'
          : field.type === 'boolean'
            ? 'boolean'
            : 'string';
  return {
    field: field.value,
    operator: '==',
    kind,
    value:
      kind === 'boolean'
        ? 'false'
        : kind === 'number' || kind === 'duration'
          ? '0'
          : kind === 'array'
            ? '[]'
            : '',
  };
}

/** Convert only the visual builder grammar. Unsupported existing filters remain untouched. */
export function readRollupFilter(source: string): RollupGroup {
  if (!source.trim()) return { logic: 'and', children: [] };
  parseFormula(source);
  const pattern =
    /\s+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\d+(?:\.\d+)?|[a-zA-Z_][a-zA-Z0-9_.]*|&&|\|\||==|!=|<=|>=|[\[\](),<>!-]/gy;
  const tokens: string[] = [];
  let offset = 0;
  while (offset < source.length) {
    pattern.lastIndex = offset;
    const match = pattern.exec(source);
    if (!match) throw new Error('Unsupported filter token');
    offset = pattern.lastIndex;
    if (match[0].trim()) tokens.push(match[0]);
  }
  let index = 0;
  const take = () => tokens[index++];
  const expect = (value: string) => {
    if (take() !== value) throw new Error('Unsupported filter');
  };
  const field = () => {
    const value = take();
    if (!value || !/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*){0,2}$/.test(value))
      throw new Error('Unsupported field');
    return value;
  };
  const literal = (): Pick<RollupCondition, 'value' | 'kind'> => {
    let token = take();
    if (token === '[') {
      const values: string[] = [];
      if (tokens[index] !== ']') {
        do {
          const item = literal();
          if (item.kind !== 'string') throw new Error('Expected string array');
          values.push(item.value);
          if (tokens[index] !== ',') break;
          take();
        } while (true);
      }
      expect(']');
      return { kind: 'array', value: JSON.stringify(values) };
    }
    if (token && ['dateValue', 'datetimeValue', 'durationValue'].includes(token)) {
      expect('(');
      const value = literal();
      expect(')');
      const kind =
        token === 'dateValue' ? 'date' : token === 'datetimeValue' ? 'datetime' : 'duration';
      if (value.kind !== (kind === 'duration' ? 'number' : 'string'))
        throw new Error('Invalid typed literal');
      return { kind, value: value.value };
    }
    if (token === '-') token = `-${take()}`;
    if (!token) throw new Error('Missing value');
    if (token.startsWith('"')) return { kind: 'string', value: JSON.parse(token) as string };
    if (token.startsWith("'")) {
      const content = token.slice(1, -1);
      if (/\\(?!['\\])/.test(content)) throw new Error('Unsupported string escape');
      return { kind: 'string', value: content.replace(/\\(['\\])/g, '$1') };
    }
    if (/^-?\d+(\.\d+)?$/.test(token)) return { kind: 'number', value: token };
    if (token === 'true' || token === 'false') return { kind: 'boolean', value: token };
    if (token === 'null') return { kind: 'null', value: '' };
    throw new Error('Unsupported value');
  };
  const atom = (): RollupNode => {
    if (tokens[index] === '(') {
      take();
      const node = or();
      expect(')');
      return node;
    }
    const negated = tokens[index] === '!';
    if (negated) take();
    if (['contains', 'startsWith', 'endsWith'].includes(tokens[index] ?? '')) {
      const operator = `${negated ? '!' : ''}${take()}`;
      expect('(');
      const key = field();
      expect(',');
      const value = literal();
      expect(')');
      return { field: key, operator, ...value };
    }
    if (negated) throw new Error('Unsupported negation');
    const key = field();
    const operator = take();
    if (!operator || !['==', '!=', '<', '<=', '>', '>='].includes(operator))
      throw new Error('Unsupported comparison');
    return { field: key, operator, ...literal() };
  };
  const and = (): RollupNode => {
    const children = [atom()];
    while (tokens[index] === '&&') {
      take();
      children.push(atom());
    }
    return children.length === 1 ? children[0]! : { logic: 'and', children };
  };
  const or = (): RollupNode => {
    const children = [and()];
    while (tokens[index] === '||') {
      take();
      children.push(and());
    }
    return children.length === 1 ? children[0]! : { logic: 'or', children };
  };
  const result = or();
  if (index !== tokens.length) throw new Error('Unsupported filter');
  return 'logic' in result ? result : { logic: 'and', children: [result] };
}

export function writeRollupFilter(group: RollupGroup): string {
  const write = (node: RollupNode): string => {
    if ('logic' in node) {
      const children = node.children.map(write).filter(Boolean);
      return children.length ? `(${children.join(node.logic === 'and' ? ' && ' : ' || ')})` : '';
    }
    if (!/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*){0,2}$/.test(node.field))
      throw new Error('Invalid field');
    let value =
      node.kind === 'string'
        ? JSON.stringify(node.value)
        : node.kind === 'null'
          ? 'null'
          : node.value;
    if (node.kind === 'date' || node.kind === 'datetime')
      value = `${node.kind}Value(${JSON.stringify(node.value)})`;
    if (node.kind === 'duration') {
      if (!/^\d+$/.test(node.value)) throw new Error('Invalid duration');
      value = `durationValue(${node.value})`;
    }
    if (node.kind === 'array') {
      const values: unknown = JSON.parse(node.value);
      if (!Array.isArray(values) || !values.every((item: unknown) => typeof item === 'string'))
        throw new Error('Invalid string array');
      value = JSON.stringify(values);
    }
    if (node.kind === 'number' && !/^-?\d+(\.\d+)?$/.test(value)) throw new Error('Invalid number');
    if (node.kind === 'boolean' && value !== 'true' && value !== 'false')
      throw new Error('Invalid boolean');
    if (['==', '!=', '<', '<=', '>', '>='].includes(node.operator))
      return `${node.field} ${node.operator} ${value}`;
    if (!/^!?(contains|startsWith|endsWith)$/.test(node.operator))
      throw new Error('Invalid operator');
    return `${node.operator}(${node.field}, ${value})`;
  };
  const result = write(group);
  if (result) parseFormula(result);
  return result;
}
