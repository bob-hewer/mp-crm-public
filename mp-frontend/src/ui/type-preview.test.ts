import { act, renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import { useTypePreview } from './type-preview'

it('exports independent role edits with global preview settings and resets them together', () => {
  const { result } = renderHook(() => useTypePreview('ru'))
  const original = result.current.settings
  expect(original.split('\n')[0]).toBe('Nunito Sans · gap-y-4')
  act(() => {
    result.current.changeFamily('Onest')
    result.current.changeGap('8')
    result.current.update('body', 'weight', '400')
    result.current.update('body', 'tracking', '-0.025')
    result.current.update('h2', 'size', '2xl')
  })
  const { settings } = result.current
  expect(settings).toContain('Onest · gap-y-2')
  expect(settings).toContain('body (md): text-base font-normal leading-tight tracking-tight')
  expect(settings).toContain('h2 (2xl): text-2xl font-semibold')
  expect(settings).toContain('em (md): text-base font-light leading-tight tracking-normal')
  act(() => result.current.reset())
  expect(result.current.settings).toBe(original)
})
