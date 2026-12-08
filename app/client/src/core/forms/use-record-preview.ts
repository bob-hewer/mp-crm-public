import {
  computed,
  inject,
  onScopeDispose,
  shallowRef,
  watch,
  type InjectionKey,
  type Ref,
} from 'vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { relatedDraftContext } from './related-drafts';
import type { GeneratedDraft } from '@core/records/records-api';
import { recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useViewActivity } from '@core/runtime/view-activity';
import { DraftPreviewController, type PreviewState } from './draft-preview-controller';
import { useLabels } from '@core/i18n/use-labels';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import {
  compileExpressionTemplate,
  previewExcelTemplate,
} from '@core/formulas/expression-template';
import { loadExcelExpressionEngine } from '@core/formulas/excel-expression';

export const recordPreviewContext = Symbol('Record preview') as InjectionKey<
  Readonly<Ref<PreviewState>>
>;

export interface DraftPreviewInput {
  key: string;
  revision: unknown;
  valid: boolean;
}

export function useRecordPreview(
  metadata: () => ObjectDescriptor,
  record: () => RecordEnvelope | undefined,
  draft: () => RecordValues | null,
  inputs: () => readonly DraftPreviewInput[],
  draftRecordId: () => string | undefined = () => undefined,
  generatedDraft: () => GeneratedDraft | undefined = () => undefined,
  draftIsReady: () => boolean = () => true,
) {
  const api = requireInjection(recordsPort);
  const scope = inject(relatedDraftContext, undefined);
  const graph = computed(() => {
    const parentDraft = scope?.parent();
    const relatedDrafts = scope?.children().filter((child) => child.recordId !== draftRecordId());
    return { ...(parentDraft && { parentDraft }), ...(relatedDrafts?.length && { relatedDrafts }) };
  });
  const labels = useLabels();
  const active = useViewActivity();
  const state = shallowRef<PreviewState>({ status: 'idle', values: {} });
  const controller = new DraftPreviewController((value) => {
    state.value = value;
  });
  const outputs = computed(() => metadata().fields.filter((field) => field.computed));
  const expressionFields = computed(() =>
    outputs.value.filter((field) => field.type === 'expression'),
  );
  const fields = computed(() => new Map(metadata().fields.map((field) => [field.key, field])));
  const excel = shallowRef<Awaited<ReturnType<typeof loadExcelExpressionEngine>>>();
  watch(
    () =>
      active() &&
      expressionFields.value.some((field) => typeof field.config['source'] === 'string'),
    async (needed) => {
      if (needed && !excel.value) {
        try {
          excel.value = await loadExcelExpressionEngine();
        } catch {
          /* The same expression is evaluated by the preview API. */
        }
      }
    },
    { immediate: true },
  );
  const localExpressions = computed(() => {
    return expressionFields.value.map((field) => ({
      field,
      render: compileExpressionTemplate(field, fields.value, Boolean(record())),
    }));
  });
  const dependencies = computed(() => {
    if (outputs.value.some((field) => field.previewInputs === null)) return null;
    return new Set(outputs.value.flatMap((field) => field.previewInputs ?? []));
  });
  let previous: readonly unknown[] = [];
  let identity: string | undefined;
  watch(
    () => {
      const entries = inputs();
      const relevant = entries.filter(
        (input) => !record() || dependencies.value === null || dependencies.value.has(input.key),
      );
      return [
        active(),
        metadata(),
        record()?.id,
        draftRecordId(),
        generatedDraft(),
        draftIsReady(),
        JSON.stringify(graph.value),
        record()?.version,
        // Virtual dependencies can change the projection without a version bump.
        record()?.values,
        effectiveZone(labels.timeZone.value),
        entries.every((input) => input.valid),
        ...relevant.flatMap((input) => [input.key, input.revision]),
      ];
    },
    (signature) => {
      if (
        signature.length === previous.length &&
        signature.every((item, index) => Object.is(item, previous[index]))
      )
        return;
      previous = signature;
      const nextIdentity = `${metadata().key}:${record()?.id ?? draftRecordId()}:${metadata().modelRevision}:${metadata().policyRevision}`;
      if (identity !== nextIdentity) {
        controller.reset();
        identity = nextIdentity;
      }
      const entries = inputs();
      const previewIdentity =
        !record() &&
        !!draftRecordId() &&
        (expressionFields.value.length > 0 ||
          dependencies.value === null ||
          dependencies.value.has('recordId'));
      if (
        !active() ||
        !draftIsReady() ||
        !outputs.value.length ||
        (!entries.length && !previewIdentity)
      ) {
        controller.reset();
        return;
      }
      if (entries.some((input) => !input.valid)) return controller.update(null);
      if (
        record() &&
        dependencies.value !== null &&
        !entries.some((input) => dependencies.value!.has(input.key))
      ) {
        controller.reset();
        return;
      }
      const key = metadata().key;
      const body = {
        ...graph.value,
        modelRevision: metadata().modelRevision,
        recordId: record()?.id,
        draftRecordId: record() ? undefined : draftRecordId(),
        expectedVersion: record()?.version,
        timeZone: effectiveZone(labels.timeZone.value),
      };
      controller.update(async (signal) => {
        // Compilation/copies happen only for the last draft after the quiet window.
        const values = draft();
        if (values === null) return null;
        if (!Object.keys(values).length && !previewIdentity) {
          controller.reset();
          return null;
        }
        return api.preview(key, { ...body, values }, signal);
      });
    },
    { immediate: true, flush: 'sync' },
  );
  onScopeDispose(() => controller.reset());
  return computed<PreviewState>(() => {
    if (state.value.status !== 'pending' || !localExpressions.value.length) return state.value;
    const values = draft();
    if (!values) return state.value;
    const current = record();
    const inputs = { ...current?.values, ...generatedDraft()?.values, ...values };
    const preview = { ...state.value.values };
    for (const { field, render } of localExpressions.value) {
      if (current && !Object.hasOwn(current.expressionNumbers ?? {}, field.key)) continue;
      const number = current
        ? current.expressionNumbers?.[field.key]
        : generatedDraft()?.expressionNumbers[field.key];
      const result = render?.(inputs, number, current?.createdAt);
      if (result === undefined && excel.value) {
        const local = previewExcelTemplate(
          excel.value,
          field,
          fields.value,
          Boolean(current),
          inputs,
          number,
          current?.createdAt,
        );
        if (local !== undefined) preview[field.key] = local;
      }
      if (result !== undefined) preview[field.key] = result;
    }
    return { ...state.value, values: preview };
  });
}
