const divisionScale = 24

// Align decimal coefficients without passing through floating point.
export function decimalTotal(values: readonly unknown[], op: 'sum' | 'min' | 'max' | 'avg') {
  if (!values.length) return op === 'sum' ? '0' : undefined
  let total = 0n
  let scale = 0
  for (const [index, raw] of values.entries()) {
    if (typeof raw !== 'string' && !Number.isSafeInteger(raw)) return
    const parts = /^(-?\d+)(?:\.(\d+))?$/.exec(String(raw))
    if (!parts) return
    const [, whole, fraction = ''] = parts
    if (fraction.length > scale) {
      total *= 10n ** BigInt(fraction.length - scale)
      scale = fraction.length
    }
    const value = BigInt(whole + fraction.padEnd(scale, '0'))
    if (op === 'sum' || op === 'avg') total += value
    else if (!index || (op === 'max' ? value > total : value < total)) total = value
  }
  if (op === 'avg') {
    // Match formula.DivisionScale and PostgreSQL's half-away-from-zero ties.
    const divisor = BigInt(values.length) * 10n ** BigInt(scale)
    total = (total * 10n ** BigInt(divisionScale) + (total < 0n ? -divisor : divisor) / 2n) / divisor
    scale = divisionScale
    while (scale && total % 10n === 0n) {
      scale--
      total /= 10n
    }
  }
  const digits = (total < 0n ? -total : total).toString().padStart(scale + 1, '0')
  const value = scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits
  return (total < 0n ? '-' : '') + value
}
