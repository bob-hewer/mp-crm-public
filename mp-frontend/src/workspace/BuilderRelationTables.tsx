import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError } from '../records'
import { activityTabs } from '../ui/card/CardBody'
import { Alert } from '../ui/feedback/Feedback'
import { Toggle, useBuilderLabels } from './BuilderFields'
import type { CardTables } from './builder-model'
import { blank, layoutPath, layoutQuery, layoutTabs, publishable } from './card-layout-model'
import { addRelationSection, relationSections, removeRelationSection, supportsRelationTable } from './layout-relations'
import { publishLayout } from './layout-session'
import { quiet, schemaQuery, useSubject } from './runtime'
import { label, translateSchema, type Layout, type Schema } from './schema'

const sizes = ['compact', 'detail'] as const
type Size = typeof sizes[number]
export type TableChanges = Map<string, CardTables>
type Options = {
  dark: boolean
  value?: CardTables
  change: (next: CardTables) => void
}

function TableToggle({ dark, size, value, change, visible = false, version }: Options & {
  size: Size; visible?: boolean; version?: number
}) {
  const { b } = useBuilderLabels(dark)
  return <Toggle dark={dark} label={b('presentation.' + size)} checked={value?.[size]?.visible ?? visible}
    change={checked => {
      const next = { ...value }
      if (checked === visible) delete next[size]
      else next[size] = { visible: checked, version }
      change(next)
    }} />
}

function SavedTableToggle({ schema, name, size, ...props }: Options & { schema: Schema; name: string; size: Size }) {
  const { b, t, problem } = useBuilderLabels(props.dark)
  const query = useQuery({ ...quiet, ...layoutQuery(schema, size, size), staleTime: Infinity })
  if (query.isPending) return <p>{t('loading')}</p>
  if (!query.data?.layout || query.isError) return <Alert dark={props.dark} tone="error"
    title={b('presentation.' + size)} description={query.isError ? problem(query.error) : b('layoutUnavailable')} />
  return <TableToggle {...props} size={size} version={query.data.version}
    visible={relationSections(query.data.layout, name).length > 0} />
}

// A draft endpoint cannot have any published sections. Existing endpoints
// read the exact card documents, including a section placed on another tab.
export function BuilderRelationTables({ source, ...props }: Options & {
  source?: { object: string; name: string; revision: string }
}) {
  const { b, t, i18n, problem } = useBuilderLabels(props.dark)
  const query = useQuery({ ...schemaQuery(useSubject(), source?.object ?? '', i18n.locale),
    enabled: !!source, staleTime: Infinity })
  const schema = query.data
  if (source) {
    if (query.isPending) return <p>{t('loading')}</p>
    if (!schema || query.isError || schema.revision !== source.revision) return <Alert dark={props.dark} tone="error"
      title={b('cardTables')} description={query.isError ? problem(query.error) : t('conflict')} />
    if (!supportsRelationTable(schema, source.name)) return null
  }
  return <fieldset className="min-w-0">
    <legend className="mb-1 text-sm font-semibold">{b('cardTables')}</legend>
    <div className="grid gap-2.5 @min-[26rem]:grid-cols-2">
      {sizes.map(size => source && schema ?
        <SavedTableToggle key={size} {...props} schema={schema} name={source.name} size={size} /> :
        <TableToggle key={size} {...props} size={size} />)}
    </div>
  </fieldset>
}

function applyChanges(layout: Layout, schema: Schema, version: number, changes: TableChanges, size: Size) {
  let next = layout
  for (const [name, options] of changes) {
    const change = options[size]
    if (!change) continue
    const locations = relationSections(next, name)
    // A prior PUT may have succeeded even if its response was lost.
    if (change.visible === (locations.length > 0)) continue
    if (change.version !== undefined && change.version !== version) throw new RecordRequestError(409)
    if (change.visible) {
      if (!supportsRelationTable(schema, name)) throw new RecordRequestError(403)
      const [tab] = layoutTabs(next, activityTabs, { tasks: false, files: false, history: false }, () => '')
      if (!tab) next = [...next, { title: '', groups: [blank(0)] }]
      next = addRelationSection(next, tab?.index ?? next.length - 1, name, label(name, schema.fields[name]))
    } else {
      // Remove groups from the end. Section indices can change independently
      // in an imported layout whose groups are stored out of section order.
      for (const location of locations.reverse()) {
        const section = next[location.tab].groups[location.group].section ?? 0
        next = removeRelationSection(next, { ...location, section })
      }
    }
  }
  return next
}

export function useTablePublication(object: string, csrfToken: string, admin: boolean, changes: TableChanges,
  locale: string, onPublished: (key: string) => void) {
  const client = useQueryClient()
  const subject = useSubject()
  const [size, setSize] = useState<Size>()
  const publish = useMutation({
    ...quiet,
    mutationFn: async (revision: string) => {
      if (!admin) throw new RecordRequestError(403)
      // The metadata publication can add the field and change the catalog
      // revision. Read its new schema before touching either card document.
      const source = await client.fetchQuery({ ...schemaQuery(subject, object, locale), staleTime: 0 })
      if (source.revision !== revision) throw new RecordRequestError(409)
      const schema = translateSchema(source, locale)
      for (const variant of sizes.slice(size ? sizes.indexOf(size) : 0)) {
        if (![...changes.values()].some(options => options[variant])) continue
        setSize(variant)
        const query = layoutQuery(schema, variant, variant)
        const { layout, version } = await client.fetchQuery({ ...quiet, ...query, staleTime: 0 })
        if (!layout) throw new RecordRequestError(409)
        const next = applyChanges(layout, schema, version, changes, variant)
        if (next === layout) continue
        if (!publishable(next, schema)) throw new RecordRequestError(400)
        await publishLayout(client, schema, csrfToken, layoutPath(schema, variant),
          { layout: next, revision, version, queryKey: query.queryKey })
      }
    },
    onSuccess: () => onPublished(object),
  })
  return { publish, size }
}

export function TableReview({ dark, changes }: { dark: boolean; changes: TableChanges }) {
  const { b } = useBuilderLabels(dark)
  return <section>
    <h3 className="font-semibold">{b('cardTables')}</h3>
    {[...changes].map(([name, options]) => <p key={name}>{name} · {sizes.flatMap(size => options[size] ?
      [b('presentation.' + size) + ' — ' + b(options[size].visible ? 'enabled' : 'disabled')] : []).join(', ')}</p>)}
  </section>
}
