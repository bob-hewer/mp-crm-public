import { describe, expect, it } from 'vitest';
import {
  availableSources,
  emptyGraph,
  type WorkflowGraph,
} from '../../src/platform/automations/application/graph';

describe('workflow result sources', () => {
  it('exposes predecessors and excludes the current node', () => {
    const graph = emptyGraph();
    graph.nodes.push({
      id: 'last',
      kind: 'approval',
      label: 'Last',
      position: { x: 0, y: 100 },
      config: {},
    });
    graph.edges.push({ source: 'trigger', target: 'last', port: 'next' });
    expect(availableSources(graph, 'last').map((n) => n.id)).toEqual(['trigger']);
    expect(availableSources(emptyGraph(), 'trigger')).toEqual([]);
  });
  it('does not expose a conditional branch output after a merge', () => {
    const graph: WorkflowGraph = {
      nodes: ['start', 'choice', 'yes', 'no', 'end'].map((id) => ({
        id,
        kind: id === 'start' ? 'trigger' : 'read',
        label: id,
        config: {},
        position: { x: 0, y: 0 },
      })),
      edges: [
        { source: 'start', target: 'choice', port: 'next' },
        { source: 'choice', target: 'yes', port: 'true' },
        { source: 'choice', target: 'no', port: 'false' },
        { source: 'yes', target: 'end', port: 'next' },
        { source: 'no', target: 'end', port: 'next' },
      ],
    };
    expect(availableSources(graph, 'end').map((n) => n.id)).toEqual(['start', 'choice']);
  });
});
