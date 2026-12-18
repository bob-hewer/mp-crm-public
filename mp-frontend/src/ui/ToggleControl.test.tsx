import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { ToggleControl } from './ActionControls'
import { ControlGroup } from './ControlGroup'
import { buttonTone, variants } from './button-preview'
import { controlProps, defaultAppearance } from './control-appearance'

it('uses the controlled state for both the button appearance and caller callbacks', async () => {
  const user = userEvent.setup()
  const changed = vi.fn()
  const off = { ...defaultAppearance, variant: 'link', tone: 'content' } as const
  const on = { ...off, variant: 'subtle', tone: buttonTone(off.dark, 'teal') } as const
  function sample(pressed: boolean) {
    return <ToggleControl label="Fx" pressed={pressed} onPressedChange={changed}
      appearance={off} activeTone={on.tone} activeVariant={on.variant}
      className={state => state.pressed ? 'on' : 'off'}
      style={state => ({ order: state.pressed ? 1 : 0 })} />
  }
  const { rerender } = render(sample(false))
  const toggle = screen.getByRole('button', { name: 'Fx' })
  await user.click(toggle)
  expect(changed).toHaveBeenCalledWith(true, expect.anything())
  expect(toggle).toHaveAttribute('aria-pressed', 'false')
  expect(toggle).toHaveClass('off', 'crm-link!')
  expect(toggle).not.toHaveClass('underline')
  expect(toggle).toHaveStyle({ ...controlProps(off, 'button').style, order: 0 })

  rerender(sample(true))
  expect(toggle).toHaveAttribute('aria-pressed', 'true')
  expect(toggle).toHaveClass('on')
  expect(toggle).not.toHaveClass('crm-link!')
  expect(toggle).not.toHaveClass('underline')
  expect(toggle).toHaveStyle({ ...controlProps(on, 'button').style, order: 1 })
})

it.each(variants)('changes the %s fill persistently while inheriting the group tone', async variant => {
  const user = userEvent.setup()
  const appearance = { ...defaultAppearance, variant }
  render(
    <ControlGroup appearance={defaultAppearance}>
      <ToggleControl label="Pin" appearance={appearance} defaultPressed />
    </ControlGroup>,
  )
  const toggle = screen.getByRole('button', { name: 'Pin', pressed: true })
  const fill = () => ['color', 'opacity'].map(layer => toggle.style.getPropertyValue(`--${layer}-action-normal-fill`))
  const selected = fill()
  expect(toggle.style.getPropertyValue('--color-accent')).toBe('var(--color-content)')
  await user.click(toggle)
  expect(toggle).toHaveStyle(controlProps({ ...appearance, tone: 'content' }, 'button').style)
  expect(fill()).not.toEqual(selected)
  await user.keyboard(' ')
  await user.unhover(toggle)
  expect(fill()).toEqual(selected)
})
