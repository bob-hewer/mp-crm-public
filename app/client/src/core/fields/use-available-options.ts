import { translateUi } from '@core/i18n/ui-text';
import {
  computed,
  inject,
  ref,
  watch,
  type InjectionKey,
  type MaybeRefOrGetter,
  toValue,
} from 'vue';
import { useQuery } from '@tanstack/vue-query';
import type { RecordValues } from '@core/records/contracts';
import { sameValue } from '@core/records/value-equality';
import { fieldRuleContext } from '@core/forms/field-rule-context';
import { invalidRuleValue } from '@core/filters/field-rules';
import { usePipelineStageOptions } from '@core/pipelines/use-pipeline-stage-options';
import { enumOptions, type EnumOption } from './handlers/enum-handler';
import { optionsPort, type AvailableOptionItem } from './options-api';
import type { ControlProps } from './views/control-props';

export interface ChoiceOption extends EnumOption {
  disabled?: boolean;
  hint?: string;
}
type RuleContext = typeof fieldRuleContext extends InjectionKey<infer Context> ? Context : never;
const historicalHint = () => translateUi('fieldsTheSavedValueIsUnavailableForNewselections');
function projected(item: AvailableOptionItem): EnumOption {
  return {
    ...(item.itemId ? { id: item.itemId } : {}),
    key: item.key,
    label: item.label,
    order: item.order,
    active: item.active,
    ...(item.color ? { color: item.color } : {}),
    ...(item.icon ? { icon: item.icon } : {}),
    ...(item.description ? { description: item.description } : {}),
  };
}
function keys(input: string | boolean, multiple: boolean): string[] {
  if (!multiple) return typeof input === 'string' && input ? [input] : [];
  try {
    const value: unknown = JSON.parse(String(input));
    return Array.isArray(value)
      ? value.filter((key): key is string => typeof key === 'string')
      : [];
  } catch {
    return [];
  }
}

/** The field/draft owns inputs; Query owns remote choices and discards obsolete responses. */
export function useAvailableOptions(
  props: ControlProps,
  extra: MaybeRefOrGetter<readonly EnumOption[]> = [],
  purpose: 'select' | 'suggest' = 'select',
  contextOverride?: RuleContext,
) {
  const api = inject(optionsPort, undefined);
  const context = contextOverride ?? inject(fieldRuleContext, undefined);
  const metadata = computed(() => context?.metadata?.value);
  const objectKey = computed(() => props.objectKey ?? metadata.value?.key);
  const revision = computed(() => props.modelRevision ?? metadata.value?.modelRevision);
  const record = computed(() => context?.record?.value);
  const recordId = computed(() => props.recordId ?? record.value?.id);
  const version = computed(() => props.recordVersion ?? record.value?.version);
  const authoring = computed(
    () => props.optionsPurpose === 'authoring' || props.optionsPurpose === 'default',
  );
  const filtering = computed(() => props.optionsPurpose === 'filter');
  const unavailable = computed(
    () => 'optionsUnavailable' in props.field && props.field.optionsUnavailable === true,
  );
  const resolvedCurrent = ref<string[]>([]);
  const remote = computed(() => {
    const config = props.field.config;
    return (
      !authoring.value &&
      !filtering.value &&
      (('optionResolver' in props.field && props.field.optionResolver === true) ||
        (config['optionSource'] as { kind?: string } | undefined)?.kind === 'catalog' ||
        (Array.isArray(config['optionRules']) && config['optionRules'].length > 0))
    );
  });
  // Existing servers expose pipelineRole before the shared resolver is installed.
  // Once the published source references its catalog, only the common owner runs.
  const legacy = usePipelineStageOptions(
    () =>
      remote.value || authoring.value || filtering.value
        ? { ...props.field, config: { ...props.field.config, pipelineRole: undefined } }
        : props.field,
    objectKey,
    recordId,
    () => props.input,
  );
  const all = computed(() => [
    ...new Map(
      [...enumOptions(props.field.config), ...toValue(extra)].map((item) => [item.key, item]),
    ).values(),
  ]);
  const selectedKeys = computed(() => keys(props.input, props.field.resultType === 'multi_enum'));
  const dependencyKeys = computed(() => {
    const found = new Set([props.field.key, ...resolvedCurrent.value]);
    function visit(value: unknown): void {
      if (Array.isArray(value)) {
        value.forEach(visit);
        return;
      }
      if (!value || typeof value !== 'object') return;
      const node = value as Record<string, unknown>;
      if (typeof node['field'] === 'string') found.add(node['field']);
      if (typeof node['$field'] === 'string' && !node['$field'].includes('.'))
        found.add(node['$field']);
      Object.values(node).forEach(visit);
    }
    const rules = props.field.config['optionRules'];
    if (Array.isArray(rules))
      for (const rule of rules) {
        if (rule && typeof rule === 'object' && rule.input !== 'persisted') visit(rule.conditions);
      }
    // Creation model selection also belongs to the managed option provider.
    if (props.field.config['pipelineRole'] === 'status') {
      const model = metadata.value?.fields.find(
        (field) => field.config['pipelineRole'] === 'model',
      );
      if (model) found.add(model.key);
    }
    return found;
  });
  const draftRecordId = computed(() =>
    recordId.value ? undefined : context?.draftRecordId?.value,
  );
  const invalid = computed(() =>
    [...dependencyKeys.value].some((key) => context?.values.value[key] === invalidRuleValue),
  );
  const values = computed<RecordValues>(() => {
    const current = context?.values.value ?? {};
    const persisted = context?.persisted?.value ?? record.value?.values ?? {};
    const result: RecordValues = {};
    for (const key of dependencyKeys.value) {
      const value = current[key];
      const field = metadata.value?.fields.find((field) => field.key === key);
      if (
        key !== 'recordId' &&
        field?.type !== 'uuid' &&
        field?.type !== 'auto_number' &&
        Object.hasOwn(current, key) &&
        value !== invalidRuleValue &&
        value !== undefined &&
        !sameValue(value, persisted[key])
      )
        result[key] = value;
    }
    if (purpose === 'select') {
      const own =
        props.field.resultType === 'multi_enum'
          ? selectedKeys.value
          : (selectedKeys.value[0] ?? null);
      if (!sameValue(own, persisted[props.field.key])) result[props.field.key] = own;
    }
    return result;
  });
  const enabled = computed(
    () =>
      remote.value &&
      Boolean(api && objectKey.value && revision.value) &&
      !props.disabled &&
      !props.dormant &&
      !invalid.value &&
      !unavailable.value &&
      context?.draftReady?.value !== false &&
      (!recordId.value || Boolean(version.value)),
  );
  const query = useQuery({
    queryKey: computed(() => [
      'records',
      objectKey.value,
      'options',
      props.field.key,
      recordId.value,
      draftRecordId.value,
      version.value,
      revision.value,
      metadata.value?.policyRevision,
      purpose,
      values.value,
    ]),
    enabled,
    queryFn: async ({ signal }) => {
      const result = await api!.resolve(
        objectKey.value!,
        props.field.key,
        {
          modelRevision: revision.value!,
          ...(recordId.value ? { recordId: recordId.value, expectedVersion: version.value! } : {}),
          ...(draftRecordId.value ? { draftRecordId: draftRecordId.value } : {}),
          values: values.value,
          purpose,
        },
        signal,
      );
      // Existing live interests/invalidation read the common object dependency projection.
      return { result, dependencies: result.dependencies.related };
    },
  });
  watch(
    () => query.data.value?.result.dependencies.current,
    (value) => {
      if (value && !sameValue(resolvedCurrent.value, value)) resolvedCurrent.value = [...value];
    },
  );
  const available = computed(() => {
    if (remote.value)
      return query.error.value
        ? []
        : (query.data.value?.result.items.filter((item) => item.selectable).map(projected) ?? []);
    const source = legacy.managed.value ? legacy.options.value : all.value;
    return source.filter(
      (item) => props.optionsPurpose === 'authoring' || filtering.value || item.active !== false,
    );
  });
  const unmatched = computed(() =>
    selectedKeys.value.filter((key) => !available.value.some((item) => item.key === key)),
  );
  const historical = computed(() =>
    remote.value && (!query.data.value || query.error.value) ? [] : unmatched.value,
  );
  const display = computed(() => {
    const selected = query.data.value?.result.selected.map(projected) ?? [];
    return [
      ...new Map(
        [...all.value, ...selected, ...available.value].map((item) => [item.key, item]),
      ).values(),
    ];
  });
  const options = computed<ChoiceOption[]>(() => [
    ...available.value,
    ...unmatched.value.map((key) => ({
      ...(display.value.find((item) => item.key === key) ?? { key, label: key }),
      disabled: true,
      hint: historical.value.includes(key) ? historicalHint() : undefined,
    })),
  ]);
  const error = computed(() => {
    if (!remote.value) return legacy.error.value;
    if (props.disabled || props.dormant) return undefined;
    if (unavailable.value)
      return new Error(translateUi('fieldsAvailableOptionsDependOnInaccessibleData'));
    if (!api) return new Error(translateUi('fieldsTheOptionServiceIsNotConnected'));
    if (invalid.value)
      return new Error(translateUi('fieldsCorrectTheFieldThatDeterminesTheAvailable'));
    return query.error.value ?? undefined;
  });
  const pending = computed(() =>
    remote.value ? enabled.value && query.isPending.value : legacy.pending.value,
  );
  return { all: display, available, options, historical, pending, error, remote, query };
}
