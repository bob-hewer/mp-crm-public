import { shallowRef, type InjectionKey } from 'vue';
import { z } from 'zod';
import { ApiError, CommandCancelledError } from '@core/http/errors';
import { translateUi } from '@core/i18n/ui-text';
import type { Filter, RecordValues } from '@core/records/contracts';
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

export interface PipelineInputRequest {
  objectKey: string;
  recordId: string;
  fields: string[];
  conditions: Filter[];
  fieldOrigins: z.infer<typeof fieldOriginsSchema>;
  values: RecordValues;
  message: string;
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
    while (true) {
      try {
        return await operation(values);
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'PIPELINE_REQUIREMENTS') throw error;
        const fields = error.details?.['fields'];
        if (
          !Array.isArray(fields) ||
          !fields.length ||
          !fields.every((field): field is string => typeof field === 'string')
        )
          throw error;
        const conditions = pipelineConditionsSchema.safeParse(error.details?.['conditions'] ?? []);
        if (!conditions.success) throw error;
        const origins = fieldOriginsSchema.safeParse(error.details?.['fieldOrigins'] ?? {});
        if (!origins.success) throw error;
        const target = z
          .object({ objectKey: z.string().min(1), recordId: z.string().uuid() })
          .safeParse(error.details);
        const inputs = await this.request(
          target.success ? target.data.objectKey : objectKey,
          target.success ? target.data.recordId : recordId,
          fields,
          conditions.data,
          origins.data,
          values,
          translateUi('error.W204.description'),
        );
        if (!inputs) throw new CommandCancelledError();
        values = { ...values, ...inputs };
      }
    }
  }
  private request(
    objectKey: string,
    recordId: string,
    fields: string[],
    conditions: Filter[],
    fieldOrigins: PipelineInputRequest['fieldOrigins'],
    values: RecordValues,
    message: string,
  ): Promise<RecordValues | undefined> {
    return new Promise((resolve) => {
      const request: PipelineInputRequest = {
        objectKey,
        recordId,
        fields,
        conditions,
        fieldOrigins,
        values,
        message,
        complete: (inputs) => {
          if (this.current.value !== request) return;
          resolve(inputs);
          this.current.value = this.queue.shift();
        },
      };
      if (this.current.value) this.queue.push(request);
      else this.current.value = request;
    });
  }
  cancelAll() {
    while (this.current.value) this.current.value.complete(undefined);
  }
}
export const pipelineInputsPort = Symbol(
  'Pipeline required inputs',
) as InjectionKey<PipelineInputs>;
