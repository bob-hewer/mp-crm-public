/** Compare validated decimal literals without converting their value to Number. */
export function compareDecimals(left: string, right: string): number {
  const [ai, af = ''] = left.split('.');
  const [bi, bf = ''] = right.split('.');
  const scale = Math.max(af.length, bf.length);
  const a = BigInt(`${ai}${af}`) * 10n ** BigInt(scale - af.length);
  const b = BigInt(`${bi}${bf}`) * 10n ** BigInt(scale - bf.length);
  return a < b ? -1 : a > b ? 1 : 0;
}
