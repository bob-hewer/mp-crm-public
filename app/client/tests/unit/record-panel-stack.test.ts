import { expect, it } from 'vitest';
import { pushRecordPanel, recordPanelTarget } from '@core/records/record-panel-stack';
import { recordDetailRoute, recordOpenRoute, tasksRoute } from '@core/routing/routes';

it('resolves record and User links without navigating to the target object list', () => {
  const base = 'https://crm.example/records/Order?view=kanban';
  expect(recordPanelTarget('/records/Payment?record=payment-1', base)).toEqual({
    objectKey: 'Payment',
    recordId: 'payment-1',
  });
  expect(recordPanelTarget('/records/Contact/contact-1', base)).toEqual({
    objectKey: 'Contact',
    recordId: 'contact-1',
  });
  expect(recordPanelTarget('/users/user-1', base)).toEqual({
    objectKey: 'User',
    recordId: 'user-1',
  });
  expect(recordPanelTarget('/records/Order?view=table', base)).toBeUndefined();
  expect(recordPanelTarget('/records/Order/new', base)).toBeUndefined();
  expect(recordPanelTarget('https://other.example/records/Order/one', base)).toBeUndefined();
});

it('uses the Tasks drawer for a task link even when a full record route is requested', () => {
  const taskRoute = tasksRoute('all', 'task-1');
  expect(recordOpenRoute('Task', 'task-1')).toEqual(taskRoute);
  expect(recordDetailRoute('Task', 'task-1')).toEqual(taskRoute);
  expect(
    recordPanelTarget('/tasks/today?record=task-1', 'https://crm.example/records/Order'),
  ).toEqual({ objectKey: 'Task', recordId: 'task-1' });
  expect(
    recordPanelTarget('/tasks/calendar?record=task-1', 'https://crm.example/records/Order'),
  ).toEqual({ objectKey: 'Task', recordId: 'task-1' });
  expect(
    recordPanelTarget('/tasks/crm/Project?record=task-1', 'https://crm.example/records/Order'),
  ).toEqual({ objectKey: 'Task', recordId: 'task-1' });
});

it('opens related cards compact and retains each full background for collapse and back', () => {
  const root = { objectKey: 'Order', recordId: 'one', full: true };
  const contact = pushRecordPanel([root], { objectKey: 'Contact', recordId: 'two' });
  expect(contact).toEqual([root, { objectKey: 'Contact', recordId: 'two', full: false }]);
  contact[1]!.full = true;
  const payment = pushRecordPanel(contact, { objectKey: 'Payment', recordId: 'three' });
  expect(payment.slice(0, -1)).toEqual(contact);
  expect(payment.at(-1)?.full).toBe(false);
  expect(pushRecordPanel(payment, root)).toEqual([root]);
  expect(payment).toHaveLength(3);
});

it('identifies cycles by both object and record and returns to the existing layer', () => {
  const first = { objectKey: 'Order', recordId: 'same', full: true };
  const entries = pushRecordPanel([first], { objectKey: 'User', recordId: 'same' });
  expect(entries).toHaveLength(2);
  expect(pushRecordPanel(entries, { objectKey: 'User', recordId: 'same' })).toEqual(entries);
});
