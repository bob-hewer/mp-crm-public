import { Graph as LayoutGraph, layout } from '@dagrejs/dagre'
import { useDragDropMonitor } from '@dnd-kit/react'
import { IconPlus, IconUnlink } from '@tabler/icons-react'
import {
  Background, BaseEdge, EdgeLabelRenderer, getSmoothStepPath, Handle, MarkerType, Position, ReactFlow,
  type Edge, type EdgeProps, type Node, type NodeProps, type OnSelectionChangeFunc, type ReactFlowInstance,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { ActionMenu } from '../ui/ActionMenu'
import { GraphControls } from './GraphControls'
import { WorkflowBlockIcon } from './WorkflowBlock'
import { useWorkflowLabels } from './WorkflowFields'
import {
  branching, canConnect, palette, stepBlock, stepTitle, triggerId, type Block, type Branch, type Definition,
  type Graph, type Location, type Point, type Step,
} from './workflow-model'

type Props = {
  dark: boolean; graph: Definition; triggerType: string; selected: string; locations: Map<string, Location>
  select: (key: string, branch?: Branch) => void
  insert?: (kind: Block, source?: string, branch?: Branch, positions?: Map<string, Point>, point?: Point) => string | undefined
  connect?: (source: string, branch: Branch, target?: string) => void
  move?: (positions: Map<string, Point | undefined>) => void
}
type StepNode = Node<{
  label: string; caption: string; block: Block | 'trigger'; split: boolean; loop: boolean; inside: boolean
}, 'step'>
type Path = Edge<{ branch: Branch; returning: boolean }, 'path'>
const DiagramContext = createContext<Pick<Props, 'dark' | 'selected' | 'connect' | 'insert'> | null>(null)
const width = 196
const height = 64
const gapX = 88
const gapY = 76

function StepBlock({ data, id }: NodeProps<StepNode>) {
  const { selected } = useContext(DiagramContext)!
  return <div style={{ width, height }} className={'flex items-center gap-2 rounded-xl border bg-surface px-3 text-content shadow-sm ' +
    (data.inside ? 'border-record-selection/50' : 'border-divider') + (selected === id ? ' ring-2 ring-record-selection' : '')}>
    {data.block !== 'trigger' && <Handle type="target" position={Position.Top} className="size-3!" />}
    <WorkflowBlockIcon block={data.block} />
    <div className="min-w-0">
      <p className="truncate text-sm font-semibold">{data.label}</p>
      <p className="truncate text-xs text-muted">{data.caption}</p>
    </div>
    {data.loop && <>
      <Handle id="body" type="source" position={Position.Right} style={{ top: '34%' }} className="size-3! bg-record-selection!" />
      <Handle id="return" type="target" isConnectable={false} position={Position.Right} style={{ top: '76%' }} />
    </>}
    {(data.block !== 'end' || data.inside) && <Handle id="next" type="source" position={Position.Bottom}
      isConnectable={data.block !== 'end'} className="size-3! bg-record-selection!" style={{ left: data.split ? '25%' : '50%' }} />}
    {data.split && <Handle id="else" type="source" position={Position.Bottom} className="size-3!" style={{ left: '75%' }} />}
  </div>
}

function Connection(props: EdgeProps<Path>) {
  const { source, target, sourceX, sourceY, targetX, targetY, markerEnd, data, label } = props
  const { dark, insert, connect } = useContext(DiagramContext)!
  const { w, action } = useWorkflowLabels(dark)
  const [path, x, y] = getSmoothStepPath(props)
  const loop = source === target
  const branch = data!.branch
  const showActions = !!connect && (!data!.returning || !!insert)
  const line = loop
    ? `M ${sourceX} ${sourceY} C ${sourceX + gapX} ${sourceY - 38} ${targetX + gapX} ${targetY + 38} ${targetX} ${targetY}`
    : path
  return <>
    <BaseEdge id={props.id} path={line} markerEnd={markerEnd} style={props.style} interactionWidth={24} />
    <EdgeLabelRenderer>
      <div style={{ transform: `translate(-50%, -50%) translate(${loop ? sourceX + gapX : x}px, ${loop ? sourceY - 20 : y}px)` }}
        className="nodrag nopan group pointer-events-auto absolute z-10 flex min-h-6 min-w-12 items-center justify-center text-xs text-content">
        {label && <span className="rounded bg-surface px-1 py-0.5">{label}</span>}
        {showActions && <div className="absolute flex items-center rounded-md border border-divider bg-surface opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          {insert && <ActionMenu label={w('insertOnEdge')} appearance={{ ...action, variant: 'ghost', size: 'xs' }}
            trigger={<ButtonControl label={w('insertOnEdge')} appearance={{ ...action, variant: 'ghost', size: 'xs' }}
              iconOnly leading={<IconPlus />} />}
            items={palette.filter(block => block !== 'end').map(block => ({
              id: block, label: w(block), icon: <WorkflowBlockIcon block={block} />, onClick: () => insert(block, source, branch),
            }))} />}
          {!data!.returning && <ButtonControl label={w('removeEdge')} appearance={{ ...action, variant: 'ghost', size: 'xs' }} iconOnly
            leading={<IconUnlink />} onClick={() => connect(source, branch)} />}
        </div>}
      </div>
    </EdgeLabelRenderer>
  </>
}

const nodeTypes = { step: StepBlock }
const edgeTypes = { path: Connection }

// Each loop reserves a rectangle to its right. Dagre sees only the acyclic
// graph of each scope, never the visual return edges or other scopes' nodes.
function arrange(graph: Graph, root: boolean): { positions: Map<string, Point>; width: number; height: number } {
  const shape = new LayoutGraph().setGraph({ rankdir: 'TB', ranksep: gapY, nodesep: gapX })
  const bodies = new Map<string, ReturnType<typeof arrange>>()
  const entries = Object.entries(graph.nodes)
  if (root) shape.setNode(triggerId, { width, height })
  for (const [id, step] of entries) {
    const body = step.body && arrange(step.body, false)
    if (body) bodies.set(id, body)
    shape.setNode(id, { width: width + (body ? gapX + body.width : 0), height: Math.max(height, body?.height ?? 0) })
  }
  if (root && Object.hasOwn(graph.nodes, graph.start)) shape.setEdge(triggerId, graph.start, {})
  for (const [id, step] of entries) {
    for (const target of [step.next, step.else]) if (target && Object.hasOwn(graph.nodes, target)) shape.setEdge(id, target, {})
  }
  const positions = new Map<string, Point>()
  if (!shape.nodeCount()) return { positions, width: 0, height: 0 }
  layout(shape)
  for (const id of shape.nodes()) {
    const box = shape.node(id)
    const x = box.x - box.width / 2
    const y = box.y - box.height / 2
    positions.set(id, { x, y })
    bodies.get(id)?.positions.forEach((point, key) =>
      positions.set(key, { x: x + width + gapX + point.x, y: y + point.y }))
  }
  return { positions, width: shape.graph().width!, height: shape.graph().height! }
}

function diagram({ graph, locations, triggerType }: Props, w: (key: string) => string) {
  const { positions } = arrange(graph, true)
  // A block inserted after a manual layout can inherit the same Dagre slot
  // as a pinned neighbour. Reserve all pinned positions before placing it.
  const occupied: Point[] = graph.triggerPosition ? [graph.triggerPosition] : []
  for (const { step } of locations.values()) if (step.position) occupied.push(step.position)
  function freePosition(id: string) {
    const point = { ...positions.get(id)! }
    while (occupied.some(other => Math.abs(other.x - point.x) < width + 16 && Math.abs(other.y - point.y) < height + 16)) {
      point.x += width + gapX
    }
    occupied.push(point)
    return point
  }
  const edges: Path[] = []
  const nodes: StepNode[] = []
  function add(id: string, step?: Step, owner?: string) {
    const block = step ? stepBlock(step) : 'trigger'
    const label = step ? stepTitle(step, w) : w('trigger')
    const parent = owner && locations.get(owner)?.step
    const caption = parent ? (parent.label || w('foreach')) + ' · ' + id : step ? id : w(triggerType === 'read' ? 'viewRecord' : triggerType)
    const split = !!step && branching(step.kind)
    const position = (step ? step.position : graph.triggerPosition) ?? freePosition(id)
    nodes.push({ id, type: 'step', ariaLabel: label + ' · ' + caption, position,
      data: { label, caption, block, split, loop: !!step?.body, inside: !!owner } })
    function link(branch: Branch, destination?: string, fallback?: string) {
      const target = destination || fallback
      if (!target || !locations.has(target)) return
      const returning = !destination
      const ink = returning || branch === 'else' ? 'var(--color-muted)' : 'var(--color-record-selection)'
      const label = branch === 'body' ? w('loopEnter') : split ? w(branch === 'next' ? 'yes' : 'no')
        : returning ? w('loopReturn') : step?.body ? w('loopExit') : undefined
      edges.push({
        id: id + ':' + branch, type: 'path', source: id, target, sourceHandle: branch, label,
        targetHandle: returning ? 'return' : undefined, data: { branch, returning },
        ariaLabel: [id, label, target].filter(Boolean).join(' → '),
        style: { stroke: ink, strokeWidth: 2, strokeDasharray: returning || branch === 'else' ? '5 4' : undefined },
        markerEnd: { type: MarkerType.ArrowClosed, color: ink },
      })
    }
    link('next', step ? step.next : graph.start, owner)
    if (split) link('else', step?.else, owner)
    if (step?.body) link('body', step.body.start, id)
  }
  add(triggerId)
  for (const [id, { step, owner }] of locations) add(id, step, owner)
  return { nodes, edges }
}

function sourceBranch(handle?: string | null): Branch {
  return handle === 'body' || handle === 'else' ? handle : 'next'
}

function Diagram(props: Props) {
  const { dark, graph, triggerType, locations, select, connect, insert, move } = props
  const id = useId()
  const { w, i18n } = useWorkflowLabels(dark)
  const [flow, ready] = useState<ReactFlowInstance<StepNode, Path>>()
  const viewport = useRef<HTMLDivElement>(null)
  useDragDropMonitor({
    onDragEnd({ canceled, nativeEvent, operation: { source } }) {
      if (canceled || !insert || !flow || !viewport.current || source?.id !== 'workflow-step' || !(nativeEvent instanceof PointerEvent)) return
      const { clientX: x, clientY: y } = nativeEvent
      const bounds = viewport.current.getBoundingClientRect()
      if (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom) return
      const type = source.element?.getAttribute('data-workflow-kind')
      const kind = palette.find(step => step === type)
      if (!kind) return
      const point = flow.screenToFlowPosition({ x, y })
      insert(kind, undefined, undefined, new Map(flow.getNodes().map(node => [node.id, node.position])),
        { x: point.x - width / 2, y: point.y - height / 2 })
    },
  })
  const [{ nodes, edges: initialEdges }] = useState(() => diagram(props, w))
  const [edges, setEdges] = useState(initialEdges)
  const topology = JSON.stringify([i18n.locale, graph.start, graph.triggerPosition, triggerType,
    [...locations].map(([id, { step }]) => [id, stepBlock(step), step.label, step.position, step.next, step.else, step.body?.start])])
  const previous = useRef(topology)
  const selection = useCallback<OnSelectionChangeFunc<StepNode>>(({ nodes }) => {
    if (nodes.length === 1) select(nodes[0].id)
  }, [select])

  useLayoutEffect(() => {
    if (!flow || topology === previous.current) return
    previous.current = topology
    const next = diagram(props, w)
    const fresh = next.nodes.some(node => !flow.getNode(node.id) && !locations.get(node.id)?.step.position)
    flow.setNodes(next.nodes)
    setEdges(next.edges)
    if (fresh) void flow.fitView()
  }, [flow, topology, props, w])

  function storePositions(moved?: StepNode) {
    if (!flow || !move) return
    const positions = new Map(flow.getNodes().map(item => [item.id, item.position]))
    if (moved) positions.set(moved.id, moved.position)
    move(positions)
  }

  function arrangeAll() {
    if (!flow) return
    const { positions } = arrange(graph, true)
    flow.setNodes(nodes => nodes.map(node => ({ ...node, position: positions.get(node.id)! })))
    if (graph.triggerPosition || [...locations.values()].some(entry => entry.step.position)) {
      move?.(new Map([...positions.keys()].map(id => [id, undefined])))
    }
    void flow.fitView()
  }
  return <ReactFlow<StepNode, Path> ref={viewport} id={id} defaultNodes={nodes} edges={edges} fitView minZoom={0.1} maxZoom={2}
    onInit={ready} aria-label={w('canvasLabel')} forceColorMode={dark ? 'dark' : 'light'}
    style={{ backgroundColor: 'var(--color-page)' }}
    ariaLabelConfig={{
      'node.a11yDescription.default': w('nodeHelp'), 'edge.a11yDescription.default': w('edgeHelp'),
      'handle.ariaLabel': w('port'),
      'node.a11yDescription.ariaLiveMessage': ({ x, y }) => w('moved') + ' ' + x + ', ' + y,
    }}
    elevateEdgesOnSelect={false} nodeTypes={nodeTypes} edgeTypes={edgeTypes} deleteKeyCode={null} onSelectionChange={selection} onNodeClick={(_, node) => select(node.id)}
    onEdgeClick={(event, edge) => {
      // The label menu is a React portal. Its click bubbles through the edge
      // after insertion and must not reselect the old source block.
      if (event.currentTarget.contains(event.target as Element)) select(edge.source, sourceBranch(edge.sourceHandle))
    }}
    onEdgeDoubleClick={(_, edge) => { if (!edge.data?.returning) connect?.(edge.source, sourceBranch(edge.sourceHandle)) }}
    onNodeDragStop={(_, node) => storePositions(node)}
    onKeyUp={event => {
      if (event.key.startsWith('Arrow') && event.target instanceof Element && event.target.closest('.react-flow__node')) storePositions()
    }}
    nodesConnectable={!!connect} isValidConnection={({ source, target, sourceHandle, targetHandle }) =>
      targetHandle !== 'return' && canConnect(graph, locations, source, sourceBranch(sourceHandle), target)}
    onConnect={({ source, target, sourceHandle }) => connect?.(source, sourceBranch(sourceHandle), target)}>
    <Background gap={22} size={1} bgColor="var(--color-page)" color="var(--color-divider)" />
    <GraphControls dark={dark} reset={arrangeAll} />
  </ReactFlow>
}

export function WorkflowCanvas(props: Props) {
  return <DiagramContext.Provider value={props}><Diagram {...props} /></DiagramContext.Provider>
}
