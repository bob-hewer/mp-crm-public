import { IconRefresh } from '@tabler/icons-react'
import { RecordRequestError } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ErrorState } from '../ui/feedback/ErrorState'
import { useLabels } from './runtime'

export function ViewError({ dark, error, title, missing, denied, retry, retryLabel, busy, close }: {
  dark: boolean
  error?: unknown
  title?: string
  missing?: boolean
  denied?: boolean
  retry?: () => void
  retryLabel?: string
  busy?: boolean
  close?: () => void
}) {
  const { t, i18n, primary, problem } = useLabels(dark)
  const status = error instanceof RecordRequestError ? error.status : undefined
  // Only the owner of the route or saved view knows that it is missing.
  // A 404 from a dataset endpoint means the rows could not be fetched.
  const kind = missing ? 'missing' : denied || status === 401 || status === 403 ? 'denied' : 'failed'
  function message() {
    if (title) return title
    if (missing) return i18n._('route.notFound')
    if (kind === 'denied') return t('denied')
    if (status && status >= 500) return i18n._('workflows.unavailable')
    if (error instanceof TypeError || status === 404) return t('error')
    return problem(error)
  }
  return <ErrorState kind={kind} title={message()}>
    {close && <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={close} />}
    {retry && <ButtonControl label={retryLabel ?? t('retry')} appearance={{ ...primary, size: 'md' }}
      leading={<IconRefresh />} loading={busy ? 'left' : undefined} onClick={retry} />}
  </ErrorState>
}
