import { translateUi } from '@core/i18n/ui-text';
export const nodeKinds = [
  'create',
  'read',
  'update',
  'delete',
  'restore',
  'relate',
  'unrelate',
  'condition',
  'call',
  'foreach',
  'http',
  'approval',
  'form',
] as const;
export type NodeKind = 'trigger' | 'end' | (typeof nodeKinds)[number];
export interface WorkflowNode {
  id: string;
  kind: NodeKind;
  label: string;
  position: { x: number; y: number };
  config: Record<string, unknown>;
  body?: WorkflowGraph;
}
export interface WorkflowEdge {
  source: string;
  target: string;
  port: 'next' | 'true' | 'false';
}
export interface WorkflowGraph {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}
export const nodeLabels: Record<NodeKind, string> = {
  get trigger() {
    return translateUi('automationsTrigger');
  },
  get create() {
    return translateUi('automationsCreateRecord');
  },
  get read() {
    return translateUi('automationsFindRecords');
  },
  get update() {
    return translateUi('automationsUpdateRecord');
  },
  get delete() {
    return translateUi('delete');
  },
  get restore() {
    return translateUi('restore');
  },
  get relate() {
    return translateUi('automationsLinkRecords');
  },
  get unrelate() {
    return translateUi('unlink');
  },
  get condition() {
    return translateUi('filterOperator');
  },
  get call() {
    return translateUi('automationsCallAutomation');
  },
  get foreach() {
    return translateUi('automationsForEach');
  },
  get http() {
    return translateUi('automationsHTTPRequest');
  },
  get approval() {
    return translateUi('approvalTask');
  },
  get form() {
    return translateUi('informationTask');
  },
  get end() {
    return translateUi('automationsEnd');
  },
};
export const nodeIcons: Record<NodeKind, string> = {
  trigger: 'bolt',
  create: 'plus',
  read: 'search',
  update: 'pencil',
  delete: 'trash',
  restore: 'restore',
  relate: 'link',
  unrelate: 'unlink',
  condition: 'git-branch',
  call: 'hierarchy',
  foreach: 'repeat',
  http: 'world',
  approval: 'circle-check',
  form: 'forms',
  end: 'flag',
};
export function emptyGraph(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'trigger',
        kind: 'trigger',
        label: nodeLabels.trigger,
        position: { x: 280, y: 60 },
        config: {},
      },
    ],
    edges: [],
  };
}
export function availableSources(graph: WorkflowGraph, target: string): WorkflowNode[] {
  const all = new Set(graph.nodes.map((n) => n.id));
  const start = graph.nodes.find((n) => n.kind === 'trigger');
  if (!start || !all.has(target)) return [];
  const reachable = new Set([start.id]);
  for (let i = 0; i < graph.nodes.length; i++) {
    for (const edge of graph.edges) if (reachable.has(edge.source)) reachable.add(edge.target);
  }
  if (!reachable.has(target)) return [];
  const dom = new Map(
    graph.nodes.map((n) => [n.id, n.id === start.id ? new Set([n.id]) : new Set(all)]),
  );
  for (let i = 0; i < graph.nodes.length; i++) {
    for (const node of graph.nodes) {
      if (node.id === start.id) continue;
      const parents = graph.edges
        .filter((e) => e.target === node.id)
        .map((e) => dom.get(e.source) ?? new Set<string>());
      const common = new Set(
        [...all].filter((id) => parents.length > 0 && parents.every((p) => p.has(id))),
      );
      common.add(node.id);
      dom.set(node.id, common);
    }
  }
  return graph.nodes.filter((n) => n.id !== target && dom.get(target)?.has(n.id));
}
