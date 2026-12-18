import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RecordRequestError } from '../records'
import { activityTabs } from '../ui/card/CardBody'
import { Alert } from '../ui/feedback/Feedback'
import { Toggle, useBuilderLabels } from './BuilderFields'
import type { CardTable } from './builder-model'
import { blank, layoutPath, layoutQuery, layoutTabs, publishable } from './card-layout-model'
import { addRelationSection, relationSections, removeRelationSection, supportsRelationTable } from './layout-relations'
import { publishLayout } from './layout-session'
import { quiet, schemaQuery, useSubject } from './runtime'
import { label, translateSchema, type Layout, type Schema } from './schema'

export type TableChanges = Map<string, CardTable>
type Options = {
  dark: boolean
  value?: CardTable
  change: (next?: CardTable) => void
}

function TableToggle({ dark, value, change, visible = false, version }: Options & {
  visible?: boolean; version?: number
}) {
  const { b } = useBuilderLabels(dark)
  return <Toggle dark={dark} label={b('cardTables')} checked={value?.visible ?? visible}
    change={checked => change(checked === visible ? undefined : { visible: checked, version })} />
}

function SavedTableToggle({ schema, name, ...props }: Options & { schema: Schema; name: string }) {
  const { b, t, problem } = useBuilderLabels(props.dark)
  const query = useQuery({ ...quiet, ...layoutQuery(schema, 'compact'), staleTime: Infinity })
  if (query.isPending) return <p>{t('loading')}</p>
  if (!query.data?.layout || query.isError) return <Alert dark={props.dark} tone="error"
    title={b('cardTables')} description={query.isError ? problem(query.error) : b('layoutUnavailable')} />
  return <TableToggle {...props} version={query.data.version}
    visible={relationSections(query.data.layout, name).length > 0} />
}

// A draft endpoint cannot have any published sections. Existing endpoints
// read the published card layout, including a section placed on another tab.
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
    return <SavedTableToggle {...props} schema={schema} name={source.name} />
  }
  return <TableToggle {...props} />
}

function applyChanges(layout: Layout, schema: Schema, version: number, changes: TableChanges) {
  let next = layout
  for (const [name, change] of changes) {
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

export function useTablePublication(object: string, csrfToken: string, admin: boolean, changes: Map<string, TableChanges>,
  locale: string, onPublished: (key: string) => void) {
  const client = useQueryClient()
  const subject = useSubject()
  return useMutation({
    ...quiet,
    mutationFn: async (revision: string) => {
      if (!admin) throw new RecordRequestError(403)
      // The metadata publication can add the field and change the catalog
      // revision. Read its new schema before updating the shared card.
      for (const [target, fields] of changes) {
        const source = await client.fetchQuery({ ...schemaQuery(subject, target, locale), staleTime: 0 })
        if (source.revision !== revision) throw new RecordRequestError(409)
        const schema = translateSchema(source, locale)
        const query = layoutQuery(schema, 'compact')
        const { layout, version } = await client.fetchQuery({ ...quiet, ...query, staleTime: 0 })
        if (!layout) throw new RecordRequestError(409)
        const next = applyChanges(layout, schema, version, fields)
        if (next === layout) continue
        if (!publishable(next, schema)) throw new RecordRequestError(400)
        await publishLayout(client, schema, csrfToken, layoutPath(schema, 'compact'),
          { layout: next, revision, version, queryKey: query.queryKey })
      }
    },
    onSuccess: () => onPublished(object),
  })
}

export function TableReview({ dark, changes }: { dark: boolean; changes: Map<string, TableChanges> }) {
  const { b } = useBuilderLabels(dark)
  return <section>
    <h3 className="font-semibold">{b('cardTables')}</h3>
    {[...changes].map(([object, fields]) => <div key={object}>
      {[...fields].map(([name, change]) => <p key={name}>{object}.{name} · {b(change.visible ? 'enabled' : 'disabled')}</p>)}
    </div>)}
  </section>
}
