import { Graph as LayoutGraph, layout } from '@dagrejs/dagre'
import { useDragDropMonitor } from '@dnd-kit/react'
import { IconPlus, IconUnlink } from '@tabler/icons-react'
import {
  Background, BaseEdge, EdgeLabelRenderer, getNodesBounds, getSmoothStepPath, Handle, MarkerType, Position, ReactFlow, useUpdateNodeInternals,
  type Edge, type EdgeProps, type Node, type NodeProps, type OnSelectionChangeFunc, type ReactFlowInstance,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { ActionMenu } from '../ui/ActionMenu'
import { GraphControls } from './GraphControls'
import { WorkflowBlockIcon } from './WorkflowBlock'
import { canSplice } from './workflow-splice'
import { useWorkflowLabels } from './WorkflowFields'
import {
  branching, branchPort, canConnect, palette, stepBlock, stepTitle, triggerId, type Block, type Branch, type Definition,
  type Graph, type Location, type Point, type Step,
} from './workflow-model'

type Props = {
  dark: boolean; graph: Definition; triggerType: string; selected: string; locations: Map<string, Location>
  select: (key: string, branch?: Branch) => void
  insert?: (kind: Block, source?: string, branch?: Branch, positions?: Map<string, Point>, point?: Point) => string | undefined
  splice?: (id: string, source: string, branch: Branch, positions?: Map<string, Point>) => void
  connect?: (source: string, branch: Branch, target?: string) => void
  move?: (positions: Map<string, Point | undefined>) => void
}
type StepNode = Node<{
  label: string; caption: string; block: Block | 'trigger'; split: boolean; loop: boolean; inside: boolean; inlets?: number; branches?: number; slot?: { owner: string; branch: Branch }
}, 'step'>
type Path = Edge<{ branch: Branch; returning: boolean; via?: number }, 'path'>
const DiagramContext = createContext<Pick<Props, 'dark' | 'selected' | 'connect' | 'insert' | 'select'> | null>(null)
const DropEdge = createContext<string | undefined>(undefined)
const width = 196
const height = 64
const gapX = 88
const gapY = 76

function StepBlock({ data, id }: NodeProps<StepNode>) {
  const { selected, select, insert, dark } = useContext(DiagramContext)!
  const { w, action } = useWorkflowLabels(dark)
  const update = useUpdateNodeInternals()
  const layout = [data.branches, data.inlets].join(':')
  const ports = useRef(layout)
  useLayoutEffect(() => {
    if (ports.current === layout) return
    ports.current = layout
    update(id)
  }, [id, layout, update])
  const slot = data.slot
  const dropEdge = useContext(DropEdge)
  const slotEdge = slot && slot.owner + ':' + slot.branch
  if (slot) return <div style={{ width, height }} data-workflow-edge={slotEdge}
    className={'nodrag nopan flex items-center justify-center rounded-xl border border-dashed bg-surface ' +
      (dropEdge === slotEdge ? 'border-record-selection ring-2 ring-record-selection' : 'border-divider')}>
    <Handle type="target" position={Position.Top} isConnectable={false} />
    {insert ? <ActionMenu label={data.label} appearance={action}
      onOpenChange={open => { if (open) select(slot.owner, slot.branch) }}
      trigger={<ButtonControl label={w('addStep')} leading={<IconPlus />} appearance={action} />}
      items={palette.map(kind => ({ id: kind, label: w(kind), icon: <WorkflowBlockIcon block={kind} />,
        onClick: () => insert(kind, slot.owner, slot.branch) }))} /> : data.label}
  </div>
  return <div style={{ width, height }} className={'flex items-center gap-2 rounded-xl border bg-surface px-3 text-content shadow-sm ' +
    (data.inside ? 'border-record-selection/50' : 'border-divider') + (selected === id ? ' ring-2 ring-record-selection' : '')}>
    {data.block !== 'trigger' && (data.inlets ? Array.from({ length: data.inlets }, (_, i) =>
      <Handle key={i} id={'in' + i} type="target" position={Position.Top} className="size-3!"
        style={{ left: (i + 0.5) * 100 / data.inlets! + '%' }} />)
      : <Handle type="target" position={Position.Top} className="size-3!" />)}
    <WorkflowBlockIcon block={data.block} />
    <div className="min-w-0">
      <p className="truncate text-sm font-semibold">{data.label}</p>
      {data.caption && <p className="truncate text-xs text-muted">{data.caption}</p>}
    </div>
    {data.loop && <>
      <Handle id="body" type="source" position={Position.Right} style={{ top: '34%' }} className="size-3! bg-record-selection!" />
      <Handle id="return" type="target" isConnectable={false} position={Position.Right} style={{ top: '76%' }} />
    </>}
    {data.branches ? Array.from({ length: data.branches }, (_, index) =>
      <Handle key={index} id={branchPort(index)} type="source" position={Position.Bottom}
        className="size-3! bg-record-selection!" style={{ left: (index + 0.5) * 100 / data.branches! + '%' }} />)
      : (data.block !== 'end' || data.inside) && <Handle id="next" type="source" position={Position.Bottom}
      isConnectable={data.block !== 'end'} className="size-3! bg-record-selection!" style={{ left: data.split ? '25%' : '50%' }} />}
    {data.split && <Handle id="else" type="source" position={Position.Bottom} className="size-3!" style={{ left: '75%' }} />}
  </div>
}

// A long connection across several rows can otherwise run through the
// middle of a block, including its interactive label and remove button.
function route(props: EdgeProps<Path>): [string, number, number] {
  const { sourceX: sx, sourceY: sy, targetX: tx, targetY: ty } = props
  const side = props.data?.via
  if (side === undefined || ty - sy < gapY) {
    const [path, x, y] = getSmoothStepPath(props)
    return [path, x, y]
  }
  const r = 6 * Math.sign(side - sx)
  const s = 6 * Math.sign(tx - side)
  const a = sy + 25
  const b = ty - 25
  const path = `M ${sx} ${sy} V ${a - 6} Q ${sx} ${a} ${sx + r} ${a} H ${side - r} Q ${side} ${a} ${side} ${a + 6}
    V ${b - 6} Q ${side} ${b} ${side + s} ${b} H ${tx - s} Q ${tx} ${b} ${tx} ${b + 6} V ${ty}`
  return [path, side, (a + b) / 2]
}

function Connection(props: EdgeProps<Path>) {
  const { source, target, sourceX, sourceY, targetX, targetY, markerEnd, data, label } = props
  const { dark, insert, connect } = useContext(DiagramContext)!
  const { w, action } = useWorkflowLabels(dark)
  const [path, x, y] = route(props)
  const loop = source === target
  const branch = data!.branch
  const hovered = useContext(DropEdge) === props.id
  const showActions = !!connect && (!data!.returning || !!insert)
  const line = loop
    ? `M ${sourceX} ${sourceY} C ${sourceX + gapX} ${sourceY - 38} ${targetX + gapX} ${targetY + 38} ${targetX} ${targetY}`
    : path
  return <>
    <g data-workflow-edge={props.id} data-drop-target={hovered || undefined}>
      <BaseEdge id={props.id} path={line} markerEnd={markerEnd}
        style={hovered ? { ...props.style, strokeWidth: 5, stroke: 'var(--color-record-selection)', strokeDasharray: 'none' } : props.style}
        interactionWidth={30} />
    </g>
    <EdgeLabelRenderer>
      <div style={{ transform: `translate(-50%, -50%) translate(${loop ? sourceX + gapX : x}px, ${loop ? sourceY - 20 : y}px)` }}
        data-workflow-edge={props.id}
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
  const lanes = new Map<string, ReturnType<typeof arrange>[]>()
  const entries = Object.entries(graph.nodes)
  if (root) shape.setNode(triggerId, { width, height })
  for (const [id, step] of entries) {
    if (step.branches) {
      const row = step.branches.map((branch, index) => Object.keys(branch.nodes).length ? arrange(branch, false) :
        { width, height, positions: new Map([[slotId(id, index), { x: 0, y: 0 }]]) })
      lanes.set(id, row)
      shape.setNode(id, { width: row.reduce((sum, item) => sum + item.width + gapX, -gapX),
        height: height + gapY + Math.max(...row.map(item => item.height)) })
      continue
    }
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
    const row = lanes.get(id)
    positions.set(id, { x: row ? box.x - width / 2 : x, y })
    let left = x
    for (const lane of row ?? []) {
      lane.positions.forEach((point, key) => positions.set(key, { x: left + point.x, y: y + height + gapY + point.y }))
      left += lane.width + gapX
    }
    bodies.get(id)?.positions.forEach((point, key) =>
      positions.set(key, { x: x + width + gapX + point.x, y: y + point.y }))
  }
  return { positions, width: shape.graph().width!, height: shape.graph().height! }
}

function slotId(id: string, index: number) {
  return '$slot:' + id + ':' + index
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
    const caption = !step ? w(triggerType === 'read' ? 'viewRecord' : triggerType)
      : step.label ? w(block) : step.seconds ? step.seconds + ' ' + w('secondsShort')
      : step.branches ? w('branchCount') + ' ' + step.branches.length : step.commands?.[0]?.object || step.object || ''
    const split = !!step && branching(step.kind)
    const position = (step ? step.position : graph.triggerPosition) ?? freePosition(id)
    nodes.push({ id, type: 'step', ariaLabel: label + ' · ' + (step ? id : caption), position,
      data: { label, caption, block, split, loop: !!step?.body, inside: !!owner, branches: step?.branches?.length } })
    function link(branch: Branch, destination?: string, fallback?: string) {
      const target = destination || fallback
      if (!target || !locations.has(target) && !target.startsWith('$slot:')) return
      const returning = !destination
      const loopReturn = returning && !!locations.get(target)?.step.body
      const ink = returning || branch === 'else' ? 'var(--color-muted)' : 'var(--color-record-selection)'
      const label = branch.startsWith('branch') ? w('parallelBranch') + ' ' + (Number(branch.slice(6)) + 1)
        : branch === 'body' ? w('loopEnter') : split ? w(branch === 'next' ? 'yes' : 'no')
        : loopReturn ? w('loopReturn') : step?.body ? w('loopExit') : undefined
      edges.push({
        id: id + ':' + branch, type: 'path', source: id, target, sourceHandle: branch, label,
        targetHandle: loopReturn ? 'return' : undefined, data: { branch, returning },
        ariaLabel: [id, label, target].filter(Boolean).join(' → '),
        style: { stroke: ink, strokeWidth: 2, strokeDasharray: returning || branch === 'else' ? '5 4' : undefined },
        markerEnd: { type: MarkerType.ArrowClosed, color: ink },
      })
    }
    if (step?.branches) {
      step.branches.forEach((lane, index) => {
        const branch = branchPort(index)
        const slot = slotId(id, index)
        if (!Object.keys(lane.nodes).length) {
          const label = w('parallelBranch') + ' ' + (index + 1)
          nodes.push({ id: slot, type: 'step', ariaLabel: label, position: freePosition(slot), draggable: false, selectable: false,
            data: { slot: { owner: id, branch }, label, caption: '', block, split: false, inside: false, loop: false } })
        }
        link(branch, lane.start || slot)
      })
      return
    }
    // A branch returns to the common successor, or ends independently.
    let exit = owner
    while (exit) {
      const parent = locations.get(exit)
      if (!parent?.step.branches) break
      if (parent.step.next) {
        exit = parent.step.next
        break
      }
      exit = parent.owner
    }
    link('next', step ? step.next : graph.start, exit)
    if (split) link('else', step?.else, exit)
    if (step?.body) link('body', step.body.start, id)
  }
  add(triggerId)
  for (const [id, { step, owner }] of locations) add(id, step, owner)
  // Keep the last part of converging paths individually droppable.
  const x = new Map(nodes.map(node => [node.id, node.position.x]))
  for (const target of nodes) {
    const incoming = edges.filter(edge => edge.target === target.id && !edge.targetHandle)
    if (incoming.length < 2) continue
    target.data.inlets = incoming.length
    incoming.sort((a, b) => (x.get(a.source) ?? 0) - (x.get(b.source) ?? 0))
    incoming.forEach((edge, index) => { edge.targetHandle = 'in' + index })
  }
  const positionsById = new Map(nodes.map(node => [node.id, node.position]))
  for (const edge of edges) {
    const from = positionsById.get(edge.source)
    const to = positionsById.get(edge.target)
    if (!from || !to || edge.targetHandle === 'return' || !edge.data || to.y - from.y < 2 * height + gapY) continue
    const between = nodes.filter(({ position }) => position.y > from.y + height && position.y + height < to.y)
    const left = Math.min(from.x, to.x)
    const right = Math.max(from.x, to.x) + width
    if (!between.some(({ position }) => position.x < right && position.x + width > left)) continue
    const before = Math.min(left, ...between.map(item => item.position.x)) - gapX / 2
    const after = Math.max(right, ...between.map(item => item.position.x + width)) + gapX / 2
    edge.data.via = left - before < after - right ? before : after
  }
  return { nodes, edges }
}

function sourceBranch(handle?: string | null): Branch {
  if (handle && /^branch\d+$/.test(handle)) return branchPort(Number(handle.slice(6)))
  return handle === 'body' || handle === 'else' ? handle : 'next'
}

function Diagram(props: Props) {
  const { dark, graph, triggerType, locations, select, connect, insert, move } = props
  const id = useId()
  const { w, i18n } = useWorkflowLabels(dark)
  const [flow, ready] = useState<ReactFlowInstance<StepNode, Path>>()
  const viewport = useRef<HTMLDivElement>(null)
  const [dropEdge, hover] = useState<string>()

  // Hit-test the actual paths and their portal labels under the drag preview.
  // Bounding rectangles would also match the empty space inside a loop.
  function edgeAt(event: MouseEvent | TouchEvent, moving?: string) {
    const pointer = 'changedTouches' in event ? event.changedTouches[0] : event
    if (!pointer || !viewport.current || !flow) return
    for (const element of document.elementsFromPoint(pointer.clientX, pointer.clientY)) {
      if (!viewport.current.contains(element)) continue
      const key = element.closest('[data-workflow-edge]')?.getAttribute('data-workflow-edge')
      if (!key) continue
      const edge = flow.getEdge(key)
      if (edge?.data && (!moving || canSplice(locations, moving, edge.source, edge.data.branch))) return edge
    }
  }

  function manualSlot(edge: Path, point: Point, moved?: string) {
    if (!flow || !graph.triggerPosition && ![...locations.values()].some(entry => entry.step.position)) return
    const positions = new Map(flow.getNodes().map(node => [node.id, node.position]))
    if (moved) positions.delete(moved)
    const source = positions.get(edge.source)
    const target = positions.get(edge.target)
    if (target && edge.target.startsWith('$slot:')) {
      if (moved) positions.set(moved, target)
      return { positions, slot: target }
    }
    const slot = { x: point.x - width / 2, y: point.y - height / 2 }
    if (source && target && Math.abs(source.x - target.x) < 1 && source.y < target.y) {
      slot.x = source.x
      slot.y = Math.max(source.y + height + 24, slot.y)
    }
    // Keep the manual layout. Only displace neighbours if the new block
    // would cover one of them, including on short return edges.
    const intersecting = [...positions.values()].filter(p => Math.abs(p.x - slot.x) < width + 16 && Math.abs(p.y - slot.y) < height + 16)
    if (intersecting.length) {
      const first = Math.min(...intersecting.map(p => p.y))
      const shift = slot.y + height + gapY - first
      for (const [id, p] of positions) if (p.y >= first) positions.set(id, { ...p, y: p.y + shift })
    }
    if (moved) positions.set(moved, slot)
    return { positions, slot }
  }

  useDragDropMonitor({
    onDragMove({ nativeEvent, operation: { source } }) {
      if (insert && source?.id === 'workflow-step' && source.element?.getAttribute('data-workflow-kind') !== 'end' &&
        nativeEvent instanceof PointerEvent) hover(edgeAt(nativeEvent)?.id)
    },
    onDragEnd({ canceled, nativeEvent, operation: { source } }) {
      hover(undefined)
      if (canceled || !insert || !flow || !viewport.current || source?.id !== 'workflow-step' || !(nativeEvent instanceof PointerEvent)) return
      const { clientX: x, clientY: y } = nativeEvent
      const bounds = viewport.current.getBoundingClientRect()
      if (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom) return
      const type = source.element?.getAttribute('data-workflow-kind')
      const kind = palette.find(step => step === type)
      if (!kind) return
      const point = flow.screenToFlowPosition({ x, y })
      const edge = edgeAt(nativeEvent)
      if (edge?.data && kind !== 'end') {
        const manual = manualSlot(edge, point)
        insert(kind, edge.source, edge.data.branch, manual?.positions, manual?.slot)
        return
      }
      insert(kind, undefined, undefined, new Map(flow.getNodes().map(node => [node.id, node.position])),
        { x: point.x - width / 2, y: point.y - height / 2 })
    },
  })
  const [{ nodes, edges: initialEdges }] = useState(() => diagram(props, w))
  const [edges, setEdges] = useState(initialEdges)
  const topology = JSON.stringify([i18n.locale, graph.start, graph.triggerPosition, triggerType,
    [...locations].map(([id, { step }]) => [id, stepBlock(step), step.label, step.position, step.next, step.else, step.seconds, step.object, step.commands?.[0]?.object, step.body?.start, step.branches?.map(b => b.start)])])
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
    // New blocks have no measured DOM size yet. Fitting the old nodes
    // alone may zoom into a single row and strand the fork off-screen.
    if (fresh) void flow.fitBounds(getNodesBounds(next.nodes.map(item => ({ ...item, width, height }))), { padding: '6%' })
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
  return <DropEdge.Provider value={dropEdge}><ReactFlow<StepNode, Path> ref={viewport} id={id} defaultNodes={nodes} edges={edges} fitView minZoom={0.1} maxZoom={2}
    onInit={ready} aria-label={w('canvasLabel')} forceColorMode={dark ? 'dark' : 'light'}
    style={{ backgroundColor: 'var(--color-page)' }}
    ariaLabelConfig={{
      'node.a11yDescription.default': w('nodeHelp'), 'edge.a11yDescription.default': w('edgeHelp'),
      'handle.ariaLabel': w('port'),
      'node.a11yDescription.ariaLiveMessage': ({ x, y }) => w('moved') + ' ' + x + ', ' + y,
    }}
    elevateEdgesOnSelect={false} nodeTypes={nodeTypes} edgeTypes={edgeTypes} deleteKeyCode={null} onSelectionChange={selection}
    onNodeClick={(event, node) => {
      if (!event.currentTarget.contains(event.target as Element)) return
      if (node.data.slot) select(node.data.slot.owner, node.data.slot.branch)
      else select(node.id)
    }}
    onEdgeClick={(event, edge) => {
      // The label menu is a React portal. Its click bubbles through the edge
      // after insertion and must not reselect the old source block.
      if (event.currentTarget.contains(event.target as Element)) select(edge.source, sourceBranch(edge.sourceHandle))
    }}
    onEdgeDoubleClick={(_, edge) => { if (!edge.data?.returning) connect?.(edge.source, sourceBranch(edge.sourceHandle)) }}
    onNodeDrag={(event, node) => { if (props.splice) hover(edgeAt(event, node.id)?.id) }}
    onNodeDragStop={(event, node) => {
      hover(undefined)
      const edge = props.splice && edgeAt(event, node.id)
      if (!edge?.data) return storePositions(node)
      const center = { x: node.position.x + width / 2, y: node.position.y + height / 2 }
      props.splice?.(node.id, edge.source, edge.data.branch, manualSlot(edge, center, node.id)?.positions)
    }}
    onKeyUp={event => {
      if (event.key.startsWith('Arrow') && event.target instanceof Element && event.target.closest('.react-flow__node')) storePositions()
    }}
    nodesConnectable={!!connect} isValidConnection={({ source, target, sourceHandle, targetHandle }) =>
      targetHandle !== 'return' && canConnect(graph, locations, source, sourceBranch(sourceHandle), target)}
    onConnect={({ source, target, sourceHandle }) => connect?.(source, sourceBranch(sourceHandle), target)}>
    <Background gap={22} size={1} bgColor="var(--color-page)" color="var(--color-divider)" />
    <GraphControls dark={dark} reset={arrangeAll} />
  </ReactFlow></DropEdge.Provider>
}

export function WorkflowCanvas(props: Props) {
  return <DiagramContext.Provider value={props}><Diagram {...props} /></DiagramContext.Provider>
}
