import { test, expect } from '@playwright/test';
import type { JSONContent } from '@tiptap/core';
const fixture = process.env['MP_CRM_RICH_TEXT_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');

test.beforeEach(async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/rich-text-editor.html`);
  await expect(page.getByTestId('editable').getByRole('textbox', { name: 'body' })).toBeVisible();
});

test('native task rows keep the checkbox inline and update the document', async ({ page }) => {
  const editor = page.getByTestId('editable');
  const row = editor.locator('ul[data-type="taskList"] > li').first();
  const checkbox = row.getByRole('checkbox');
  await expect(editor.locator('ul[data-type="taskList"]')).toHaveCSS('list-style-type', 'none');
  await expect(row).toHaveCSS('display', 'flex');
  await expect(checkbox).toHaveCSS('height', '16px');
  const checkBounds = await checkbox.boundingBox();
  const textBounds = await row.locator('p').boundingBox();
  expect(checkBounds).not.toBeNull();
  expect(textBounds).not.toBeNull();
  if (!checkBounds || !textBounds) throw new Error('Missing task geometry');
  expect(textBounds.x).toBeGreaterThan(checkBounds.x + checkBounds.width);
  expect(
    Math.abs(textBounds.y + textBounds.height / 2 - checkBounds.y - checkBounds.height / 2),
  ).toBeLessThan(8);
  await checkbox.check();
  await expect(row).toHaveAttribute('data-checked', 'true');
  await expect(page.getByTestId('read').getByRole('checkbox').first()).toBeChecked();
  await expect(page.getByTestId('read').locator('.tiptap')).toHaveJSProperty(
    'isContentEditable',
    false,
  );
  await expect(
    page.getByTestId('read').getByRole('button', { name: 'Переместить блок' }),
  ).toHaveCount(0);
  await expect(
    page.getByTestId('read').getByRole('heading', { name: 'Document heading' }),
  ).toHaveCSS('font-size', '24px');
});

test('native keyboard task splitting preserves the task list schema', async ({ page }) => {
  const editor = page.getByTestId('editable');
  await editor.getByText('First task', { exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.anchorNode?.textContent))
    .toBe('First task');
  await page.keyboard.press('End');
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.anchorOffset))
    .toBe('First task'.length);
  await expect(page.getByTestId('selection')).toHaveText('52');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Keyboard task');
  await expect(editor.locator('ul[data-type="taskList"] > li')).toHaveCount(3);
  await expect(editor.getByText('Keyboard task', { exact: true })).toBeVisible();
  await expect(page.getByTestId('json')).toContainText('Keyboard task');
});

test('the native drag handle moves an actual text block', async ({ page }) => {
  const editor = page.getByTestId('editable');
  const first = editor.locator('.tiptap > p').first();
  await first.hover();
  const handle = editor.getByRole('button', { name: 'Переместить блок' });
  await expect(handle).toBeVisible();
  await expect(handle).toBeInViewport();
  const target = editor.locator('.tiptap > p').nth(2);
  const targetBounds = await target.boundingBox();
  if (!targetBounds) throw new Error('Missing drop target');
  const sourceBounds = await handle.boundingBox();
  if (!sourceBounds) throw new Error('Missing native drag handle');
  const x = sourceBounds.x + sourceBounds.width / 2;
  const y = sourceBounds.y + sourceBounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 10, y + 10, { steps: 5 });
  await page.mouse.move(targetBounds.x + 80, targetBounds.y + targetBounds.height - 1, {
    steps: 20,
  });
  await page.mouse.up();
  await expect(editor.locator('.tiptap > p').first()).toHaveText('Second block');
  await expect(editor.locator('.tiptap > p').nth(2)).toHaveText('First block');
  await expect(page.getByTestId('json')).toContainText('First block');
});

test('the native handle moves a whole quote block from within the inline field form', async ({
  page,
}) => {
  const editor = page.getByTestId('editable');
  await editor.locator('.tiptap > blockquote').hover();
  const handle = editor.getByRole('button', { name: 'Переместить блок' });
  await expect(handle).toBeVisible();
  await expect(handle).toBeInViewport();
  const target = editor.locator('.tiptap > p').first();
  await handle.dragTo(target, { targetPosition: { x: 80, y: 1 } });
  await expect(editor.locator('.tiptap > :nth-child(2)')).toHaveJSProperty('tagName', 'BLOCKQUOTE');
  await expect(editor.locator('.tiptap > :first-child')).toHaveText('First block');
  await expect(editor.locator('.tiptap > blockquote')).toHaveText('Document quote');
});

test('the native handle moves and autosaves a block through the actual inline editor', async ({
  page,
}) => {
  const editor = page.getByTestId('integration');
  const version = page.getByTestId('saved-version');
  const savedDocument = page.getByTestId('saved-json');
  const original = JSON.parse(await savedDocument.innerText()) as JSONContent;
  expect(original.content?.at(-1)?.type).toBe('codeBlock');
  // TipTap offers a trailing paragraph for continued typing. Leaving the untouched
  // field flushes any pending edit and must preserve the stored document and version.
  await expect(editor.locator('.tiptap > :last-child')).toHaveJSProperty('tagName', 'P');
  await editor.getByRole('textbox').focus();
  await version.click();
  await expect(version).toHaveText('1');
  expect(JSON.parse(await savedDocument.innerText())).toEqual(original);
  const first = editor.locator('.tiptap > p').first();
  await first.hover();
  const handle = editor.getByRole('button', { name: 'Переместить блок' });
  await expect(handle).toBeVisible();
  await expect(handle).toBeInViewport();
  const target = editor.locator('.tiptap > p').nth(2);
  const sourceBounds = await handle.boundingBox();
  const targetBounds = await target.boundingBox();
  if (!sourceBounds || !targetBounds) throw new Error('Missing native drag geometry');
  const x = sourceBounds.x + sourceBounds.width / 2;
  const y = sourceBounds.y + sourceBounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 10, y + 10, { steps: 5 });
  await page.mouse.move(targetBounds.x + 80, targetBounds.y + targetBounds.height - 1, {
    steps: 20,
  });
  await page.mouse.up();
  await expect(editor.locator('.tiptap > p').first()).toHaveText('Second block');
  await expect(editor.locator('.tiptap > p').nth(2)).toHaveText('First block');
  await version.click();
  await expect(version).toHaveText('2');
  const [firstBlock, secondBlock, thirdBlock, ...rest] = original.content!;
  expect(JSON.parse(await savedDocument.innerText())).toEqual({
    ...original,
    content: [secondBlock, thirdBlock, firstBlock, ...rest, { type: 'paragraph' }],
  });
  await expect(editor.locator('.tiptap > p').first()).toHaveText('Second block');
});

for (const quiet of [false, true]) {
  test(`${quiet ? 'quiet' : 'form'} rich text keeps its geometry and one library focus ring`, async ({
    page,
  }) => {
    await page.goto(`${fixture}/tests/fixtures/rich-text-editor.html${quiet ? '?quiet' : ''}`);
    const frame = page.getByTestId('editable').locator('.rich-text-editor');
    const input = frame.getByRole('textbox', { name: 'body' });
    await expect(input).toBeVisible();
    const before = await frame.boundingBox();
    const idle = await frame.evaluate((element) => {
      const style = getComputedStyle(element);
      return { stroke: style.boxShadow, background: style.backgroundColor };
    });
    await input.hover();
    if (quiet) await expect(frame).not.toHaveCSS('background-color', idle.background);
    expect(await frame.boundingBox()).toEqual(before);
    await input.focus();
    const styles = await frame.evaluate((element) => {
      const frame = getComputedStyle(element);
      const text = getComputedStyle(element.querySelector('[contenteditable="true"]')!);
      return {
        frameOutline: frame.outlineWidth,
        frameShadow: frame.boxShadow,
        outline: text.outlineStyle,
        shadow: text.boxShadow,
      };
    });
    expect(styles.frameOutline).toBe('0px');
    expect(styles.frameShadow).toContain('0px 0px 0px 1px inset');
    expect(styles.frameShadow).not.toBe(idle.stroke);
    expect(styles.outline).toBe('none');
    expect(styles.shadow).toBe('none');
    expect(await frame.boundingBox()).toEqual(before);
  });
}

test('a read-only rich-text field uses the same Nuxt control without exposing editing actions', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/rich-text-editor.html?readonly`);
  const field = page.getByTestId('read-only-control');
  const editor = field.getByRole('textbox', { name: 'body' });
  await expect(editor).toHaveAttribute('contenteditable', 'false');
  await expect(editor).toContainText('Document heading');
  await expect(field.getByRole('toolbar')).toHaveCount(0);
  await expect(field.getByRole('checkbox')).toHaveCount(2);
  for (const item of await field.getByRole('checkbox').all()) await expect(item).toBeDisabled();
  expect(
    await editor.evaluate((element) => {
      (element as HTMLElement).focus();
      return element.ownerDocument.activeElement === element;
    }),
  ).toBe(false);
  await expect(page.getByTestId('read').locator('[contenteditable]')).toHaveCount(0);
});

test('the task Markdown input owns its hover and focus without moving the field', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/rich-text-editor.html?markdown`);
  const frame = page.getByTestId('markdown').locator('.task-markdown-visual');
  const input = page.getByRole('textbox', { name: 'Описание задачи' });
  await expect(input).toBeVisible();
  await input.scrollIntoViewIfNeeded();
  const before = await frame.boundingBox();
  const ghostBackground = await frame.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  await input.hover();
  await expect(frame).not.toHaveCSS('background-color', ghostBackground);
  await input.focus();
  const styles = await frame.evaluate((element) => {
    const style = getComputedStyle(element);
    const content = getComputedStyle(element.querySelector('[contenteditable="true"]')!);
    return {
      outlineWidth: style.outlineWidth,
      shadow: style.boxShadow,
      contentOutline: content.outlineStyle,
    };
  });
  expect(styles.outlineWidth).toBe('0px');
  expect(styles.contentOutline).toBe('none');
  expect(styles.shadow).toContain('0px 0px 0px 1px inset');
  expect(await frame.boundingBox()).toEqual(before);
});

test('Markdown code captions follow the selected language without editing the document', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/rich-text-editor.html?markdown&fences`);
  const markdown = page.getByTestId('markdown');
  const captions = markdown.locator('[data-code-caption]');
  await expect(captions).toHaveCount(2);
  await expect(captions.nth(0)).toHaveAttribute('data-code-caption', 'Код');
  await expect(captions.nth(1)).toHaveAttribute('data-code-caption', 'Командная оболочка');
  await markdown.getByRole('button', { name: 'English' }).click();
  await expect(captions.nth(0)).toHaveAttribute('data-code-caption', 'Code');
  await expect(captions.nth(1)).toHaveAttribute('data-code-caption', 'Shell');
  await expect(markdown.getByRole('textbox')).toContainText('example');
  await expect(markdown.getByRole('textbox')).toContainText('command');
});

test('a rich-text save error updates the mounted textbox description and clears after correction', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/rich-text-editor.html?validation`);
  const integration = page.getByTestId('integration');
  const input = integration.getByRole('textbox', { name: 'body' });
  const frame = integration.locator('.rich-text-editor');
  const geometry = () =>
    frame.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x + scrollX, y: box.y + scrollY, width: box.width, height: box.height };
    });
  await expect(input).toHaveAttribute('aria-invalid', 'false');
  await expect(input).toHaveAttribute('aria-describedby', '');
  await integration.getByRole('button', { name: 'Reject rich text save' }).click();
  await input.locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' rejected');
  const before = await geometry();
  await page.getByTestId('saved-version').click();
  await expect(integration.locator('[data-field-error]')).toContainText(
    'Повторите попытку или передайте диагностику администратору.',
  );
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  const description = await input.getAttribute('aria-describedby');
  expect(description).toBeTruthy();
  expect(
    await input.evaluate(
      (element) =>
        document.getElementById(element.getAttribute('aria-describedby') ?? '')?.textContent,
    ),
  ).toContain('Повторите попытку или передайте диагностику администратору.');
  await expect(input.locator('p').first()).toContainText('rejected');
  await expect(page.getByTestId('saved-version')).toHaveText('1');
  expect(await geometry()).toEqual(before);
  await input.locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' corrected');
  await page.getByTestId('saved-version').click();
  await expect(page.getByTestId('saved-version')).toHaveText('2');
  await expect(input).toHaveAttribute('aria-invalid', 'false');
  await expect(input).toHaveAttribute('aria-describedby', '');
  await expect(input.locator('p').first()).toContainText('rejected corrected');
  expect(await geometry()).toEqual(before);
});
