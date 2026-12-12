import { expect, it } from 'vitest'
import { buttonDefaults, buttonSettings, paintColor, variants } from './button-preview'

it('exports row settings and each state without changing the other rows or theme', () => {
  const light = buttonDefaults(false)
  const dark = buttonDefaults(true)
  light.soft.states.hover.fill = { color: 'text', alpha: 45 }
  const lines = buttonSettings(light).split('\n')
  expect(lines).toHaveLength(variants.length)
  expect(lines.find(line => line.startsWith('soft:'))).toContain('hover(fill=text/45')
  expect(lines.filter(line => line.includes('text/45'))).toHaveLength(1)
  expect(buttonSettings(dark)).not.toContain('text/45')
  expect(paintColor(light.soft.tone, light.soft.states.hover.fill)).toContain('var(--order-text) 45%')
})
