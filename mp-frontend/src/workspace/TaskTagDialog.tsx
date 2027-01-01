import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { ColorIconField } from '../ui/ColorIconField'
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
  const { t, i18n, input, primary } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = useCardChoiceLabels(locale)
  const subject = useSubject()
  const client = useQueryClient()
  const original = item ? tagLabel(item, locale) : ''
  const [name, rename] = useState(original)
  const [color, recolor] = useState(item?.color ?? 'neutral')
  const label = name.trim()
  const save = useMutation({
    ...quiet, mutationKey: catalogWrite('tags'), scope: { id: 'tag-catalog' },
    mutationFn: async () => {
      // Bind both the option and the complete directory to the revision the
      // editor actually opened. A concurrent write requires a fresh decision.
      const change = { label, labels: { ...item?.labels, [locale]: label } }
      const items = item ? source.items.map(option => option.key === item.key ?
        { ...option, color, ...label !== original && change } : option) :
        [...source.items, { ...change, key: '', color, active: true }]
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
    <form className="flex w-[min(24rem,95vw)] flex-col gap-3 p-3"
      onSubmit={event => { event.preventDefault(); if (label && !conflict && !save.isPending) save.mutate() }}>
      <div className="flex items-center gap-2">
        <InputControl label={labels('tagName')} appearance={input} placeholder={labels('tagName')}
          value={name} onValueChange={rename} disabled={save.isPending} autoFocus />
        <ColorIconField dark={dark} only="color" label={labels('tagColor')} color={color} disabled={save.isPending}
          onChange={value => recolor(value.color ?? 'neutral')} />
      </div>
      {save.isError && <Alert tone="error" dark={dark} title={labels(conflict ? 'tagConflict' : 'tagEditError')} />}
      <div className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={save.isPending} onClick={cancel} />
        <ButtonControl type="submit" label={t('apply')} appearance={primary} disabled={!label || conflict || save.isPending} />
      </div>
    </form>
  </Modal>
}
