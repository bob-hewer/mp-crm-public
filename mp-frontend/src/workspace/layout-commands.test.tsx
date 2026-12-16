import { I18nProvider } from '@lingui/react'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { ShellHeader } from '../ui/shell/ShellChrome'
import { useShellLabels } from '../ui/shell/shell-labels'
import { LayoutActions, LayoutCommandHost, LayoutCommandsProvider, LayoutSettings, useLayoutCommands } from './layout-commands'

type Commands = Parameters<typeof useLayoutCommands>[0]

function Editor({ commands }: { commands?: Commands }) {
  useLayoutCommands(commands)
  return null
}

function Header() {
  const t = useShellLabels('en')
  return <ShellHeader context={{ dark: false, t }} search={null} trail={[]} notifications={null}
    account={close => <LayoutSettings close={close} />} actions={<LayoutActions dark={false} />} />
}

function workspace(panel?: Commands, dialog?: Commands) {
  return <StrictMode><I18nProvider i18n={createI18n(['en'])}>
    <LayoutCommandsProvider avatar={{ initials: 'AC' }}>
      <Header />
      <LayoutCommandHost.Provider value={dialog ? 'covered' : 'panel'}>
        <Editor commands={panel} />
      </LayoutCommandHost.Provider>
      {dialog && <LayoutCommandHost.Provider value="dialog">
        <header><LayoutActions dark={false} /></header>
        <Editor commands={dialog} />
      </LayoutCommandHost.Provider>}
    </LayoutCommandsProvider>
  </I18nProvider></StrictMode>
}

const controls = () => ({ start: vi.fn(), cancel: vi.fn(), save: vi.fn(), editing: false, disabled: false, canSave: true })

it('publishes the latest layout from the header and clears the command when access ends', async () => {
  const user = userEvent.setup()
  const panel = controls()
  const { rerender } = render(workspace(panel))
  const account = screen.getByRole('button', { name: 'User menu' })
  expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
  await user.click(account)
  await user.click(await screen.findByRole('button', { name: 'Layout settings' }))
  expect(panel.start).toHaveBeenCalledOnce()
  expect(account).toHaveAttribute('aria-expanded', 'false')
  const editing = { ...panel, editing: true }
  rerender(workspace(editing))
  const save = screen.getByRole('button', { name: 'Save' })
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

it('keeps dialog layout actions local while the panel stays mounted underneath', async () => {
  const user = userEvent.setup()
  const panel = { ...controls(), editing: true }
  const dialog = controls()
  const { rerender } = render(workspace(panel))
  const shell = within(screen.getByRole('banner'))
  expect(shell.getByRole('button', { name: 'Save' })).toBeVisible()
  rerender(workspace(panel, dialog))
  const modal = within(screen.getAllByRole('banner')[1])
  expect(shell.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
  await user.click(modal.getByRole('button', { name: 'User menu' }))
  await user.click(await screen.findByRole('button', { name: 'Layout settings' }))
  expect(dialog.start).toHaveBeenCalledOnce()
  rerender(workspace(panel, { ...dialog, editing: true }))
  await user.click(modal.getByRole('button', { name: 'Save' }))
  expect(dialog.save).toHaveBeenCalledOnce()
  expect(panel.save).not.toHaveBeenCalled()
  rerender(workspace(panel))
  await user.click(shell.getByRole('button', { name: 'Save' }))
  expect(panel.save).toHaveBeenCalledOnce()
})
