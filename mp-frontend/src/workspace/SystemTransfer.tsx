import { useContext, useRef, useState, type ReactNode } from 'react'
import { SystemRestored } from '../installation-restart'
import { RecordRequestError, request, requestRaw } from '../records'
import { useDraftGuard } from '../unsaved'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { downloadFile } from '../ui/AttachmentControl'
import { CrmField } from '../ui/CrmField'
import { SettingsDialog } from '../ui/SettingsDialog'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { useBuilderLabels } from './BuilderFields'
import { TransferDifferences, TransferLosses } from './TransferDifferences'
import { review, type Choices, type Review } from './builder-transfer'

type Props = {
  dark: boolean
  csrfToken: string
  file?: File
  selector: (disabled: boolean) => ReactNode
}

const endpoint = 'admin/configuration/'
type Losses = NonNullable<Review['losses']>
type Warning = { losses: Losses; differences: NonNullable<Review['differences']>; digest: string; stale: boolean }

async function submit(file: File, csrfToken: string, password: string, choices: Choices, digest?: string) {
  const prefix = JSON.stringify({ mode: 'full', password, choices, digest }).slice(0, -1) + ',"package":'
  const body = new Blob([prefix, file, '}'])
  return review.parse(await request(endpoint + (digest ? 'apply' : 'preview'), {
    method: 'POST', csrfToken, body, contentType: 'application/json',
  }))
}

export function SystemTransfer({ dark, csrfToken, file, selector }: Props) {
  const { primary, b, t, i18n, problem } = useBuilderLabels(dark)
  const acknowledge = useContext(SystemRestored)
  const password = useRef<HTMLInputElement>(null)
  const [length, measure] = useState(0)
  const [busy, pending] = useState(false)
  const [done, complete] = useState(false)
  const [failure, fail] = useState<string>()
  const [warning, ask] = useState<Warning>()
  const [choices, choose] = useState<Choices>({})
  const valid = length >= 12 && length <= 256
  useDraftGuard(!done && (busy || !!file || !!length))

  async function transfer(next: Choices, confirmed?: string) {
    if (busy || !valid || !password.current) return
    pending(true)
    fail(undefined)
    choose(next)
    // Passwords stay out of mutation keys, cached variables and browser history.
    const secret = password.current.value
    let applying = false
    try {
      if (!file) {
        const response = await requestRaw(endpoint + 'export', { method: 'POST', csrfToken,
          body: { mode: 'full', password: secret } })
        downloadFile(new File([await response.blob()], 'mpcrm.system.json', { type: 'application/json' }))
      } else {
        const preview = async (stale: boolean) => {
          const result = await submit(file, csrfToken, secret, next)
          const { digest, losses, differences = [] } = result
          if (!digest || !losses || result.conflicts.length) throw new RecordRequestError(400, 'invalid_import')
          // A new decision or a concurrent write always needs a fresh confirmation,
          // even if the new selection removed the last loss.
          if (stale || warning || differences.length || losses.objects.length || losses.fields.length ||
            Object.values(losses.records).some(rows => rows.length)) {
            ask({ losses, differences, digest, stale })
            return
          }
          return digest
        }
        const digest = confirmed ?? await preview(false)
        if (!digest) return
        applying = true
        try {
          const restored = await submit(file, csrfToken, secret, next, digest)
          if (restored.conflicts.length) throw new RecordRequestError(400, 'invalid_import')
        } catch (error) {
          if (!(error instanceof RecordRequestError) || error.status !== 409) throw error
          applying = false
          await preview(true)
          return
        }
        acknowledge?.()
        complete(true)
      }
      if (password.current) password.current.value = ''
      measure(0)
    } catch (error) {
      const uncertain = applying && (!(error instanceof RecordRequestError) || error.status >= 500 || error.status === 408)
      if (uncertain) fail(b('systemUncertain'))
      else if (error instanceof RecordRequestError && error.status === 413) fail(b('systemSize'))
      else if (error instanceof RecordRequestError && error.status === 400 && !error.issues.length) fail(b('systemInvalid'))
      else fail(problem(error))
    } finally {
      pending(false)
    }
  }
  const login = () => window.location.replace('/login')
  if (done) return <MessageDialog open dark={dark} tone="success" title={b('systemDone')} description={b('systemLogin')}
    onClose={login} confirm={{ label: i18n._('auth.signIn'), onClick: login }} />

  const error = failure && <Alert inline dark={dark} tone="error" title={failure} />
  return <section className="shell-page" aria-label={b(file ? 'importDefinitions' : 'exportDefinitions')}>
    <div className="grid max-w-3xl min-w-0 grid-cols-1 gap-3">
      {selector(busy)}
      <p className="text-sm text-muted">{b(file ? 'fullImportHint' : 'fullExportHint')}</p>
      <CrmField dark={dark} disabled={busy} standalone required fieldType="password" widthUnits="full"
        label={b('packagePassword')} description={b('passwordSize')}>
        {control => <InputControl {...control} ref={password} required type="password" autoComplete="new-password"
          onValueChange={value => { measure(new TextEncoder().encode(value).length); fail(undefined) }} />}
      </CrmField>
      {!warning && error}
      <footer className="flex justify-end">
        <ButtonControl appearance={primary} label={b(file ? 'startSystem' : 'downloadSystem')} disabled={!valid || busy}
          loading={busy ? 'left' : undefined} onClick={() => void transfer(choices)} />
      </footer>
      {warning && <SettingsDialog dark={dark} title={b('systemConfirm')} explicit busy={busy}
        onClose={() => { ask(undefined); fail(undefined) }} cancelLabel={t('cancel')}
        actions={<>
          <TransferDifferences dark={dark} nodes={warning.differences} choices={choices} change={next => void transfer(next)} />
          {failure ? <ButtonControl appearance={primary} label={t('retry')} onClick={() => void transfer(choices)} />
            : <ButtonControl appearance={{ ...primary, tone: 'danger' }} label={b('systemConfirmAction')}
              loading={busy ? 'left' : undefined} onClick={() => void transfer(choices, warning.digest)} />}
        </>}>
        {error ?? <>
          <Alert inline dark={dark} tone="warning" title={b(warning.stale ? 'systemChanged' : 'systemConsequence')} />
          <TransferLosses dark={dark} losses={warning.losses} />
        </>}
      </SettingsDialog>}
    </div>
  </section>
}
