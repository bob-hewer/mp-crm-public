import { expect, it } from 'vitest'
import { substitutionOptions, expressionInsertion, expressionPresentation, expressionShortcut, expressionTokens, type ExpressionItem } from './expression'

const price = { kind: 'field', key: 'price', label: 'Стоимость', palette: 'sky' } as const
const sum = { kind: 'function', key: 'SUM', label: 'SUM', palette: 'violet', arity: 2 } as const

it('uses the full workflow caption in search, selected formulas and templates even for names with dots', () => {
  const qualifiedLabel = 'Estimate v.2.Cost'
  const fields: ExpressionItem[] = [{ kind: 'group', key: 'read1', label: 'Estimate v.2', items: [
    { ...price, key: 'read1.price', label: 'Cost', qualifiedLabel },
  ] }]
  const catalog = substitutionOptions(fields)
  expect(catalog.fields[0]).toMatchObject({ path: qualifiedLabel, caption: qualifiedLabel, item: { label: 'Cost' } })
  const ref = '{read1.price}'
  expect(expressionPresentation(ref, fields, ref.length, true).tokens[0].label).toBe(qualifiedLabel)
  expect(expressionPresentation('{' + ref + '}', fields, null, false, true).tokens[0].label).toBe(qualifiedLabel)
})

it('folds only double-braced template references and inserts without rewriting surrounding prose', () => {
  const source = 'Use "{price}" ({{ price }})'
  const start = source.indexOf('{{')
  const end = source.indexOf('}}') + 2
  expect(expressionPresentation(source, [price], null, false, true)).toEqual({
    tokens: [{ start, end, label: price.label, palette: price.palette }], highlights: [],
  })
  expect(expressionPresentation(source, [price], end, true, true).tokens).toHaveLength(1)
  expect(expressionInsertion(source, start, end, price, true)).toEqual({ start, end, text: '{{price}}', caret: start + 9 })
})

const items: ExpressionItem[] = [
  price,
  { kind: 'field', key: 'discount', label: 'Скидка', palette: 'sky' },
  { kind: 'group', key: 'order', label: 'Заказ', items: [
    { kind: 'group', key: 'order.customer', label: 'Клиент', items: [
      { kind: 'field', key: 'order.customer.name', label: 'Имя', palette: 'teal' },
    ] },
  ] },
  { kind: 'group', key: 'formula', label: 'Формула', items: [
    { kind: 'group', key: 'math', label: 'Математика', items: [
      sum,
      { kind: 'function', key: 'ROUND', label: 'ROUND', palette: 'orange', arity: 2 },
    ] },
  ] },
]

it('lists only selectable substitution fields with their original keys and localized paths', () => {
  const options = substitutionOptions([...items, { ...price, key: 'other' }])
  expect(options.root.map(({ item }) => item.key)).toEqual(['price', 'discount', 'order', 'other'])
  expect(options.fields.map(({ item, path }) => [item.key, path])).toEqual([
    ['price', 'Стоимость'],
    ['discount', 'Скидка'],
    ['order.customer.name', 'Заказ.Клиент.Имя'],
    ['other', 'Стоимость'],
  ])
})

function labels(source: string, caret: number | null = null) {
  return expressionTokens(source, items, caret).map(token => token.label)
}

it('keeps the original UTF-16 ranges for fields, localized calls and related fields', () => {
  const source = '🛒 {price} + sum( {price},{discount} ) + {order.customer.name}'
  const tokens = expressionTokens(source, items, null)
  expect(tokens.map(({ start, end, label, palette }) => [source.slice(start, end), label, palette])).toEqual([
    ['{price}', 'Стоимость', 'sky'],
    ['sum( {price},{discount} )', 'SUM(Стоимость, Скидка)', 'violet'],
    ['{order.customer.name}', 'Имя', 'teal'],
  ])
})

it('keeps existing tags folded at either boundary and opens only the one entered', () => {
  const first = '{price}'
  const source = first + '{discount}'
  for (const edge of [0, first.length, source.length]) {
    expect(labels(source, edge)).toEqual(['Стоимость', 'Скидка'])
  }
  expect(labels(source, first.length - 1)).toEqual(['Скидка'])
  expect(labels(source, first.length + 1)).toEqual(['Стоимость'])
  const call = 'SUM({price},{discount})'
  expect(labels(call, call.length)).toEqual(['SUM(Стоимость, Скидка)'])
  expect(labels(call + ' ', call.length)).toEqual(['SUM(Стоимость, Скидка)'])
})

it('keeps a newly inserted field editable up to its closing brace until the caret leaves', () => {
  const source = '{price}'
  expect(labels(source, 1)).toEqual([])
  expect(expressionTokens(source, items, source.length, true)).toEqual([])
  expect(labels(source + '+', source.length + 1)).toEqual(['Стоимость'])
  expect(labels(source, 0)).toEqual(['Стоимость'])
  expect(labels(source)).toEqual(['Стоимость'])
})

it('shows only the outermost completed call around nested arguments, unless editing it', () => {
  const source = 'ROUND(SUM({price},{discount}), 2)'
  expect(labels(source)).toEqual(['ROUND(SUM(Стоимость, Скидка), 2)'])
  expect(labels(source + ' ', source.length + 1)).toEqual(['ROUND(SUM(Стоимость, Скидка), 2)'])
  expect(expressionTokens(source, items, source.length, true).map(token => token.label)).toEqual(['SUM(Стоимость, Скидка)'])
  expect(labels(source, source.indexOf('discount'))).toEqual(['Стоимость'])
})

it('keeps UTF-16 highlights for nested functions and paired parentheses even under a folded call', () => {
  const source = '🛒 sum \t(RoUnD((1),2),{price})'
  const { tokens, highlights } = expressionPresentation(source, items, null)
  expect(tokens.map(token => token.label)).toEqual(['SUM(ROUND((1), 2), Стоимость)'])
  expect(highlights).toEqual([
    { start: 3, end: 6, palette: 'violet' },
    { start: 8, end: 9, palette: 'blue' },
    { start: 9, end: 14, palette: 'orange' },
    { start: 14, end: 15, palette: 'amber' },
    { start: 15, end: 16, palette: 'fuchsia' },
    { start: 17, end: 18, palette: 'fuchsia' },
    { start: 20, end: 21, palette: 'amber' },
    { start: 29, end: 30, palette: 'blue' },
  ])
  expect(expressionPresentation(source, items, 16).highlights).toEqual(highlights)
})

it('tracks depth in unfinished calls while ignoring field keys, quoted text and unknown names', () => {
  const source = `OTHER({SUM(1)}, "ROUND(1,2)", 'SUM()', SUM((1) + "ROUND(`
  const { highlights } = expressionPresentation(source, items, source.length)
  expect(highlights.map(({ start, end, palette }) => [source.slice(start, end), palette])).toEqual([
    ['(', 'blue'], ['SUM', 'violet'], ['(', 'amber'], ['(', 'fuchsia'], [')', 'fuchsia'],
  ])
})

it('leaves unfinished, unknown or multiline calls open while folding their completed children', () => {
  for (const draft of ['SUM(,)', 'SUM( ,1)', 'SUM(1, )', 'SUM()', 'SUM(1+)', 'SUM({missing}, 1)']) {
    expect(labels(draft)).toEqual([])
  }
  for (const draft of ['SUM({price},', 'SUM({price}, )', 'OTHER({price})', 'SUM(OTHER({price}),2)', 'SUM({price},\n1)']) {
    expect(labels(draft)).toEqual(['Стоимость'])
  }
})

it('treats quoted text as opaque, including escaped quotes and unfinished literals', () => {
  expect(labels(String.raw`"SUM(1,2)\"{discount}" + '{price}' + {price} + "{discount}`)).toEqual(['Стоимость'])
  expect(labels('SUM(")", {price})')).toEqual(['SUM(")", Стоимость)'])
})

it('only resolves references provided by the current menu', () => {
  const fields = items.filter(item => item.kind === 'field')
  expect(expressionTokens('SUM({price},{order.customer.name})', fields, null).map(token => token.label))
    .toEqual(['Стоимость'])
})

it('replaces only the selected source and puts the caret after the field or inside the function', () => {
  expect(expressionInsertion('🛒 {discount}', 3, 13, price)).toEqual({ start: 3, end: 13, text: '{price}', caret: 10 })
  expect(expressionInsertion('1 + 20', 4, 6, sum)).toEqual({ start: 4, end: 6, text: 'SUM(,)', caret: 8 })
  for (const [arity, text] of [[0, 'SUM()'], [1, 'SUM()'], [3, 'SUM(,,)']] as const) {
    expect(expressionInsertion('', 0, 0, { ...sum, arity })).toEqual({ start: 0, end: 0, text, caret: 4 })
  }
})

it('inserts a nested call in the first empty slot and leaves the caret inside it', () => {
  const source = 'SUM(,)'
  const change = expressionInsertion(source, 4, 4, { kind: 'function', key: 'ABS', label: 'ABS', palette: 'emerald', arity: 1 })
  expect(source.slice(0, change.start) + change.text + source.slice(change.end)).toBe('SUM(ABS(),)')
  expect(change.caret).toBe(8)
})

it('advances past the comma only for an empty selection followed by an empty argument', () => {
  const source = 'SUM({discount},)'
  const at = source.indexOf(',')
  expect(expressionInsertion(source, at, at, price))
    .toEqual({ start: at + 1, end: at + 1, text: '{price}', caret: at + 8 })
  const nested = 'SUM(ROUND(1,2),,)'
  const afterCall = nested.indexOf(',,')
  expect(expressionInsertion(nested, afterCall, afterCall, sum))
    .toEqual({ start: afterCall + 1, end: afterCall + 1, text: 'SUM(,)', caret: afterCall + 5 })
  expect(expressionInsertion('SUM({discount},1)', at, at, price).start).toBe(at)
  expect(expressionInsertion('SUM(123,)', 7, 7, price).start).toBe(7)
  expect(expressionInsertion(source, at, at + 1, price).start).toBe(at)
})

it('keeps the catalog caption separate from the key inserted into the source', () => {
  const localized = { ...sum, label: 'Сумма' }
  expect(expressionInsertion('', 0, 0, localized).text).toBe('SUM(,)')
  expect(expressionTokens('SUM(1,2)', [localized], null)[0].label).toBe('Сумма(1, 2)')
})

it('moves across or removes a single folded field or call at the caret', () => {
  const first = '🛒 {price}'
  const source = first + 'SUM({price},{discount})'
  const tokens = expressionTokens(source, items, first.length)
  expect(expressionShortcut(tokens, first.length, 'ArrowLeft')).toEqual({ caret: 3 })
  expect(expressionShortcut(tokens, first.length, 'ArrowRight')).toEqual({ caret: source.length })
  expect(expressionShortcut(tokens, first.length, 'Backspace')).toEqual({
    start: 3, end: first.length, text: '', caret: 3,
  })
  expect(expressionShortcut(tokens, source.length, 'Backspace')).toEqual({
    start: first.length, end: source.length, text: '', caret: first.length,
  })
  expect(expressionShortcut(tokens, source.length, 'ArrowLeft')).toEqual({ caret: first.length })
  expect(expressionShortcut(tokens, 3, 'ArrowRight')).toEqual({ caret: first.length })
})

it('leaves other keys, plain text and reopened source to Monaco', () => {
  const source = '{price} '
  const tokens = expressionTokens(source, items, null)
  for (const key of ['Backspace', 'ArrowLeft', 'ArrowRight']) {
    expect(expressionShortcut(tokens, source.length, key)).toBeUndefined()
    expect(expressionShortcut([], source.length - 1, key)).toBeUndefined()
  }
  expect(expressionShortcut(tokens, source.length - 1, 'Delete')).toBeUndefined()
})
