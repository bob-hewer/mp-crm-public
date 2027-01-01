import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Builder } from './Builder'

const requestPath = '/api/web/admin/imports/legacy/'
const selected = ['entity:Invoice', 'records:Invoice']
const inventory = { selected, unsupported: ['permissions'] }
const review = { ...inventory, digest: 'c'.repeat(64), revision: 'v1', records: 3, objects: ['Invoice'] }
const imported = { ...review, revision: 'v2' }
const entire = { selected, unsupported: ['access', 'records:User', 'credentials', 'layout:Invoice:detail', 'navigation'], restoreAvailable: true }
const restored = { ...review, records: 513, selected: [...entire.unsupported, ...selected], unsupported: [] }
const restore = 'Transfer the entire system'
const source = '09d8cc4f-db6e-498f-a4ba-07086045fecc'
const target = '1c575f49-85c3-493f-9539-f04e01f3cbaf'

afterEach(() => vi.unstubAllGlobals())

const button = (name: string) => screen.getByRole('button', { name })
const click = async (name: string) => userEvent.click(await screen.findByRole('button', { name }))
const check = async (name: string) => userEvent.click(await screen.findByRole('checkbox', { name }))

async function mount(...responses: (Response | Error)[]) {
  const file = new File(['archive'], 'customer.zip', { type: 'application/octet-stream' })
  const calls = vi.fn(async (_url: string, _init: RequestInit) => {
    const next = responses.shift()
    if (next instanceof Error) throw next
    if (!next) throw new Error('Unexpected request')
    return next
  })
  vi.stubGlobal('fetch', calls)
  const client = new QueryClient()
  client.setQueryData(['crm', 'schema', 'Invoice'], { revision: 'v1' })
  const i18n = createI18n(['en'])
  render(<I18nProvider i18n={i18n}><QueryClientProvider client={client}>
    <MemoryRouter><Builder dark={false} csrfToken="csrf" object="transfer" onPublished={vi.fn()} /></MemoryRouter>
  </QueryClientProvider></I18nProvider>)
  await userEvent.upload(screen.getByLabelText('Configuration file'), file)
  await click('Inspect archive')
  return { calls, file, client, i18n }
}

it('offers a full transfer by default and submits the same ZIP, even for more than 200 records', async () => {
  const { calls, file } = await mount(Response.json(entire), Response.json(restored),
    Response.json({ ...restored, revision: 'v2' }), Response.json({ revision: 'v2' }))
  expect(await screen.findByRole('checkbox', { name: restore })).toBeChecked()
  expect(screen.getByText(/keeps its administrator credentials/)).toBeVisible()
  expect(screen.getByRole('button', { name: /Choose an MP_CRM v1 ZIP/ })).toBeVisible()
  expect(screen.queryByText('External references')).toBeNull()
  expect(screen.queryByText(/Excluded sections/)).toBeNull()
  const sections = screen.getByRole('table', { name: 'Sections to transfer' })
  expect(sections).toHaveTextContent('Layout · Invoice · Full card')
  for (const key of restored.selected) expect(sections).toHaveTextContent(key)
  await click('Preview import')
  await screen.findByText('Records · 513')
  expect(screen.queryByText(/Warnings ·|Positions in previous columns/)).toBeNull()
  expect(screen.getByText('No changes have been applied.')).toBeVisible()
  expect(screen.queryByText('Import completed')).toBeNull()
  await click('Apply transfer')
  await screen.findByText('Catalog revision matches the import receipt')
  expect(screen.getByText('Import completed')).toBeVisible()
  expect(screen.getByText('Records imported · 513')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Choose another archive' })).toBeNull()
  expect(button('Check catalog revision again')).toBeEnabled()
  expect(screen.queryByText(/Warnings ·|Positions in previous columns/)).toBeNull()
  expect(screen.getByText('Object definitions · 1')).toBeVisible()
  expect(screen.getByText('Processed sections · 7')).toBeVisible()
  expect(screen.getByText(/Record values and settings were not compared/)).toBeVisible()
  expect(screen.queryByText('No changes have been applied.')).toBeNull()
  expect(screen.queryByText('Import preview')).toBeNull()
  expect(calls.mock.calls.map(([url]) => url)).toEqual([
    requestPath + 'sections', requestPath + 'preview?restore=true',
    requestPath + 'apply?restore=true&digest=' + review.digest, '/api/web/admin/metadata',
  ])
  for (const [, init] of calls.mock.calls.slice(0, 3)) {
    expect(init.body).toBe(file)
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'csrf', 'Content-Type': 'application/zip' })
  }
})

it('invalidates full and partial reviews on a mode change or a ZIP replacement, keeping mappings out of full transfers', async () => {
  const { calls } = await mount(Response.json(entire), Response.json(restored), Response.json(review),
    Response.json(restored), Response.json(inventory))
  await click('Preview import')
  await screen.findByRole('button', { name: 'Apply transfer' })
  await check(restore)
  expect(screen.queryByRole('button', { name: 'Apply transfer' })).toBeNull()
  expect(button('Preview import')).toBeDisabled()
  await check('Definition · Invoice')
  await check('Records · Invoice')
  await click('Preview import')
  await screen.findByRole('button', { name: 'Import selection' })
  await click('Map a reference')
  expect(button('Preview import')).toBeDisabled()
  await check(restore)
  expect(button('Preview import')).toBeEnabled()
  await click('Preview import')
  await screen.findByRole('button', { name: 'Apply transfer' })
  const next = new File(['second archive'], 'customer.zip')
  await userEvent.upload(screen.getByLabelText('Configuration file'), next)
  expect(screen.queryByRole('button', { name: 'Apply transfer' })).toBeNull()
  await click('Inspect archive')
  await screen.findByRole('checkbox', { name: 'Definition · Invoice' })
  expect(screen.queryByRole('checkbox', { name: restore })).toBeNull()
  expect(calls.mock.calls[2][0]).toBe(requestPath + 'preview?section=entity%3AInvoice&section=records%3AInvoice')
  expect(calls.mock.calls[3][0]).toBe(requestPath + 'preview?restore=true')
  expect(calls.mock.calls[4][1].body).toBe(next)
})

it('blocks incomplete or duplicate section lists and reports individual conflicts without exposing imported values', async () => {
  const { calls } = await mount(Response.json(entire),
    Response.json({ ...restored, selected }),
    Response.json({ ...restored, selected: [...restored.selected.slice(1), restored.selected[1]] }),
    Response.json({ ...restored, unsupported: ['navigation'] }),
    Response.json({ error: 'invalid_import', issues: [
      { code: 'legacy_layout', object: 'Invoice', field: 'agent', params: { message: 'private value' } },
      { code: 'legacy_translation', object: 'Company' },
      { code: 'task_cycle', object: 'Task' },
    ] }, { status: 400 }), Response.json(restored),
    Response.json({ error: 'import_conflict' }, { status: 409 }))
  for (let i = 0; i < 3; i++) {
    await click('Preview import')
    expect(await screen.findByRole('alert')).toHaveTextContent(/does not match/)
    expect(screen.queryByRole('button', { name: 'Apply transfer' })).toBeNull()
  }
  await click('Preview import')
  const errors = await screen.findByRole('table', { name: 'Import errors' })
  expect(errors).toHaveTextContent(/Invoice.agent.*layout.*legacy_layout/)
  expect(errors).toHaveTextContent(/Company.*translations.*legacy_translation/)
  expect(errors).toHaveTextContent(/Task.*cannot depend on itself.*task_cycle/)
  expect(document.body).not.toHaveTextContent('private value')
  await click('Preview import')
  await click('Apply transfer')
  expect(await screen.findByRole('alert')).toHaveTextContent(/conflict/i)
  expect(screen.queryByRole('button', { name: 'Apply transfer' })).toBeNull()
  expect(calls).toHaveBeenCalledTimes(7)
})

it('links to task trash without losing the ZIP or applying it on retry', async () => {
  const { calls, file } = await mount(Response.json(entire),
    Response.json({ error: 'restore_task_trash' }, { status: 409 }), Response.json(restored))
  await click('Preview import')
  expect(await screen.findByRole('alert')).toHaveTextContent(/deleted tasks/i)
  const link = screen.getByRole('link', { name: /task trash/i })
  expect(link).toHaveAttribute('href', '/crm/trash/Task')
  expect(link).toHaveAttribute('target', '_blank')
  await click('Preview import')
  expect(await screen.findByRole('button', { name: 'Apply transfer' })).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(calls.mock.calls[2][1].body).toBe(file)
  expect(calls).toHaveBeenCalledTimes(3)
})

it.each([
  ['restore_preview_stale', /preview again/i],
  ['restore_already_applied', /already completed/i],
  ['restore_not_empty', /existing data/i],
  ['restore_conflict', /conflict/i],
])('distinguishes full transfer conflict %s', async (error, description) => {
  await mount(Response.json(entire), Response.json({ error }, { status: 409 }))
  await click('Preview import')
  expect(await screen.findByRole('alert')).toHaveTextContent(description)
  expect(screen.queryByRole('link', { name: /task trash/i })).toBeNull()
})

it('keeps omissions visible after the receipt and revision check, including archives without partial sections', async () => {
  const full = { ...restored, records: 1, objects: [], selected: ['access', 'records:User', 'layout:Invoice:detail'] }
  await mount(Response.json({ selected: [], unsupported: full.selected, restoreAvailable: true }),
    Response.json({ ...full, warnings: ['legacy_view_color', 'legacy_permission'] }),
    Response.json({ ...full, warnings: ['legacy_permission', 'legacy_notification'] }),
    Response.json({ revision: full.revision }))
  await click('Preview import')
  await screen.findByText('Import preview with warnings')
  expect(screen.getByText('Warnings · 2')).toBeVisible()
  expect(screen.getByText(/color rules/)).toBeVisible()
  expect(screen.queryByText(/more rows/)).toBeNull()
  expect(screen.queryByRole('button', { name: 'Apply transfer' })).toBeNull()
  await click('Transfer with omissions')
  await screen.findByText('Catalog revision matches the import receipt')
  expect(screen.getByText('Import completed with warnings')).toBeVisible()
  expect(screen.getByText('Warnings · 3')).toBeVisible()
  expect(screen.getByText('Object definitions · 0')).toBeVisible()
  expect(screen.getByText(/color rules/)).toBeVisible()
  expect(screen.queryByText(/more rows/)).toBeNull()
  expect(screen.getByText(/access rights have no equivalent/)).toBeVisible()
  expect(screen.getByText(/notification data/)).toBeVisible()
  expect(screen.queryByText('Import completed')).toBeNull()
})

it('groups import consequences, merging examples and counts without counting the same conversion twice', async () => {
  const permissions = { code: 'legacy_permission_admin', count: 8, examples: [
    { section: 'permissions', role: 'sales_lead', setting: 'jobs.*' },
  ] }
  const field = { object: 'Invoice', section: 'compact', field: 'assignee.name', setting: 'columnOrder' }
  const placement = { code: 'legacy_placement_field', count: 7, examples: [field] }
  await mount(Response.json(entire), Response.json({ ...restored,
    warnings: ['legacy_view_color', permissions.code, placement.code],
    warningDetails: [permissions, placement, { code: 'legacy_view_color', count: 3 }],
  }), Response.json({ ...restored, warningDetails: [
    permissions, { ...placement, examples: [field, { ...field, field: '$createdAt' }] },
    { code: 'legacy_history', count: 4 },
  ] }), Response.json({ revision: restored.revision }))
  await click('Preview import')
  await screen.findByText('Warnings · 3')
  const access = screen.getByRole('region', { name: 'Access and data' })
  expect(access).toHaveTextContent(/administrative actions/)
  const settings = screen.getByRole('region', { name: 'Settings and behavior' })
  expect(settings).toHaveTextContent(/unavailable field/)
  const appearance = screen.getByRole('region', { name: 'Appearance' })
  expect(appearance).toHaveTextContent(/color rules/)
  expect(appearance).toHaveTextContent('Occurrences · 3')
  expect(within(appearance).queryByRole('button')).toBeNull()
  const toggle = within(access).getByRole('button', { name: /Occurrences · 8.*administrative actions/ })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await userEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  expect(access).toHaveTextContent(/Permissions.*Role.*sales_lead.*Setting.*jobs\.\*/)
  await click('Transfer with omissions')
  await screen.findByText('Catalog revision matches the import receipt')
  expect(screen.getByText('Warnings · 4')).toBeVisible()
  expect(screen.getByText('Occurrences · 8')).toBeVisible()
  expect(screen.getByText('Occurrences · 3')).toBeVisible()
  expect(screen.getByText('Occurrences · 4')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: /Occurrences · 7.*unavailable field/ }))
  expect(screen.getByText(/Compact card.*Object.*Invoice.*Field.*assignee.name.*Setting.*columnOrder/)).toBeVisible()
  expect(screen.getByText(/Compact card.*\$createdAt/)).toBeVisible()
})

it('reveals every distinct administrative grant including the original job actions in both languages', async () => {
  const rights = ['settings.read', 'settings.update', 'users.read', 'users.create', 'users.update', 'roles.read',
    'roles.create', 'roles.update', 'sharedFilters.update', 'jobs.update', 'jobs.*']
  const response = { ...restored, warningDetails: [{ code: 'legacy_permission_admin', count: rights.length,
    examples: rights.map(setting => ({ section: 'permissions', role: 'sales_lead', setting })) }] }
  const { i18n } = await mount(Response.json(entire), Response.json(response), Response.json(response),
    Response.json({ revision: restored.revision }))
  await click('Preview import')
  await userEvent.click(await screen.findByRole('button', { name: /Occurrences · 11/ }))
  const details = screen.getByRole('list', { name: 'Archive details' })
  expect(within(details).getAllByRole('listitem')).toHaveLength(11)
  for (const right of rights) expect(details).toHaveTextContent('Setting ' + right + ' (')
  expect(details).toHaveTextContent('jobs.update (cancel and retry background jobs)')
  act(() => i18n.activate('ru'))
  expect(details).toHaveTextContent('jobs.update (отмена и повторный запуск фоновых заданий)')
  expect(details).toHaveTextContent('sharedFilters.update (управление общими фильтрами)')
  act(() => i18n.activate('en'))
  await click('Transfer with omissions')
  await screen.findByText('Catalog revision matches the import receipt')
  const toggle = screen.getByRole('button', { name: /Occurrences · 11/ })
  if (toggle.getAttribute('aria-expanded') === 'false') await userEvent.click(toggle)
  expect(within(screen.getByRole('list', { name: 'Archive details' })).getAllByRole('listitem')).toHaveLength(11)
})

it('requires confirmation, loads long reports in batches and only shows bounded identifiers', async () => {
  await mount(Response.json(entire), Response.json({ ...restored, warningDetails: [
    { code: 'private code', count: 9, examples: [{ object: 'Private', field: 'private', setting: 'private' }] },
    { code: 'legacy_placement_field', count: 56, examples: [
      { section: 'private', field: 'private text', object: 'private name', setting: 'private value', role: 'private name' },
      ...Array.from({ length: 55 }, (_, index) => ({ object: 'Invoice', field: 'ref' + index, params: 'private content' })),
    ] },
  ] }))
  await click('Preview import')
  await screen.findByText('Import preview with warnings')
  expect(button('Transfer with omissions')).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Apply transfer' })).toBeNull()
  expect(screen.getByText('Some archive data is unsupported')).toBeVisible()
  expect(screen.getByText('Occurrences · 9')).toBeVisible()
  expect(screen.queryByRole('button', { name: /Occurrences · 9/ })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: /Occurrences · 56.*unavailable field/ }))
  expect(screen.getAllByText(/Invoice.*ref/)).toHaveLength(50)
  await userEvent.click(screen.getByRole('button', { name: /Show more.*50.*55/ }))
  expect(screen.getAllByText(/Invoice.*ref/)).toHaveLength(55)
  expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull()
  expect(document.body).not.toHaveTextContent(/private/i)
})

it('keeps an older server’s inactive ranks readable without reporting a change or requiring loss confirmation', async () => {
  const review = { ...restored, warnings: ['legacy_board_inactive'] }
  await mount(Response.json(entire), Response.json(review), Response.json(review), Response.json({ revision: review.revision }))
  await click('Preview import')
  expect(await screen.findByText('Positions in previous columns')).toBeVisible()
  expect(screen.queryByText(/Automatic adjustments/)).toBeNull()
  expect(screen.queryByText(/Warnings ·/)).toBeNull()
  await click('Apply transfer')
  expect(await screen.findByText('Import completed')).toBeVisible()
  expect(screen.getByText('Positions in previous columns')).toBeVisible()
})

it('keeps real Kanban omissions in the warning report when the server skips inactive positions', async () => {
  const examples = ['duplicatePosition', 'missingRecord', 'unsupportedField', 'unknownOption'].map(setting =>
    ({ section: 'kanban', object: 'Order', field: 'status', setting }))
  const review = { ...restored, warnings: ['legacy_board_position'],
    warningDetails: [{ code: 'legacy_board_position', count: 4, examples }] }
  await mount(Response.json(entire), Response.json(review), Response.json(review), Response.json({ revision: review.revision }))
  await click('Preview import')
  expect(await screen.findByText('Warnings · 1')).toBeVisible()
  expect(screen.queryByText('Positions in previous columns')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Apply transfer' })).toBeNull()
  await click('Transfer with omissions')
  await screen.findByText('Catalog revision matches the import receipt')
  expect(screen.getByText('Import completed with warnings')).toBeVisible()
  expect(screen.queryByText('Positions in previous columns')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: /Occurrences · 4/ }))
  const details = screen.getByRole('list', { name: 'Archive details' })
  expect(within(details).getAllByRole('listitem')).toHaveLength(4)
  for (const { setting } of examples) expect(details).toHaveTextContent('Setting ' + setting + ' (')
})

it('omits invalid position identifiers and arbitrary column text while keeping the diagnostic available', async () => {
  const location = { section: 'kanban', object: 'Order', field: 'status', setting: 'columnMismatch' }
  await mount(Response.json(entire), Response.json({ ...restored, warningDetails: [
    { code: 'legacy_board_inactive', count: 4, examples: [
      { ...location, recordId: 'private name', savedColumn: 'v:private', currentColumn: 'v:private' },
      { ...location, recordId: source, savedColumn: 'v:private caption', currentColumn: 'v:private-key' },
      { ...location, recordId: target, savedColumn: 'v:' + 'p'.repeat(64), currentColumn: 'v:review_2' },
      { ...location, recordId: '00000000-0000-0000-0000-000000000000', currentColumn: 'v:private' },
    ] },
  ] }))
  await click('Preview import')
  await userEvent.click(await screen.findByRole('button', { name: /Occurrences · 4/ }))
  expect(screen.getByText(/Order.*status.*columnMismatch/)).toBeVisible()
  expect(screen.getByText(new RegExp('Record ' + source + '$'))).toBeVisible()
  expect(screen.getByText(new RegExp('Record ' + target + '.*Column from the record review_2'))).toBeVisible()
  expect(document.body).not.toHaveTextContent(/private|Manual position from column|pppppp|00000000-/i)
})

it('distinguishes inactive board positions from lost ranks and missing pipeline layouts', async () => {
  const ids = [source, target, '088c1a0b-9ef0-413e-9228-3da24c7acc04', 'ad323fb5-47ed-40f1-b68c-cfe1902daed7']
  const columns = [['v:in_progress', 'v:completed'], ['u', 'v:open'], ['v:closed', 'u'], ['v:review', 'v:' + source]]
  const { i18n } = await mount(Response.json(entire), Response.json({ ...restored, warningDetails: [
    { code: 'legacy_board_inactive', count: 4, examples: ids.map((recordId, index) => ({
      section: 'kanban', object: 'Order', field: 'status', setting: 'columnMismatch', recordId,
      savedColumn: columns[index][0], currentColumn: columns[index][1], title: 'Private text',
    })) },
    { code: 'legacy_board_position', count: 1, examples: [
      { section: 'kanban', object: 'Order', field: 'status', setting: 'missingRecord',
        recordId: source, savedColumn: 'v:private', currentColumn: 'v:private' },
    ] },
    { code: 'legacy_pipeline_presentation', count: 2 },
  ] }))
  await click('Preview import')
  await screen.findByText('Warnings · 2')
  expect(screen.getByText('Positions in previous columns')).toBeVisible()
  act(() => i18n.activate('ru'))
  await userEvent.click(screen.getByRole('button', { name: /Срабатываний · 4/ }))
  await userEvent.click(screen.getByRole('button', { name: /Срабатываний · 1/ }))
  const details = within(screen.getByRole('region', { name: 'Позиции в прежних колонках' }))
  for (const id of ids) expect(details.getByText(new RegExp('Order.*status.*Запись ' + id))).toBeVisible()
  expect(details.getByText(/Ручная позиция из колонки in_progress.*Колонка по данным карточки completed/)).toBeVisible()
  expect(details.getByText(/Ручная позиция из колонки без значения.*Колонка по данным карточки open/)).toBeVisible()
  expect(details.getByText(/Ручная позиция из колонки closed.*Колонка по данным карточки без значения/)).toBeVisible()
  expect(details.getByText(new RegExp('Ручная позиция из колонки review.*Колонка по данным карточки ' + source))).toBeVisible()
  expect(document.body).not.toHaveTextContent(/private/i)
  expect(screen.getByText(/Order.*status.*запись не найдена/)).toBeVisible()
  expect(screen.getByText(/истории переходов/)).toBeVisible()
})

it('locates a dashboard widget without exposing its contents', async () => {
  const { i18n } = await mount(Response.json(entire), Response.json({ ...restored, warningDetails: [
    { code: 'legacy_dashboard_style', count: 1, examples: [
      { section: 'dashboard', object: 'Task', tab: 1, widget: 2, setting: 'alignment', title: 'Private text' },
    ] },
  ] }))
  await click('Preview import')
  await screen.findByText('Warnings · 1')
  act(() => i18n.activate('ru'))
  await userEvent.click(screen.getByRole('button', { name: /Срабатываний · 1/ }))
  expect(screen.getByText(/Вкладка 1.*Виджет 2.*выравнивание/)).toBeVisible()
  expect(document.body).not.toHaveTextContent('Private text')
})

it('distinguishes schedule, deadline and task list settings in Russian', async () => {
  const { i18n } = await mount(Response.json(entire), Response.json({ ...restored, warningDetails: [
    { code: 'legacy_object_schedule', count: 12, examples: [
      { section: 'settings', object: 'Visit', field: 'start', setting: 'schedule.archived' },
      { section: 'settings', object: 'Invoice', field: 'due', setting: 'taskDeadlineField' },
    ] },
    { code: 'legacy_task_settings', count: 2, examples: [
      { section: 'task', object: 'Visit', setting: 'crm_options.subtaskDepth' },
      { section: 'task', object: 'TaskList', setting: 'resource_ids' },
    ] },
  ] }))
  await click('Preview import')
  await screen.findByText('Warnings · 2')
  await userEvent.click(screen.getByRole('button', { name: /Occurrences · 2/ }))
  expect(screen.getByText(/TaskList.*resource choices for the board/)).toBeVisible()
  act(() => i18n.activate('ru'))
  await userEvent.click(screen.getByRole('button', { name: /Срабатываний · 12/ }))
  expect(screen.getByText(/Настройки.*Объект Visit.*Поле start.*архивное расписание/)).toBeVisible()
  expect(screen.getByText(/Настройки.*Объект Invoice.*Поле due.*срок задачи/)).toBeVisible()
  expect(screen.getByText(/Задачи.*Объект Visit.*ограничение вложенности подзадач/)).toBeVisible()
  expect(screen.getByText(/Задачи.*Объект TaskList.*включение бронирования переносится отдельно/)).toBeVisible()
})

it('requires explicit selection, preserves the ZIP and mapping, then verifies the accepted revision', async () => {
  const { calls, file, client } = await mount(Response.json(inventory), Response.json(review),
    Response.json(imported), Response.json({ revision: 'v2' }))
  expect(await screen.findByText(/permissions/)).toBeInTheDocument()
  expect(screen.queryByRole('checkbox', { name: 'permissions' })).toBeNull()
  expect(button('Preview import')).toBeDisabled()
  await check('Records · Invoice')
  await check('Definition · Invoice')
  await click('Map a reference')
  expect(button('Preview import')).toBeDisabled()
  await userEvent.type(screen.getByRole('textbox', { name: /Source UUID/ }), source)
  await userEvent.type(screen.getByRole('textbox', { name: /Target UUID/ }), target)
  await click('Preview import')
  await screen.findByText('Catalog revision · ' + review.revision)
  expect(calls).toHaveBeenCalledTimes(2)
  await click('Import selection')
  await screen.findByText('Catalog revision matches the import receipt')
  expect(screen.getByText('Import completed')).toBeVisible()
  expect(screen.getByText('Catalog revision · ' + imported.revision)).toBeInTheDocument()
  expect(client.getQueryState(['crm', 'schema', 'Invoice'])?.isInvalidated).toBe(true)
  expect(calls).toHaveBeenCalledTimes(4)
  const query = new URLSearchParams()
  selected.forEach(key => query.append('section', key))
  query.append('replace', source + ':' + target)
  expect(calls.mock.calls.map(([url]) => url)).toEqual([
    requestPath + 'sections', requestPath + 'preview?' + query, requestPath + 'apply?' + query + '&digest=' + review.digest,
    '/api/web/admin/metadata',
  ])
  for (const [, init] of calls.mock.calls.slice(0, 3)) {
    expect(init.method).toBe('POST')
    expect(init.body).toBe(file)
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'csrf', 'Content-Type': 'application/zip' })
  }
  expect(calls.mock.calls[3][1].method).toBe('GET')
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
})

it('invalidates preview on edits and forces another preview after a stale digest', async () => {
  const unchanged = { ...review, unsupported: [] }
  const { calls } = await mount(Response.json(unchanged), Response.json(unchanged), Response.json(unchanged),
    Response.json({ error: 'import_conflict' }, { status: 409 }))
  await click('Preview import')
  await screen.findByRole('button', { name: 'Import selection' })
  await check('Records · Invoice')
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
  await check('Records · Invoice')
  await click('Preview import')
  await click('Import selection')
  expect(await screen.findByRole('alert')).toHaveTextContent(/Preview again/)
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
  expect(button('Preview import')).toBeEnabled()
  expect(calls).toHaveBeenCalledTimes(4)
})

it('preserves the import receipt on a changed revision and retries only verification', async () => {
  const { calls } = await mount(Response.json({ selected, unsupported: [] }), Response.json(review), Response.json(imported),
    Response.json({ revision: 'other' }), Response.json({ revision: 'v2' }), Response.json({ revision: 'v3' }))
  await click('Preview import')
  await click('Import selection')
  expect(await screen.findByRole('alert')).toHaveTextContent(/differs from/)
  expect(screen.getByText('Import completed')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
  await click('Check catalog revision again')
  await screen.findByText('Catalog revision matches the import receipt')
  await click('Check catalog revision again')
  expect(await screen.findByRole('alert')).toHaveTextContent(/differs from/)
  expect(screen.queryByText('Catalog revision matches the import receipt')).toBeNull()
  expect(screen.getByText('Catalog revision · v2')).toBeVisible()
  expect(calls.mock.calls.slice(3).map(([url, init]) => [url, init.method])).toEqual([
    ['/api/web/admin/metadata', 'GET'], ['/api/web/admin/metadata', 'GET'], ['/api/web/admin/metadata', 'GET'],
  ])
})

it('reports field-level import issues and rejects a preview of a different subset', async () => {
  await mount(Response.json(inventory), Response.json({ error: 'invalid_import',
    issues: [{ code: 'required', object: 'Invoice', field: 'name' }] }, { status: 400 }), Response.json(review))
  await check('Definition · Invoice')
  await click('Preview import')
  expect(await screen.findByRole('table', { name: 'Import errors' })).toHaveTextContent(/Invoice.name.*required/)
  await click('Preview import')
  expect(await screen.findByRole('alert')).toHaveTextContent(/selection/)
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
})

it('rejects overlapping section lists and explains when full transfer is unavailable', async () => {
  const { calls } = await mount(Response.json({ selected, unsupported: [selected[0]], restoreAvailable: true }),
    Response.json({ ...inventory, restoreAvailable: false }),
    Response.json({ ...review, unsupported: [selected[0]] }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/archive is damaged/)
  expect(screen.queryByRole('button', { name: 'Preview import' })).toBeNull()
  await click('Inspect archive')
  await screen.findByText(/full transfer requires the user and access sections/)
  await check('Definition · Invoice')
  await check('Records · Invoice')
  await click('Preview import')
  expect(await screen.findByRole('alert')).toHaveTextContent(/does not match/)
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
  expect(calls).toHaveBeenCalledTimes(3)
})

it('explains which relation setting was lost and distinguishes layout sizes from duplicates', async () => {
  await mount(Response.json(entire), Response.json({ ...restored, warnings: [
    'legacy_relation_filter', 'legacy_relation_sort', 'legacy_placement_size', 'legacy_ui_palette', 'legacy_board_position',
    'legacy_permission_folder', 'legacy_permission_admin', 'legacy_permission_scope', 'legacy_permission_object',
  ] }))
  await click('Preview import')
  expect(await screen.findByText(/more rows/)).toBeVisible()
  expect(screen.getByText(/related table sort order/)).toBeVisible()
  expect(screen.getByText(/field or column size/)).toBeVisible()
  expect(screen.getByText(/accent palette/)).toBeVisible()
  expect(screen.getByText(/card positions were duplicated/)).toBeVisible()
  expect(screen.getByText(/owner other than its author/)).toBeVisible()
  expect(screen.getByText(/administrative actions/)).toBeVisible()
  expect(screen.getByText(/owner or group field/)).toBeVisible()
  expect(screen.getByText(/performers.*resource permissions/)).toBeVisible()
  expect(screen.queryByText(/same section or list/)).toBeNull()
})

it('never echoes arbitrary diagnostic strings, untrusted paths or unknown warning codes', async () => {
  await mount(Response.json(entire), Response.json({ error: 'invalid_import', issues: [
    { code: 'legacy_formula', object: 'Invoice', field: 'total', params: { message: 'private formula' } },
    { code: 'legacy_private', object: 'private object', field: 'private field', attribute: 'private value', path: 'private path', id: 'private id' },
    { code: 'invalid_when', params: { message: 'private validation' } },
  ] }, { status: 400 }), Response.json({ ...restored, warnings: ['private warning', 'legacy_comment_format', 'legacy_placement_duplicate'] }))
  await click('Preview import')
  const errors = await screen.findByRole('table', { name: 'Import errors' })
  expect(errors).toHaveTextContent(/Invoice.total.*field formula.*legacy_formula/)
  expect(document.body).not.toHaveTextContent('private')
  await click('Preview import')
  await screen.findByText(/Comment formatting is omitted/)
  expect(screen.getByText(/same section or list/)).toBeVisible()
  expect(screen.getByText('Some archive data is unsupported')).toBeVisible()
  expect(document.body).not.toHaveTextContent('private')
})

it('does not apply an archive with no supported sections', async () => {
  const { calls } = await mount(Response.json({ selected: [], unsupported: ['credentials'] }))
  await screen.findByText(/credentials/)
  expect(screen.queryByRole('button', { name: 'Preview import' })).toBeNull()
  expect(calls).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.getByLabelText('Configuration file')).toBeEnabled()
})

it('drops confirmation after a lost response and never retries a write automatically', async () => {
  const { calls } = await mount(Response.json({ selected, unsupported: [] }), Response.json(review), new TypeError('Disconnected'))
  await click('Preview import')
  await click('Import selection')
  expect(await screen.findByRole('alert')).toHaveTextContent(/result is unknown/)
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
  expect(screen.queryByText(/Import completed/)).toBeNull()
  expect(button('Preview import')).toBeEnabled()
  expect(calls).toHaveBeenCalledTimes(3)
})

it('discards the reviewed digest on a mapping edit and clears all choices when removing the ZIP', async () => {
  const { calls } = await mount(Response.json({ selected, unsupported: [] }), Response.json(review))
  await click('Preview import')
  await screen.findByRole('button', { name: 'Import selection' })
  await click('Map a reference')
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
  expect(button('Preview import')).toBeDisabled()
  await click('Remove file customer.zip')
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Inspect archive' })).toBeNull()
  expect(screen.getByLabelText('Configuration file')).toBeEnabled()
  expect(calls).toHaveBeenCalledTimes(2)
})

it('lists incompatible objects and fields with individual reasons without echoing archive contents', async () => {
  await mount(Response.json({ selected, unsupported: ['permissions', 'settings', 'layout', 'navigation'] }),
    Response.json({ error: 'invalid_import', issues: [
      { object: 'Invoice', field: 'agent', code: 'legacy_ownership', params: { message: 'private label' } },
      { object: 'Service', code: 'legacy_ownership' },
      { object: 'Event', code: 'legacy_managed' },
    ] }, { status: 400 }))
  await check('Definition · Invoice')
  expect(button('Excluded sections · 4')).toHaveAttribute('aria-expanded', 'false')
  await click('Excluded sections · 4')
  expect(screen.getByText(/permissions/)).toBeVisible()
  await click('Preview import')
  const errors = await screen.findByRole('table', { name: 'Import errors' })
  expect(errors).toHaveTextContent(/Invoice.agent.*owner or group field.*Service.*owner or group field/)
  expect(errors).toHaveTextContent(/Event.*system module/)
  expect(errors).not.toHaveTextContent(/UUID|private label/)
  expect(screen.queryByRole('button', { name: 'Import selection' })).toBeNull()
})
