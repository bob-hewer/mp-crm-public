import { Tabs } from '@base-ui/react/tabs'
import { IconTable } from '@tabler/icons-react'
import { createContext, useCallback, useContext, useRef, type ReactNode, type RefObject } from 'react'
import { z } from 'zod'
import { ViewQueryToolbar } from './ViewQueryToolbar'
import { ExchangeActions } from '../ui/shell/ShellActions'
import { useShellLabels } from '../ui/shell/shell-labels'
import { DirectoryToolbar } from './SettingsTabs'
import { useWorkspaceStorage } from './workspace-state'
import type { CatalogItem, Schema } from './schema'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useLabels } from './runtime'

const ListDimensions = createContext<RefObject<{ bar: number; table: number }> | null>(null)

export function ListDimensionsProvider({ children }: { children: ReactNode }) {
  const dimensions = useRef({ bar: 0, table: 0 })
  return <ListDimensions value={dimensions}>{children}</ListDimensions>
}

// Reserve the previous bar height until the next object supplies its actions.
export function useViewBarHeight(pending = false) {
  const dimensions = useContext(ListDimensions)
  return useCallback((bar: HTMLDivElement | null) => {
    if (!bar || !dimensions) return
    if (pending) {
      bar.style.minHeight = dimensions.current.bar + 'px'
      return
    }
    return () => { dimensions.current.bar = bar.getBoundingClientRect().height }
  }, [dimensions, pending])
}

// Only carry the painted height across a switch. A full table keeps its
// background, while a short table leaves the unused area in the shell color.
export function TableSurface({ children }: { children: ReactNode }) {
  const dimensions = useContext(ListDimensions)
  const mount = useCallback((pane: HTMLDivElement | null) => {
    if (!pane || !dimensions) return
    pane.style.setProperty('--previous-table-height', dimensions.current.table + 'px')
    return () => {
      const footer = pane.querySelector('[data-record-pages]')
      if (!footer) return
      const { top, bottom } = pane.getBoundingClientRect()
      dimensions.current.table = Math.max(0, Math.min(bottom, footer.getBoundingClientRect().bottom) - top)
    }
  }, [dimensions])
  return <div ref={mount} className="group/surface relative isolate flex min-h-0 flex-1 flex-col">
    <div aria-hidden data-table-backdrop="" className="pointer-events-none absolute inset-x-0 top-0 -z-1 h-(--previous-table-height) max-h-full rounded-lg border border-record-divider bg-record-row
      group-has-[[data-record-pages]]/surface:hidden group-has-[[data-view-error]]/surface:hidden" />
    {children}
  </div>
}

// Every record list offers Table. Keep the toolbar inert until this object's
// schema and saved views determine the selection, columns and available commands.
export function PendingRecordList({ createAction, item, schema, admin, dark }: {
  createAction?: ReactNode; item: CatalogItem; schema?: Schema; admin?: boolean; dark: boolean
}) {
  const { t, i18n } = useLabels(dark)
  const labels = useShellLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const view = useWorkspaceStorage().read('records.' + item.object + '.view', z.string()) ?? 'table'
  const exchange = item.object !== 'User' && !view.startsWith('pipeline:') && !['calendar', 'board', 'analytics'].includes(view)
  const canImport = item.actions.includes('create') && (!schema || admin || Object.values(schema.fields).some(field => field.create))

  const barRef = useViewBarHeight(true)
  const directory = useContext(DirectoryToolbar)
  return <>
    {!directory && <Tabs.Root value="table" inert aria-hidden className="@container shrink-0">
      <ViewTabList barRef={barRef} data-shell="views" variant="subtle-pill" dark={dark} label={t('views')} endActions={createAction}
        adaptive={{ label: i18n._('workflows.actions'), actions: [], exchange: exchange ? {
          commands: [], control: <ExchangeActions t={labels} dark={dark} pending canImport={canImport} />,
        } : undefined }}>
        <ViewTab value="table" name={t('table')} icon={IconTable} active />
      </ViewTabList>
      <ViewQueryToolbar dark={dark} />
    </Tabs.Root>}
    <div className="shell-inset shell-inset-top flex min-h-0 flex-1 flex-col">
      <TableSurface>
        <div aria-hidden className="h-10 rounded-t-lg border border-record-divider bg-[var(--table-header,var(--color-record-row))]" />
        <ShellLoading foreground>{t('loading')}</ShellLoading>
      </TableSurface>
    </div>
  </>
}
