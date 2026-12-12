import { expect, it } from 'vitest'
import { expressionInsertion, expressionTokens, type ExpressionItem } from './expression'

const price = { kind: 'field', key: 'price', label: 'Стоимость', palette: 'sky' } as const
const sum = { kind: 'function', key: 'SUM', label: 'SUM', palette: 'violet', arity: 2 } as const

const items: ExpressionItem[] = [
  price,
  { kind: 'field', key: 'discount', label: 'Скидка', palette: 'sky' },
  { kind: 'group', label: 'Заказ', items: [
    { kind: 'group', label: 'Клиент', items: [
      { kind: 'field', key: 'order.customer.name', label: 'Имя', palette: 'teal' },
    ] },
  ] },
  { kind: 'group', label: 'Формула', items: [
    { kind: 'group', label: 'Математика', items: [
      sum,
      { kind: 'function', key: 'ROUND', label: 'ROUND', palette: 'orange', arity: 2 },
    ] },
  ] },
]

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

it('keeps the field editable up to its closing brace and folds it once the caret leaves', () => {
  const source = '{price}'
  expect(labels(source, 1)).toEqual([])
  expect(labels(source, source.length)).toEqual([])
  expect(labels(source + '+', source.length + 1)).toEqual(['Стоимость'])
  expect(labels(source, 0)).toEqual(['Стоимость'])
  expect(labels(source)).toEqual(['Стоимость'])
})

it('shows only the outermost completed call around nested arguments, unless editing it', () => {
  const source = 'ROUND(SUM({price},{discount}), 2)'
  expect(labels(source)).toEqual(['ROUND(SUM(Стоимость, Скидка), 2)'])
  expect(labels(source + ' ', source.length + 1)).toEqual(['ROUND(SUM(Стоимость, Скидка), 2)'])
  expect(labels(source, source.length)).toEqual(['SUM(Стоимость, Скидка)'])
  expect(labels(source, source.indexOf('discount'))).toEqual(['Стоимость'])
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
