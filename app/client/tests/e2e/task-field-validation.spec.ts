import { expect, test, type Locator } from '@playwright/test';

const fixture = process.env['MP_CRM_TASK_VALIDATION_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated task field fixture server');
test.use({ viewport: { width: 1280, height: 1000 } });
test.beforeEach(async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/task-validation.html`);
  await expect(page.getByRole('heading', { name: 'Task field validation' })).toBeVisible();
  await expect(page.locator('[data-task-reminders] input[type="number"]')).toBeVisible();
});
function bounds(locator: Locator) {
  return locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      x: rect.x + window.scrollX,
      y: rect.y + window.scrollY,
      width: rect.width,
      height: rect.height,
    };
  });
}
async function expectInwardFocus(locator: Locator, invalid = false) {
  const frame = await locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return { outlineWidth: style.outlineWidth, shadow: style.boxShadow };
  });
  const color = await locator.evaluate((element, invalid) => {
    const probe = document.createElement('span');
    probe.style.color = invalid ? 'var(--ui-error)' : 'var(--ui-primary)';
    element.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, invalid);
  expect(frame.outlineWidth).toBe('0px');
  expect(frame.shadow).toContain('0px 0px 0px 2px inset');
  expect(frame.shadow).toContain(color);
}

test('calendar range errors and rejected saves keep the controls and neighboring content fixed', async ({
  page,
}) => {
  const section = page.locator('[data-task-calendar]');
  const end = section.locator('[data-slot="base"][aria-label="End time"]');
  const hour = end.locator('[data-segment="hour"]');
  const neighbor = page.locator('[data-task-repeat]');
  await hour.focus();
  expect((await bounds(end)).height).toBe(28);
  await expectInwardFocus(end);
  const before = {
    section: await bounds(section),
    control: await bounds(end),
    neighbor: await bounds(neighbor),
  };
  await hour.press('ArrowDown');
  await hour.press('ArrowDown');
  await expect(end).toHaveAttribute('aria-invalid', 'true');
  await expectInwardFocus(end, true);
  await expect(hour).toHaveAttribute('aria-valuenow', '8');
  await expect(page.locator('[data-field-error-tooltip]')).toContainText('Invalid or ambiguous');
  expect({
    section: await bounds(section),
    control: await bounds(end),
    neighbor: await bounds(neighbor),
  }).toEqual(before);
  await page.getByRole('button', { name: 'Reject Schedule', exact: true }).click();
  await hour.focus();
  for (let index = 0; index < 3; index++) await hour.press('ArrowUp');
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'Check the entered values and try again.',
  );
  await expect(hour).toHaveAttribute('aria-valuenow', '11');
  expect({
    section: await bounds(section),
    control: await bounds(end),
    neighbor: await bounds(neighbor),
  }).toEqual(before);
  await page.locator('[data-retry-schedule]').click();
  await expect(page.locator('[data-saved-schedule]')).toContainText('2026-11-28T16:00:00Z');
  await expect(end).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-task-notifications]')).toHaveText('0');
});

test('repeat and reminder validation float while preserving rejected drafts and explicit retry', async ({
  page,
}) => {
  const repeat = page.locator('[data-task-repeat]');
  await repeat.getByRole('button', { name: 'Does not repeat' }).click();
  await page.getByRole('menuitem', { name: 'Custom…', exact: true }).click();
  const interval = repeat.locator('input[type="number"]');
  await expect(interval).toBeVisible();
  const reminders = page.locator('[data-task-reminders]');
  const beforeRepeat = {
    section: await bounds(repeat),
    input: await bounds(interval),
    neighbor: await bounds(reminders),
  };
  await interval.fill('0');
  await expect(interval).toHaveAttribute('aria-invalid', 'true');
  await expect(interval).toHaveValue('0');
  await expect(page.locator('[data-field-error-tooltip]')).toBeVisible();
  expect({
    section: await bounds(repeat),
    input: await bounds(interval),
    neighbor: await bounds(reminders),
  }).toEqual(beforeRepeat);
  await page.getByRole('button', { name: 'Reject Repeat', exact: true }).click();
  await interval.fill('2');
  await expect(page.locator('[data-field-error-tooltip]')).toHaveCount(1);
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'Check the entered values and try again.',
  );
  await expect(interval).toHaveValue('2');
  expect({
    section: await bounds(repeat),
    input: await bounds(interval),
    neighbor: await bounds(reminders),
  }).toEqual(beforeRepeat);
  await page.locator('[data-retry-task-repeat]').click();
  await expect(page.locator('[data-saved-repeat]')).toContainText('"interval":2');
  await expect(interval).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-field-error-tooltip]')).toHaveCount(0);

  const minutes = reminders.locator('input[type="number"]');
  const deadline = page.locator('[data-task-deadline]');
  const beforeReminder = {
    section: await bounds(reminders),
    input: await bounds(minutes),
    neighbor: await bounds(deadline),
  };
  await minutes.fill('-1');
  await expect(minutes).toHaveValue('-1');
  await expect(minutes).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-field-error-tooltip]')).toBeVisible();
  expect({
    section: await bounds(reminders),
    input: await bounds(minutes),
    neighbor: await bounds(deadline),
  }).toEqual(beforeReminder);
  await page.getByRole('button', { name: 'Reject Reminder', exact: true }).click();
  await minutes.fill('10');
  await expect(page.locator('[data-field-error-tooltip]')).toHaveCount(1);
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'Check the entered values and try again.',
  );
  await expect(minutes).toHaveValue('10');
  expect({
    section: await bounds(reminders),
    input: await bounds(minutes),
    neighbor: await bounds(deadline),
  }).toEqual(beforeReminder);
  await page.locator('[data-retry-task-reminders]').click();
  await expect(page.locator('[data-saved-reminders]')).toContainText('"minutes":10');
  await expect(minutes).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-task-notifications]')).toHaveText('0');
});

test('a deadline in a daylight-saving gap retains its clock and fixed layout until corrected', async ({
  page,
}) => {
  const section = page.locator('[data-task-deadline]');
  const clock = section.locator('[data-slot="base"][aria-label="Deadline · Time"]');
  const hour = clock.locator('[data-segment="hour"]');
  const neighbor = page.locator('[data-task-neighbor]');
  await hour.focus();
  expect((await bounds(clock)).height).toBe(28);
  await expectInwardFocus(clock);
  const before = {
    section: await bounds(section),
    control: await bounds(clock),
    neighbor: await bounds(neighbor),
  };
  await hour.press('ArrowUp');
  await expect(hour).toHaveAttribute('aria-valuenow', '2');
  await expect(clock).toHaveAttribute('aria-invalid', 'true');
  await expectInwardFocus(clock, true);
  await expect(page.locator('[data-field-error-tooltip]')).toContainText('Invalid or ambiguous');
  await expect(page.locator('[data-saved-deadline]')).toHaveText('2026-03-08T06:30:00Z');
  expect({
    section: await bounds(section),
    control: await bounds(clock),
    neighbor: await bounds(neighbor),
  }).toEqual(before);
  await hour.press('ArrowUp');
  await expect(page.locator('[data-saved-deadline]')).toHaveText('2026-03-08T07:30:00Z');
  await expect(clock).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-task-notifications]')).toHaveText('0');
});

test('a task deadline clears every date segment after a partial edit', async ({ page }) => {
  const date = page.locator('[data-task-deadline] .field-temporal-control');
  const month = date.locator('[data-segment="month"]');
  await month.click();
  await month.press('Backspace');
  await expect(month).toHaveAttribute('data-placeholder', '');
  await expect(date).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-saved-deadline]')).toHaveText('2026-03-08T06:30:00Z');

  await date.locator('[data-clear-value]').click();
  await expect(page.locator('[data-saved-deadline]')).toBeEmpty();
  await expect(date.locator('[role="spinbutton"][data-placeholder]')).toHaveCount(3);
  await expect(date).not.toHaveAttribute('aria-invalid', 'true');
  await expect(month).toBeFocused();
});

test('a rejected priority keeps its selection and fixed layout and retries from the tooltip', async ({
  page,
}) => {
  const section = page.locator('[data-task-priority-case]');
  const trigger = section.locator('.pill-menu-trigger');
  const neighbor = page.locator('[data-task-repeat]');
  await expect(trigger).toContainText('Normal');
  const before = {
    section: await bounds(section),
    neighbor: await bounds(neighbor),
  };
  await page.getByRole('button', { name: 'Reject Priority', exact: true }).click();
  await trigger.click();
  await page.getByRole('menuitem', { name: 'High', exact: true }).click();
  await expect(trigger).toContainText('High');
  await expect(page.locator('[data-pending-priority]')).toHaveText('true');
  const pending = await bounds(trigger);
  await page.evaluate(() => window.dispatchEvent(new Event('task-priority-reject')));
  await expect(trigger).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'Check the entered values and try again.',
  );
  expect({
    section: await bounds(section),
    neighbor: await bounds(neighbor),
  }).toEqual(before);
  expect(await bounds(trigger)).toEqual(pending);
  await expect(page.locator('[data-saved-priority]')).toHaveText('normal');
  await page.locator('[data-retry-task-priority]').click();
  await expect(page.locator('[data-saved-priority]')).toHaveText('high');
  await expect(trigger).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-task-notifications]')).toHaveText('0');
});
