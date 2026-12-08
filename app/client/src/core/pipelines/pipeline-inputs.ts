import { shallowReactive, shallowRef, type InjectionKey } from 'vue';
import { z } from 'zod';
import { ApiError, CommandCancelledError } from '@core/http/errors';
import { translateUi } from '@core/i18n/ui-text';
import type { Filter, RecordValues } from '@core/records/contracts';
import { serverValidationMessages } from '@core/ui/page-validation';
import { pipelineConditionsSchema } from './pipelines-api';

const fieldOriginsSchema = z.record(
  z.string(),
  z.array(
    z.object({
      direction: z.enum(['entry', 'exit']),
      stage: z.string(),
    }),
  ),
);

// Only the caller handling this exact rejection can recover the supplemental draft.
const rejectedDrafts = new WeakMap<
  ApiError,
  { objectKey: string; recordId: string; values: RecordValues }
>();
export function rejectedPipelineValues(error: unknown, objectKey: string, recordId?: string) {
  const draft = error instanceof ApiError ? rejectedDrafts.get(error) : undefined;
  return draft && draft.objectKey === objectKey && draft.recordId === recordId
    ? draft.values
    : undefined;
}

export interface PipelineInputRequest {
  objectKey: string;
  recordId: string;
  fields: string[];
  conditions: Filter[];
  fieldOrigins: z.infer<typeof fieldOriginsSchema>;
  values: RecordValues;
  message: string;
  pending: boolean;
  error?: ApiError;
  complete(values: RecordValues | undefined): void;
}
/** A command retry asks for input only after the server has rolled back its validation failure. */
export class PipelineInputs {
  readonly current = shallowRef<PipelineInputRequest>();
  private readonly queue: PipelineInputRequest[] = [];
  async execute<T>(
    objectKey: string,
    recordId: string,
    initial: RecordValues,
    operation: (values: RecordValues) => Promise<T>,
  ): Promise<T> {
    let values = initial;
    let supplemental: RecordValues = {};
    let previousInputs: RecordValues = {};
    let request: PipelineInputRequest | undefined;
    let receive: ((values: RecordValues | undefined) => void) | undefined;
    const complete = (inputs: RecordValues | undefined) => {
      if (!request || this.current.value !== request || !receive) return;
      request.pending = true;
      request.error = undefined;
      receive(inputs);
      receive = undefined;
    };
    try {
      while (true) {
        try {
          return await operation(values);
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          if (error.code === 'PIPELINE_REQUIREMENTS') {
            const fields = z.array(z.string()).nonempty().safeParse(error.details?.['fields']);
            const conditions = pipelineConditionsSchema.safeParse(
              error.details?.['conditions'] ?? [],
            );
            const origins = fieldOriginsSchema.safeParse(error.details?.['fieldOrigins'] ?? {});
            if (!fields.success || !conditions.success || !origins.success) throw error;
            const target = z
              .object({ objectKey: z.string().min(1), recordId: z.string().uuid() })
              .safeParse(error.details);
            const next: PipelineInputRequest = shallowReactive({
              objectKey: target.success ? target.data.objectKey : objectKey,
              recordId: target.success ? target.data.recordId : recordId,
              fields: fields.data,
              conditions: conditions.data,
              fieldOrigins: origins.data,
              values,
              message: translateUi('error.W204.description'),
              pending: false,
              complete,
            });
            if (request && this.current.value !== request) throw new CommandCancelledError();
            if (request || !this.current.value) this.current.value = next;
            else this.queue.push(next);
            previousInputs =
              request?.objectKey === next.objectKey && request.recordId === next.recordId
                ? supplemental
                : {};
            request = next;
          } else {
            const messages = serverValidationMessages(error);
            const fields = request?.fields;
            if (
              !request ||
              !messages.length ||
              !messages.every(({ field }) => field && fields?.includes(field))
            )
              throw error;
            if (this.current.value !== request) throw new CommandCancelledError();
            request.pending = false;
            request.error = error;
          }
          const inputs = await new Promise<RecordValues | undefined>((resolve) => {
            receive = resolve;
          });
          if (!inputs) throw new CommandCancelledError();
          supplemental = { ...previousInputs, ...inputs };
          values = { ...request.values, ...inputs };
        }
      }
    } catch (error) {
      if (request && error instanceof ApiError && Object.keys(supplemental).length)
        rejectedDrafts.set(error, {
          objectKey: request.objectKey,
          recordId: request.recordId,
          values: supplemental,
        });
      throw error;
    } finally {
      if (request && this.current.value === request) this.current.value = this.queue.shift();
    }
  }
  cancelAll() {
    while (this.current.value) {
      this.current.value.complete(undefined);
      this.current.value = this.queue.shift();
    }
  }
}
export const pipelineInputsPort = Symbol(
  'Pipeline required inputs',
) as InjectionKey<PipelineInputs>;
