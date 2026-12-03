import { describe, expect, it } from 'vitest';
import { connectionPath } from '../../src/platform/automations/application/connection-path';
import { emptyGraph } from '../../src/platform/automations/application/graph';
import { graphIssues } from '../../src/platform/automations/application/graph-issues';
describe('workflow connections', () => {
  it('keeps forward connections cubic and reroutes backwards links around nodes', () => {
    const sourceBounds = { x: 0, y: 0, width: 236, height: 76 };
    const forward = connectionPath({
      sourceX: 118,
      sourceY: 76,
      targetX: 418,
      targetY: 230,
      sourceBounds,
      targetBounds: { x: 300, y: 230, width: 236, height: 76 },
    });
    expect(forward).toContain(' C ');
    const backward = connectionPath({
      sourceX: 118,
      sourceY: 76,
      targetX: 118,
      targetY: -180,
      sourceBounds,
      targetBounds: { x: 0, y: -180, width: 236, height: 76 },
    });
    expect(backward).toContain(' Q ');
    expect(backward).not.toContain(' C ');
  });
  it('accepts a terminal trigger and a terminal effect without an end node', () => {
    const graph = emptyGraph();
    expect(graphIssues(graph)).toEqual([]);
    graph.nodes.push({
      id: 'last',
      kind: 'approval',
      label: 'Last',
      config: {},
      position: { x: 0, y: 200 },
    });
    graph.edges.push({ source: 'trigger', target: 'last', port: 'next' });
    expect(graphIssues(graph)).toEqual([]);
  });
});
