/** Numeric intermediates mirror the server's bounded Fraction calculations. */
export class FormulaNumber {
  readonly numerator: bigint;
  readonly denominator: bigint;
  constructor(numerator: bigint, denominator = 1n) {
    if (!denominator) throw new RangeError('Zero denominator');
    if (denominator < 0n) {
      numerator = -numerator;
      denominator = -denominator;
    }
    let a = numerator < 0n ? -numerator : numerator,
      b = denominator;
    while (b) [a, b] = [b, a % b];
    this.numerator = numerator / a;
    this.denominator = denominator / a;
    if (
      this.numerator.toString(2).replace('-', '').length > 4096 ||
      this.denominator.toString(2).length > 4096
    )
      throw new RangeError('Numeric intermediate exceeds calculation limits');
  }
  static parse(input: string | number | bigint) {
    const source = String(input).trim();
    const parts = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(source);
    if (!parts || !(parts[2] || parts[3]) || source.length > 4096)
      throw new TypeError('Expected a decimal');
    const scale = (parts[3]?.length ?? 0) - Number(parts[4] ?? 0);
    if (Math.abs(scale) > 4096) throw new RangeError('Numeric scale exceeds calculation limits');
    const digits = BigInt((parts[1] || '') + parts[2] + (parts[3] ?? ''));
    return new FormulaNumber(
      digits * 10n ** BigInt(Math.max(-scale, 0)),
      10n ** BigInt(Math.max(scale, 0)),
    );
  }
  compare(other: FormulaNumber) {
    const delta = this.numerator * other.denominator - other.numerator * this.denominator;
    return delta < 0n ? -1 : delta > 0n ? 1 : 0;
  }
  calculate(operator: string, right: FormulaNumber): FormulaNumber | null {
    const a = this.numerator,
      b = this.denominator,
      c = right.numerator,
      d = right.denominator;
    switch (operator) {
      case '+':
        return new FormulaNumber(a * d + c * b, b * d);
      case '-':
        return new FormulaNumber(a * d - c * b, b * d);
      case '*':
        return new FormulaNumber(a * c, b * d);
      case '/':
        return c ? new FormulaNumber(a * d, b * c) : null;
      case '%':
        return c ? new FormulaNumber((a * d) % (b * c), b * d) : null;
      default:
        throw new Error('Unsupported numeric operator');
    }
  }
  round(places: number) {
    if (!Number.isInteger(places) || places < 0 || places > 12)
      throw new RangeError('Invalid precision');
    const scale = 10n ** BigInt(places);
    const signed = this.numerator * scale;
    const absolute = signed < 0n ? -signed : signed;
    const rounded =
      absolute / this.denominator +
      (2n * (absolute % this.denominator) >= this.denominator ? 1n : 0n);
    return new FormulaNumber(signed < 0n ? -rounded : rounded, scale);
  }
  toFixed(places: number) {
    const rounded = this.round(places);
    const scaled = (rounded.numerator * 10n ** BigInt(places)) / rounded.denominator;
    if (places === 0) return scaled.toString();
    const sign = scaled < 0n ? '-' : '';
    const digits = (scaled < 0n ? -scaled : scaled).toString().padStart(places + 1, '0');
    return sign + digits.slice(0, -places) + '.' + digits.slice(-places);
  }
  toString() {
    return this.toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
  }
}
