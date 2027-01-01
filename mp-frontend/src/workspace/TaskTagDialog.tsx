import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CatalogOptionRow } from '../ui/CatalogDialog'
import { rowContent } from '../ui/records/RecordList'
import { Modal } from '../ui/Modal'
import { tagLabel } from '../ui/catalog-model'
import { useCardChoiceLabels } from '../ui/card/card-choice-messages'
import { Alert } from '../ui/feedback/Feedback'
import { catalogWrite } from './catalog-updates'
import { quiet, useLabels, useSubject } from './runtime'
import { saveTagCatalog, storeTagCatalog, tagCatalogKey, type TagCatalog, type TagOption } from './tag-catalog'

export type TagEdit = { source: TagCatalog; item?: TagOption }

export function TaskTagDialog({ dark, csrfToken, edit: { source, item }, close }: {
  dark: boolean; csrfToken: string; edit: TagEdit; close: () => void
}) {
  const { t, i18n, primary } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = useCardChoiceLabels(locale)
  const subject = useSubject()
  const client = useQueryClient()
  const original = item ? tagLabel(item, locale) : ''
  const [name, rename] = useState(original)
  const [appearance, update] = useState({ color: item?.color ?? 'neutral', icon: item?.icon })
  const label = name.trim()
  const save = useMutation({
    ...quiet, mutationKey: catalogWrite('tags'), scope: { id: 'tag-catalog' },
    mutationFn: async () => {
      // Bind both the option and the complete directory to the revision the
      // editor actually opened. A concurrent write requires a fresh decision.
      const change = { label, labels: { ...item?.labels, [locale]: label } }
      const items = item ? source.items.map(option => option.key === item.key ?
        { ...option, ...appearance, ...label !== original && change } : option) :
        [...source.items, { ...change, key: '', ...appearance, active: true }]
      const next = await saveTagCatalog(csrfToken, source.version, items)
      await storeTagCatalog(client, subject, next)
      await client.invalidateQueries({ queryKey: ['crm', 'schema', subject] })
    },
    onSuccess: close,
    onError: error => {
      if (error instanceof RecordRequestError && error.status === 409) {
        void client.invalidateQueries({ queryKey: tagCatalogKey(subject) })
      }
    },
  })
  const conflict = save.error instanceof RecordRequestError && save.error.status === 409
  const cancel = () => { if (!save.isPending) close() }
  return <Modal open onClose={cancel} title={item ? labels('tagName') : labels('addTag')}>
    <form className="@container flex w-[min(36rem,calc(100vw-4rem))] flex-col gap-3 p-3"
      onSubmit={event => { event.preventDefault(); if (label && !conflict && !save.isPending) save.mutate() }}>
      <div className={`rounded-lg border-card border-record-divider bg-record-row ${rowContent()}`}>
        <CatalogOptionRow dark={dark} option={appearance} display={name}
          label={labels('tagName')} appearance={i18n._('builder.appearance')} autoFocus readOnly={save.isPending}
          rename={rename} change={({ color, icon }) => update({ color: color ?? 'neutral', icon })} />
      </div>
      {save.isError && <Alert tone="error" dark={dark} title={labels(conflict ? 'tagConflict' : 'tagEditError')} />}
      <div className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={save.isPending} onClick={cancel} />
        <ButtonControl type="submit" label={t('apply')} appearance={primary} disabled={!label || conflict || save.isPending} />
      </div>
    </form>
  </Modal>
}
