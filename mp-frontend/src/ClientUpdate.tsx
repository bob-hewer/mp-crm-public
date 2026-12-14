import { useLingui } from '@lingui/react'
import { IconRefresh } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { ButtonControl } from './ui/ActionControls'
import { defaultAppearance } from './ui/control-appearance'
import { ControlPortalContext } from './ui/control-portal'
import { Alert, MessageDialog } from './ui/feedback/Feedback'
import { initialShell, shellVariables } from './ui/shell/shell-theme'

const stamp = z.object({ revision: z.string().min(1), version: z.string().min(1) })

async function readRevision({ signal }: { signal: AbortSignal }) {
  const response = await fetch('/client-revision.json', {
    cache: 'no-store', credentials: 'omit', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  })
  if (!response.ok) throw new Error('Revision check failed')
  return stamp.parse(await response.json())
}

// The mounted document owns the revision across sign-ins. Keep working
// through transient outages or a rollout that has not published the stamp yet.
export function ClientUpdate({ dark }: { dark: boolean }) {
  const { i18n } = useLingui()
  const t = (id: string) => i18n._('update.' + id)
  const portal = useRef<HTMLDivElement>(null)
  const [initial] = useState(() => document.querySelector<HTMLMetaElement>('meta[name="mp-crm-revision"]')?.content)
  const [available, offer] = useState<string>()
  const [confirm, ask] = useState(false)
  const [compact, minimize] = useState(false)
  const enabled = !!initial && !available
  const { data, refetch } = useQuery({
    queryKey: ['client-revision', initial], queryFn: readRevision,
    enabled, retry: false, refetchInterval: 15000, refetchIntervalInBackground: false,
  })
  useEffect(() => {
    if (enabled && data && data.revision !== initial) offer(data.version)
  }, [enabled, initial, data])
  useEffect(() => {
    if (!enabled) return
    const check = () => {
      if (!document.hidden) void refetch({ cancelRefetch: false })
    }
    window.addEventListener('focus', check)
    window.addEventListener('pageshow', check)
    return () => {
      window.removeEventListener('focus', check)
      window.removeEventListener('pageshow', check)
    }
  }, [enabled, refetch])
  if (!available) return null

  const title = t('available') + ' · ' + available
  const action = { ...defaultAppearance, dark, size: 'md', variant: 'ghost' } as const
  return <div ref={portal} style={shellVariables(initialShell, dark ? 'dark' : 'light').style}
    className={dark ? 'scheme-dark' : 'scheme-light'}>
    <div className="fixed start-3 bottom-3 z-30 max-w-[calc(100%-1.5rem)] rounded-lg bg-surface text-content shadow-lg">
      {compact ? <ButtonControl label={title} iconOnly leading={<IconRefresh />} appearance={action} onClick={() => ask(true)} /> :
        <Alert dark={dark} tone="info" title={title} dismiss={{ label: t('later'), onClick: () => minimize(true) }}
          description={<ButtonControl label={t('reload')} leading={<IconRefresh />} appearance={action} onClick={() => ask(true)} />} />}
    </div>
    <ControlPortalContext.Provider value={portal}>
      <MessageDialog dark={dark} size="md" open={confirm} onClose={() => ask(false)} title={t('confirm')}
        description={t('unsaved')} tone="warning" cancelLabel={t('later')}
        confirm={{ label: t('reload'), onClick: () => window.location.reload() }} />
    </ControlPortalContext.Provider>
  </div>
}
