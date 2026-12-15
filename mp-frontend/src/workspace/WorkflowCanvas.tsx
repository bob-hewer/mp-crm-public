import { Graph as LayoutGraph, layout } from '@dagrejs/dagre'
import { useDragDropMonitor } from '@dnd-kit/react'
import { IconPlayerPlay, IconRoute } from '@tabler/icons-react'
import {
  Background, Handle, MarkerType, Position, ReactFlow, type Edge, type Node,
  type NodeProps, type OnSelectionChangeFunc, type ReactFlowInstance, type XYPosition,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useState } from 'react'
import { GraphControls } from './GraphControls'
import { useWorkflowLabels } from './WorkflowFields'
import { branching, kinds, targets, triggerId, type Definition, type Kind, type Target } from './workflow-model'

type Props = {
  dark: boolean; graph: Definition; triggerType: string; selected: string; select: (key: string, branch?: Target) => void
  insert?: (kind: Kind) => string | undefined
  connect?: (source: string, branch: Target, target: string) => void
}
type StepNode = Node<{ label: string; caption: string; start: boolean; end: boolean; split: boolean }, 'step'>
const Selected = createContext('')
const width = 186
const height = 64

function Step({ data, id }: NodeProps<StepNode>) {
  const Icon = data.start ? IconPlayerPlay : IconRoute
  const active = useContext(Selected) === id
  return <div style={{ width, height }} className={'flex items-center gap-2 rounded-xl border border-divider bg-surface px-3 text-content shadow-sm' +
    (active ? ' ring-2 ring-record-selection' : '')}>
    {!data.start && <Handle type="target" position={Position.Top} className="size-3!" />}
    <Icon aria-hidden className="size-5 shrink-0 text-accent" />
    <div className="min-w-0">
      <p className="truncate text-sm font-semibold">{data.label}</p>
      <p className="truncate text-xs text-muted">{data.caption}</p>
    </div>
    {!data.end && <Handle id="next" type="source" position={Position.Bottom}
      className="size-3! bg-record-selection!" style={{ left: data.split ? '25%' : '50%' }} />}
    {data.split && <Handle id="else" type="source" position={Position.Bottom} className="size-3!" style={{ left: '75%' }} />}
  </div>
}
const nodeTypes = { step: Step }

function diagram(graph: Definition, triggerType: string, w: (key: string) => string, positions?: Map<string, XYPosition>) {
  const shape = new LayoutGraph().setGraph({ rankdir: 'TB', ranksep: 76, nodesep: 42 })
  const steps: [string, { kind: Kind | 'trigger'; next?: string; else?: string }][] = [
    [triggerId, { kind: 'trigger', next: graph.start }], ...Object.entries(graph.nodes),
  ]
  for (const [id] of steps) shape.setNode(id, { width, height })
  const edges: Edge[] = []
  for (const [source, node] of steps) {
    for (const branch of targets) {
      const target = node[branch]
      if (!target || !Object.hasOwn(graph.nodes, target)) continue
      shape.setEdge(source, target, {})
      const ink = branch === 'else' ? 'var(--color-muted)' : 'var(--color-record-selection)'
      const label = node.kind !== 'trigger' && branching(node.kind) ? w(branch === 'next' ? 'yes' : 'no') : undefined
      edges.push({
        id: source + ':' + branch, source, target, sourceHandle: branch, label,
        ariaLabel: [source, label, target].filter(Boolean).join(' → '),
        style: { stroke: ink, strokeWidth: 2, strokeDasharray: branch === 'else' ? '5 4' : undefined },
        labelBgStyle: { fill: 'var(--color-surface)' }, labelStyle: { fill: 'var(--color-content)' },
        markerEnd: { type: MarkerType.ArrowClosed, color: ink },
      })
    }
  }
  if (!positions) layout(shape)
  const nodes: StepNode[] = steps.map(([id, step]) => {
    const position = positions?.get(id) ?? { x: shape.node(id).x - width / 2, y: shape.node(id).y - height / 2 }
    const label = w(step.kind)
    const caption = step.kind === 'trigger' ? w(triggerType) : id
    return { id, type: 'step', ariaLabel: label + ' · ' + caption, position,
      data: { label, caption, start: step.kind === 'trigger', end: step.kind === 'end',
        split: step.kind !== 'trigger' && branching(step.kind) } }
  })
  return { nodes, edges }
}

// Click and keyboard insertion need a free slot without moving existing steps.
function nextPosition(positions: Map<string, XYPosition>, selected: string, before: boolean) {
  const anchor = positions.get(selected)
  if (!anchor) return { x: 0, y: 0 }
  const point = { x: anchor.x, y: anchor.y + (before ? -1 : 1) * (height + 76) }
  while (Array.from(positions.values()).some(p => Math.abs(p.x - point.x) < width + 20 && Math.abs(p.y - point.y) < height + 20)) {
    point.x += width + 42
  }
  return point
}

function Diagram({ dark, graph, triggerType, selected, select, connect, insert, reset }: Props & { reset: () => void }) {
  const id = useId()
  const { w, i18n } = useWorkflowLabels(dark)
  const [flow, ready] = useState<ReactFlowInstance<StepNode, Edge>>()
  const drop = useRef<{ id: string; position: XYPosition } | null>(null)
  const viewport = useRef<HTMLDivElement>(null)
  useDragDropMonitor({
    onDragEnd({ canceled, nativeEvent, operation: { source } }) {
      if (canceled || !insert || !flow || !viewport.current || source?.id !== 'workflow-step' || !(nativeEvent instanceof PointerEvent)) return
      const { clientX: x, clientY: y } = nativeEvent
      const bounds = viewport.current.getBoundingClientRect()
      if (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom) return
      const type = source.element?.getAttribute('data-workflow-kind')
      const kind = kinds.find(step => step === type)
      if (!kind) return
      const point = flow.screenToFlowPosition({ x, y })
      const key = insert(kind)
      if (key) drop.current = { id: key, position: { x: point.x - width / 2, y: point.y - height / 2 } }
    },
  })
  const [{ nodes, edges: initialEdges }] = useState(() => diagram(graph, triggerType, w))
  const [edges, setEdges] = useState(initialEdges)
  const topology = JSON.stringify([i18n.locale, graph.start, triggerType,
    Object.entries(graph.nodes).map(([id, step]) => [id, step.kind, step.next, step.else])])
  const previous = useRef({ topology, selected })
  // React Flow selects a focused node with Enter or Space without dispatching a click.
  const selection = useCallback<OnSelectionChangeFunc<StepNode>>(({ nodes }) => {
    if (nodes.length === 1) select(nodes[0].id)
  }, [select])

  // React Flow owns live positions and the viewport. Synchronize only the
  // semantic graph, keeping a dragged step under the cursor at any zoom.
  useLayoutEffect(() => {
    if (!flow) return
    const prior = previous.current
    previous.current = { topology, selected }
    if (topology === prior.topology) return
    const positions = new Map(flow.getNodes().map(node => [node.id, node.position]))
    let fit = false
    for (const key of Object.keys(graph.nodes)) {
      if (positions.has(key)) continue
      if (drop.current?.id === key) positions.set(key, drop.current.position)
      else {
        positions.set(key, nextPosition(positions, prior.selected, graph.nodes[prior.selected]?.kind === 'end'))
        fit = true
      }
    }
    drop.current = null
    const next = diagram(graph, triggerType, w, positions)
    flow.setNodes(next.nodes)
    setEdges(next.edges)
    if (fit) void flow.fitView()
  }, [flow, graph, selected, topology, w])

  return <ReactFlow<StepNode, Edge> ref={viewport} id={id} defaultNodes={nodes} edges={edges} fitView minZoom={0.1} maxZoom={2}
    onInit={ready} aria-label={w('canvasLabel')} forceColorMode={dark ? 'dark' : 'light'}
    style={{ backgroundColor: 'var(--color-page)' }}
    ariaLabelConfig={{
      'node.a11yDescription.default': w('nodeHelp'), 'edge.a11yDescription.default': w('edgeHelp'),
      'handle.ariaLabel': w('port'),
      'node.a11yDescription.ariaLiveMessage': ({ x, y }) => w('moved') + ' ' + x + ', ' + y,
    }}
    nodeTypes={nodeTypes} deleteKeyCode={null} onSelectionChange={selection} onNodeClick={(_, node) => select(node.id)}
    onEdgeClick={(_, edge) => select(edge.source, edge.sourceHandle === 'else' ? 'else' : 'next')}
    nodesConnectable={!!connect} isValidConnection={({ source, target }) => source !== target && target !== triggerId}
    onConnect={({ source, target, sourceHandle }) => connect?.(source, sourceHandle === 'else' ? 'else' : 'next', target)}>
    <Background gap={22} size={1} bgColor="var(--color-page)" color="var(--color-divider)" />
    <GraphControls dark={dark} reset={reset} />
  </ReactFlow>
}

export function WorkflowCanvas(props: Props) {
  const [reset, arrange] = useState(0)
  return <Selected.Provider value={props.selected}>
    <Diagram key={reset} {...props} reset={() => arrange(value => value + 1)} />
  </Selected.Provider>
}
