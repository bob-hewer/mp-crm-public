import { hashKey, useMutation, useQuery } from '@tanstack/react-query'
import { lazy, Suspense, useState } from 'react'
import { z } from 'zod'
import {
  linkedMemberPatch, recordDraft, recordNeedsReload, RecordRequestError,
  type DraftNode, type MemberBinding, type MemberLink, type RecordProjection, type RecordValues,
} from '../records'
import { readRelation, readRelationMembers, relationBinding } from '../relations'
import { NestedPanel } from '../ui/card/CardFrame'
import { cardEntry, recordOpening } from './card-navigation'
import { DraftFields, useRecordEditor } from '../ui/field-edit'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useDraftGuard } from '../unsaved'
import type { RecordInputProps } from './RecordInput'
import { canCreateRelated, fieldVisible, type Schema } from './schema'
import { catalogQuery, quiet, type Screen, useLabels, useSubject } from './runtime'

const MemberCard = lazy(() => import('./MemberCard'))

export type MemberEdits = ReturnType<typeof linkedMemberPatch>
export type MemberPatch = MemberEdits & { revision: number }

export function mergeNodes(nodes: readonly DraftNode[], changes: readonly DraftNode[]) {
  const merged = new Map(nodes.map(node => [node.id, node]))
  for (const node of changes) {
    const previous = merged.get(node.id)
    merged.set(node.id, previous ? { ...node, values: { ...previous.values, ...node.values } } : node)
  }
  return [...merged.values()]
}

// Follow the root's published link attributes. Other nodes may have different
// schemas, so conservatively retain any matching raw ID or collection member.
export function draftBranch(schema: Schema, values: RecordValues, nodes: readonly DraftNode[], keep: string[] = []) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const ids = new Set(keep)
  function collect(value: RecordValues[string]) {
    if (typeof value === 'string' && byId.has(value)) ids.add(value)
    if (Array.isArray(value)) for (const item of value) {
      if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.id === 'string' && byId.has(item.id)) ids.add(item.id)
    }
  }
  for (const [name, field] of Object.entries(schema.fields)) {
    if (!field.relation) continue
    if (field.relation === 'many' || field.relation === 'parents') collect(values[name])
    else for (const attribute of field.attributes) if (attribute.role === 'id') collect(values[attribute.key])
  }
  // Set iteration visits newly reached nodes once, including in cycles.
  for (const id of ids) Object.values(byId.get(id)?.values ?? {}).forEach(collect)
  return nodes.filter(node => ids.has(node.id))
}

export function detachedMembers(schema: Schema, draft: z.infer<typeof recordDraft>, changes: RecordValues, related: DraftNode[] = []) {
  if (!draft.related?.length) return []
  const before = draftBranch(schema, draft.values, draft.related)
  const keep = draft.related.filter(node => !before.includes(node)).map(node => node.id)
  const after = draftBranch(schema, { ...draft.values, ...changes }, mergeNodes(draft.related, related), keep)
  const retained = new Set(after.map(node => node.id))
  return before.filter(node => !retained.has(node.id)).map(node => node.id)
}

export type DraftContext = {
  values: RecordValues
  surrounding: DraftNode[]
  limit: number
}

type Props = Screen & {
  draftContext?: DraftContext
  row: RecordProjection
  onOpen?: RecordInputProps['onOpen']
  member?: { owner: RecordProjection }
  revision?: number
  relatedDrafts?: readonly RecordProjection[]
  relatedInputs?: readonly DraftNode[]
  onPatchMember?: (patch: MemberPatch) => Promise<void>
  issues: RecordRequestError['issues']
  disabled?: boolean
  writable: boolean
  canRelate?: boolean
}

type Draft = {
  field: string
  version: number
  binding: MemberBinding
  target: Schema
  choices: readonly Schema[]
  forms?: Map<string, { child: RecordProjection; edits: MemberEdits }>
  child: RecordProjection
  existing: boolean
  modal: boolean
  initialName?: string
}

function newChild(object: string): RecordProjection {
  return { object, id: crypto.randomUUID(), values: {} }
}

const draftLink = z.object({ id: z.guid(), parentType: z.string().optional(), canOpen: z.literal(true).optional() })

// A new linked row and its link must commit together. The picker for existing
// records can still use deltas when some saved identities are unavailable.
export function useMemberCreation(props: Props) {
  const { schema, dark, csrfToken, disabled, writable, revision, relatedDrafts, onPatchMember } = props
  const { t, i18n } = useLabels(dark)
  const editor = useRecordEditor()
  const { data: catalogData } = useQuery({ ...catalogQuery(useSubject(), i18n.locale), enabled: false })
  const [draft, setDraft] = useState<Draft>()
  useDraftGuard(!!draft)
  const save = useMutation({
    ...quiet,
    mutationFn: async ({ values, related }: MemberEdits) => {
      if (!draft) return
      const { version, child, binding } = draft
      const patch = linkedMemberPatch(binding, { object: child.object, id: child.id, values }, related)
      if (onPatchMember) {
        await onPatchMember({ ...patch, revision: version })
        return
      }
      if (!editor || editor.paused) throw new RecordRequestError(409)
      const release = editor.track()
      try {
        const saved = await editor.save.createMember(version, patch)
        if (saved) editor.diagnostics(saved)
      } finally {
        release()
      }
    },
    onSuccess: () => setDraft(undefined),
    onError: reason => { if (recordNeedsReload(reason)) editor?.failure(reason) },
  })
  function availableTarget(field: string, target: Schema) {
    const evaluated = props.row.ruleStates?.[field]?.allowCreateRelation
    const source = schema.fields[field]
    const item = catalogData?.items.find(item => item.object === target.object)
    if (source && target.revision === schema.revision && canCreateRelated(source, item, evaluated)) return item
  }
  function membership(field: string, target: Schema, existing?: string): Pick<Draft, 'version' | 'binding'> | undefined {
    const row = onPatchMember ? props.row : editor?.snapshot
    const version = onPatchMember ? revision : editor?.snapshot?.version
    const source = schema.fields[field]
    // Use displayed rules for availability, but bind the link and version to the accepted snapshot.
    const hints = props.row.ruleStates?.[field]
    if (!row || !version || !source) return
    const canLink = onPatchMember ? source.create :
      writable && props.canRelate && source.update && fieldVisible(source, 'inlineEditable')
    if (!canLink || !availableTarget(field, target) || hints?.visible === false || hints?.editable === false ||
      !existing && (props.relatedInputs?.length ?? 0) >= (props.draftContext?.limit ?? 127)) return
    if (source.relation === 'one' || source.relation === 'parent') {
      const binding = relationBinding(field, { ...source, relation: source.relation })
      if (!binding.id || binding.parent && !binding.type) return
      if (existing && (row.values[binding.id] !== existing || binding.type && row.values[binding.type] !== target.object)) return
      if (!onPatchMember) {
        const previous = readRelation(row, binding, '')
        if (existing || previous === undefined || previous && !previous.canOpen) return
      }
      return { version, binding: { idKey: binding.id, typeKey: binding.type } }
    }
    if (source.relation !== 'many' && source.relation !== 'parents') return
    const polymorphic = source.relation === 'parents'
    if (onPatchMember) {
      // Raw draft links contain only IDs. Carry them through without turning
      // them into a navigation grant for saved records.
      const members = draftLink.array().safeParse(row.values[field] ?? []).data
      if (!members || polymorphic && members.some(item => !item.parentType)) return
      if (existing ? !members.some(item => item.id === existing && (!polymorphic || item.parentType === target.object)) :
        members.length >= 2048) return
      return { version, binding: { field, members, polymorphic } }
    }
    const values = readRelationMembers(row, field, source.relation, '')
    if (existing || !values || values.length >= 2048) return
    const members: MemberLink[] = []
    for (const member of values) {
      if (!member.canOpen || !member.id || polymorphic && !member.object) return
      members.push({ id: member.id, parentType: member.object })
    }
    return { version, binding: { field, members, polymorphic } }
  }
  function opensDialog(object: string) {
    const item = catalogData?.items.find(item => item.object === object)
    return recordOpening(item, cardEntry('relation'), true).mode === 'dialog'
  }
  function command(field: string, target: Schema, choices: readonly Schema[], existing?: string) {
    const links = membership(field, target, existing)
    if (!links) return
    const child = relatedDrafts?.find(item => item.id === existing && item.object === target.object)
    if (existing && !child) return
    const pending = !!(disabled || editor?.paused)
    return { pending, open(initialName?: string) {
      if (pending) return
      save.reset()
      setDraft({ field, ...links, target, choices, modal: opensDialog(target.object), existing: !!child, initialName,
        child: child ?? newChild(target.object) })
    } }
  }

  if (!draft) return { command }
  const { target, child, existing } = draft
  // A permissions change may alter the projection without advancing the source version.
  const current = membership(draft.field, target, existing ? child.id : undefined)
  // A nested form only stages local edits. Refreshes of its parent's private
  // preview can advance that revision without changing the actual binding.
  const stale = !current || !props.member && draft.version !== current.version || recordNeedsReload(save.error) ||
    hashKey([current.binding]) !== hashKey([draft.binding])
  const choices = existing ? [] : draft.choices.flatMap(choice => {
    const item = availableTarget(draft.field, choice)
    if (!item) return []
    return [{ key: choice.object, label: item.label || choice.object }]
  })
  // Polymorphic owners have a different paired collection on each target.
  const source = schema.fields[draft.field]
  const inverse = source?.inverseField ?? (source?.relation === 'parent' || source?.relation === 'parents'
    ? Object.keys(target.fields).find(key => target.fields[key].inverseField === draft.field &&
      target.fields[key].targets?.includes(schema.object)) : undefined)
  const title = t(existing ? 'edit' : onPatchMember ? 'addToDraft' : 'create')
  const card = <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
    <DraftFields>
      <MemberCard schema={target} modal={draft.modal} dark={dark} csrfToken={csrfToken} title={title}
        submitLabel={existing ? t('apply') : title} initialName={draft.initialName} child={child}
        owner={props.row} ownerSchema={schema} ownerDraft={!!onPatchMember} inverse={inverse}
        initialEdits={draft.forms?.get(target.object)?.edits} choices={choices} select={(key, edits) => {
          if (existing || stale || disabled || save.isPending || key === target.object) return
          const next = draft.choices.find(item => item.object === key)
          if (!next || !membership(draft.field, next)) return
          // Keep each type's input local. Only the active form can join the graph.
          const forms = new Map(draft.forms).set(target.object, { child, edits })
          save.reset()
          setDraft({ ...draft, forms, target: next, modal: opensDialog(key), child: forms.get(key)?.child ?? newChild(key) })
        }}
        context={props.draftContext} binding={draft.binding}
        inputs={props.relatedInputs} projections={relatedDrafts} issues={props.issues} onOpen={props.onOpen}
        stale={stale} disabled={disabled || save.isPending} error={save.error}
        close={() => { if (!save.isPending) setDraft(undefined) }} submit={save.mutate} />
    </DraftFields>
  </Suspense>
  return { command, card: draft.modal ? card : <NestedPanel>{card}</NestedPanel> }
}
