import { useQueries, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { ExpressionItem } from '../ui/expression'
import { attributes, type Attribute } from './filter-model'
import { schemaQuery, useSubject } from './runtime'
import type { Schema } from './schema'
import { taskFieldSchema } from './task-fields'

type Path = { key: string; title: string; target: string; remaining: number; multiple: boolean; source?: boolean }
type Catalog = { fields: Map<string, Attribute>; links: Map<string, Path>; expanded: Map<string, Path> }

function append(catalog: Catalog, schema: Schema, depth: number, deterministic: boolean, parent?: Path) {
  for (const attr of attributes(schema).values()) {
    const key = parent ? parent.key + '.' + attr.key : attr.key
    const title = parent ? parent.title + (parent.key === '$source' ? ' → ' : '.') + attr.title : attr.title
    const source = parent?.source
    const linked = !!parent && parent.key !== '$source'
    if (attr.ops.includes('has')) {
      if (!linked && (!source || attr.multiple) && (!deterministic || attr.canFollow && !key.includes(':'))) {
        catalog.fields.set(key, { ...attr, key, title, source })
      }
      if (depth > 0 && attr.target && !(attr.multiple && parent?.multiple) &&
          !(deterministic && (attr.multiple || key.includes(':')))) {
        catalog.links.set(key, { key, title, target: attr.target, remaining: depth - 1, multiple: !!(attr.multiple || parent?.multiple), source })
      }
      continue
    }
    if (attr.kind === 'objectType' && (depth === 0 || deterministic)) continue
    if (attr.collection && parent?.multiple) continue
    const item = { ...attr, key, title, source, linked }
    catalog.fields.set(key, parent?.multiple ? { ...item, collection: true, ops: ['contains', 'notContains', 'isNull', 'isNotNull'] } : item)
  }
}

function rootFields(schema: Schema, source: Schema | undefined, sourceTitle: string, deterministic = false) {
  const catalog: Catalog = { fields: new Map(), links: new Map(), expanded: new Map() }
  append(catalog, schema, schema.maxHops, deterministic)
  if (source) append(catalog, source, source.maxHops, deterministic,
    { key: '$source', title: sourceTitle, target: source.object, remaining: source.maxHops, multiple: false, source: true })
  return catalog
}

function referencedPaths(value: unknown, paths: string[]) {
  if (!value || typeof value !== 'object') return
  for (const [name, operand] of Object.entries(value)) {
    if (Array.isArray(operand) && name === 'args') operand.forEach(arg => referencedPaths(arg, paths))
    if (name === 'value' && !Array.isArray(operand)) referencedPaths(operand, paths)
    if (typeof operand !== 'string') continue
    if (name === 'field') paths.push(operand)
    if (name === 'source') paths.push('$source.' + operand)
    if (name === 'expr') paths.push(...operand.match(/(?:\$source\.)?[a-z][\w:]*(?:\.[\w:]+)+/g) ?? [])
  }
}

// Load only paths chosen by the user or already present in the saved filter.
// Query keys are shared across repeated links and the open object editor.
function usePaths(catalog: Catalog, paths: string[], locale: string, deterministic: boolean) {
  const subject = useSubject()
  const client = useQueryClient()
  const queries = new Map<string, ReturnType<typeof schemaQuery>>()
  // Map iteration includes the next links appended from cached schemas. Each
  // query completion reveals another level without changing the hook count.
  for (const link of catalog.links.values()) {
    if (!paths.some(path => path.startsWith(link.key + '.'))) continue
    catalog.links.delete(link.key)
    catalog.expanded.set(link.key, link)
    const query = queries.get(link.target) ?? schemaQuery(subject, link.target, locale)
    queries.set(link.target, query)
    const data = client.getQueryData<Schema>(query.queryKey)
    if (data) append(catalog, taskFieldSchema(query.select(data), {}), link.remaining, deterministic, link)
  }
  return useQueries({ queries: [...queries.values()].map(query => ({ ...query, refetchOnMount: false })) })
}

export function useFilterFields(schema: Schema, source: Schema | undefined, sourceTitle: string, locale: string,
  deterministic: boolean, value?: object) {
  const [picked, pick] = useState<string[]>([])
  const paths = picked.slice()
  referencedPaths(value, paths)
  const catalog = rootFields(schema, source, sourceTitle, deterministic)
  const queries = usePaths(catalog, paths, locale, deterministic)
  const pending = queries.some(query => query.isPending)
  const failure = queries.find(query => query.isError)
  function follow(key: string) {
    const prefix = key + '.'
    pick(previous => previous.includes(prefix) ? previous : [...previous, prefix])
  }
  return { ...catalog, loadingSaved: pending && !picked.length, pending, failure, follow }
}

// Build the menu from the same authorized attributes used for decoding.
// Branches appear next to local substitutions and load independently.
export function fieldMenu(catalog: ReturnType<typeof useFilterFields>, include: (field: Attribute) => boolean, options: {
  left?: boolean; lists?: boolean; loading: string; empty: string; related: string
}): ExpressionItem[] {
  const menu: ExpressionItem[] = []
  const groups = new Map<string, ExpressionItem[]>()
  function parent(key: string) {
    return key.includes('.') ? groups.get(key.slice(0, key.lastIndexOf('.'))) : undefined
  }
  function memberLabel(key: string, title: string) {
    const prefix = key.slice(0, key.lastIndexOf('.'))
    const path = catalog.expanded.get(prefix)
    return path ? title.slice(path.title.length + 1) : title
  }
  const links = [...catalog.expanded.values(), ...catalog.links.values()]
  const branches: ExpressionItem[] = []
  for (const link of links) {
    if (options.left && link.source || !options.lists && link.multiple) continue
    const parentItems = parent(link.key)
    const items: ExpressionItem[] = []
    groups.set(link.key, items)
    const open = catalog.links.has(link.key)
    const label = memberLabel(link.key, link.title)
    const group: ExpressionItem = {
      kind: 'group', key: '$link.' + link.key, label, items,
      onOpen: open ? () => catalog.follow(link.key) : undefined,
      emptyLabel: open || catalog.pending ? options.loading : options.empty,
    }
    if (parentItems) parentItems.push(group)
    else branches.push(group)
  }
  for (const attr of catalog.fields.values()) {
    if (!include(attr)) continue
    const nested = attr.linked ? parent(attr.key) : undefined
    const label = memberLabel(attr.key, attr.title)
    const item: ExpressionItem = { kind: 'field', key: attr.key, label, palette: 'sky',
      qualifiedLabel: nested ? attr.title : undefined }
    if (nested) nested.push(item)
    else menu.push(item)
  }
  if (options.left && branches.length) menu.push({ kind: 'group', key: '$related', label: options.related, items: branches })
  else menu.push(...branches)
  return menu
}
