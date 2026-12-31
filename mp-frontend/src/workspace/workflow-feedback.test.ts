import { expect, it } from 'vitest'
import { feedbackLabels } from '../ui/feedback/messages'
import { readWorkflowValue } from './WorkflowInput'

it('explains all invalid cells in the submitted order without including the input', () => {
  const lines = { kind: 'json[]', columns: {
    qty: { label: 'Quantity', kind: 'integer', required: true },
    email: { label: 'Contact', kind: 'text', component: 'email', required: true },
  } }
  const { issue } = readWorkflowValue(lines, { rows: [{ qty: 'private', email: 'invalid' }, {}] }, 'UTC', feedbackLabels('en'), key => key)
  expect(issue).toContain('Row 1. Quantity · Enter a whole number.')
  expect(issue).toContain('Row 1. Contact · Check the email address.')
  expect(issue).toContain('Row 2. Quantity · Fill in this field.')
  expect(issue).toContain('Row 2. Contact · Fill in this field.')
  expect(issue).not.toContain('private')
})

it('groups independent reasons by workflow parameter and translates the addressed column', async () => {
  const { RecordRequestError } = await import('../records')
  const { workflowFeedback } = await import('./workflow-labels')
  const fields = { rows: { kind: 'json[]', columns: { qty: { kind: 'integer', label: 'Quantity' } } } }
  const rejection = new RecordRequestError(400, 'invalid_record', [], undefined, undefined, { input: 'rows' }, {
    eventId: '97ea885b-49f0-49d5-87be-7e4584dfed8a', code: 'INVALID_RECORD',
    reasons: ['required', 'invalid_integer'].map((code, index) => ({
      code, target: { scope: 'workflow', path: ['rows', String(index), 'qty'] }, row: index + 1, message: { key: code },
    })),
  })
  expect(workflowFeedback(rejection, fields, feedbackLabels('en'), key => key).rows)
    .toBe('Row 1. Quantity · Fill in this field.\nRow 2. Quantity · Enter a whole number.')
  expect(workflowFeedback(rejection, fields, feedbackLabels('ru'), key => key).rows).toMatch(/Строка 2.*Quantity/)
  expect(workflowFeedback(new RecordRequestError(403), fields, feedbackLabels('en'), key => key)).toEqual({})
})
