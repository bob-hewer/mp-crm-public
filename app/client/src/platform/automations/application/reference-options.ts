import { translateUi } from '@core/i18n/ui-text';
import {
  isPolymorphicEndpoint,
  type FieldDescriptor,
  type ObjectDescriptor,
} from '@core/metadata/contracts';
import { authoredHumanFieldSchema, type AuthoredHumanField } from './human-tasks-api';
import { fieldReferenceTarget } from '@core/metadata/field-reference';
import type { ActionRecord, WorkflowDefinition } from './workflows-api';
import { workflowValueType } from './workflow-expression';
import type { WorkflowNode, WorkflowGraph } from './graph';
import { compatible, type ReferenceOption, type ValueType } from './workflow-value-types';
export { compatible, type ReferenceOption, type ValueType } from './workflow-value-types';
function humanType(field: AuthoredHumanField): ValueType {
  if (field.kind === 'collection')
    return {
      kind: 'json',
      many: true,
      columns: field.columns?.flatMap((column) =>
        typeof column.key === 'string'
          ? [
              {
                key: column.key,
                label: typeof column.label === 'string' ? column.label : column.key,
                type: humanType(column),
              },
            ]
          : [],
      ),
    };
  if (field.kind === 'relation' || field.kind === 'relation_many')
    return {
      kind: 'relation',
      objects: field.allowedObjects,
      many: field.kind === 'relation_many',
      polymorphic: field.allowedObjects.length > 1,
    };
  return { kind: field.kind };
}
export function parentLoopReferences(sources: ReferenceOption[], label: string): ReferenceOption[] {
  return sources
    .filter(({ value }) =>
      ['item', 'index', 'currentRecord', 'parent'].includes(value.split('.')[0]!),
    )
    .map((option) => ({
      ...option,
      value: `parent.${option.value}`,
      label: `${label} → ${option.label}`,
    }));
}

export interface ReferenceLabels {
  field(objectKey: string, fieldKey: string, defaultLabelKey?: string): string;
  entity(objectKey: string): string;
}
/** Resolve editor sources from the same catalogue as publication; the draft keeps only actionId. */
export function resolveActionTrigger(
  trigger: WorkflowDefinition['trigger'],
  actions: readonly ActionRecord[],
): WorkflowDefinition['trigger'] {
  if (trigger.kind !== 'action' || !trigger.config['actionId']) return trigger;
  const action = actions.find((item) => item.id === trigger.config['actionId']);
  const config = { ...trigger.config };
  delete config['action'];
  if (action) config['action'] = action.definition;
  return {
    ...trigger,
    object_key:
      typeof action?.definition['object_key'] === 'string' ? action.definition['object_key'] : null,
    config,
  };
}
export function fieldType(field: FieldDescriptor, object: ObjectDescriptor): ValueType {
  const referenceTarget = fieldReferenceTarget(field);
  if (referenceTarget) return { kind: 'record_id', objects: [referenceTarget] };
  const relation = object.relations.find((item) => item.field === field.key);
  return relation
    ? {
        kind: 'relation',
        objects: relation.relatedObjects,
        many: relation.cardinality === 'many',
        polymorphic: isPolymorphicEndpoint(relation),
      }
    : { kind: field.computed ? field.resultType : field.type };
}
/** The picker and completion share this list; validation still uses the full catalogue. */
export function expressionSources(
  sources: readonly ReferenceOption[],
  expected?: ValueType,
): ReferenceOption[] {
  if (!expected || expected.kind === 'json') return [...sources];
  const numeric = ['number', 'integer', 'decimal', 'currency'];
  const text = ['text', 'short_text', 'long_text', 'url', 'email', 'phone', 'uuid', 'auto_number'];
  const collections = [
    'record',
    'records',
    'json',
    'array',
    'string_array',
    'multi_enum',
    'multi_url',
    'multi_email',
    'multi_phone',
  ];
  return sources.filter(({ type }) => {
    if (!type) return false;
    if (['record_id', 'relation'].includes(expected.kind)) return compatible(type, expected);
    if (!expected.many && numeric.includes(expected.kind))
      return !type.many && !type.polymorphic && numeric.includes(type.kind);
    if (!expected.many && text.includes(expected.kind))
      return !type.many && !type.polymorphic && !collections.includes(type.kind);
    return compatible(type, expected);
  });
}
function iterationResult(body: WorkflowGraph, objects: ObjectDescriptor[]): ValueType {
  const unknown = { kind: 'json', many: true };
  if (
    body.nodes.some(
      (node) =>
        node.kind === 'condition' &&
        body.edges.filter((edge) => edge.source === node.id).length !== 2,
    )
  )
    return unknown;
  const leaves = body.nodes.filter((node) => !body.edges.some((edge) => edge.source === node.id));
  if (!leaves.length || leaves.some((node) => node.kind !== 'end')) return unknown;
  const sources = referenceOptions(body.nodes, objects, true);
  const types = leaves.map((node) => workflowValueType(node.config['result'], sources));
  const first = types[0];
  return first &&
    !first.many &&
    types.every((type) => type && compatible(type, first) && compatible(first, type))
    ? { ...first, many: true }
    : unknown;
}
export function referenceOptions(
  sources: WorkflowNode[],
  objects: ObjectDescriptor[],
  nested: boolean,
  trigger?: WorkflowDefinition['trigger'],
  itemType?: ValueType,
  labels?: ReferenceLabels,
  enclosing: ReferenceOption[] = [],
): ReferenceOption[] {
  const result: ReferenceOption[] = [
    { value: 'input', label: translateUi('automationsInputData') },
  ];
  const add = (value: string, label: string, type?: ValueType) => {
    if (!result.some((item) => item.value === value)) result.push({ value, label, type });
  };
  const record = (root: string, label: string, key: unknown, flat = false, relations = true) => {
    const object = objects.find((item) => item.key === key);
    add(root, label, { kind: 'record', objects: object ? [object.key] : [] });
    if (!object) return;
    add(`${root}.id`, translateUi('automationsValue1Record', label), {
      kind: 'record_id',
      objects: [object.key],
    });
    for (const [key, title, kind] of [
      ['version', translateUi('automationsRecordVersion'), 'integer'],
      ['objectKey', translateUi('object'), 'short_text'],
      ['modelRevision', translateUi('automationsModelVersion'), 'short_text'],
      ['deletedAt', translateUi('automationsDeletionDate'), 'datetime'],
    ])
      add(`${root}.${key}`, translateUi('automationsValue1SystemFieldsValue2', label, title), {
        kind: kind!,
      });
    for (const field of object.fields)
      if (
        field.api.read &&
        (relations || !object.relations.some((relation) => relation.field === field.key))
      )
        add(
          `${root}.${flat || field.storage === 'envelope' ? '' : 'values.'}${field.key}`,
          `${label} → ${field.workflowService ? translateUi('automationsServiceFields') + ' → ' : ''}${labels?.field(object.key, field.key, field.labelKey) ?? field.key}`,
          fieldType(field, object),
        );
    if (!relations) return;
    for (const endpoint of object.relations) {
      const field = object.fields.find((item) => item.key === endpoint.field);
      const target = objects.find((item) => item.key === endpoint.relatedObjects[0]);
      if (
        !field?.api.read ||
        !target?.actions.read ||
        target.key === object.key ||
        isPolymorphicEndpoint(endpoint) ||
        endpoint.relatedObjects.length !== 1
      )
        continue;
      const prefix =
        root + '.' + (flat || field.storage === 'envelope' ? '' : 'values.') + field.key;
      const heading =
        label + ' → ' + (labels?.field(object.key, field.key, field.labelKey) ?? field.key);
      add(prefix + '.id', translateUi('automationsValue1Record', heading), {
        kind: 'record_id',
        objects: [target.key],
        many: endpoint.cardinality === 'many',
      });
      for (const child of target.fields) {
        if (!child.api.read || target.relations.some((relation) => relation.field === child.key))
          continue;
        const type = fieldType(child, target);
        if (
          endpoint.cardinality === 'many' &&
          [
            'array',
            'records',
            'string_array',
            'multi_enum',
            'multi_phone',
            'multi_email',
            'multi_url',
          ].includes(type.kind)
        )
          continue;
        add(
          prefix + '.' + child.key,
          heading + ' → ' + (labels?.field(target.key, child.key, child.labelKey) ?? child.key),
          endpoint.cardinality === 'many' ? { ...type, many: true } : type,
        );
      }
    }
  };
  if (trigger?.kind === 'subworkflow' && Array.isArray(trigger.config['inputs'])) {
    for (const field of trigger.config['inputs']) {
      if (typeof field?.name !== 'string') continue;
      if (field.kind === 'record') record(`input.${field.name}`, field.name, field.objectKey);
      else add(`input.${field.name}`, field.name, { kind: String(field.kind ?? 'json') });
    }
  }
  if (trigger?.object_key) {
    const action = trigger.config['action'];
    const scope =
      action && typeof action === 'object' && !Array.isArray(action)
        ? 'scope' in action
          ? action.scope
          : 'target' in action
            ? action.target
            : undefined
        : undefined;
    if (trigger.kind !== 'action' || scope === 'record')
      record(
        'trigger',
        translateUi('automationsTrigger'),
        trigger.object_key,
        true,
        trigger.kind !== 'purge',
      );
    if (trigger.kind !== 'action' || scope === 'record')
      add('input.recordId', translateUi('automationsTriggerRecord'), {
        kind: 'record_id',
        objects: [trigger.object_key],
      });
    if (trigger.kind === 'action') {
      if (scope === 'record')
        record('input.record', translateUi('automationsActionSelectedRecord'), trigger.object_key);
      if (scope === 'record' || scope === 'selection' || scope === 'object')
        add('input.records', translateUi('automationsActionSelectedRecords'), {
          kind: 'records',
          objects: [trigger.object_key],
          many: true,
        });
    }
  }
  if (nested) {
    for (const option of enclosing) add(option.value, option.label, option.type);
    if (
      itemType?.many &&
      ['relation', 'record_id'].includes(itemType.kind) &&
      itemType.objects?.length === 1
    )
      record(
        'currentRecord',
        labels?.entity?.(itemType.objects[0]!) ?? translateUi('filtersCurrentRecord'),
        itemType.objects[0],
      );
    if (itemType?.kind === 'records')
      record('item', translateUi('filtersCurrentRecord'), itemType.objects?.[0]);
    else {
      const scalarKinds: Readonly<Record<string, string>> = {
        string_array: 'short_text',
        multi_enum: 'enum',
        multi_url: 'url',
        multi_email: 'email',
        multi_phone: 'phone',
      };
      const scalarKind = itemType && scalarKinds[itemType.kind];
      add(
        'item',
        translateUi('automationsCurrentItem'),
        scalarKind
          ? { kind: scalarKind }
          : itemType?.many
            ? { ...itemType, many: false }
            : itemType,
      );
    }
    for (const column of itemType?.columns ?? [])
      add(`item.${column.key}`, column.label, column.type);
    add('index', translateUi('automationsIterationNumber'), { kind: 'integer' });
  }
  for (const node of sources) {
    if (node.kind === 'trigger') continue;
    const root = `steps.${node.id}`;
    if (['create', 'update', 'read', 'restore'].includes(node.kind)) {
      if (node.kind === 'read' && !node.config['recordId']) {
        add(`${root}.items`, translateUi('automationsValue1RecordList', node.label), {
          kind: 'records',
          objects: [String(node.config['objectKey'])],
          many: true,
        });
        add(`${root}.total`, translateUi('automationsValue1Count', node.label), {
          kind: 'integer',
        });
      } else {
        record(root, node.label, node.config['objectKey']);
        if (node.kind === 'read')
          add(
            `${root}.workflowContext.pendingRequests`,
            translateUi('automationsValue1SystemFieldsOpenRequests', node.label),
            { kind: 'integer' },
          );
      }
    } else {
      add(
        root,
        translateUi('automationsValue1FullResult', node.label),
        node.kind === 'foreach' && node.body ? iterationResult(node.body, objects) : undefined,
      );
      if (node.kind === 'condition') {
        const resultOption = result.find((item) => item.value === root);
        if (resultOption) resultOption.type = { kind: 'boolean' };
      }
      if (['delete', 'relate', 'unrelate'].includes(node.kind)) {
        add(`${root}.id`, translateUi('automationsValue1Record', node.label), {
          kind: 'record_id',
          objects: [String(node.config['objectKey'])],
        });
        add(`${root}.objectKey`, translateUi('automationsValue1Object', node.label), {
          kind: 'short_text',
        });
        add(`${root}.version`, translateUi('automationsValue1RecordVersion', node.label), {
          kind: 'integer',
        });
        add(
          `${root}.${node.kind === 'delete' ? 'deleted' : 'changed'}`,
          translateUi('automationsValue1ChangeApplied', node.label),
          { kind: 'boolean' },
        );
      }
      if (node.kind === 'http') {
        add(`${root}.status`, translateUi('automationsValue1HTTPStatus', node.label), {
          kind: 'integer',
        });
        add(`${root}.body`, translateUi('automationsValue1ResponseBody', node.label), {
          kind: 'json',
        });
        add(`${root}.contentType`, translateUi('automationsValue1ContentType', node.label), {
          kind: 'short_text',
        });
      }
      if (node.kind === 'approval') {
        add(`${root}.approved`, translateUi('automationsValue1Approved', node.label), {
          kind: 'boolean',
        });
        add(`${root}.comment`, translateUi('automationsValue1Comment', node.label), {
          kind: 'long_text',
        });
      }
      if (['approval', 'form'].includes(node.kind) && Array.isArray(node.config['fields']))
        for (const field of node.config['fields']) {
          const parsed = authoredHumanFieldSchema.safeParse(field);
          if (parsed.success && typeof parsed.data.key === 'string') {
            const { key, label } = parsed.data;
            add(
              `${root}.${key}`,
              `${node.label} → ${typeof label === 'string' ? label : key}`,
              humanType(parsed.data),
            );
          }
        }
    }
  }
  return result;
}
