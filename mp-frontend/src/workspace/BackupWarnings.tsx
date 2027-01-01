import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'
import { useLingui } from '@lingui/react'
import { IconChevronRight } from '@tabler/icons-react'
import { useMemo, useState } from 'react'
import { z } from 'zod'
import { recordRow } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { objectKey } from './schema'

// Removed fields may not exist in the current schema. Only display technical
// identifiers, never an arbitrary message, expression or value from the ZIP.
const path = z.string().max(160).regex(/^(?:\$?[a-zA-Z_][a-zA-Z_0-9]*\.)*(?:\$?[a-zA-Z_][a-zA-Z_0-9]*|\*)$/)
// Only older servers reported inactive positions. Those reports used
// lowercase enum keys, before catalogs admitted uppercase letters and hyphens.
const legacyColumnKey = /^[a-z][a-z0-9_]{0,62}$/
const column = z.string().max(65).refine(key => key === 'u' || key.startsWith('v:') &&
  (legacyColumnKey.test(key.slice(2)) || recordRow.shape.id.safeParse(key.slice(2)).success))
const location = z.object({
  tab: z.int().positive().max(50).optional().catch(undefined),
  widget: z.int().positive().max(100).optional().catch(undefined),
  object: objectKey.optional().catch(undefined),
  field: path.optional().catch(undefined),
  setting: path.optional().catch(undefined),
  section: path.optional().catch(undefined),
  role: z.string().max(128).regex(/^[a-z][A-Za-z0-9]*(_[a-z][A-Za-z0-9]*)*$/).optional().catch(undefined),
  recordId: recordRow.shape.id.optional().catch(undefined),
  savedColumn: column.optional().catch(undefined),
  currentColumn: column.optional().catch(undefined),
})
export const warningReport = z.object({
  warnings: z.string().array().optional(),
  warningDetails: z.object({
    code: z.string(), count: z.int().positive(), examples: location.array().optional(),
  }).array().optional(),
})
type Warning = { code: string; count?: number; examples: z.infer<typeof location>[] }

// Preview and apply describe the same conversion. The receipt may omit a
// warning, add a new one, or repeat it with a different set of locations.
export function mergeWarnings(...reports: (z.infer<typeof warningReport> | undefined)[]) {
  const merged = new Map<string, Warning>()
  for (const report of reports) {
    for (const code of report?.warnings ?? []) {
      if (!merged.has(code)) merged.set(code, { code, examples: [] })
    }
    for (const { code, count, examples } of report?.warningDetails ?? []) {
      const current = merged.get(code)
      merged.set(code, {
        code, count: Math.max(current?.count ?? 0, count),
        examples: [...current?.examples ?? [], ...examples ?? []],
      })
    }
  }
  // The current server omits inactive ranks. Keep earlier reports readable
  // without asking for confirmation of an ordering loss.
  const automatic: Warning[] = []
  const warnings: Warning[] = []
  for (const item of merged.values()) {
    if (item.code === 'legacy_board_inactive') automatic.push(item)
    else warnings.push(item)
  }
  return { warnings, automatic }
}

const appearance = new Set([
  'legacy_placement_duplicate', 'legacy_placement_size', 'legacy_layout_title', 'legacy_layout_mobile',
  'legacy_ui_accent', 'legacy_ui_palette', 'legacy_ui_density', 'legacy_ui_language', 'legacy_ui_language_conflict',
  'legacy_ui_messages', 'legacy_ui_translation', 'legacy_ui_caption_kept', 'legacy_ui_caption_length',
  'legacy_ui_card_width', 'legacy_ui_calendar_height', 'legacy_ui_appearance', 'legacy_ui_column_width',
  'legacy_view_color', 'legacy_dashboard_style', 'legacy_comment_format',
])

function warningGroup(code: string, known: boolean) {
  if (!known || /^legacy_(permission|history|attachment|notification|collaboration|planning|task_|relation_filter|expression_cache)/.test(code)) {
    return 'access'
  }
  return appearance.has(code) ? 'appearance' : 'settings'
}

const batchSize = 50

function WarningDetails({ dark, examples, describe }: {
  dark: boolean
  examples: Warning['examples']
  describe: (item: z.infer<typeof location>) => string
}) {
  const { i18n } = useLingui()
  const [limit, setLimit] = useState(batchSize)
  // Preview and receipt often overlap. Format the full list only when
  // expanded, and count distinct visible locations after redaction.
  const rows = useMemo(() => [...new Set(examples.map(describe).filter(Boolean))], [examples, describe])
  return <>
    <ul aria-label={i18n._('backup.examples')} className="mt-2 grid gap-1 border-s-2 border-divider ps-3 wrap-anywhere">
      {rows.slice(0, limit).map(text => <li key={text}>{text}</li>)}
    </ul>
    {rows.length > limit && <ButtonControl label={i18n._('backup.showMore') + ' · ' + limit + ' / ' + rows.length}
      appearance={dialogSecondary(dark, 'sm')} className="mt-2" onClick={() => setLimit(limit + batchSize)} />}
  </>
}

export function BackupWarnings({ warnings, dark, automatic = false }: { warnings: Warning[]; dark: boolean; automatic?: boolean }) {
  const { i18n } = useLingui()
  const b = (key: string) => i18n._('backup.' + key)
  const known = (key: string) => Object.hasOwn(i18n.messages, 'backup.' + key)
  const columnName = (key: string) => key === 'u' ? b('emptyColumn') : key.slice(2)
  const details = (code: string) => (item: z.infer<typeof location>) => {
    const { section, object, field, role, setting, tab, widget, recordId, savedColumn, currentColumn } = item
    const position = code === 'legacy_board_inactive' && section === 'kanban' && setting === 'columnMismatch' && recordId
    return [
      section && (known('layout.' + section) ? b('layout.' + section) :
        known('section.' + section) && b('section.' + section)),
      tab && b('sourceTab') + ' ' + tab,
      widget && b('sourceWidget') + ' ' + widget,
      object && b('object') + ' ' + object,
      field && b('field') + ' ' + field,
      role && b('role') + ' ' + role,
      !position && setting && b('setting') + ' ' + setting + (known('warningSetting.' + setting) ? ' (' + b('warningSetting.' + setting) + ')' : ''),
      position && b('record') + ' ' + recordId,
      position && savedColumn && b('savedColumn') + ' ' + columnName(savedColumn),
      position && currentColumn && b('currentColumn') + ' ' + columnName(currentColumn),
    ].filter(Boolean).join(' · ')
  }

  const groups: Record<ReturnType<typeof warningGroup>, Warning[]> = { access: [], settings: [], appearance: [] }
  for (const warning of warnings) groups[warningGroup(warning.code, known('warning.' + warning.code))].push(warning)
  return <section className="grid min-w-0 gap-3">
    <header>
      <h2 className="font-semibold">{automatic ? b('previousColumns') : b('warnings') + ' · ' + warnings.length}</h2>
      {!automatic && warnings.some(item => item.count) && <p className="text-sm text-muted">{b('warningHint')}</p>}
    </header>
    {Object.entries(groups).map(([group, items]) => {
      if (!items.length) return null
      const title = automatic ? b('previousColumns') : b('warningGroup.' + group)
      return <section key={group} aria-label={title} className="grid min-w-0 gap-1 text-sm">
        {!automatic && <h3 className="font-semibold">{title} · {items.length}</h3>}
        <ul className="divide-y divide-divider rounded-lg border border-divider bg-surface">
          {items.map(({ code, count, examples }) => {
            const supported = known('warning.' + code)
            const reason = supported ? b('warning.' + code) : b('unknownWarning')
            const occurrences = count && b('occurrences') + ' · ' + count
            const describe = details(code)
            const hasDetails = supported && examples.some(describe)
            return <Collapsible key={code} render={<li />} className="px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <p className="min-w-0 flex-[1_1_16rem]">{reason}</p>
                {occurrences && (hasDetails ? <CollapsibleTrigger render={
                  <ButtonControl label={occurrences} aria-label={occurrences + ' · ' + reason}
                    appearance={dialogSecondary(dark, 'sm')} className="group/warning"
                    leading={<IconChevronRight className="group-aria-expanded/warning:rotate-90" />} />
                } /> : <span className="text-muted">{occurrences}</span>)}
              </div>
              {hasDetails && <CollapsibleContent>
                <WarningDetails dark={dark} examples={examples} describe={describe} />
              </CollapsibleContent>}
            </Collapsible>
          })}
        </ul>
      </section>
    })}
  </section>
}
