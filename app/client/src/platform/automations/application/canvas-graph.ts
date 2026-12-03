import { translateUi } from '@core/i18n/ui-text';
import { cloneJson } from '@core/value/clone-json';
import { emptyGraph, type WorkflowEdge, type WorkflowGraph, type WorkflowNode } from './graph';

export type WorkflowPath = readonly string[];
export interface WorkflowInsertion {
  ownerPath: string[];
  source: string;
  port: WorkflowEdge['port'];
}
export interface WorkflowCanvasNode {
  id: string;
  ownerPath: string[];
  node: WorkflowNode;
  position: WorkflowNode['position'];
  scopeLabel: string;
}
export interface WorkflowCanvasEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle: string;
  targetHandle?: string;
  role: 'edge' | 'entry' | 'return' | 'empty';
  insertion?: WorkflowInsertion;
}
export interface WorkflowCanvasScope {
  ownerPath: string[];
  label: string;
  offset: WorkflowNode['position'];
}
export interface WorkflowProjection {
  nodes: WorkflowCanvasNode[];
  edges: WorkflowCanvasEdge[];
  scopes: WorkflowCanvasScope[];
}
export interface WorkflowEdit {
  graph: WorkflowGraph;
  error?: string;
}
export interface WorkflowCanvasConnection {
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

export function workflowViewId(ownerPath: WorkflowPath, id: string): string {
  return [...ownerPath, id].map(encodeURIComponent).join('/');
}
export function workflowScope(
  graph: WorkflowGraph,
  ownerPath: WorkflowPath,
): WorkflowGraph | undefined {
  let scope = graph;
  for (const id of ownerPath) {
    const body = scope.nodes.find((node) => node.id === id)?.body;
    if (!body) return undefined;
    scope = body;
  }
  return scope;
}
export function projectWorkflow(graph: WorkflowGraph): WorkflowProjection {
  const result: WorkflowProjection = { nodes: [], edges: [], scopes: [] };
  function visit(
    scope: WorkflowGraph,
    ownerPath: string[],
    offset: WorkflowNode['position'],
    label: string,
    ownerId?: string,
  ) {
    result.scopes.push({ ownerPath, offset, label });
    const start = scope.nodes.find((node) => node.kind === 'trigger');
    for (const node of scope.nodes) {
      if (ownerId && node.kind === 'trigger') continue;
      const id = workflowViewId(ownerPath, node.id);
      const position = { x: node.position.x + offset.x, y: node.position.y + offset.y };
      result.nodes.push({ id, ownerPath, node: cloneJson(node), position, scopeLabel: label });
      if (node.kind === 'foreach') {
        const body = node.body ?? emptyGraph();
        const anchor = body.nodes.find((item) => item.kind === 'trigger')?.position ?? {
          x: 280,
          y: 60,
        };
        visit(
          body,
          [...ownerPath, node.id],
          { x: position.x - anchor.x - 300, y: position.y - anchor.y },
          ownerPath.length ? `${label} / ${node.label || node.id}` : node.label || node.id,
          id,
        );
      }
    }
    for (const edge of scope.edges) {
      const entry = !!ownerId && edge.source === start?.id;
      const insertion = { ownerPath, source: edge.source, port: edge.port };
      result.edges.push({
        id: edgeId(insertion, entry ? 'entry' : 'edge'),
        source: entry ? ownerId : workflowViewId(ownerPath, edge.source),
        target: workflowViewId(ownerPath, edge.target),
        sourceHandle: entry ? 'each' : edge.port,
        role: entry ? 'entry' : 'edge',
        insertion,
      });
    }
    if (!ownerId) return;
    for (const node of scope.nodes) {
      const entry = node.id === start?.id;
      const ports = node.kind === 'end' ? (['next'] as const) : outputPorts(node);
      for (const port of ports) {
        if (scope.edges.some((edge) => edge.source === node.id && edge.port === port)) continue;
        const insertion = { ownerPath, source: node.id, port };
        result.edges.push({
          id: edgeId(insertion, entry ? 'empty' : 'return'),
          source: entry ? ownerId : workflowViewId(ownerPath, node.id),
          sourceHandle: entry ? 'each' : port,
          target: ownerId,
          targetHandle: 'return',
          role: entry ? 'empty' : 'return',
          ...(node.kind === 'end' ? {} : { insertion }),
        });
      }
    }
  }
  visit(graph, [], { x: 0, y: 0 }, translateUi('automationsMainWorkflow'));
  return result;
}

function edgeId(insertion: WorkflowInsertion, role: WorkflowCanvasEdge['role']): string {
  return `${role}:${workflowViewId(insertion.ownerPath, insertion.source)}:${insertion.port}`;
}
function samePath(left: WorkflowPath, right: WorkflowPath): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}
function outputPorts(node: WorkflowNode): WorkflowEdge['port'][] {
  return node.kind === 'condition' ? ['true', 'false'] : node.kind === 'end' ? [] : ['next'];
}
function editableScope(graph: WorkflowGraph, path: WorkflowPath): WorkflowGraph | undefined {
  let scope = graph;
  for (const id of path) {
    const owner = scope.nodes.find((node) => node.id === id && node.kind === 'foreach');
    if (!owner) return undefined;
    scope = owner.body ??= emptyGraph();
  }
  return scope;
}
function invalid(graph: WorkflowGraph, error: string): WorkflowEdit {
  return { graph, error };
}

/** Edits always address the persisted owning graph; canvas handles never enter storage. */
export function insertWorkflowNode(
  graph: WorkflowGraph,
  ownerPath: WorkflowPath,
  node: WorkflowNode,
  insertion?: WorkflowInsertion,
): WorkflowEdit {
  if (insertion && !samePath(ownerPath, insertion.ownerPath))
    return invalid(graph, translateUi('automationsSelectAnInsertionPointWithinTheSame'));
  const result = cloneJson(graph);
  const scope = editableScope(result, ownerPath);
  if (!scope || scope.nodes.some((item) => item.id === node.id))
    return invalid(graph, translateUi('automationsStepScopeOrIDUnavailable'));
  if (insertion) {
    const source = scope.nodes.find((item) => item.id === insertion.source);
    if (!source || !outputPorts(source).includes(insertion.port))
      return invalid(graph, translateUi('automationsTheInsertionPointIsNoLongerAvailable'));
    const outgoing = scope.edges.find(
      (edge) => edge.source === insertion.source && edge.port === insertion.port,
    );
    if (outgoing) {
      const continuation = outputPorts(node)[0];
      if (!continuation)
        return invalid(
          graph,
          translateUi('automationsThisStepCannotContinueTheSelectedConnection'),
        );
      const downstream = new Set([outgoing.target]);
      for (let index = 0; index < scope.nodes.length; index++)
        for (const edge of scope.edges)
          if (downstream.has(edge.source)) downstream.add(edge.target);
      for (const following of scope.nodes)
        if (downstream.has(following.id)) following.position.y += 160;
      scope.edges.push({ source: node.id, target: outgoing.target, port: continuation });
      outgoing.target = node.id;
    } else scope.edges.push({ source: insertion.source, target: node.id, port: insertion.port });
  }
  scope.nodes.push(cloneJson(node));
  return { graph: result };
}

export function connectWorkflowNodes(
  graph: WorkflowGraph,
  connection: WorkflowCanvasConnection,
): WorkflowEdit {
  const projection = projectWorkflow(graph);
  const source = projection.nodes.find((node) => node.id === connection.source);
  const target = projection.nodes.find((node) => node.id === connection.target);
  if (!source || !target) return invalid(graph, translateUi('automationsSelectExistingSteps'));
  let ownerPath = source.ownerPath;
  let sourceId = source.node.id;
  let port = connection.sourceHandle ?? 'next';
  if (port === 'each') {
    if (source.node.kind !== 'foreach')
      return invalid(graph, translateUi('automationsSelectALoopOutput'));
    ownerPath = [...source.ownerPath, source.node.id];
    sourceId =
      workflowScope(graph, ownerPath)?.nodes.find((node) => node.kind === 'trigger')?.id ??
      'trigger';
    port = 'next';
  } else if (!outputPorts(source.node).includes(port as WorkflowEdge['port']))
    return invalid(graph, translateUi('automationsTheSelectedOutputIsNotAvailableOn'));
  const returning = connection.targetHandle === 'return';
  if (returning) {
    if (
      target.node.kind !== 'foreach' ||
      !samePath(ownerPath, [...target.ownerPath, target.node.id])
    )
      return invalid(graph, translateUi('automationsAnIterationCanOnlyReturnToIts'));
  } else if (!samePath(ownerPath, target.ownerPath))
    return invalid(graph, translateUi('automationsTheStepsBelongToDifferentScopesUse'));
  else if (target.node.kind === 'trigger')
    return invalid(graph, translateUi('automationsATriggerCannotAcceptIncomingConnections'));
  const result = cloneJson(graph);
  const scope = editableScope(result, ownerPath);
  if (!scope) return invalid(graph, translateUi('automationsLoopScopeUnavailable'));
  if (returning) {
    scope.edges = scope.edges.filter((edge) => edge.source !== sourceId || edge.port !== port);
    return { graph: result };
  }
  const existing = scope.edges.find((edge) => edge.source === sourceId && edge.port === port);
  if (existing) {
    if (existing.target === target.node.id) return { graph };
    return invalid(graph, translateUi('automationsTheOutputIsAlreadyConnectedDeleteThe'));
  }
  const descendants = new Set([target.node.id]);
  for (let index = 0; index < scope.nodes.length; index++)
    for (const edge of scope.edges) if (descendants.has(edge.source)) descendants.add(edge.target);
  if (descendants.has(sourceId))
    return invalid(graph, translateUi('automationsThisConnectionCreatesACycleConnectTo'));
  scope.edges.push({
    source: sourceId,
    target: target.node.id,
    port: port as WorkflowEdge['port'],
  });
  return { graph: result };
}

export function removeWorkflowNode(graph: WorkflowGraph, id: string): WorkflowEdit {
  const projected = projectWorkflow(graph).nodes.find((node) => node.id === id);
  if (!projected || projected.node.kind === 'trigger')
    return invalid(graph, translateUi('automationsTheTriggerCannotBeDeleted'));
  const result = cloneJson(graph);
  const scope = workflowScope(result, projected.ownerPath)!;
  const outgoing = scope.edges.filter((edge) => edge.source === projected.node.id);
  const successor =
    outgoing.length === 1 && outgoing[0]?.port === 'next' ? outgoing[0].target : undefined;
  scope.nodes = scope.nodes.filter((node) => node.id !== projected.node.id);
  scope.edges = scope.edges.flatMap((edge) => {
    if (edge.source === projected.node.id) return [];
    if (edge.target !== projected.node.id) return [edge];
    return successor ? [{ ...edge, target: successor }] : [];
  });
  return { graph: result };
}

export function removeWorkflowEdge(graph: WorkflowGraph, id: string): WorkflowEdit {
  const projected = projectWorkflow(graph).edges.find((edge) => edge.id === id);
  if (!projected?.insertion || ['return', 'empty'].includes(projected.role))
    return invalid(graph, translateUi('automationsAnUnconnectedOutputEndsTheIterationInsert'));
  const result = cloneJson(graph);
  const scope = workflowScope(result, projected.insertion.ownerPath)!;
  const { source, port } = projected.insertion;
  scope.edges = scope.edges.filter((edge) => edge.source !== source || edge.port !== port);
  return { graph: result };
}

export function updateWorkflowNode(
  graph: WorkflowGraph,
  id: string,
  change: Partial<Pick<WorkflowNode, 'label' | 'config' | 'position'>>,
): WorkflowEdit {
  const projection = projectWorkflow(graph);
  const projected = projection.nodes.find((node) => node.id === id);
  if (!projected) return invalid(graph, translateUi('automationsTheStepIsNoLongerAvailable'));
  const result = cloneJson(graph);
  const node = workflowScope(result, projected.ownerPath)!.nodes.find(
    (item) => item.id === projected.node.id,
  )!;
  if (change.label !== undefined) node.label = change.label;
  if (change.config !== undefined) node.config = cloneJson(change.config);
  if (change.position) {
    const offset = projection.scopes.find((scope) =>
      samePath(scope.ownerPath, projected.ownerPath),
    )!.offset;
    node.position = { x: change.position.x - offset.x, y: change.position.y - offset.y };
  }
  return { graph: result };
}

export function arrangeWorkflow(graph: WorkflowGraph): WorkflowGraph {
  const result = cloneJson(graph);
  function arrange(scope: WorkflowGraph): number {
    const heights = new Map(
      scope.nodes.map((node) => [node.id, node.body ? arrange(node.body) + 160 : 160]),
    );
    const levels = new Map<string, number>();
    for (const node of scope.nodes) if (node.kind === 'trigger') levels.set(node.id, 60);
    for (let index = 0; index < scope.nodes.length; index++)
      for (const edge of scope.edges) {
        const source = levels.get(edge.source);
        if (source !== undefined)
          levels.set(
            edge.target,
            Math.min(
              scope.nodes.length * 5000,
              Math.max(levels.get(edge.target) ?? 60, source + (heights.get(edge.source) ?? 160)),
            ),
          );
      }
    const slots = new Map<number, number>();
    for (const node of scope.nodes) {
      const y = levels.get(node.id) ?? 60;
      const slot = slots.get(y) ?? 0;
      node.position = { x: 280 + slot * 320, y };
      slots.set(y, slot + 1);
    }
    return Math.max(
      0,
      ...scope.nodes.map((node) => node.position.y + (heights.get(node.id) ?? 160) - 220),
    );
  }
  arrange(result);
  return result;
}
