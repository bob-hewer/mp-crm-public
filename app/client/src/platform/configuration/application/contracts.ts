import { calendarSpecSchema } from '@core/metadata/contracts';
import { recordOpeningSchema } from '@core/records/record-opening';
import { z } from 'zod';
import { layoutSchema } from '@core/layouts/contracts';
import { linkedConditionsSchema } from '@core/filters/conditions-schema';
import { fieldRuleConditionsSchema, fieldRulesSchema } from '@core/filters/field-rules';
import { expressionSource } from '@core/formulas/expression-source';
import { catalogSchema } from './catalogs';
import { pipelineConfigurationSchema } from '@core/pipelines/pipelines-api';

export const fieldSourceSchema = z
  .object({
    type: z.string(),
    required: z.boolean().optional(),
    hidden: z.boolean().optional(),
    workflowService: z.object({ publishExternal: z.boolean().default(false) }).optional(),
    rules: fieldRulesSchema
      .extend({
        validation: z
          .object({
            invalidWhen: linkedConditionsSchema.min(1),
            relatedObject: z.string().min(1).optional(),
            onEnter: fieldRuleConditionsSchema.optional(),
            message: z.string().trim().min(1).max(512),
          })
          .strict()
          .optional(),
      })
      .optional(),
    showInFeed: z.boolean().optional(),
    archived: z.boolean().optional(),
    deleted: z.boolean().optional(),
    editability: z.enum(['editable', 'read_only', 'api_only', 'read_only_after_create']).optional(),
    storage: z.enum(['column', 'virtual', 'relation', 'envelope']).optional(),
    source: z.literal('user').optional(),
    defaultValue: z.unknown().optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    formula: z.object({ enabled: z.boolean(), expression: expressionSource }).optional(),
  })
  .passthrough();

export const relationSourceSchema = z
  .object({
    kind: z.enum([
      'one_to_one',
      'one_to_many',
      'many_to_one',
      'many_to_many',
      'polymorphic_to_one',
      'polymorphic_to_many',
    ]),
    sourceField: z.string(),
    target: z.string().optional(),
    targetKey: z.string().nullable().optional(),
    targetField: z.string().optional(),
    targetEndpoints: z
      .record(z.string(), z.object({ key: z.string(), field: z.string() }).strict())
      .optional(),
    inverseGeneration: z.enum(['auto', 'none']).optional(),
    allowedTargets: z.array(z.string()).optional(),
    archived: z.boolean().optional(),
    deleted: z.boolean().optional(),
  })
  .passthrough();

const viewUiSchema = z
  .object({
    recordOpenMode: z.enum(['page', 'side_panel']).optional(),
    recordOpening: recordOpeningSchema.optional(),
    tasksEnabled: z.boolean().optional(),
    bookingEnabled: z.boolean().optional(),
    taskDeadlineField: z.string().optional(),
    globalCalendar: z.boolean().optional(),
    schedule: z
      .object({
        mapping: calendarSpecSchema.options[1].passthrough(),
        managed: z.boolean(),
        deadlineManaged: z.boolean().optional(),
        standalone: z.boolean(),
        archived: z.boolean(),
      })
      .optional(),
    icon: z.string().optional(),
    color: z.string().optional(),
    navigation: z
      .object({
        visible: z.boolean().optional(),
        folder: z.string().optional(),
        order: z.number().optional(),
      })
      .optional(),
    recordViews: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export const entitySourceSchema = z
  .object({
    formatVersion: z.literal(2),
    key: z.string(),
    titleField: z.string(),
    serviceManaged: z.boolean().optional(),
    feedEnabled: z.boolean().optional(),
    persistence: z.enum(['system', 'physical']).optional(),
    archived: z.boolean().optional(),
    deleted: z.boolean().optional(),
    fields: z.record(z.string(), fieldSourceSchema),
    relations: z.record(z.string(), relationSourceSchema).optional(),
    indexes: z
      .array(
        z
          .object({
            key: z.string(),
            fields: z.array(z.string()),
            unique: z.boolean().optional(),
            method: z.enum(['btree', 'gin_trgm']).optional(),
          })
          .passthrough(),
      )
      .optional(),
    access: z
      .object({
        ownerField: z.string().optional(),
        groupField: z.string().optional(),
      })
      .optional(),
    ui: viewUiSchema.optional(),
  })
  .passthrough();

export const navigationSourceSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['folder', 'section', 'object', 'link']),
  label: z.string(),
  parentId: z.string().uuid().nullable(),
  objectKey: z.string().optional(),
  target: z.string().optional(),
  icon: z.string().optional(),
  color: z
    .string()
    .regex(/^#[a-f0-9]{6}$/i)
    .optional(),
});

export const translationSourceSchema = z.object({
  common: z.record(z.string(), z.string()),
  entities: z.record(
    z.string(),
    z.object({
      singular: z.string().optional(),
      plural: z.string().optional(),
      fields: z.record(z.string(), z.string()),
    }),
  ),
});

const bundleFields = {
  entities: z.array(entitySourceSchema),
  layouts: z.array(layoutSchema),
  navigation: z.array(navigationSourceSchema).nullable(),
  translations: z.record(z.string(), translationSourceSchema),
};
export const bundleSchema = z.discriminatedUnion('formatVersion', [
  z.object({
    formatVersion: z.literal(1),
    ...bundleFields,
    catalogs: z.undefined().optional(),
    pipelines: z.undefined().optional(),
  }),
  z.object({
    formatVersion: z.literal(2),
    ...bundleFields,
    catalogs: z.array(catalogSchema),
    pipelines: z.undefined().optional(),
  }),
  z.object({
    formatVersion: z.literal(3),
    ...bundleFields,
    catalogs: z.array(catalogSchema),
    pipelines: z.array(
      z.object({ objectKey: z.string(), configuration: pipelineConfigurationSchema }),
    ),
  }),
  z.object({
    formatVersion: z.literal(4),
    ...bundleFields,
    preferences: z.record(z.string(), z.unknown()),
    workflows: z
      .array(z.object({ id: z.uuid(), name: z.string(), draft: z.record(z.string(), z.unknown()) }))
      .optional(),
    workflowActions: z
      .array(z.object({ id: z.uuid(), definition: z.record(z.string(), z.unknown()) }))
      .optional(),
    catalogs: z.array(catalogSchema),
    pipelines: z.array(
      z.object({ objectKey: z.string(), configuration: pipelineConfigurationSchema }),
    ),
  }),
]);

export const exportSchema = z.object({
  revision: z.string(),
  bundle: bundleSchema,
});
export const planSchema = z.object({
  baseRevision: z.string(),
  sourceDigest: z.string(),
  plan: z.record(z.string(), z.unknown()),
  applied: z.literal(false),
});
export const publicationSchema = z.object({
  revision: z.string(),
  sourceDigest: z.string(),
  changed: z.boolean(),
  applied: z.literal(true),
  bundle: bundleSchema.optional(),
});
const fieldSettingsPolicySchema = z.object({
  override: z.boolean().optional(),
  allowedPaths: z.array(z.string()),
  visible: z.boolean().optional(),
  editor: z.boolean().optional(),
  archive: z.boolean().optional(),
  delete: z.boolean().optional(),
});
export const editorSchema = z.object({
  managedFactoryFields: z.record(z.string(), z.array(z.string())).optional(),
  envelopeFields: z.record(z.string(), fieldSourceSchema),
  objectSettingsPolicy: z.record(z.string(), fieldSettingsPolicySchema).optional(),
  relationSettingsPolicy: z
    .record(z.string(), z.record(z.string(), fieldSettingsPolicySchema))
    .optional(),
  protectedRelations: z.record(z.string(), z.array(z.string())).optional(),
  fieldSettingsPolicy: z.record(z.string(), z.record(z.string(), fieldSettingsPolicySchema)),
  formatVersion: z.number(),
  types: z.array(z.object({ key: z.string(), formula: z.boolean() }).passthrough()),
  derivedTypes: z.array(z.string()),
  relationKinds: z.array(z.string()),
  editability: z.array(z.string()),
  layouts: z.array(z.string()),
  publication: z.record(z.string(), z.unknown()),
});

export const viewFieldOptionsSchema = z.object({
  kanban: z.object({ statusField: z.array(z.string()) }),
  calendar: z.object({
    startField: z.array(z.string()),
    endField: z.array(z.string()),
    durationField: z.array(z.string()),
    allDayField: z.array(z.string()),
    colorField: z.array(z.string()),
  }),
});

export type ConfigurationBundle = z.infer<typeof bundleSchema>;
export type EntitySource = z.infer<typeof entitySourceSchema>;
export type FieldSource = z.infer<typeof fieldSourceSchema>;
export type RelationSource = z.infer<typeof relationSourceSchema>;
export type NavigationSource = z.infer<typeof navigationSourceSchema>;
export type PreparedPlan = z.infer<typeof planSchema>;
export type EditorCapabilities = z.infer<typeof editorSchema>;
export type FieldSettingsPolicy = z.infer<typeof fieldSettingsPolicySchema>;
export { cloneJson } from '@core/value/clone-json';

export interface LifecycleTarget {
  objectKey: string;
  kind: 'object' | 'field' | 'relation';
  key: string;
}
export type LifecycleOperation = 'archive' | 'restore' | 'soft' | 'hard';
export const lifecycleSchema = publicationSchema.extend({
  bundle: bundleSchema,
});
