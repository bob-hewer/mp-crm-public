import { expect, it } from 'vitest'
import { textClasses, textStyles } from './typography'

it('uses a common medium size with distinct text weights', () => {
  for (const role of ['body', 'em', 'del', 'mark'] as const) {
    expect(textClasses(role).split(' ')).toEqual(expect.arrayContaining(['text-base', 'font-light']))
  }
  expect(textClasses('code').split(' ')).toEqual(expect.arrayContaining(['text-base', 'font-medium', 'font-mono']))
})

it('preserves the role when changing size', () => {
  expect(textClasses('code', 'sm')).toBe(textClasses('code').replace('text-base', 'text-sm'))
  expect(textClasses('em', 'lg')).toContain('italic')
})

it('uses semibold for all six heading levels', () => {
  for (const role of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const) {
    expect(textStyles[role].weight).toBe(600)
  }
})
