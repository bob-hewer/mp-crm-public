import { expect, type Locator } from '@playwright/test'

async function dangerColor(control: Locator) {
  await expect(control).toBeVisible()
  return control.evaluate(element => {
    const sample = document.createElement('span')
    // Tailwind mixes control colors with transparency, so compare them in the same color space.
    sample.style.color = element.matches('[data-slot=dropdown-menu-item]') || element.classList.contains('group/button') ? 'var(--destructive)' : element.matches('button')
      ? 'color-mix(in oklab, var(--color-danger) 100%, transparent)' : 'var(--color-danger)'
    element.append(sample)
    const color = getComputedStyle(sample).color
    sample.remove()
    return color
  })
}

export async function expectDanger(control: Locator, property: 'color' | 'background-color' = 'color') {
  if (await control.evaluate(element => element.classList.contains('group/button'))) {
    await expect(control).toHaveClass(/\btext-destructive\b/)
    await expect(control).toHaveClass(/\bbg-destructive\/10\b/)
    await expect(control).toHaveCSS('color', await dangerColor(control))
    return
  }
  await expect(control).toHaveCSS(property, await dangerColor(control))
}

export async function expectNonDestructive(control: Locator) {
  const danger = await dangerColor(control)
  await expect(control).not.toHaveCSS('color', danger)
  await expect(control).not.toHaveCSS('background-color', danger)
}
