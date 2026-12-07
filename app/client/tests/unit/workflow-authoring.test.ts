import { describe, it, expect } from 'vitest';
import { emptyGraph, type WorkflowNode } from '../../src/platform/automations/application/graph';
import { graphIssues } from '../../src/platform/automations/application/graph-issues';
import { definitionSchema } from '../../src/platform/automations/application/workflows-api';
import {
  referenceOptions,
  compatible,
  expressionSources,
} from '../../src/platform/automations/application/reference-options';
import { object, field } from './fixtures';
describe('workflow authoring contracts', () => {
  it('keeps form result types for static keys with calculated labels', () => {
    const options = referenceOptions(
      [
        {
          id: 'form',
          kind: 'form',
          label: 'Form',
          position: { x: 0, y: 0 },
          config: {
            fields: [
              { key: 'amount', label: { $template: 'Amount {{ trigger.name }}' }, kind: 'decimal' },
              { key: { $ref: 'trigger.name' }, label: 'Variable', kind: 'short_text' },
            ],
          },
        },
      ],
      [],
      false,
    );
    expect(options.filter(({ value }) => value.startsWith('steps.form.'))).toEqual([
      { value: 'steps.form.amount', label: 'Form → amount', type: { kind: 'decimal' } },
    ]);
  });

  it('exposes restored record IDs and readable fields with their ordinary record types', () => {
    const options = referenceOptions(
      [
        {
          id: 'restored',
          kind: 'restore',
          label: 'Restored',
          position: { x: 0, y: 0 },
          config: { objectKey: 'WorkItem', recordId: 'saved-id' },
        },
      ],
      [object([field('name'), field('quantity', 'integer')])],
      false,
    );
    expect(options.find((item) => item.value === 'steps.restored.id')?.type).toEqual({
      kind: 'record_id',
      objects: ['WorkItem'],
    });
    expect(
      options.find((item) => item.value === 'steps.restored.values.quantity')?.type,
    ).toMatchObject({ kind: 'integer' });
    expect(
      compatible(options.find((item) => item.value === 'steps.restored.id')?.type, {
        kind: 'record_id',
        objects: ['OtherObject'],
      }),
    ).toBe(false);
  });
  it.each(['delete', 'restore', 'purge'] as const)(
    'decodes the distinct %s record event',
    (kind) => {
      const definition = definitionSchema.parse({
        name: 'Trash lifecycle',
        trigger: { kind, object_key: 'WorkItem', config: { event: {} } },
        graph: emptyGraph(),
      });
      expect(definition.trigger.kind).toBe(kind);
    },
  );
  it('decodes and validates restore through the ordinary record node contract', () => {
    const graph = emptyGraph();
    graph.nodes.push({
      id: 'restore',
      kind: 'restore',
      label: 'Restore',
      position: { x: 0, y: 100 },
      config: { recordId: { $ref: 'input.recordId' } },
    });
    graph.edges.push({ source: 'trigger', target: 'restore', port: 'next' });
    expect(graphIssues(graph)).toContain('Restore: выберите объект.');
    graph.nodes[1]!.config['objectKey'] = 'WorkItem';
    expect(
      definitionSchema.parse({ name: 'Restore', trigger: { kind: 'action' }, graph }).graph,
    ).toEqual(graph);
    expect(graphIssues(graph)).toEqual([]);
  });
  it('decodes domain definitions with omitted presentation and nullable bodies', () => {
    const result = definitionSchema.parse({
      name: 'Legacy draft',
      trigger: { kind: 'action' },
      graph: {
        nodes: [
          { id: 'start', kind: 'trigger', label: 'Start', body: null },
          { id: 'end', kind: 'end', label: 'End' },
        ],
        edges: [{ source: 'start', target: 'end' }],
      },
    });
    expect(result.graph.nodes[0]?.position).toEqual({ x: 0, y: 0 });
    expect(result.graph.nodes[0]?.body).toBeUndefined();
    expect(graphIssues(result.graph)).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('sourceHandle');
  });
  it('reports disconnected nodes and invalid references before publishing', () => {
    const graph = emptyGraph();
    graph.nodes.push({
      id: 'orphan',
      kind: 'approval',
      label: 'Orphan',
      config: {},
      position: { x: 0, y: 0 },
    });
    graph.nodes[1]!.config = { result: { $ref: 'steps.orphan.approved' } };
    expect(graphIssues(graph)).toHaveLength(2);
  });
  it('rejects unavailable dependencies inside expressions and templates', () => {
    const graph = emptyGraph();
    graph.nodes.push({
      id: 'end',
      kind: 'end',
      label: 'Конец',
      position: { x: 0, y: 0 },
      config: {},
    });
    graph.edges.push({ source: 'trigger', target: 'end', port: 'next' });
    graph.nodes[1]!.config = {
      result: { $expr: 'ref("steps.not-run.values.price") + 100' },
    };
    expect(graphIssues(graph)).toContain('Конец: выбран недоступный предыдущий шаг.');
    graph.nodes[1]!.config = { result: { $template: 'Цена: {{ steps.notRun.values.price }}' } };
    expect(graphIssues(graph)).toContain('Конец: выбран недоступный предыдущий шаг.');
    graph.nodes[1]!.config = { result: 'Литерал {{ steps.notRun.values.price }}' };
    expect(graphIssues(graph)).toEqual([]);
  });
  it('offers readable trigger aliases with metadata labels and no inaccessible fields', () => {
    const options = referenceOptions(
      [],
      [
        object([
          field('name'),
          field('price', 'decimal'),
          field('secret', 'short_text', { api: { read: false, write: false } }),
        ]),
      ],
      false,
      { kind: 'create', object_key: 'WorkItem', config: {} },
      undefined,
      {
        field: (_object: string, key: string) => (key === 'name' ? 'Название' : key),
        entity: () => 'Заказ',
      },
    );
    expect(options.find((item) => item.value === 'trigger.name')?.label).toBe('Триггер → Название');
    expect(options.find((item) => item.value === 'trigger.price')?.type).toEqual({
      kind: 'decimal',
    });
    expect(options.some((item) => item.value === 'trigger.secret')).toBe(false);
  });
  it('does not offer nonexistent single-record aliases for selection actions', () => {
    const options = referenceOptions([], [object()], false, {
      kind: 'action',
      object_key: 'WorkItem',
      config: { action: { scope: 'selection' } },
    });
    expect(options.some((item) => item.value.startsWith('trigger.'))).toBe(false);
    expect(options.some((item) => item.value.startsWith('input.record.'))).toBe(false);
    expect(options.find((item) => item.value === 'input.records')?.type).toMatchObject({
      kind: 'records',
      objects: ['WorkItem'],
      many: true,
    });
  });
  it('offers only readable fields and treats a query result as a collection', () => {
    const node: WorkflowNode = {
      id: 'read',
      kind: 'read',
      label: 'Read',
      position: { x: 0, y: 0 },
      config: { objectKey: 'WorkItem' },
    };
    const metadata = object([
      field('name'),
      field('secret', 'short_text', { api: { read: false, write: false } }),
    ]);
    expect(referenceOptions([node], [metadata], false).map((item) => item.value)).toContain(
      'steps.read.items',
    );
    node.config['recordId'] = 'record';
    const values = referenceOptions([node], [metadata], true).map((item) => item.value);
    expect(values).toContain('steps.read.values.name');
    expect(values).toContain('item');
    expect(values).not.toContain('steps.read.values.secret');
  });
});

describe('workflow value types', () => {
  it('filters all expression source lists by object identity, cardinality and polymorphic shape', () => {
    const candidates = [
      { value: 'user', label: 'User', type: { kind: 'record_id', objects: ['User'] } },
      { value: 'company', label: 'Company', type: { kind: 'record_id', objects: ['Company'] } },
      { value: 'users', label: 'Users', type: { kind: 'relation', objects: ['User'], many: true } },
      {
        value: 'poly',
        label: 'Polymorphic',
        type: { kind: 'relation', objects: ['User', 'Company'], polymorphic: true },
      },
      {
        value: 'polys',
        label: 'Polymorphic many',
        type: { kind: 'relation', objects: ['User', 'Company'], many: true, polymorphic: true },
      },
    ];
    expect(
      expressionSources(candidates, { kind: 'record_id', objects: ['User'] }).map(
        (source) => source.value,
      ),
    ).toEqual(['user']);
    expect(
      expressionSources(candidates, { kind: 'relation', objects: ['User'], many: true }).map(
        (source) => source.value,
      ),
    ).toEqual(['users']);
    expect(
      expressionSources(candidates, {
        kind: 'relation',
        objects: ['User', 'Company'],
        polymorphic: true,
      }).map((source) => source.value),
    ).toEqual(['poly']);
    expect(
      expressionSources(candidates, {
        kind: 'relation',
        objects: ['User', 'Company'],
        many: true,
        polymorphic: true,
      }).map((source) => source.value),
    ).toEqual(['polys']);
  });
  it('keeps numeric arithmetic operands and useful scalar template insertions available', () => {
    const candidates = [
      { value: 'count', label: 'Count', type: { kind: 'integer' } },
      { value: 'price', label: 'Price', type: { kind: 'decimal' } },
      { value: 'name', label: 'Name', type: { kind: 'short_text' } },
      { value: 'enabled', label: 'Enabled', type: { kind: 'boolean' } },
      { value: 'date', label: 'Date', type: { kind: 'datetime' } },
      { value: 'user', label: 'User ID', type: { kind: 'record_id', objects: ['User'] } },
      { value: 'rows', label: 'Rows', type: { kind: 'records', objects: ['User'], many: true } },
      { value: 'json', label: 'JSON', type: { kind: 'json' } },
      { value: 'input', label: 'Input' },
    ];
    expect(
      expressionSources(candidates, { kind: 'decimal' }).map((source) => source.value),
    ).toEqual(['count', 'price']);
    expect(expressionSources(candidates, { kind: 'text' }).map((source) => source.value)).toEqual([
      'count',
      'price',
      'name',
      'enabled',
      'date',
      'user',
    ]);
    expect(expressionSources(candidates, { kind: 'json' })).toEqual(candidates);
  });
  it('never treats text, booleans, collections or another entity as a compatible relation', () => {
    const relation = { kind: 'relation', objects: ['WorkItem'] };
    expect(compatible({ kind: 'short_text' }, { kind: 'integer' })).toBe(false);
    expect(compatible({ kind: 'short_text' }, relation)).toBe(false);
    expect(compatible({ kind: 'record_id', objects: ['Other'] }, relation)).toBe(false);
    expect(compatible({ kind: 'relation', objects: ['WorkItem'], many: true }, relation)).toBe(
      false,
    );
    expect(compatible({ kind: 'record_id', objects: ['WorkItem'] }, relation)).toBe(true);
    expect(compatible({ kind: 'currency' }, { kind: 'decimal' })).toBe(true);
    expect(compatible({ kind: 'short_text' }, { kind: 'decimal' })).toBe(false);
  });
  it('carries record identity and field types into a foreach body', () => {
    const options = referenceOptions(
      [],
      [object([field('quantity', 'integer')])],
      true,
      undefined,
      { kind: 'records', objects: ['WorkItem'], many: true },
    );
    expect(options.find((item) => item.value === 'item.id')?.type).toEqual({
      kind: 'record_id',
      objects: ['WorkItem'],
    });
    expect(options.find((item) => item.value === 'item.values.quantity')?.type).toEqual({
      kind: 'integer',
    });
  });
  it('offers a single typed User ID while iterating a relation collection', () => {
    const options = referenceOptions([], [], true, undefined, {
      kind: 'relation',
      objects: ['User'],
      many: true,
    });
    expect(
      compatible(options.find((item) => item.value === 'item')?.type, {
        kind: 'record_id',
        objects: ['User'],
      }),
    ).toBe(true);
  });
  it.each([
    ['string_array', 'short_text'],
    ['multi_enum', 'enum'],
    ['multi_url', 'url'],
  ])('unwraps %s into a scalar foreach item of type %s', (collection, scalar) => {
    const options = referenceOptions([], [], true, undefined, { kind: collection! });
    expect(options.find((item) => item.value === 'item')?.type).toEqual({ kind: scalar });
  });
});
