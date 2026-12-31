import { Graph as LayoutGraph, layout } from '@dagrejs/dagre'
import {
  Background, BaseEdge, Handle, MarkerType, Position, ReactFlow, type EdgeProps, type Node, type NodeProps,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useId, useState } from 'react'
import { useDiagramEdge } from './diagram-edge'
import { graphAccessibility, GraphControls } from './GraphControls'
import { stageIcons } from './PipelineSettings'
import { canLink, terminal, type Graph, type Stage } from './pipeline-editor'
import { usePipelineLabels } from './pipeline-labels'

type Props = {
  dark: boolean
  graph: Graph
  name: (key: string) => string
  color: (key: string) => string | undefined
  stage: (key: string) => void
  edge: (index?: number, from?: string, to?: string) => void
}
type StageNode = Node<{ kind: Stage['kind']; name: string; color?: string }, 'stage'>

const width = 186
const height = 56
function Transition(props: EdgeProps) {
  const [path] = useDiagramEdge(props, width, height)
  return <BaseEdge id={props.id} path={path} markerEnd={props.markerEnd} style={props.style} />
}
const edgeTypes = { transition: Transition }
const nodeTypes = {
  stage: ({ data, selected }: NodeProps<StageNode>) => {
    const Icon = stageIcons[data.kind]
    return <div className={'flex items-center gap-2 rounded-xl border border-divider border-s-4 bg-surface px-4 font-medium text-content shadow-sm' +
      (selected ? ' ring-2 ring-record-selection' : '')} style={{ width, height, borderInlineStartColor: data.color ?? 'var(--color-muted)' }}>
      <Handle type="target" position={Position.Left} className="size-3!" />
      <Icon aria-hidden className="size-5 shrink-0" style={{ color: data.color }} />
      <span className="truncate">{data.name}</span>
      <Handle type="source" position={Position.Right} className="size-3!" />
    </div>
  },
}

function diagram({ graph, name, color }: Props) {
  const shape = new LayoutGraph().setGraph({ rankdir: 'LR', ranksep: 90, nodesep: 50 })
  const stages = new Map(graph.stages.map(stage => [stage.key, stage]))
  for (const { key } of graph.stages) shape.setNode(key, { width, height })
  const edges = graph.transitions.flatMap(({ from, to, disabled }, index) => {
    const origin = stages.get(from)
    if (disabled || !origin || !stages.has(to)) return []
    const reopen = terminal(origin)
    if (!reopen) shape.setEdge(from, to, {})
    const ink = reopen ? 'var(--color-muted)' : 'var(--color-record-selection)'
    return [{ id: String(index), type: 'transition', source: from, target: to, ariaLabel: name(from) + ' → ' + name(to),
      markerEnd: { type: MarkerType.ArrowClosed, color: ink }, style: { stroke: ink, strokeWidth: 2, strokeDasharray: reopen ? '5 4' : undefined } }]
  })
  layout(shape)
  const nodes: StageNode[] = graph.stages.map(({ key, kind }) => {
    const { x, y } = shape.node(key)
    return { id: key, type: 'stage', ariaLabel: name(key), position: { x: x - width / 2, y: y - height / 2 },
      data: { kind, name: name(key), color: color(key) } }
  })
  return { nodes, edges }
}

function Diagram(props: Props & { reset: () => void }) {
  const { dark, graph, stage, edge, reset } = props
  const id = useId()
  const { t, locale } = usePipelineLabels(dark)
  const [{ nodes, edges }] = useState(() => diagram(props))
  return <ReactFlow id={id} defaultNodes={nodes} defaultEdges={edges} fitView minZoom={0.25} maxZoom={2}
    aria-label={t('canvasLabel')} ariaLabelConfig={graphAccessibility(locale, t('nodeHelp'), t('moved'))}
    nodeTypes={nodeTypes} edgeTypes={edgeTypes} className={dark ? 'dark' : 'light'} deleteKeyCode={null}
    onNodeClick={(_, node) => stage(node.id)} onEdgeClick={(_, item) => edge(Number(item.id))}
    isValidConnection={({ source, target }) => graph.transitions.length < 2000 && canLink(graph, source, target)}
    onConnect={({ source, target }) => edge(undefined, source, target)}>
    <Background gap={22} size={1} />
    <GraphControls dark={dark} reset={reset} />
  </ReactFlow>
}

export function PipelineCanvas(props: Props) {
  const { t } = usePipelineLabels(props.dark)
  const [reset, arrange] = useState(0)
  // Node positions are deliberately local. The publication schema stores only
  // the graph, never coordinates or viewport state.
  const key = JSON.stringify([reset, props.graph.stages.map(item => [item.key, item.kind, props.name(item.key), props.color(item.key)]),
    props.graph.transitions.map(item => [item.from, item.to, item.disabled])])
  return <>
    <p className="mb-2 text-sm text-muted">{t('canvasHint')}</p>
    <div className="h-[clamp(20rem,51dvh,44rem)] overflow-hidden rounded-xl border border-divider">
      <Diagram {...props} key={key} reset={() => arrange(value => value + 1)} />
    </div>
  </>
}
