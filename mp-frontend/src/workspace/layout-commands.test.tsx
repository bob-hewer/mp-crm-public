import { I18nProvider } from '@lingui/react'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { ShellAction } from '../ui/shell/ShellChrome'
import { useShellLabels } from '../ui/shell/shell-labels'
import { LayoutCommandHost, LayoutCommandsProvider, LayoutSettings, LayoutToolbar, useLayoutCommands } from './layout-commands'

type Commands = Parameters<typeof useLayoutCommands>[0]

function Editor({ commands }: { commands?: Commands }) {
  useLayoutCommands(commands)
  return null
}

function Sidebar() {
  const t = useShellLabels('en')
  return <aside>
    <LayoutToolbar dark={false} />
    <ShellAction action="account" t={t} avatar={{ initials: 'AC' }} sidebar={{ name: 'Alex Carter', compact: false }}>
      {close => <LayoutSettings close={close} />}
    </ShellAction>
  </aside>
}

function workspace(panel?: Commands, dialog?: Commands, shared?: Commands) {
  return <StrictMode><I18nProvider i18n={createI18n(['en'])}>
    <LayoutCommandsProvider workspace={shared}>
      <Sidebar />
      <LayoutCommandHost.Provider value={dialog ? 'covered' : 'panel'}>
        <Editor commands={panel} />
      </LayoutCommandHost.Provider>
      {dialog && <Editor commands={dialog} />}
    </LayoutCommandsProvider>
  </I18nProvider></StrictMode>
}

const controls = () => ({ start: vi.fn(), cancel: vi.fn(), save: vi.fn(), editing: false, disabled: false, canSave: true })

it('opens and saves layout settings from the sidebar and clears the command when access ends', async () => {
  const user = userEvent.setup()
  const panel = controls()
  const { rerender } = render(workspace(panel))
  const sidebar = within(screen.getByRole('complementary'))
  const account = sidebar.getByRole('button', { name: 'User menu' })
  expect(account).toHaveTextContent('Alex Carter')
  expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
  await user.click(account)
  await user.click(await screen.findByRole('button', { name: 'Layout settings' }))
  expect(panel.start).toHaveBeenCalledOnce()
  expect(account).toHaveAttribute('aria-expanded', 'false')
  const editing = { ...panel, editing: true }
  rerender(workspace(editing))
  const save = sidebar.getByRole('button', { name: 'Save' })
  expect(screen.queryByRole('banner')).not.toBeInTheDocument()
  const latest = vi.fn()
  rerender(workspace({ ...editing, save: latest }))
  await user.click(save)
  expect(latest).toHaveBeenCalledOnce()
  expect(panel.save).not.toHaveBeenCalled()
  rerender(workspace({ ...editing, disabled: true }))
  await user.click(save)
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(panel.save).not.toHaveBeenCalled()
  expect(panel.cancel).not.toHaveBeenCalled()
  rerender(workspace({ ...editing, canSave: false }))
  await user.click(save)
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(panel.save).not.toHaveBeenCalled()
  expect(panel.cancel).toHaveBeenCalledOnce()
  rerender(workspace())
  expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
  await user.click(account)
  expect(account).toHaveAttribute('aria-expanded', 'true')
  expect(screen.queryByRole('button', { name: 'Layout settings' })).not.toBeInTheDocument()
})

it('keeps one workspace command set while cards open, cover one another and close', async () => {
  const user = userEvent.setup()
  const shared = { ...controls(), editing: true }
  const panel = { ...controls(), editing: true }
  const dialog = { ...controls(), editing: true }
  const { rerender } = render(workspace(undefined, undefined, shared))
  const save = screen.getByRole('button', { name: 'Save' })
  rerender(workspace(panel, undefined, shared))
  rerender(workspace(panel, { ...dialog, disabled: true }, shared))
  expect(save).toBeDisabled()
  rerender(workspace(panel, dialog, shared))
  await user.click(save)
  expect(shared.save).toHaveBeenCalledOnce()
  expect(dialog.save).not.toHaveBeenCalled()
  expect(panel.save).not.toHaveBeenCalled()
  rerender(workspace(panel, undefined, shared))
  rerender(workspace(undefined, undefined, shared))
  expect(save).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(shared.cancel).toHaveBeenCalledOnce()
})
