import { expect, it } from 'vitest'
import { controlSizeClasses, controlSizes, controlTokens, defaultControlScale, editorRowVariables, exportControlScale, scaleVariables } from './control-size'

function themeRoot() {
  const root = document.createElement('div').style
  for (const size of controlSizes) {
    for (const token of Object.values(controlTokens(size))) root.setProperty(token, '1rem')
  }
  root.setProperty('--text-sm', '0.875rem')
  root.setProperty('--spacing-control-md', '2rem')
  return root
}

it('reads Tailwind variables and maps only the md alias to text-base', () => {
  const scale = defaultControlScale(themeRoot())
  expect(scale.md.height).toBe(32)
  expect(scale.sm.font).toBe(14)
  expect(controlSizes.map(size => controlTokens(size).font)).toEqual([
    '--text-xs', '--text-sm', '--text-base', '--text-lg', '--text-xl',
    '--text-2xl', '--text-3xl', '--text-4xl', '--text-5xl',
  ])
})

it('scopes every metric to one grade and copies the same Tailwind declarations', () => {
  const scale = defaultControlScale(themeRoot())
  scale.md = { height: 36, font: 15, padding: 10, icon: 16, gap: 4 }
  expect(scaleVariables(scale, ['md'])).toEqual({
    '--spacing-control-md': '2.25rem', '--text-base': '0.9375rem', '--spacing-inset-md': '0.625rem',
    '--spacing-icon-md': '1rem', '--spacing-gutter-md': '0.25rem',
  })
  expect(scaleVariables(scale)['--text-sm']).toBe('0.875rem')
  const output = exportControlScale(scale)
  expect(output).toContain('@theme {')
  expect(output).toContain('--text-base: 0.9375rem;')
  expect(output).not.toContain('--text-md:')
})

it.each(controlSizes)('combines all control dimensions and typography for %s', size => {
  const classes = controlSizeClasses(size).split(' ')
  expect(classes).toEqual(expect.arrayContaining([
    `h-control-${size}`, `px-inset-${size}`, `gap-gutter-${size}`, `[&_svg]:size-icon-${size}`,
    size === 'md' ? 'text-base' : `text-${size}`,
  ]))
})

it('centers editor rows using the control height and only subtracts physical borders', () => {
  for (const size of controlSizes) {
    const height = `var(--spacing-control-${size})`
    expect(editorRowVariables(size, false)['--spacing-editor-row']).toBe(height)
    expect(editorRowVariables(size, true)['--spacing-editor-row']).toBe(`calc(${height} - 2 * var(--border-width-action))`)
  }
})
