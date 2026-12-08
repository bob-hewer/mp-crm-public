import { computed, inject, reactive, shallowReactive, type InjectionKey } from 'vue';
import { ApiError } from '@core/http/errors';
import { useLabels } from '@core/i18n/use-labels';
import { pageValidationIssues } from '@core/ui/page-validation';
import { usePageMessage } from '@core/ui/page-messages';

interface FieldIssue {
  field: string | null;
  text: string;
}

export const recordValidationContext = Symbol('Record field validation') as InjectionKey<
  ReturnType<typeof useRecordValidation>
>;

/** One draft owns its rejected fields, including failures caused by editing a different field. */
export function useRecordValidation(
  objectKey: () => string,
  recoverDraft?: (error: ApiError) => void,
) {
  const labels = useLabels();
  const notice = usePageMessage();
  // The field which sent the PATCH and the field rejected by a rule may differ.
  // Independent inline edits can even fail against the same target field.
  const rejected = shallowReactive(new Map<string | undefined, FieldIssue[]>());
  const issues = computed(() => {
    const fields: Record<string, string> = {};
    for (const messages of rejected.values())
      for (const { field, text } of messages) if (field) fields[field] = text;
    return fields;
  });
  let displayedOwner: string | undefined;
  function accepted(owner: string) {
    if (!rejected.delete(owner)) return;
    if (displayedOwner === owner) notice.clear();
  }
  function clear(field?: string) {
    if (field === undefined) {
      rejected.clear();
      notice.clear();
      return;
    }
    for (const owner of [field, undefined]) {
      const current = rejected.get(owner);
      if (!current?.some((issue) => issue.field === field)) continue;
      const remaining = current.filter((issue) => issue.field !== field);
      if (remaining.length) rejected.set(owner, remaining);
      else {
        rejected.delete(owner);
        if (displayedOwner === owner) notice.clear();
      }
    }
  }
  function show(messages: FieldIssue[], owner?: string) {
    rejected.delete(owner);
    rejected.set(owner, messages);
    displayedOwner = owner;
    const descriptions = messages.map(({ field, text }) => {
      if (!field) return text;
      return labels.t('apiValidationAtField', labels.field(objectKey(), field), text);
    });
    notice.show('error', labels.t('pageValidationTitle'), descriptions.join('\n'));
  }
  function report(error: unknown, owner?: string) {
    if (!(error instanceof ApiError)) return false;
    recoverDraft?.(error);
    const messages = pageValidationIssues(error, labels.t, (key) => labels.field(objectKey(), key));
    if (!messages.length && error.code !== 'VALIDATION_FAILED') return false;
    show(
      messages.length
        ? messages.map(({ field, description }) => ({ field, text: description }))
        : [{ field: null, text: error.message }],
      owner,
    );
    return true;
  }
  function control(field: string | null | undefined) {
    return field && issues.value[field]
      ? ({ 'aria-invalid': true, color: 'error', highlight: true } as const)
      : {};
  }
  return reactive({ issues, control, clear, accepted, show, report });
}

/** Standalone field editors also occur outside a card or table draft scope. */
export function useInlineRecordValidation(objectKey: () => string) {
  return inject(recordValidationContext, undefined) ?? useRecordValidation(objectKey);
}
