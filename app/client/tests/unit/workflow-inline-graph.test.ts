import { describe, expect, it } from 'vitest';
import {
  emptyGraph,
  type WorkflowGraph,
  type WorkflowNode,
} from '@platform/automations/application/graph';
import { graphSchema } from '@platform/automations/application/workflows-api';
import {
  projectWorkflow,
  workflowViewId,
  insertWorkflowNode,
  connectWorkflowNodes,
  removeWorkflowNode,
  removeWorkflowEdge,
  updateWorkflowNode,
  arrangeWorkflow,
  workflowScope,
} from '@platform/automations/application/canvas-graph';

const node = (id: string, kind: WorkflowNode['kind'] = 'http'): WorkflowNode => ({
  id,
  kind,
  label: id,
  config: { retained: id },
  position: { x: 280, y: 220 },
  ...(kind === 'foreach' ? { body: emptyGraph() } : {}),
});
function fixture(): WorkflowGraph {
  const graph = emptyGraph();
  const loop = node('loop', 'foreach');
  const step = node('same');
  loop.body!.nodes.push(step);
  loop.body!.edges.push({ source: 'trigger', target: step.id, port: 'next' });
  graph.nodes.push(loop, node('same'));
  graph.edges.push(
    { source: 'trigger', target: loop.id, port: 'next' },
    { source: loop.id, target: 'same', port: 'next' },
  );
  return graph;
}

describe('inline workflow projection', () => {
  it('shows body steps and separate iteration/done edges without changing the stored graph', () => {
    const graph = fixture();
    const before = JSON.stringify(graph);
    const projected = projectWorkflow(graph);
    expect(projected.nodes.map((item) => item.id)).toEqual([
      workflowViewId([], 'trigger'),
      workflowViewId([], 'loop'),
      workflowViewId(['loop'], 'same'),
      workflowViewId([], 'same'),
    ]);
    expect(projected.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: workflowViewId([], 'loop'),
          sourceHandle: 'each',
          target: workflowViewId(['loop'], 'same'),
          role: 'entry',
        }),
        expect.objectContaining({
          source: workflowViewId([], 'loop'),
          sourceHandle: 'next',
          target: workflowViewId([], 'same'),
          role: 'edge',
        }),
        expect.objectContaining({
          source: workflowViewId(['loop'], 'same'),
          target: workflowViewId([], 'loop'),
          targetHandle: 'return',
          role: 'return',
        }),
      ]),
    );
    expect(JSON.stringify(graph)).toBe(before);
    expect(graphSchema.parse(JSON.parse(before))).toEqual(graph);
  });

  it('projects distinct nested IDs and returns each branch to its own loop', () => {
    const graph = fixture();
    const body = graph.nodes[1]!.body!;
    const inner = node('loop', 'foreach');
    const choice = node('choice', 'condition');
    inner.body!.nodes.push(choice);
    inner.body!.edges.push({ source: 'trigger', target: 'choice', port: 'next' });
    body.nodes.push(inner);
    body.edges.push({ source: 'same', target: 'loop', port: 'next' });
    const projected = projectWorkflow(graph);
    expect(new Set(projected.nodes.map((item) => item.id)).size).toBe(projected.nodes.length);
    expect(
      projected.edges.filter((edge) => edge.source === workflowViewId(['loop', 'loop'], 'choice')),
    ).toEqual([
      expect.objectContaining({
        sourceHandle: 'true',
        target: workflowViewId(['loop'], 'loop'),
        role: 'return',
      }),
      expect.objectContaining({
        sourceHandle: 'false',
        target: workflowViewId(['loop'], 'loop'),
        role: 'return',
      }),
    ]);
    expect(projected.edges).toContainEqual(
      expect.objectContaining({
        source: workflowViewId(['loop'], 'loop'),
        sourceHandle: 'next',
        target: workflowViewId([], 'loop'),
        role: 'return',
      }),
    );
    expect(workflowViewId(['a/b'], 'c')).not.toBe(workflowViewId(['a', 'b'], 'c'));
  });

  it('inserts the first body node via the visible empty iteration path and survives save/reopen', () => {
    const graph = emptyGraph();
    graph.nodes.push(node('loop', 'foreach'));
    graph.edges.push({ source: 'trigger', target: 'loop', port: 'next' });
    const entry = projectWorkflow(graph).edges.find((edge) => edge.role === 'empty')!;
    const edited = insertWorkflowNode(graph, ['loop'], node('first'), entry.insertion);
    expect(edited.error).toBeUndefined();
    expect(workflowScope(edited.graph, ['loop'])?.edges).toEqual([
      { source: 'trigger', target: 'first', port: 'next' },
    ]);
    const reopened = graphSchema.parse(JSON.parse(JSON.stringify(edited.graph)));
    expect(projectWorkflow(reopened).edges).toContainEqual(
      expect.objectContaining({ sourceHandle: 'each', target: workflowViewId(['loop'], 'first') }),
    );
    expect(reopened.nodes.map((item) => item.id)).toEqual(['trigger', 'loop']);
    expect(reopened.nodes[1]!.body?.nodes.map((item) => item.id)).toEqual(['trigger', 'first']);
  });

  it('inserts within a nonempty branch without losing its old target or configuration', () => {
    const graph = fixture();
    const body = graph.nodes[1]!.body!;
    body.nodes[1]!.kind = 'condition';
    body.nodes.push(node('old'));
    body.edges.push({ source: 'same', target: 'old', port: 'false' });
    const edge = projectWorkflow(graph).edges.find(
      (item) => item.source === workflowViewId(['loop'], 'same') && item.sourceHandle === 'false',
    )!;
    const edited = insertWorkflowNode(graph, ['loop'], node('inserted'), edge.insertion);
    expect(edited.error).toBeUndefined();
    expect(workflowScope(edited.graph, ['loop'])?.edges).toEqual([
      { source: 'trigger', target: 'same', port: 'next' },
      { source: 'same', target: 'inserted', port: 'false' },
      { source: 'inserted', target: 'old', port: 'next' },
    ]);
    expect(
      workflowScope(edited.graph, ['loop'])?.nodes.find((item) => item.id === 'old')?.config,
    ).toEqual({ retained: 'old' });
    expect(edited.graph.edges).toEqual(graph.edges);
    const updatedBody = workflowScope(edited.graph, ['loop'])!;
    expect(
      Math.abs(
        updatedBody.nodes.find((item) => item.id === 'old')!.position.y -
          updatedBody.nodes.find((item) => item.id === 'inserted')!.position.y,
      ),
    ).toBeGreaterThanOrEqual(120);
  });

  it('edits configuration and position only in the selected owner scope', () => {
    const graph = fixture();
    const projected = projectWorkflow(graph);
    const selected = projected.nodes.find((item) => item.id === workflowViewId(['loop'], 'same'))!;
    const edited = updateWorkflowNode(graph, selected.id, {
      config: { value: { $expr: 'item' } },
      label: 'Changed',
      position: { x: selected.position.x + 40, y: selected.position.y + 20 },
    });
    expect(workflowScope(edited.graph, ['loop'])?.nodes[1]).toMatchObject({
      id: 'same',
      label: 'Changed',
      position: { x: 320, y: 240 },
      config: { value: { $expr: 'item' } },
    });
    expect(edited.graph.nodes[2]).toEqual(graph.nodes[2]);
  });

  it('connects within a loop, rejects foreign scopes and rejects stored cycles', () => {
    const graph = fixture();
    graph.nodes[1]!.body!.nodes.push(node('tail'));
    const connection = {
      source: workflowViewId(['loop'], 'same'),
      sourceHandle: 'next',
      target: workflowViewId(['loop'], 'tail'),
    };
    const edited = connectWorkflowNodes(graph, connection);
    expect(edited.error).toBeUndefined();
    expect(workflowScope(edited.graph, ['loop'])?.edges).toContainEqual({
      source: 'same',
      target: 'tail',
      port: 'next',
    });
    const foreign = connectWorkflowNodes(edited.graph, {
      ...connection,
      source: workflowViewId(['loop'], 'tail'),
      target: workflowViewId([], 'same'),
    });
    expect(foreign.error).toContain('област');
    expect(foreign.graph).toBe(edited.graph);
    const cycle = connectWorkflowNodes(edited.graph, {
      ...connection,
      source: workflowViewId(['loop'], 'tail'),
      target: workflowViewId(['loop'], 'same'),
    });
    expect(cycle.error).toContain('цикл');
    expect(cycle.graph).toBe(edited.graph);
  });

  it('connects each to a body entry and a body output to its own return without a persisted cycle', () => {
    const graph = fixture();
    const entry = projectWorkflow(graph).edges.find((edge) => edge.role === 'entry')!;
    const disconnected = removeWorkflowEdge(graph, entry.id);
    expect(workflowScope(disconnected.graph, ['loop'])?.edges).toEqual([]);
    const connected = connectWorkflowNodes(disconnected.graph, {
      source: workflowViewId([], 'loop'),
      sourceHandle: 'each',
      target: workflowViewId(['loop'], 'same'),
    });
    expect(connected.error).toBeUndefined();
    expect(connected.graph).toEqual(graph);
    const returned = connectWorkflowNodes(graph, {
      source: workflowViewId(['loop'], 'same'),
      sourceHandle: 'next',
      target: workflowViewId([], 'loop'),
      targetHandle: 'return',
    });
    expect(returned.error).toBeUndefined();
    expect(returned.graph).toEqual(graph);
    expect(JSON.stringify(returned.graph)).not.toContain('sourceHandle');
  });

  it('deletes a body step with a single continuation by bridging it and retaining other nodes', () => {
    const graph = fixture();
    const body = graph.nodes[1]!.body!;
    body.nodes.push(node('tail'));
    body.edges.push({ source: 'same', target: 'tail', port: 'next' });
    const edited = removeWorkflowNode(graph, workflowViewId(['loop'], 'same'));
    expect(workflowScope(edited.graph, ['loop'])?.nodes.map((item) => item.id)).toEqual([
      'trigger',
      'tail',
    ]);
    expect(workflowScope(edited.graph, ['loop'])?.edges).toEqual([
      { source: 'trigger', target: 'tail', port: 'next' },
    ]);
    expect(edited.graph.nodes[2]).toEqual(graph.nodes[2]);
  });

  it('deleting a branch node keeps both configured branch subgraphs for explicit reconnection', () => {
    const graph = fixture();
    const body = graph.nodes[1]!.body!;
    body.nodes[1]!.kind = 'condition';
    body.nodes.push(node('yes'), node('no'));
    body.edges.push(
      { source: 'same', target: 'yes', port: 'true' },
      { source: 'same', target: 'no', port: 'false' },
    );
    const edited = removeWorkflowNode(graph, workflowViewId(['loop'], 'same'));
    expect(workflowScope(edited.graph, ['loop'])?.nodes.slice(1)).toEqual(body.nodes.slice(2));
    expect(workflowScope(edited.graph, ['loop'])?.edges).toEqual([]);
  });

  it('arranges nested scopes without changing graph identity, edges or config', () => {
    const graph = fixture();
    const arranged = arrangeWorkflow(graph);
    const withoutPositions = (value: WorkflowGraph): unknown => ({
      nodes: value.nodes.map(({ position: _position, body, ...item }) => ({
        ...item,
        ...(body ? { body: withoutPositions(body) } : {}),
      })),
      edges: value.edges,
    });
    expect(withoutPositions(arranged)).toEqual(withoutPositions(graph));
    const positions = projectWorkflow(arranged).nodes.map(
      (item) => `${item.position.x}:${item.position.y}`,
    );
    expect(new Set(positions).size).toBe(positions.length);
  });
});
