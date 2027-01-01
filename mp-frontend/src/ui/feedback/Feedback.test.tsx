import { applyTranslations, createI18n } from '../../i18n'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Alert, MessageDialog, NotificationProvider, SaveFeedback, useNotification } from './Feedback'
import { FeedbackLayer, SaveFeedbackLayer } from './FeedbackLayer'
import { describeIssue, feedbackLabels, fieldFeedback } from './messages'

afterEach(() => { vi.useRealTimers() })

function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms) })
}

it('expires floating alerts by severity without invoking edit or navigation actions', () => {
  vi.useFakeTimers()
  const action = vi.fn()
  render(<FeedbackLayer>
    <Alert dark={false} tone="success" title="Saved" />
    <Alert dark={false} tone="warning" title="Check" />
    <Alert dark={false} tone="error" title="Failed" onClick={action} dismiss={{ label: 'Cancel edit', onClick: action }} />
  </FeedbackLayer>)
  expect(screen.getByRole('button', { name: 'Cancel edit' })).toHaveClass('text-inherit')
  const error = screen.getByRole('alert')
  expect(error).toHaveAttribute('data-slot', 'alert')
  expect(error).toHaveClass('bg-maia-card', 'text-destructive')
  expect(screen.getByRole('button', { name: 'Failed' })).not.toHaveClass('crm-link')
  for (const title of ['Saved', 'Check', 'Failed']) {
    advance(999)
    expect(screen.getByText(title)).toBeVisible()
    advance(1)
    expect(screen.queryByText(title)).toBeNull()
  }
  expect(action).not.toHaveBeenCalled()
})

it('pauses while the pointer or focus is inside and gives a replacement alert its own timeout', () => {
  vi.useFakeTimers()
  const message = (title: string) => <FeedbackLayer><Alert dark tone="warning" title={title} /></FeedbackLayer>
  const view = render(message('First'))
  advance(1500)
  view.rerender(message('Second'))
  advance(1200)
  const close = screen.getByRole('button', { name: 'Dismiss message' })
  fireEvent.pointerOver(close, { pointerType: 'mouse' })
  advance(2000)
  expect(close).toBeVisible()
  act(() => close.focus())
  fireEvent.pointerOut(close, { pointerType: 'mouse' })
  advance(2000)
  expect(close).toBeVisible()
  act(() => close.blur())
  advance(799)
  expect(close).toBeVisible()
  advance(1)
  expect(screen.queryByText('Second')).toBeNull()
})

it('leaves inline messages and mandatory recovery actions available after save feedback expires', () => {
  vi.useFakeTimers()
  render(<FeedbackLayer><SaveFeedbackLayer>
    <Alert inline dark={false} tone="error" title="Invalid" />
    <Alert dismiss={false} dark={false} tone="error" title="Blocked" />
    <SaveFeedback dark={false} tone="success" title="Updated" />
    <SaveFeedback dark={false} tone="error" title="Failed"><button>Retry</button></SaveFeedback>
  </SaveFeedbackLayer></FeedbackLayer>)
  advance(999)
  expect(screen.getByText('Updated')).toBeVisible()
  advance(1)
  expect(screen.queryByText('Updated')).toBeNull()
  advance(4000)
  expect(screen.getByText('Invalid')).toBeVisible()
  expect(screen.getByText('Blocked')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()
})

it('times out transient notifications and leaves persistent notifications dismissible', async () => {
  vi.useFakeTimers()
  function Commands() {
    const notify = useNotification()
    return <button onClick={() => {
      notify({ title: 'Saved', tone: 'success' })
      notify({ title: 'Review', tone: 'warning', persistent: true })
    }}>Show</button>
  }
  render(<NotificationProvider label="Messages" closeLabel="Dismiss" dark={false}><Commands /></NotificationProvider>)
  fireEvent.click(screen.getByText('Show'))
  advance(999)
  expect(screen.getByText('Saved')).toBeVisible()
  advance(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
  expect(screen.queryByText('Saved')).toBeNull()
  advance(5000)
  expect(screen.getByText('Review')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Dismiss' })).toHaveClass('text-inherit')
})

it('only formats the parameters declared for the error code', () => {
  const en = feedbackLabels('en')
  const params = { message: 'Keep this private', min: '-9007199254740993.50' }
  expect(describeIssue({ code: 'invalid_value', params }, en)).toBe('Invalid field value. Contact your administrator.')
  expect(describeIssue({ code: 'duplicate_option', params }, en)).toBe('This option is already selected. Remove the duplicate.')
  expect(describeIssue({ code: 'duplicate_option', params }, feedbackLabels('ru'))).toBe('Этот вариант уже выбран. Уберите повтор.')
  expect(describeIssue({ code: 'task_pipeline_reopen', params }, feedbackLabels('ru')))
    .toBe('В пайплайне нет доступного перехода, чтобы вернуть задачу в работу.')
  expect(describeIssue({ code: 'min', params }, en)).toBe('Enter a value of at least -9007199254740993.50.')
  expect(describeIssue({ code: 'invalid_when', params: { message: '<b>Rule</b>' } }, en)).toBe('<b>Rule</b>')
})

it('renders installation feedback with a projected label and never interprets a submitted message', () => {
  const session = createI18n(['en'])
  const t = feedbackLabels('en')
  const cause = { object: 'Task', field: 'name', id: 'a' }
  const address = { ...cause, fieldLabel: () => 'Visible {field}' }
  const issue = { ...cause, field: 'other', code: 'max_length', params: { maxLength: 8 }, causedBy: [cause] }
  applyTranslations(session, { en: { 'feedback.max_length': '{@auth.login}: {maxLength}', 'auth.login': 'Limit' } })
  try {
    expect(fieldFeedback([issue], address, t).issue).toBe('Visible {field} · Limit: 8')
    expect(describeIssue({ code: 'invalid_when', params: { message: '{@auth.login}' } }, t)).toBe('{@auth.login}')
  } finally {
    applyTranslations(session, undefined)
  }
  expect(t('max_length', { maxLength: 8 })).toBe('Enter at most 8 characters.')
})

it('uses the Maia destructive action and keeps a busy confirmation open', async () => {
  const click = vi.fn()
  const close = vi.fn()
  const dialog = (busy: boolean) => <MessageDialog open dark busy={busy} onClose={close} tone="error"
    title="Remove item" description="Two records" cancelLabel="Cancel" confirm={{ label: 'Remove', onClick: click }} />
  const { rerender } = render(dialog(true))
  const panel = await screen.findByRole('alertdialog', { name: 'Remove item' })
  expect(panel).toHaveAccessibleDescription('Two records')
  const action = screen.getByRole('button', { name: 'Remove' })
  expect(action).toHaveAttribute('data-slot', 'alert-dialog-action')
  expect(action).toHaveClass('text-destructive')
  expect(action).toBeDisabled()
  fireEvent.keyDown(panel, { key: 'Escape' })
  expect(close).not.toHaveBeenCalled()
  rerender(dialog(false))
  fireEvent.click(action)
  expect(click).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(close).toHaveBeenCalledTimes(1)
})
