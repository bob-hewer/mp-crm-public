import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useContext } from 'react'
import { z } from 'zod'
import { request, RecordRequestError, type RecordProjection } from '../records'
import type { FieldControl } from '../ui/CrmField'
import { tagLabel, type CatalogOption } from '../ui/catalog-model'
import { CardTags } from '../ui/card/CardTags'
import { useCardChoiceLabels } from '../ui/card/card-choice-messages'
import { useFieldDraft, useFieldSession } from '../ui/field-edit'
import { Alert } from '../ui/feedback/Feedback'
import { describeIssue } from '../ui/feedback/messages'
import { checkInput } from '../ui/feedback/validation'
import { useInputLabels } from './input-labels'
import type { RecordInputProps } from './RecordInput'
import { quiet, useSubject } from './runtime'
import { options } from './schema'
import { catalogWrite } from './catalog-updates'
import { saveTagCatalog, storeTagCatalog, tagCatalog, tagCatalogKey, TagCatalogAdmin, useTagCatalog, type TagCatalog } from './tag-catalog'
import { useTagSearch } from './WorkspaceSearch'

const created = tagCatalog.extend({ key: z.string().min(1) })

export function RecordTags(props: RecordInputProps & { control: FieldControl; editable: boolean }) {
  const { field, row, name, mode, editable, control, dark, csrfToken, revision, publishing } = props
  const compact = props.cardTags === 'compact'
  const { t, locale, feedback } = useInputLabels()
  const labels = useCardChoiceLabels(locale)
  const client = useQueryClient()
  const subject = useSubject()
  const catalog = useTagCatalog()
  const search = useTagSearch()
  const admin = useContext(TagCatalogAdmin)
  const session = useFieldSession()
  const allowed = row.ruleStates?.[name]?.optionKeys
  const read = (item: RecordProjection) => {
    const saved = item.values[name]
    return Array.isArray(saved) ? saved.filter(key => typeof key === 'string') : []
  }
  const write = (keys: string[]) => ({ [name]: keys })
  const current = () => client.getQueryData<TagCatalog>(tagCatalogKey(subject))?.items
  function prepare(keys: string[]) {
    // The catalog write may have completed in this very event. Validate
    // against its accepted keys and preserve previously selected inactive tags.
    const existing = new Set(read(row))
    const choices = (current() ?? options(field)).map(item => ({ key: item.key, active: item.active || existing.has(item.key) }))
    const result = checkInput({ type: 'multi_enum', settings: { ...field.settings, options: choices,
      allowCustomOptions: false, required: mode === 'saved' && control.required } }, keys)
    return result.status === 'invalid' || result.status === 'incomplete'
      ? { issue: describeIssue(result, feedback) } : { value: keys }
  }
  const [value, change] = useFieldDraft(() => read(row), write, read, prepare, {
    field: name, local: mode !== 'saved' ? { row, onChange(keys) {
      props.onInvalid?.(name, prepare(keys).issue)
      props.onChange?.(write(keys))
    } } : undefined,
  })
  const create = useMutation({
    ...quiet, mutationKey: catalogWrite('tags'),
    onMutate: () => publishing?.(true),
    onSettled: () => publishing?.(false),
    mutationFn: async (label: string) => {
      // The quick task editor uses admin mode for both drafts and existing tasks.
      const body = { object: row.object, id: row.id, draftRevision: mode === 'saved' ? undefined : revision, label, locale }
      const result = created.parse(await request('tags', { method: 'POST', csrfToken, body }))
      await storeTagCatalog(client, subject, result)
      if (!current()?.some(item => item.key === result.key && item.active)) throw new RecordRequestError(409)
      return result.key
    },
  })
  const edit = useMutation({
    ...quiet, mutationKey: catalogWrite('tags'), scope: { id: 'tag-catalog' },
    mutationFn: async ({ id, patch }: { id: string; patch: { name: string } | { color: string } }) => {
      // Serialize quick edits against the last accepted version. Never replace
      // the catalog from the translated, active-only choices of this field.
      const source = client.getQueryData<TagCatalog>(tagCatalogKey(subject))
      if (!source?.items.some(item => item.key === id)) throw new RecordRequestError(409)
      const items = source.items.map(item => {
        if (item.key !== id) return item
        if ('color' in patch) return { ...item, color: patch.color }
        return { ...item, label: patch.name, labels: { ...item.labels, [locale]: patch.name } }
      })
      const next = await saveTagCatalog(csrfToken, source.version, items)
      await storeTagCatalog(client, subject, next)
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['crm', 'schema', subject] }),
    onError: error => {
      if (error instanceof RecordRequestError && error.status === 409) void catalog.refetch()
    },
  })
  function add(label: string) {
    create.mutate(label, { onSuccess(key) {
      // Rebase on the most recent selection if the record changed during POST.
      const available = new Set(current()?.map(item => item.key))
      change(previous => {
        const kept = previous.filter(value => available.has(value))
        return kept.includes(key) ? kept : [...kept, key]
      })
      session?.finish(true)
    } })
  }
  const choices: CatalogOption[] = catalog.data?.items ?? options(field)
  const available = new Set(choices.map(item => item.key))
  const canCreate = !allowed && field.settings?.allowCustomOptions !== false &&
    (mode === 'saved' || mode === 'admin' || mode === 'create' && revision !== undefined)
  return <>
    <div className="contents" inert={create.isPending || editable && catalog.isPending}>
      <CardTags compact={compact} control={control} locale={locale} dark={dark} value={value.filter(key => available.has(key))}
        onTagClick={search && (id => {
          const item = choices.find(item => item.key === id)
          if (item) search(id, tagLabel(item, locale), row.object)
        })}
        onTagEdit={admin && catalog.isSuccess ? (id, patch) => edit.mutate({ id, patch }) : undefined}
        options={choices.map(item => ({ id: item.key, name: item.label, labels: item.labels, color: item.color, icon: item.icon,
          active: item.active && (!allowed || allowed.includes(item.key)) }))}
        readOnly={!editable || catalog.isError} onCreate={canCreate ? add : undefined}
        onChange={next => {
          create.reset()
          change(next)
          // A list row can leave the window before a deferred field blur.
          if (compact) session?.finish(true)
        }} />
    </div>
    {catalog.isError && <Alert tone="error" dark={dark} title={labels('tagLoadError')} />}
    {edit.isError && <Alert tone="error" dark={dark} title={labels(edit.error instanceof RecordRequestError &&
      edit.error.status === 409 ? 'tagConflict' : 'tagEditError')} dismiss={{ label: t('close'), onClick: edit.reset }} />}
    {create.isError && <Alert tone="error" dark={dark} title={labels('tagCreateError')}
      dismiss={{ label: t('close'), onClick: create.reset }} />}
  </>
}
