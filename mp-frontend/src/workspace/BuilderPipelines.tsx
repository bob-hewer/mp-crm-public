import { IconArrowLeft, IconEdit, IconPlus } from '@tabler/icons-react'
import { createContext, useContext } from 'react'
import { createPortal } from 'react-dom'
import { ButtonControl } from '../ui/ActionControls'
import { Hint } from '../ui/Hint'
import { RecordTable } from '../ui/records/RecordTable'
import { useBuilderSearch } from './BuilderCatalog'
import { useBuilderLabels } from './BuilderFields'
import type { PipelineRow } from './pipeline-editor'
import { usePipelineLabels } from './pipeline-labels'

// Mount the directory search in the object tab bar only while browsing pipelines.
export const PipelineToolbar = createContext<HTMLDivElement | null>(null)

export function PipelineDirectory({ dark, object, rows, open, add, rename }: {
  object: string
  dark: boolean
  rows: PipelineRow[]
  open: (key: string) => void
  add?: () => void
  rename?: (row: PipelineRow) => void
}) {
  const { b, action, primary } = useBuilderLabels(dark)
  const { t, locale } = usePipelineLabels(dark)
  const toolbar = useContext(PipelineToolbar)
  const { query, control } = useBuilderSearch(dark, 'object.' + object + '.pipelines')
  const pattern = query.trim().toLocaleLowerCase(locale)
  const matching = rows.filter(row => [row.label, row.key].some(text => text.toLocaleLowerCase(locale).includes(pattern)))
  return <section className="grid min-w-0 gap-3">
    <div className="flex flex-wrap items-center justify-end gap-2 empty:hidden">
      {toolbar ? createPortal(control, toolbar) : control}
      {add && <ButtonControl label={t('addPipeline')} leading={<IconPlus />} appearance={primary} onClick={add} />}
    </div>
    <RecordTable data={matching} rowId={row => row.key} label={b('pipelineTab')} emptyLabel={t('emptyPipelines')}
      onRowOpen={row => open(row.key)} columns={[
        { id: 'name', header: t('pipelineName'), accessorFn: row => row.label },
        { id: 'key', header: t('pipelineKey'), accessorFn: row => row.key },
        { id: 'stages', header: t('stages'), accessorFn: row => row.stages },
        { id: 'transitions', header: t('transitions'), accessorFn: row => row.transitions },
        ...rename ? [{ id: 'actions', header: t('pipelineActions'), cell: ({ row }: { row: { original: PipelineRow } }) =>
          <div className="flex justify-end">
            <Hint content={t('renamePipeline')} trigger={
              <ButtonControl label={t('renamePipeline') + ' · ' + row.original.label} leading={<IconEdit />} iconOnly
                appearance={{ ...action, size: 'sm' }} onClick={() => rename(row.original)} />} />
          </div> }] : [],
      ]} />
  </section>
}

export function PipelineHeading({ dark, row, back }: { dark: boolean; row: PipelineRow; back: () => void }) {
  const { b, action } = useBuilderLabels(dark)
  return <header className="flex flex-wrap items-center gap-2">
    <ButtonControl label={b('pipelineTab')} leading={<IconArrowLeft />} appearance={action} onClick={back} />
    <h3 className="wrap-anywhere font-semibold">{row.label}</h3>
    <span className="wrap-anywhere text-sm text-muted">{row.key}</span>
  </header>
}
