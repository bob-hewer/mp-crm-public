import { IconUsers } from '@tabler/icons-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useInView } from 'motion/react'
import { useEffect, useRef, type RefObject } from 'react'
import { avatarInitials } from '../record-images'
import type { LiveDiscussion } from '../record-live'
import { getRecord } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { RecordLabel } from '../ui/RelationPicker'
import { MessagePopover } from '../ui/feedback/Feedback'
import { usePersonalLabels } from './Personal'
import { quiet, type Screen, useSubject } from './runtime'
import { label } from './schema'

// User references are optional and authorization can change independently
// of the discussion. Never look up users hidden by the record projection.
export function Actor({ id, fallback, dark, mention }: { id?: string; fallback: string; dark: boolean; mention?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null)
  const visible = useInView(ref)
  const subject = useSubject()
  const user = useQuery({
    ...quiet, enabled: visible && !!id, staleTime: 15000,
    queryKey: ['crm', 'reference', subject, 'User', id, 'name'],
    queryFn: async ({ signal }) => {
      const { values } = await getRecord('User', id!, { includeAvatar: false, includeCover: false }, signal)
      return typeof values.name === 'string' ? values.name : null
    },
  })
  const name = user.isSuccess && user.data
  return <span ref={ref} className="inline-flex min-w-0 items-center gap-1.5">
    {id && name ? <RecordLabel dark={dark} size="xs" record={{
      id, canOpen: false, label: mention ? '@' + name : name,
      avatar: mention ? undefined : { initials: avatarInitials(name) },
    }} /> : (mention ? '@' : '') + fallback}
  </span>
}

type Props = Screen & {
  id: string
  panel: RefObject<HTMLElement | null>
  writable: boolean
  discussion?: LiveDiscussion
}

export function Presence({ dark, schema, id, panel, writable, discussion }: Props) {
  const { t, action } = usePersonalLabels(dark)
  const subject = useSubject()
  const client = useQueryClient()
  const { peers, report, comments, personal } = discussion ?? {}
  useEffect(() => {
    if (!comments) return
    void client.invalidateQueries({ queryKey: ['crm', 'activity', 'records/' + schema.object + '/' + id + '/comments'] })
    void client.invalidateQueries({ queryKey: ['crm', 'files', schema.object, id] })
  }, [comments, client, schema.object, id])
  useEffect(() => {
    if (!personal) return
    void client.invalidateQueries({ queryKey: ['crm', 'notifications', subject, 'summary'] })
    void client.invalidateQueries({ queryKey: ['crm', 'favorites', subject] })
  }, [personal, client, subject])

  useEffect(() => {
    const root = panel.current
    if (!root || !report || !writable) return
    let active = ''
    let refresh: ReturnType<typeof setInterval> | undefined
    let disposed = false
    function current() {
      const target = document.activeElement
      if (!target || !root?.contains(target) || !target.matches('input:not(:disabled):not([readonly]), textarea:not(:disabled):not([readonly]), [contenteditable=true], [role=combobox], [role=switch], [role=checkbox]')) return ''
      const field = target.closest<HTMLElement>('[data-placement]')?.dataset.placement
      return field && Object.hasOwn(schema.fields, field) && schema.fields[field].update ? field : ''
    }
    // Let focus settle when moving between segments of one CRM field.
    const sync = () => queueMicrotask(() => {
      if (disposed) return
      const field = current()
      if (field === active) return
      clearInterval(refresh)
      active = field
      report(field)
      if (field) refresh = setInterval(() => current() === active ? report(active) : sync(), 20000)
    })
    root.addEventListener('focusin', sync)
    root.addEventListener('focusout', sync)
    sync()
    return () => {
      disposed = true
      root.removeEventListener('focusin', sync)
      root.removeEventListener('focusout', sync)
      clearInterval(refresh)
      if (active) report('')
    }
  }, [panel, report, schema.fields, writable])

  if (!peers?.length) return null
  const people = new Map<string, Set<string>>()
  for (const { userId, field } of peers) {
    const fields = people.get(userId) ?? new Set<string>()
    if (field && Object.hasOwn(schema.fields, field)) fields.add(label(field, schema.fields[field]))
    people.set(userId, fields)
  }
  const title = t('viewers') + ' · ' + people.size
  return <MessagePopover title={title}
    trigger={<ButtonControl label={String(people.size)} aria-label={title} appearance={action} leading={<IconUsers />} />}
    description={<span className="grid max-h-64 gap-2 overflow-auto">
      {[...people].map(([user, names]) => <span key={user} className="grid min-w-0 gap-1">
        <Actor id={user} fallback={t('person')} dark={dark} />
        {!!names.size && <span className="text-xs text-muted">{t('editing')} · {[...names].join(', ')}</span>}
      </span>)}
    </span>} />
}
