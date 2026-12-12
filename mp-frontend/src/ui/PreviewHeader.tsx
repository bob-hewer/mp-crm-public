import { Button } from '@base-ui/react/button'
import { IconCopy, IconMoon, IconRefresh, IconSun } from '@tabler/icons-react'
import { useState } from 'react'
import type { Labels } from './primitive-preview'

export const previewTool = 'inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-outline bg-surface px-3 py-2 text-sm font-medium hover:text-content'

export function PreviewHeader({ title, t, dark, toggleTheme, reset, settings }: {
  title: string
  t: Labels
  dark: boolean
  toggleTheme: () => void
  reset: () => void
  settings: object
}) {
  const serialized = JSON.stringify(settings, null, 2)
  const [copy, setCopy] = useState<{ text: string; result: 'copied' | 'manual' }>()
  const status = copy?.text === serialized ? copy.result : undefined

  async function copySettings() {
    try {
      await navigator.clipboard.writeText(serialized)
      setCopy({ text: serialized, result: 'copied' })
    } catch {
      setCopy({ text: serialized, result: 'manual' })
    }
  }

  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <Button className={previewTool} onClick={() => { reset(); setCopy(undefined) }}>
            <IconRefresh className="size-4" />{t('reset')}
          </Button>
          <Button className={previewTool} onClick={copySettings}>
            <IconCopy className="size-4" />{t(status === 'copied' ? 'copied' : 'copyControls')}
          </Button>
          <Button className={previewTool} onClick={toggleTheme}>
            {dark ? <IconSun className="size-4" /> : <IconMoon className="size-4" />}{t(dark ? 'light' : 'dark')}
          </Button>
        </div>
      </header>
      {status === 'manual' && <label>{t('manual')}<textarea className="block w-full font-mono" readOnly value={serialized} onFocus={e => e.target.select()} /></label>}
    </>
  )
}
