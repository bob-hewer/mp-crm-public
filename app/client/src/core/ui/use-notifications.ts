import { translateUi } from '@core/i18n/ui-text';
import { inject } from 'vue';
import { routeLocationKey } from 'vue-router';
import { ApiError, ContractError, isAbort, type ErrorPresentation } from '@core/http/errors';
import { useLabels } from '@core/i18n/use-labels';
import { useNotificationHistory, type NotificationEntry } from '@core/shell/ui-state';
import {
  notificationDiagnostics,
  notificationPresentation,
  type DiagnosticContext,
} from './notification-diagnostics';

export interface NotificationOptions {
  context?: DiagnosticContext;
  retry?: () => unknown;
  retryAvailable?: () => boolean;
  presentation?: ErrorPresentation;
}

export function useNotifications() {
  const history = useNotificationHistory();
  const route = inject(routeLocationKey, undefined);
  const { t } = useLabels();
  function error(value: unknown, options: NotificationOptions = {}): NotificationEntry | undefined {
    if (isAbort(value)) return;
    const original = options.presentation ?? notificationPresentation(value);
    const presentation = {
      ...original,
      ...((value instanceof ApiError || value instanceof ContractError) && value.status
        ? { httpStatus: value.status }
        : {}),
    };
    const timestamp = value instanceof ApiError ? value.occurredAt : new Date().toISOString();
    const objectKey = route?.params['objectKey'];
    const recordId = route?.params['recordId'] ?? route?.query['record'];
    const context: DiagnosticContext = {
      ...(typeof objectKey === 'string' ? { objectKey } : {}),
      ...(typeof recordId === 'string' ? { recordId } : {}),
      ...options.context,
    };
    return history.add(
      {
        ...presentation,
        timestamp,
        diagnostics: notificationDiagnostics(value, presentation, timestamp, context),
        ...(value instanceof ApiError && value.correlationId
          ? { correlationId: value.correlationId, occurrenceKey: value.correlationId }
          : typeof value === 'string'
            ? {
                occurrenceKey: `${context.objectKey ?? ''}:${context.recordId ?? ''}:${presentation.humanCode}:${value}:${Math.floor(Date.now() / 3000)}`,
              }
            : {}),
        retry: options.retry,
        retryAvailable: options.retryAvailable,
      },
      typeof value === 'object' && value !== null ? value : undefined,
    );
  }
  function success(key = 'saved'): void {
    history.add({
      humanCode: '',
      title: t(key),
      description: '',
      severity: 'warning',
      success: true,
      timestamp: new Date().toISOString(),
      diagnostics: '',
    });
  }
  function createdOutsideFilter(open: () => unknown) {
    history.add({
      humanCode: '',
      title: translateUi('uiRecordCreatedButHiddenByTheCurrent'),
      description: '',
      severity: 'warning',
      success: true,
      timestamp: new Date().toISOString(),
      diagnostics: '',
      action: { label: translateUi('uiOpenRecord'), execute: open },
    });
  }
  async function copy(entry: NotificationEntry): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(entry.diagnostics);
      return true;
    } catch {
      error(new Error('Clipboard unavailable'), {
        presentation: {
          humanCode: 'E603',
          title: translateUi('error.E603.title'),
          description: translateUi('error.E603.description'),
          severity: 'error',
        },
      });
      return false;
    }
  }
  return { error, success, copy, createdOutsideFilter };
}
