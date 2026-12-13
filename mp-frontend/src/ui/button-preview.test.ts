import { expect, it } from 'vitest'
import { buttonDefaults, buttonSettings, buttonVariables, layers, stateClasses, states, variants } from './button-preview'

it('exports row settings and each state without changing the other rows or theme', () => {
  const light = buttonDefaults(false)
  const dark = buttonDefaults(true)
  light.soft.states.hover.fill = { color: 'text', alpha: 45 }
  const lines = buttonSettings(light).split('\n')
  expect(lines).toHaveLength(variants.length)
  expect(lines.find(line => line.startsWith('soft:'))).toContain('hover(fill=text/45')
  expect(lines.filter(line => line.includes('text/45'))).toHaveLength(1)
  expect(buttonSettings(dark)).not.toContain('text/45')
  const tokens = buttonVariables(light.soft)
  expect(tokens['--color-action-hover-fill']).toBe('var(--color-content)')
  expect(tokens['--opacity-action-hover-fill']).toBe('45%')
  expect(tokens['--color-action-normal-fill']).toBe('var(--color-accent)')
  expect(tokens['--color-accent']).toBe('var(--color-blue-500)')
  expect(tokens['--border-width-action']).toBe('0px')
})

it('keeps state colors and opacity on the theme layer for every variant', () => {
  for (const recipe of Object.values(buttonDefaults(true))) {
    const tokens = buttonVariables(recipe)
    for (const state of states) {
      for (const layer of layers) {
        const name = `action-${state}-${layer}`
        expect(tokens[`--color-${name}`]).toMatch(/^var\(--color-/)
        expect(tokens[`--opacity-${name}`]).toBe(`${recipe.states[state][layer].alpha}%`)
        expect(stateClasses[state]).toContain(`${name}/(--opacity-${name})`)
      }
    }
  }
})

it.each([false, true])('uses one default palette for buttons and tags in dark=%s', dark => {
  const styles = buttonDefaults(dark)
  for (const variant of variants) {
    expect(styles[variant].tone).toEqual({ palette: 'blue', shade: dark ? '400' : '500' })
  }
})

it.each([
  ['solid', 100, 75, 0, 100],
  ['outline', 0, 10, 50, 100],
  ['soft', 10, 15, 0, 100],
  ['subtle', 10, 15, 25, 100],
  ['ghost', 0, 10, 0, 100],
  ['link', 0, 0, 0, 75],
] as const)('uses the %s defaults with no extra darkening on press', (variant, fill, hoverFill, stroke, hoverInk) => {
  for (const dark of [false, true]) {
    const { states: { normal, hover, pressed }, width } = buttonDefaults(dark)[variant]
    expect(normal.fill.alpha).toBe(fill)
    expect(hover.fill.alpha).toBe(hoverFill)
    expect(normal.ink.alpha).toBe(100)
    expect(hover.ink.alpha).toBe(hoverInk)
    expect(width).toBe(stroke ? 1 : 0)
    if (stroke) {
      expect(normal.stroke.alpha).toBe(stroke)
      expect(hover.stroke.alpha).toBe(stroke)
    }
    expect(pressed).toEqual(hover)
    for (const layer of layers) expect(pressed[layer]).not.toBe(hover[layer])
  }
})
