import { expect, it } from 'vitest'
import { textClasses, textStyles } from './typography'

it.each([
  ['body', 'font-normal'],
  ['em', 'font-normal'],
  ['numbers', 'font-normal'],
  ['del', 'font-normal'],
  ['strong', 'font-medium'],
  ['code', 'font-medium'],
  ['link', 'font-medium'],
  ['mark', 'font-normal'],
] as const)('uses the compact medium scale for %s', (role, weight) => {
  expect(textClasses(role).split(' ')).toEqual(expect.arrayContaining(['text-base', 'leading-tight', weight]))
})

it('preserves the role when changing size', () => {
  expect(textClasses('link')).toContain('text-accent')
  expect(textClasses('link').split(' ')).not.toContain('underline')
  expect(textClasses('code')).toContain('font-mono')
  expect(textClasses('code', 'sm')).toBe(textClasses('code').replace('text-base', 'text-sm'))
  expect(textClasses('em', 'lg')).toContain('italic')
})

it('uses semibold for all six heading levels', () => {
  for (const role of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const) {
    expect(textStyles[role].weight).toBe(600)
  }
})
