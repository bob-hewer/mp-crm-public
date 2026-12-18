import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'
import meta from './Feedback.stories'
import { describeIssue, feedbackLabels } from './messages'

const Feedback = meta.component

it('delays errors until submission, keeps the text and rechecks dependent inputs locally', async () => {
  const user = userEvent.setup()
  render(<Feedback mode="validation" />)
  const price = screen.getByRole('textbox', { name: 'Цена' })
  const email = screen.getByRole('textbox', { name: 'Электронная почта' })
  const save = screen.getByRole('button', { name: 'Сохранить' })
  await user.type(price, '-')
  await user.tab()
  expect(screen.queryAllByRole('alert')).toHaveLength(0)
  await user.click(save)
  expect(await screen.findAllByRole('alert')).toHaveLength(2)
  expect(price).toHaveValue('-')
  expect(price).toHaveFocus()
  expect(price).toHaveAccessibleDescription('Завершите ввод значения.')
  expect(email).toHaveAttribute('aria-invalid', 'true')
  await user.click(screen.getByRole('switch', { name: 'Отправить счёт по почте' }))
  await waitFor(() => expect(email).not.toHaveAttribute('aria-invalid', 'true'))
  await user.clear(price)
  await user.type(price, '12.340')
  expect(price).toHaveValue('12.340')
  expect(await screen.findByRole('button', { name: 'После запятой допускается не больше 2 знаков.' })).toBeVisible()
  expect(screen.getByRole('alert')).toHaveClass('sr-only')
  await user.keyboard('{Backspace}')
  await waitFor(() => expect(screen.queryAllByRole('alert')).toHaveLength(0))
  await user.click(save)
  expect(await screen.findByText('Проверка пройдена')).toBeVisible()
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

it('allows dismissal and restores alerts and independently closes a toast and dialog', async () => {
  const user = userEvent.setup()
  render(<Feedback mode="messages" />)
  const buttons = (name: string) => screen.getByRole('button', { name })
  await user.click(buttons('Подробнее'))
  const history = await screen.findByRole('dialog', { name: 'История изменений' })
  expect(history).toHaveAccessibleDescription(feedbackLabels('ru')('popoverBody'))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(history).not.toBeInTheDocument())
  await user.click(screen.getAllByRole('button', { name: 'Закрыть' })[0])
  expect(screen.queryByText('Карточка обновлена')).toBeNull()
  await user.click(buttons('Вернуть все'))
  expect(screen.getByText('Карточка обновлена')).toBeVisible()
  await user.click(buttons('Успех'))
  const stack = within(screen.getByRole('region', { name: 'Всплывающие уведомления' }))
  expect(await stack.findByText('Счёт отправлен')).toBeVisible()
  await user.click(stack.getByRole('button', { name: 'Закрыть' }))
  await waitFor(() => expect(stack.queryByText('Счёт отправлен')).toBeNull())
  await user.click(buttons('Удаление'))
  expect(await screen.findByRole('dialog', { name: 'Удалить черновик?' })).toBeVisible()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.queryByText('Черновик удалён')).toBeNull()
})
