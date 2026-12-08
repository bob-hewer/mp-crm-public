import { z } from 'zod';
import { layoutSchema } from '@core/layouts/contracts';
import { aggregateOperationSchema } from '@core/presentation/aggregate';
import { fieldRuleKeys, fieldRulesSchema } from '@core/filters/field-rules';
import { recordOpeningSchema } from '@core/records/record-opening';
const disabled = z.object({ enabled: z.literal(false) });
export const kanbanSpecSchema = z.union([
  disabled,
  z.object({
    enabled: z.literal(true),
    statusField: z.string(),
    createInOptions: z.array(z.string()),
    columnOptions: z.array(z.string()).optional(),
    colorColumns: z.boolean().optional(),
    coloring: z.object({ mode: z.literal('field'), field: z.string() }).optional(),
    aggregate: z.object({ operation: aggregateOperationSchema, field: z.string() }).optional(),
  }),
]);
export const calendarSpecSchema = z.union([
  disabled,
  z.object({
    enabled: z.literal(true),
    defaultView: z.enum(['week', 'month', 'day', 'list']).default('week'),
    startHour: z.number().int().min(0).max(23).optional(),
    endHour: z.number().int().min(1).max(24).optional(),
    startField: z.string(),
    endField: z.string().optional(),
    durationField: z.string().optional(),
    point: z.boolean().optional(),
    cardFields: z.array(z.string()).max(30).optional(),
    allDayField: z.string().optional(),
    colorField: z.string().optional(),
  }),
]);
export const entityUiSchema = z.object({
  recordOpenMode: z.enum(['page', 'side_panel']),
  recordOpening: recordOpeningSchema.optional(),
  tasksEnabled: z.boolean().optional(),
  bookingEnabled: z.boolean().optional(),
  taskDeadlineField: z.string().optional(),
  schedule: calendarSpecSchema.options[1].optional(),
  globalCalendar: z.boolean().optional(),
  icon: z.string(),
  color: z.string(),
  recordViews: z.object({
    table: z.object({ enabled: z.literal(true) }),
    kanban: kanbanSpecSchema,
    calendar: calendarSpecSchema,
  }),
});
export const valueSchemaSchema = z
  .object({
    type: z.union([z.string(), z.array(z.string())]).optional(),
    default: z.unknown().optional(),
  })
  .passthrough();
export const fieldSchema = z.object({
  key: z.string(),
  labelKey: z.string().optional(),
  type: z.string(),
  required: z.boolean(),
  hidden: z.boolean().optional(),
  schedulePart: z.boolean().optional(),
  workflowService: z.object({ publishExternal: z.boolean().default(false) }).optional(),
  rules: fieldRulesSchema.optional(),
  rulesUnavailable: z.array(z.enum(fieldRuleKeys)).optional(),
  optionResolver: z.boolean().optional(),
  optionsUnavailable: z.boolean().optional(),
  editability: z.enum(['editable', 'read_only', 'api_only', 'read_only_after_create']),
  configuredEditability: z.enum(['editable', 'read_only', 'api_only', 'read_only_after_create']),
  computed: z.boolean(),
  previewInputs: z.array(z.string()).nullable(),
  clockDependent: z.boolean().optional(),
  storage: z.string(),
  resultType: z.string(),
  writable: z.boolean(),
  uiEditable: z.boolean(),
  copyable: z.boolean(),
  inlineEditable: z.boolean(),
  api: z.object({ read: z.boolean(), write: z.boolean() }),
  query: z.object({
    filter: z.boolean(),
    sort: z.boolean(),
    search: z.boolean(),
  }),
  presentation: z.object({
    create: z.boolean(),
    detail: z.boolean(),
    compact: z.boolean(),
    list: z.boolean(),
    layoutEditor: z.boolean(),
  }),
  config: z.record(z.string(), z.unknown()),
  showInFeed: z.boolean().optional(),
  filterOperators: z.array(z.string()),
  sortable: z.boolean(),
  searchable: z.boolean(),
  valueSchema: valueSchemaSchema.optional(),
  expressionRetypeAllowed: z.boolean().optional(),
});
export function isPolymorphicRelation(kind: string): boolean {
  return kind === 'polymorphic_to_one' || kind === 'polymorphic_to_many';
}

/** Only the forward endpoint carries typed identities; an inverse has one source type. */
export function isPolymorphicEndpoint(relation: { kind: string; direction: string }): boolean {
  return relation.direction === 'forward' && isPolymorphicRelation(relation.kind);
}

export const relationDescriptorSchema = z.object({
  sourceObject: z.string(),
  key: z.string(),
  field: z.string(),
  kind: z.string(),
  direction: z.enum(['forward', 'reverse']),
  relatedObjects: z.array(z.string()),
  cardinality: z.enum(['one', 'many']),
  sharedTags: z.boolean().optional(),
});
const valuesSchema = z.object({
  type: z.literal('object'),
  properties: z.record(z.string(), z.record(z.string(), z.unknown())),
  required: z.array(z.string()),
  additionalProperties: z.literal(false),
});
export const objectSchema = z
  .object({
    key: z.string(),
    objectId: z.string().optional(),
    persistence: z.string(),
    feedEnabled: z.boolean().optional(),
    titleField: z.string().nullable(),
    ownerField: z.string().nullish(),
    fields: z.array(fieldSchema),
    relations: z.array(relationDescriptorSchema),
    uniqueFieldSets: z.array(z.array(z.string())).optional(),
    ui: entityUiSchema,
    actions: z.record(z.string(), z.boolean()),
    policyRevision: z.number().int(),
    modelRevision: z.string(),
    schemaRevision: z.string(),
    detailLayout: layoutSchema.refine((layout) => layout.kind === 'detail').optional(),
    valuesSchemas: z.object({ read: valuesSchema, create: valuesSchema, patch: valuesSchema }),
  })
  .superRefine((object, context) => {
    if (object.detailLayout && object.detailLayout.entity !== object.key)
      context.addIssue({
        code: 'custom',
        path: ['detailLayout', 'entity'],
        message: 'Detail layout must belong to this object',
      });
  });
export const catalogueSchema = z.object({
  objects: z.array(objectSchema),
  administrator: z.boolean(),
  policyRevision: z.number().int(),
});
export type FieldDescriptor = z.infer<typeof fieldSchema>;
export type ObjectDescriptor = z.infer<typeof objectSchema>;
export type RelationDescriptor = z.infer<typeof relationDescriptorSchema>;
export type CalendarSpec = Extract<
  z.infer<typeof calendarSpecSchema>,
  {
    enabled: true;
  }
>;
export type KanbanSpec = Extract<
  z.infer<typeof kanbanSpecSchema>,
  {
    enabled: true;
  }
>;
