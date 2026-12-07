import { translateUi } from '@core/i18n/ui-text';
import { shallowRef, type InjectionKey } from 'vue';
import { z } from 'zod';
import { CommandCancelledError } from '@core/http/errors';
import type { IHttpClient } from '@core/http/i-http-client';
import { segment } from '@core/http/paths';
import { recordSchema, type RecordValues } from './contracts';

const dates = z.object({
  startAt: z.string().nullable().optional(),
  scheduledEndAt: z.string().nullable().optional(),
  dueAt: z.string().nullable().optional(),
  allDay: z.boolean().optional(),
  typeId: z.string().nullable().optional(),
});
const choice = z.enum([
  'shorten',
  'move',
  'milestone',
  'shortenPredecessor',
  'moveBooking',
  'extendDeadline',
]);
const previewSchema = z.object({
  changes: z.array(
    z.object({
      id: z.string(),
      label: z.string().nullish(),
      version: z.number(),
      reason: z.string(),
      before: dates,
      after: dates,
    }),
  ),
  expectedVersions: z.record(z.string(), z.number().int()),
  conflicts: z.array(
    z.object({
      id: z.string(),
      taskId: z.string().optional(),
      label: z.string().nullish(),
      reason: z.string(),
      choices: z.array(z.object({ key: choice, after: dates })),
    }),
  ),
});
type Preview = z.infer<typeof previewSchema>;
type Choice = z.infer<typeof choice>;
type Answer = Choice | 'apply' | { action: 'moveBooking'; startAt: string };
const appliedSchema = previewSchema.extend({ record: recordSchema });
const fields = new Set(['startAt', 'scheduledEndAt', 'dueAt', 'allDay', 'duration']);
export function isTaskScheduleEdit(key: string, values: RecordValues) {
  const keys = Object.keys(values);
  return key === 'Task' && keys.length > 0 && keys.every((field) => fields.has(field));
}
interface SchedulePrompt {
  preview: Preview;
  resolve(answer?: Answer): void;
}
export class TaskSchedules {
  readonly prompt = shallowRef<SchedulePrompt>();
  private readonly queue: SchedulePrompt[] = [];
  constructor(
    private readonly http: IHttpClient,
    private readonly changed: (ids: string[]) => void,
  ) {}

  private ask(preview: Preview) {
    return new Promise<Answer>((resolve, reject) => {
      const request: SchedulePrompt = {
        preview,
        resolve: (answer) => {
          if (this.prompt.value !== request) return;
          this.prompt.value = this.queue.shift();
          if (answer) resolve(answer);
          else reject(new CommandCancelledError());
        },
      };
      if (this.prompt.value) this.queue.push(request);
      else this.prompt.value = request;
    });
  }

  cancelAll() {
    while (this.prompt.value) this.prompt.value.resolve();
  }

  async update(
    id: string,
    input: {
      expectedVersion: number;
      modelRevision: string;
      values: RecordValues;
      timeZone?: string;
    },
    canDispatch?: () => boolean,
  ) {
    const path = '/api/records/Task/' + segment(id) + '/schedule/';
    let selected: 'move' | 'shorten' | undefined;
    const milestones = new Set<string>();
    const bookingChoices: Record<
      string,
      { action: 'moveBooking'; startAt: string } | { action: 'shortenPredecessor' }
    > = {};
    const parents = new Set<string>();
    const parameters = () => ({
      ...input,
      choice: selected,
      confirmMilestones: [...milestones],
      ...(Object.keys(bookingChoices).length ? { bookingChoices } : {}),
      ...(parents.size ? { confirmParentDeadlines: [...parents] } : {}),
    });
    const preview = () => {
      if (canDispatch?.() === false) throw new CommandCancelledError();
      return this.http.request(path + 'preview', previewSchema, {
        method: 'POST',
        body: parameters(),
      });
    };
    let plan = await preview();
    while (plan.conflicts.length) {
      const conflict = plan.conflicts[0]!;
      const answer = await this.ask(plan);
      const key = typeof answer === 'object' ? answer.action : answer;
      if (answer === 'apply' || !conflict.choices.some((option) => option.key === key))
        throw new CommandCancelledError();
      if (typeof answer === 'object') bookingChoices[conflict.id] = answer;
      else if (answer === 'shortenPredecessor') bookingChoices[conflict.id] = { action: answer };
      else if (answer === 'extendDeadline') parents.add(conflict.id);
      else if (answer === 'moveBooking')
        throw new Error(translateUi('recordsSelectANewBookingTime'));
      else if (answer === 'milestone') {
        if (milestones.has(conflict.id))
          throw new Error(translateUi('recordsCouldNotConfirmConversionToAMilestone'));
        milestones.add(conflict.id);
      } else {
        if (selected === answer)
          throw new Error(translateUi('recordsTheSelectedIntervalStillExtendsBeyondThe'));
        selected = answer;
      }
      plan = await preview();
    }
    if (plan.changes.some((change) => change.id !== id)) await this.ask(plan);
    if (canDispatch?.() === false) throw new CommandCancelledError();
    const result = await this.http.request(path + 'apply', appliedSchema, {
      method: 'POST',
      body: { ...parameters(), expectedVersions: plan.expectedVersions },
    });
    const related = result.changes.map((change) => change.id).filter((key) => key !== id);
    if (related.length) this.changed(related);
    return result.record;
  }
}
export const taskSchedulesPort = Symbol('Task schedules') as InjectionKey<TaskSchedules>;
