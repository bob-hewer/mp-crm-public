import { expect, it } from 'vitest';
import { bundleSchema } from '@platform/configuration/application/contracts';
import { newPipeline } from '@core/pipelines/pipeline-editing';

function portable() {
  const pipeline = newPipeline(1);
  pipeline.isDefault = true;
  pipeline.stages[1]!.effects = [{ field: 'closedAt', kind: 'now' }];
  const catalogId = crypto.randomUUID();
  return {
    formatVersion: 3 as const,
    entities: [],
    layouts: [],
    navigation: null,
    translations: {},
    catalogs: [
      {
        id: catalogId,
        key: 'stages',
        label: 'Стадии',
        active: true,
        owner: { kind: 'pipeline' as const, objectKey: 'Project', statusField: 'status' },
        items: pipeline.stages.map((stage) => ({
          id: crypto.randomUUID(),
          key: stage.key,
          label: stage.label,
          color: stage.color,
          order: stage.order,
          active: true,
        })),
      },
    ],
    pipelines: [
      {
        objectKey: 'Project',
        configuration: {
          statusField: 'status',
          pipelineField: 'pipeline',
          enteredAtField: 'stageEnteredAt',
          durationField: 'stageDuration',
          pipelines: [pipeline],
        },
      },
    ],
  };
}

it('roundtrips portable pipeline owners, stable identities, graph and typed effects without dropping them', () => {
  const source = portable();
  expect(bundleSchema.parse(JSON.parse(JSON.stringify(source)))).toEqual(source);
});

it('requires explicit owner payload in v3 and rejects accidentally downgraded owner bundles', () => {
  const source = portable();
  const { pipelines: _owners, ...missing } = source;
  expect(bundleSchema.safeParse(missing).success).toBe(false);
  expect(bundleSchema.safeParse({ ...source, formatVersion: 2 }).success).toBe(false);
  expect(bundleSchema.safeParse({ ...missing, formatVersion: 2 }).success).toBe(true);
});
