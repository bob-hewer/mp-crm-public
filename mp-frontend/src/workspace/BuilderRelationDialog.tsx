import { useState } from 'react'
import { useDialogChanges } from '../ui/SettingsDialog'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField, CrmValue } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { Choice, FieldDialogFrame, Toggle, useBuilderLabels } from './BuilderFields'
import { relationCreationAllowed } from './schema'
import { BuilderRelationSide } from './BuilderRelationSide'
import {
  caption, conditionChoices, creationTypes, multipleRelation, newField, pluralCaption, setting, translation, typeOf,
  type Definition, type DraftField, type FieldSummary, type Manager,
} from './builder-model'
import { useObjectSource } from './builder-publication'
import {
  canCascade, creationFor, kindFor, occupiedKeys, pairedField, publishedSide, related, relationKinds, relationProblem, suggestedKey,
  uniqueRelation, type ManualNames, type RelationEdit, type RelationEdits, type RelationKind,
} from './builder-relations'
import type { TableChanges } from './BuilderRelationTables'

type Props = {
  dark: boolean
  csrfToken: string
  data: Manager
  object: string
  name: string
  draft: Definition
  drafts: DraftField[]
  targets: string[]
  initial?: DraftField
  published?: FieldSummary
  admin?: boolean
  edits?: RelationEdits
  tables?: TableChanges
  apply?: (value: DraftField, edit: RelationEdit) => void
  close: () => void
}

function manualNames(changes: Partial<DraftField>, previous?: ManualNames) {
  return { key: previous?.key || changes.key !== undefined, label: previous?.label || changes.label !== undefined }
}

function active(field: FieldSummary) {
  return !setting(field, 'archived')?.value && !setting(field, 'deleted')?.value
}

export function BuilderRelationDialog({ dark, csrfToken, data, object, name, draft, drafts, targets,
  initial, published, edits, tables, admin, apply, close }: Props) {
  const { b, action, problem, t, i18n: { locale } } = useBuilderLabels(dark)
  const { objects, fieldTypes, revision } = data
  const item = objects.find(o => o.key === object)
  const types = creationTypes(fieldTypes, true)
  const previous = edits?.get(published?.key ?? initial?.key ?? '')
  const base = published && item ? { ...publishedSide(item, published, draft, locale), cardTable: tables?.get(published.key) } :
    initial ?? { ...newField(), type: types[0] }
  const [checked, check] = useState(false)
  const [leftPatch, patchLeft] = useState<Partial<DraftField>>({})
  const [rightPatches, patchRight] = useState(() => new Map<string, Partial<DraftField>>())
  const [fixed, chooseTarget] = useState(base.target)
  const [allowed, chooseAllowed] = useState(base.targets)
  const [kind, chooseKind] = useState<RelationKind>(() => {
    const peer = published && pairedField(object, published, objects.find(o => o.key === fixed))
    return previous?.kind ?? kindFor(base.type, peer && typeOf(peer), !!published && uniqueRelation(draft, item, base.key))
  })
  const [mode, chooseMode] = useState<string | undefined>(() => previous &&
    (previous.peer?.published?.key ?? (previous.peer ? '$new' : '$none')))
  const [type, peerType] = relationKinds[kind]
  const poly = !peerType
  // The publisher propagates one editable reverse field's creation switch
  // to the other parents. Their labels, keys and cascades stay independent.
  const target = poly ? allowed.find(key => {
    if (key === object && !published) return true
    const side = objects.find(o => o.key === key)
    if (!side?.open) return false
    return published ? pairedField(object, published, side)?.open : side.addRelations
  }) ?? '' : fixed
  const opposite = objects.find(o => o.key === target)
  const self = !!target && target === object
  const bound = published && pairedField(object, published, opposite)
  const polyInverse = bound && typeOf(bound).startsWith('parent')
  const kinds = (Object.keys(relationKinds) as RelationKind[]).filter(key =>
    types.includes(relationKinds[key][0]) && (key !== 'oneToOne' || !item || setting(item, 'indexes')?.editable))
  const editable = !!apply && (!published || published.open && !!draft.fields?.[published.key])
  const otherFields = drafts.filter(f => f !== initial)
  const otherPeers = [...(edits ?? [])].filter(([key]) => key !== base.key)
    .flatMap(([, edit]) => edit.peer ? [edit.peer] : [])
  const additions = (key: string) => otherPeers.filter(peer => peer.object === key && !peer.published).map(peer => peer.value)
  const leftDrafts = [...otherFields, ...additions(object)]
  const leftKeys = occupiedKeys(draft, item, leftDrafts, fieldTypes)
  const leftConditions = conditionChoices(draft, otherFields, item, locale)
  const currentPlural = translation(draft.settings, locale).pluralLabel ?? draft.settings?.pluralLabel
  const plural = (typeof currentPlural === 'string' && currentPlural) || (item && pluralCaption(item)) || name
  function label(key: string, many = true) {
    if (key === object) return (many ? plural : name) || object
    const obj = objects.find(o => o.key === key)
    return obj ? many ? pluralCaption(obj) : caption(obj) : key
  }

  function suggestedLabel(key: string, type: string) {
    if (!key) return ''
    const many = multipleRelation(type)
    const obj = objects.find(o => o.key === key)
    const visible = label(key, many)
    if (visible !== key || key === object && name || setting(obj, 'label')?.value) return visible
    return b(many ? 'relatedRecordsLabel' : 'relatedRecordLabel')
  }

  // A published owner can gain an inverse, but an existing field cannot be rebound.
  const pairedInDraft = otherPeers.some(peer => peer.object === object && peer.published?.key === base.key)
  const canAdd = editable && (self || !!admin) && !pairedInDraft &&
    !!peerType && !!target && targets.includes(object) && types.includes(peerType) &&
    (self && !item || !!opposite?.open && opposite.addRelations && (opposite.instance !== false || !!opposite.overrideSource)) &&
    (!published || active(published) && !base.inverse && !setting(published, 'systemManaged')?.value && !!draft.relations?.[base.key])
  const owners = !published && peerType && kind !== 'manyToOne' ?
    opposite?.fields?.filter(field => {
      const link = related(field)
      return typeOf(field) === peerType && active(field) && link?.targets[0] === object && !link.inverseOf &&
        !['createdBy', 'updatedBy'].includes(field.key) &&
        !setting(field, 'systemManaged')?.value && !pairedField(target, field, item) &&
        !otherPeers.some(peer => peer.object === target && peer.published?.key === field.key) &&
        (kind !== 'oneToOne' || uniqueRelation(self ? draft : {}, opposite, field.key))
    }) ?? [] : []
  const optional = !!published || kind === 'manyToOne' || kind === 'manyToMany'
  const modes = new Map<string, string>()
  if (canAdd) modes.set('$new', b('newInverse'))
  if (optional) modes.set('$none', b('noInverse'))
  for (const owner of owners) modes.set(owner.key, caption(owner) + ' · ' + owner.key)
  const selected = bound?.key ?? (mode && modes.has(mode) ? mode : published ? '$none' : modes.keys().next().value)
  const existing = bound ?? owners.find(f => f.key === selected)
  const adding = !bound && (poly ? !published && !!target && targets.includes(object) && (self || !!admin) : selected === '$new')
  const hasPeer = !!target && (adding || !!existing)
  const showRight = !poly && !polyInverse && hasPeer
  const load = hasPeer && !!admin && !!apply && !self && !!opposite?.open &&
    opposite.instance !== false && (adding || !!existing?.open)
  const query = useObjectSource(target, revision, csrfToken, load)
  const source = self ? draft : opposite?.instance === false ? opposite.overrideSource : load ? query.data : undefined
  const rightEditable = !!apply && (self || !!admin) && !!source && (adding || !!existing?.open && !!source.fields?.[existing.key])
  const rightDrafts = self ? leftDrafts : additions(target)
  const rightKeys = occupiedKeys(source ?? {}, opposite, rightDrafts, fieldTypes)
  const rightConditions = self ? leftConditions : conditionChoices(source ?? {}, [], opposite, locale)
  const prior = previous?.peer
  const samePeer = prior?.object === target && prior.published?.key === existing?.key
  const rightId = poly && adding ? '$poly' : target + ':' + selected
  const rightPatch = rightPatches.get(rightId) ?? {}
  const rightManual = manualNames(rightPatch, samePeer ? prior.manual : undefined)
  const leftManual = manualNames(leftPatch, previous?.manual)
  const rightBase: DraftField = samePeer && !(self && existing) ? prior.value : existing && opposite ?
    { ...publishedSide(opposite, existing, source ?? {}, locale), cardTable: self ? tables?.get(existing.key) : undefined } : newField()
  const right = { ...rightBase, ...rightPatch, type: existing ? rightBase.type : peerType ?? 'relation_many', target: object }
  const left = { ...base, ...leftPatch, type, target: poly ? '' : target, targets: poly ? allowed : [] }
  // A missing historical flag means false. Only prefill a new single-parent relation.
  if (!published && !initial && leftPatch.cascade === undefined) left.cascade = kind === 'parent' && canCascade(object)
  const first = poly ? allowed[0] : target
  if (self && adding && rightManual.key) leftKeys.add(right.key)
  if (!published) {
    if (!leftManual.key) left.key = suggestedKey(first, type, leftKeys, fieldTypes)
    if (!leftManual.label) left.label = suggestedLabel(first, type)
  }
  if (self) rightKeys.add(left.key)
  if (adding) {
    if (!rightManual.key) right.key = suggestedKey(object, right.type, rightKeys, fieldTypes)
    if (!rightManual.label) right.label = suggestedLabel(object, right.type)
  }
  // The single endpoint owns a 1:N. For two equal endpoints a new pair is owned on the left.
  const reverse = kind === 'oneToMany' || !!existing
  if (!published) left.inverse = showRight && reverse ? right.key : ''
  if (adding) right.inverse = reverse ? '' : left.key
  if (!multipleRelation(left.type)) delete left.cardTable
  if (!multipleRelation(right.type)) delete right.cardTable

  const leftIssue = editable && relationProblem(left, !!published, leftKeys, leftConditions, fieldTypes)
  const rightIssue = showRight && rightEditable && relationProblem(right, !!existing, rightKeys, rightConditions, fieldTypes)
  const unavailable = !poly && !!target && !optional && !showRight
  const issue = !published && !first ? 'missingTarget' : unavailable ? 'inverseUnavailable' : leftIssue || rightIssue
  const loading = load && query.isPending
  const failed = load && query.isError
  const blocked = loading || failed || adding && !source
  const changedTable = left.cardTable !== base.cardTable || showRight && right.cardTable !== rightBase.cardTable
  function save() {
    check(true)
    if (!apply || issue || blocked) return
    apply(left, { kind, manual: leftManual, peer: hasPeer && (!poly || existing || right.settings.allowCreate === false) ? {
      object: target, source: source ?? {}, value: right, published: existing, manual: rightManual,
    } : undefined })
    close()
  }
  function changeKind(next: RelationKind) {
    if (next === kind) return
    const nextPoly = !relationKinds[next][1]
    if (poly !== nextPoly) {
      if (nextPoly) chooseAllowed(target ? [target] : [])
      else chooseTarget(allowed[0] ?? '')
    }
    chooseMode(undefined)
    chooseKind(next)
  }
  function changeLeft(patch: Partial<DraftField>) {
    patchLeft({ ...leftPatch, ...patch })
  }
  function changeRight(patch: Partial<DraftField>) {
    patchRight(new Map(rightPatches).set(rightId, { ...rightPatch, ...patch }))
  }
  // The switch belongs under the object being created. The setting lives
  // on the field from which the user starts creation, across the relation.
  function creation(from: DraftField, field: FieldSummary | undefined, enabled: boolean, change: typeof changeLeft) {
    const descriptor = field ?? { key: from.key, open: true, properties: fieldTypes.find(item => item.key === from.type)?.properties }
    const property = setting(descriptor, 'allowCreate')
    if (!property?.editable || !enabled) return
    const disabled = from.settings.disabledCreateTargets
    const allowed = relationCreationAllowed(from.settings.allowCreate ?? property.value) &&
      !(polyInverse && Array.isArray(disabled) && disabled.includes(object))
    return <div className="grid gap-1">
      <Toggle dark={dark} label={b('allowCreate')} checked={allowed}
        change={allowCreate => change({ settings: polyInverse ? creationFor(from, object, allowCreate) : { ...from.settings, allowCreate } })} />
      <p className="wrap-anywhere text-sm text-muted">{poly ? b('polyInverse') : `${b('createFrom')} · ${from.label} (${from.key})`}</p>
    </div>
  }
  function heading(name: string, field: DraftField) {
    return self && showRight ? [name, field.label, field.key].filter(Boolean).join(' · ') : name
  }
  const side = { dark, objects, revision, tables: !!tables }
  const panel = '@container grid min-w-0 content-start gap-2.5'
  const title = b(published || initial ? 'editRelation' : 'addRelation')
  const targetLabel = poly ? b('targets') : b('target')
  const canExpand = published && editable && !!draft.relations?.[published.key] &&
    published.properties?.some(prop => prop.path === '/relation' && prop.editable)
  const lockedTargets = published ? related(published)?.targets ?? [] : []
  const targetItems = [...new Set([...targets, ...lockedTargets])]
  const dirty = useDialogChanges(leftPatch, rightPatches, target, allowed, kind, mode)
  return <FieldDialogFrame dirty={dirty} wide dark={dark} title={title} close={close}
    save={apply && (editable || rightEditable || changedTable) ? save : undefined} blocked={blocked}>
    <div className="grid min-w-0 grid-cols-1 items-start gap-2.5 @min-[52rem]:grid-cols-3">
      <section className={panel} aria-label={b('sourceSide')}>
        <h3 className="wrap-anywhere font-semibold">{heading(label(object) || b('sourceSide'), left)}</h3>
        {hasPeer && creation(right, existing, rightEditable, changeRight)}
        <BuilderRelationSide {...side} object={object} value={left} published={published} editable={editable}
          cascade={canCascade(object, published) && (!published || !!draft.relations?.[published.key])}
          issue={checked && leftIssue || undefined}
          change={changeLeft} />
      </section>
      <section className={panel + ' order-first @min-[52rem]:order-none'} aria-label={b('relationSettings')}>
        <h3 className="font-semibold">{b('relationSettings')}</h3>
        {published ? <CrmValue widthUnits="full" fieldType="text" label={b('relationKind')} value={b(polyInverse ? kindFor(typeOf(bound)) : kind)} framed /> :
          <Choice dark={dark} label={b('relationKind')} value={kind} items={kinds} display={b}
            change={next => changeKind(next as RelationKind)} />}
        {poly && (!published || canExpand) ? <CrmField standalone dark={dark} widthUnits="full" fieldType="multi_enum"
          label={targetLabel} required>
          {control => <MultiChoiceControl {...control} items={targetItems} value={allowed}
            itemLabels={Object.fromEntries(targetItems.map(key => [key, label(key)]))}
            emptyLabel={b('missingTarget')} removeLabel={b('removeTarget')} width="full"
            onValueChange={keys => chooseAllowed(published ? [...new Set([...lockedTargets, ...keys])] : keys)} />}
        </CrmField> : published ? <CrmValue widthUnits="full" fieldType="text" label={targetLabel}
          value={poly ? allowed.map(key => label(key)).join(', ') : label(target)} framed /> :
          <Choice dark={dark} label={targetLabel} items={targets} display={key => label(key)} value={target}
            change={next => { chooseTarget(next); chooseMode(undefined) }} />}
        {!poly && !!target && !bound && modes.size > 1 && <Choice dark={dark} label={b('inverse')}
          items={[...modes.keys()]} value={selected ?? ''} change={chooseMode} display={key => modes.get(key) ?? key} />}
        {!published && kind === 'oneToOne' && !existing && <p className="text-sm text-muted">{b('uniqueRelation')}</p>}
        {published && poly && canExpand && <p className="text-sm text-muted">{b('extendTargets')}</p>}
        {checked && issue && <Alert dark={dark} tone="error" title={b(issue)} />}
      </section>
      <section className={panel} aria-label={b('targetSide')}>
        <h3 className="wrap-anywhere font-semibold">{!poly && target ? heading(label(target), right) : b('targetSide')}</h3>
        {!poly && !polyInverse && target && creation(left, published, editable, changeLeft)}
        {loading ? <p>{t('loading')}</p> : failed ? <>
          <Alert dark={dark} tone="error" title={problem(query.error)} />
          <ButtonControl label={t('reload')} appearance={action} onClick={() => void query.refetch()} />
        </> : showRight ? <BuilderRelationSide {...side} key={rightId} object={target} value={right} published={existing}
          editable={rightEditable}
          cascade={canCascade(target, existing) && (!existing || !!source?.relations?.[existing.key])}
          issue={checked && rightIssue || undefined}
          change={changeRight} /> :
          poly ? allowed.map(key => {
            const field = published && pairedField(object, published, objects.find(o => o.key === key))
            return <p key={key} className="wrap-anywhere text-sm text-muted">{label(key)}{field && ` · ${caption(field)} (${field.key})`}</p>
          }) : polyInverse ? <p className="wrap-anywhere text-sm text-muted">{caption(bound)} ({bound.key})</p> :
          <p className="text-sm text-muted">{b(!target ? 'missingTarget' : canAdd ? 'noInverse' : 'inverseUnavailable')}</p>}
      </section>
    </div>
  </FieldDialogFrame>
}
