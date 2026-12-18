import { useInfiniteQuery, useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { queryRecords, RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry } from './BuilderFields'
import { quiet, useLabels, useSubject } from './runtime'

export function RecordViewShare({ dark, csrfToken, path, source, close, reload }: {
  dark: boolean
  csrfToken: string
  path: string
  source: { id: string; version: number; name: string }
  close: () => void
  reload: () => Promise<unknown>
}) {
  const { t, primary, problem } = useLabels(dark)
  const subject = useSubject()
  const [query, search] = useState('')
  const [recipientId, select] = useState('')
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'view-recipients', subject, query.trim()], initialPageParam: '',
    queryFn: ({ pageParam, signal }) => queryRecords('User', {
      fields: ['name'], includeAvatar: false, includeCover: false,
      search: query.trim() || undefined, cursor: pageParam || undefined, limit: 50,
    }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const recipients = new Map(result.data?.pages.flatMap(page => page.items
    .filter(row => row.id !== subject)
    .map(row => [row.id, typeof row.values.name === 'string' && row.values.name ? row.values.name + ' · ' + row.id.slice(0, 8) : row.id] as const)))
  const send = useMutation({
    ...quiet,
    mutationFn: () => request(path + '/' + source.id + '/share', {
      method: 'POST', csrfToken, body: { version: source.version, recipientId },
    }),
    onError: async error => {
      if (error instanceof RecordRequestError && error.status === 409) await reload()
    },
  })
  const title = t('sendCopy')
  return <Modal open onClose={() => { if (!send.isPending) close() }} title={title}>
    <FieldSet usage="admin">
      <div className="grid w-[30rem] max-w-full grid-cols-1 gap-3 p-3">
        <h2 className="truncate font-semibold">{source.name}</h2>
        {send.isSuccess ? <p role="status">{t('copySent')}</p> : send.isError ?
          <Alert tone="error" dark={dark} title={problem(send.error)} /> : <>
            <p className="text-sm text-muted">{t('sendCopyHint')}</p>
            <TextEntry dark={dark} label={t('findRecipient')} value={query} required={false} disabled={send.isPending}
              change={text => { search(text); select('') }} />
            {result.isError ? <>
              <Alert tone="error" dark={dark} title={problem(result.error)} />
              <ButtonControl label={t('retry')} appearance={dialogSecondary(dark)} onClick={() => void result.refetch()} />
            </> : !result.data ? <ShellLoading>{t('loading')}</ShellLoading> : <>
              {recipients.size ? <Choice dark={dark} label={t('recipient')} items={[...recipients.keys()]}
                value={recipientId} display={key => recipients.get(key)!} change={select} disabled={send.isPending} />
                : <p>{t('empty')}</p>}
              {result.hasNextPage && <ButtonControl label={t('more')} appearance={dialogSecondary(dark)}
                onClick={() => void result.fetchNextPage()} disabled={send.isPending || result.isFetching} />}
            </>}
            <ButtonControl label={title} appearance={{ ...primary, size: 'md' }} onClick={() => send.mutate()}
              disabled={send.isPending || result.isError || result.isFetching || !recipients.has(recipientId)} />
          </>}
        <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={close} disabled={send.isPending} />
      </div>
    </FieldSet>
  </Modal>
}
