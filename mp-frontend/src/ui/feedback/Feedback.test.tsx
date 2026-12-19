import { expect, it } from 'vitest'
import { describeIssue, feedbackLabels } from './messages'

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
