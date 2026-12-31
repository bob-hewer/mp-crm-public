import { act, renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import { applyTranslations, createI18n } from '../i18n'
import { useCalendarLabels } from './calendar/calendar-labels'
import { frameLabels } from './card/card-frame-labels'
import { useCardLabels } from './card/card-labels'
import { useShellLabels } from './shell/shell-labels'

it('updates mounted component labels and shared aliases on publication and reset', () => {
  const i18n = createI18n(['en'])
  const { result, unmount } = renderHook(() => {
    const shell = useShellLabels('en')
    const card = useCardLabels('en')
    const calendar = useCalendarLabels('en')
    return [
      shell('sections'), shell('signOut'), shell('name'), shell('move'),
      card('back'), frameLabels.en('back'), card('openCard'), calendar('otherBroadcast', { title: 'A' }),
    ]
  })
  const original = result.current
  try {
    act(() => applyTranslations(i18n, { en: {
      'shell.sections': 'Areas', 'auth.signOut': 'Exit', 'shell.name': 'Title',
      'record-views.name': 'Another name', 'record-views.move': 'Move item',
      'crm.back': 'Return', 'card.openCard': 'Show', 'calendar.otherBroadcast': 'Broadcast {title}',
    } }))
    expect(result.current).toEqual(['Areas', 'Exit', 'Title', 'Move item', 'Return', 'Return', 'Show', 'Broadcast A'])
    act(() => applyTranslations(i18n))
    expect(result.current).toEqual(original)
  } finally {
    unmount()
    applyTranslations(i18n)
  }
})
