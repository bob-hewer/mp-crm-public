import { Graph as LayoutGraph, layout } from '@dagrejs/dagre'
import { IconPlayerPlay, IconRoute } from '@tabler/icons-react'
import { Background, Handle, MarkerType, Position, ReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { createContext, useContext, useId, useState } from 'react'
import { GraphControls } from './GraphControls'
import { useWorkflowLabels } from './WorkflowFields'
import { branching, targets, type Definition, type Target } from './workflow-model'

type Props = {
  dark: boolean; graph: Definition; selected: string; select: (key: string) => void
  connect: (source: string, branch: Target, target: string) => void
}
type StepNode = Node<{ label: string; start: boolean; end: boolean; split: boolean }, 'step'>
const Selected = createContext('')
const width = 186
const height = 64

function Step({ data, id }: NodeProps<StepNode>) {
  const Icon = data.start ? IconPlayerPlay : IconRoute
  const active = useContext(Selected) === id
  return <div style={{ width, height }} className={'flex items-center gap-2 rounded-xl border border-divider bg-surface px-3 text-content shadow-sm' +
    (active ? ' ring-2 ring-record-selection' : '')}>
    <Handle type="target" position={Position.Top} className="size-3!" />
    <Icon aria-hidden className="size-5 shrink-0 text-accent" />
    <div className="min-w-0">
      <p className="truncate text-sm font-semibold">{data.label}</p>
      <p className="truncate text-xs text-muted">{id}</p>
    </div>
    {!data.end && <Handle id="next" type="source" position={Position.Bottom}
      className="size-3! bg-record-selection!" style={{ left: data.split ? '25%' : '50%' }} />}
    {data.split && <Handle id="else" type="source" position={Position.Bottom} className="size-3!" style={{ left: '75%' }} />}
  </div>
}
const nodeTypes = { step: Step }

function diagram(graph: Definition, w: (key: string) => string) {
  const shape = new LayoutGraph().setGraph({ rankdir: 'TB', ranksep: 76, nodesep: 42 })
  const steps = Object.entries(graph.nodes)
  for (const [id] of steps) shape.setNode(id, { width, height })
  const edges: Edge[] = []
  for (const [source, node] of steps) {
    for (const branch of targets) {
      const target = node[branch]
      if (!target || !Object.hasOwn(graph.nodes, target)) continue
      shape.setEdge(source, target, {})
      const ink = branch === 'else' ? 'var(--color-muted)' : 'var(--color-record-selection)'
      const label = branching(node.kind) ? w(branch === 'next' ? 'yes' : 'no') : undefined
      edges.push({
        id: source + ':' + branch, source, target, sourceHandle: branch, label,
        ariaLabel: [source, label, target].filter(Boolean).join(' → '),
        style: { stroke: ink, strokeWidth: 2, strokeDasharray: branch === 'else' ? '5 4' : undefined },
        labelBgStyle: { fill: 'var(--color-surface)' }, labelStyle: { fill: 'var(--color-content)' },
        markerEnd: { type: MarkerType.ArrowClosed, color: ink },
      })
    }
  }
  layout(shape)
  const nodes: StepNode[] = steps.map(([id, step]) => {
    const { x, y } = shape.node(id)
    const label = w(step.kind)
    return { id, type: 'step', ariaLabel: label + ' · ' + id, position: { x: x - width / 2, y: y - height / 2 },
      data: { label, start: graph.start === id, end: step.kind === 'end', split: branching(step.kind) } }
  })
  return { nodes, edges }
}

function Diagram({ dark, graph, select, connect, reset }: Props & { reset: () => void }) {
  const id = useId()
  const { w } = useWorkflowLabels(dark)
  const [{ nodes, edges }] = useState(() => diagram(graph, w))
  return <ReactFlow id={id} defaultNodes={nodes} defaultEdges={edges} fitView minZoom={0.1} maxZoom={2}
    nodeTypes={nodeTypes} deleteKeyCode={null} onNodeClick={(_, node) => select(node.id)}
    onEdgeClick={(_, edge) => select(edge.source)}
    isValidConnection={({ source, target }) => source !== target}
    onConnect={({ source, target, sourceHandle }) => connect(source, sourceHandle === 'else' ? 'else' : 'next', target)}>
    <Background gap={22} size={1} />
    <GraphControls dark={dark} reset={reset} />
  </ReactFlow>
}

export function WorkflowCanvas(props: Props) {
  const { i18n } = useWorkflowLabels(props.dark)
  const [reset, arrange] = useState(0)
  // Only process topology is persisted. Keep the viewport and local drag
  // positions stable while configuring the selected step.
  const topology = Object.entries(props.graph.nodes).map(([id, node]) => [id, node.kind, node.next, node.else])
  const key = JSON.stringify([i18n.locale, reset, props.graph.start, topology])
  return <Selected.Provider value={props.selected}>
    <Diagram key={key} {...props} reset={() => arrange(value => value + 1)} />
  </Selected.Provider>
}
