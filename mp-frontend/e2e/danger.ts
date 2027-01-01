import { expect, type Locator } from '@playwright/test'

// Compare computed colors even when the production CSS serializes a token
// differently from the browser (e.g. OKLCH lightness as a percentage).
export async function resolvedColor(control: Locator, value: string) {
  await expect(control).toBeVisible()
  return control.evaluate((element, colorValue) => {
    const sample = document.createElement('span')
    sample.style.color = colorValue
    element.append(sample)
    const color = getComputedStyle(sample).color
    sample.remove()
    return color
  }, value)
}

async function dangerColor(control: Locator) {
  const value = await control.evaluate(element =>
    element.matches('[data-slot=dropdown-menu-item]') || element.classList.contains('group/button') ? 'var(--destructive)' : element.matches('button')
      ? 'color-mix(in oklab, var(--color-danger) 100%, transparent)' : 'var(--color-danger)')
  return resolvedColor(control, value)
}

export async function expectDanger(control: Locator, property: 'color' | 'background-color' = 'color') {
  if (await control.evaluate(element => element.classList.contains('group/button'))) {
    await expect(control).toHaveClass(/\btext-destructive\b/)
    await expect(control).toHaveClass(/\bbg-destructive\/10\b/)
    await expect(control).toHaveCSS('color', await dangerColor(control))
    if (property === 'background-color') {
      const opacity = await control.evaluate(element => {
        const hover = element.matches(':hover')
        return element.closest('.scheme-dark') ? (hover ? 30 : 20) : (hover ? 20 : 10)
      })
      await expect(control).toHaveCSS(property, await resolvedColor(control,
        `color-mix(in oklab, var(--destructive) ${opacity}%, transparent)`))
    }
    return
  }
  await expect(control).toHaveCSS(property, await dangerColor(control))
}

export async function expectNonDestructive(control: Locator) {
  const danger = await dangerColor(control)
  await expect(control).not.toHaveCSS('color', danger)
  await expect(control).not.toHaveCSS('background-color', danger)
}
