import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../src/styles.css'
import '../src/ui/overlay-scroll'
import { initialThemes, themeVariables } from '../src/ui/order-theme'
import { RecordBoard } from '../src/ui/records/RecordBoard'
import { RecordCard } from '../src/ui/records/RecordCard'

function lane(label: string, count: number) {
  return {
    id: label, label, heading: label,
    quickEntry: <input aria-label="Add" placeholder="Add" className="mb-2 p-2" />,
    records: Array.from({ length: count }, (_, i) => ({
      title: label + ' ' + (i + 1), subtitle: 'New recording '.repeat(i % 6),
    })),
  }
}

function Board() {
  const [columns, setColumns] = useState(() => [lane('Open', 2000), lane('Review', 2000), lane('Ready', 0), lane('Done', 1)])
  const [expanded, expand] = useState(false)
  const [open, ...others] = columns
  const summary = <span className="inline-flex gap-2">
    <button onClick={() => expand(true)}>Resize</button>
    <button onClick={() => {
      const records = [...open.records]
      records.splice(-1, 0, ...records.splice(10, 24))
      setColumns([{ ...open, records }, ...others])
    }}>Refresh</button>
  </span>
  const [loaded, setLoaded] = useState<Record<string, number>>({})
  const lanes = [{ ...open, summary }, ...others]
  const paged = new URLSearchParams(location.search).has('pages')
  const visible = paged ? lanes.map(column => {
    const total = column.records.length
    const size = loaded[column.id] ?? 30
    return {
      ...column, records: column.records.slice(0, size), total,
      onEndReached: size < total ? () => setLoaded(current => ({
        ...current, [column.id]: (current[column.id] ?? 30) + 30,
      })) : undefined,
      footer: <output>{Math.min(total, size)} loaded</output>,
    }
  }) : lanes
  return <div style={themeVariables(initialThemes.light, false)} className="h-dvh bg-page p-3">
    <RecordBoard columns={visible} label="Kanban" emptyLabel="Empty" columnWidth={300}
      rowId={row => row.title} moveLabel={row => 'Move ' + row.title} onMove={(row, destination, index) => {
        setColumns(columns.map(column => {
          const records = column.records.filter(item => item !== row)
          if (column.id === destination.id) records.splice(index, 0, row)
          return { ...column, records }
        }))
      }}>
      {row => <RecordCard {...row} footer={expanded && 'Additional details'} onOpen={() => {}} />}
    </RecordBoard>
  </div>
}

createRoot(document.querySelector('main')!).render(<StrictMode><Board /></StrictMode>)
