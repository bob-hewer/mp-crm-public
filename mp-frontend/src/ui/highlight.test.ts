import { expect, it } from 'vitest'
import { highlight } from './highlight'

it('cancels an active highlight and keeps its replacement safe from stale cleanup', () => {
  const field = document.createElement('div')
  const clearFirst = highlight(field)
  const [first] = field.getAnimations()
  expect(first.playState).toBe('running')
  const clearSecond = highlight(field)
  expect(first.playState).toBe('idle')
  clearFirst()
  expect(field.getAnimations()).toHaveLength(1)
  expect(field).toHaveAttribute('data-crm-highlight')
  clearSecond()
  expect(field.getAnimations()).toHaveLength(0)
  expect(field).not.toHaveAttribute('data-crm-highlight')
})
