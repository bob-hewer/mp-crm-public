import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { version } from '../../../../package.json'
import { ControlPortalContext } from '../control-portal'
import { AboutAction } from './AboutAction'
import { useShellLabels } from './shell-labels'

function About() {
  const portal = useRef<HTMLDivElement>(null)
  return <ControlPortalContext.Provider value={portal}>
    <AboutAction t={useShellLabels('en')} dark={false} />
    <div ref={portal} />
  </ControlPortalContext.Provider>
}

afterEach(() => { vi.unstubAllEnvs() })

it.each([
  ['release', 'Application version ' + version],
  ['production', 'Application version ' + version + ' · Local build'],
  ['development', 'Application version ' + version + ' · Local build'],
])('identifies the running client in %s mode', async (mode, expected) => {
  vi.stubEnv('MODE', mode)
  const user = userEvent.setup()
  render(<About />)
  await user.click(screen.getByRole('button', { name: 'About' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'About' }))
  expect(dialog.getByRole('heading', { name: 'MP CRM' })).toBeVisible()
  expect(dialog.getByText('A customizable open-source CRM system', { exact: true })).toBeVisible()
  expect(dialog.getByText('Application version').textContent).toBe(expected)
})
