import { IconArrowLeft, IconEdit, IconPlus } from '@tabler/icons-react'
import { ButtonControl } from '../ui/ActionControls'
import { Hint } from '../ui/Hint'
import { RecordTable } from '../ui/records/RecordTable'
import { useBuilderLabels } from './BuilderFields'
import type { PipelineRow } from './pipeline-editor'
import { usePipelineLabels } from './pipeline-labels'

export function PipelineDirectory({ dark, rows, open, add, rename }: {
  dark: boolean
  rows: PipelineRow[]
  open: (key: string) => void
  add?: () => void
  rename?: (row: PipelineRow) => void
}) {
  const { b, action, primary } = useBuilderLabels(dark)
  const { t } = usePipelineLabels(dark)
  return <section className="grid min-w-0 gap-3">
    {add && <div className="flex justify-end">
      <ButtonControl label={t('addPipeline')} leading={<IconPlus />} appearance={primary} onClick={add} />
    </div>}
    <RecordTable data={rows} rowId={row => row.key} label={b('pipelineTab')} emptyLabel={t('emptyPipelines')}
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
