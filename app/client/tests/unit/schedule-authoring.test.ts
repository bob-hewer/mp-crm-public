import { expect, it } from 'vitest';
import { scheduleFieldLabelKey, setSchedule } from '@/platform/configuration/application/schedule';
import {
  entitySourceSchema,
  type EntitySource,
} from '@/platform/configuration/application/contracts';
it('restores the same scheduling fields and clears a legacy standalone flag when disabled', () => {
  const original: EntitySource = {
    formatVersion: 2,
    key: 'Event',
    titleField: 'name',
    fields: { name: { type: 'short_text' }, scheduleStart: { type: 'integer' } },
  };
  const active = setSchedule(original, true);
  const key = active.ui!.schedule!.mapping.startField;
  expect(key).not.toBe('scheduleStart');
  const retired = setSchedule(active, false);
  expect(retired.fields[key]?.archived).toBe(true);
  expect(retired.fields['scheduleStart']).toEqual(original.fields['scheduleStart']);
  expect(setSchedule(retired, true).ui!.schedule!.mapping).toEqual(active.ui!.schedule!.mapping);
  active.ui!.schedule!.standalone = true;
  const standalone = setSchedule(active, false);
  expect(standalone.ui?.schedule?.standalone).toBe(false);
  expect(standalone.fields[key]?.archived).toBe(true);
  expect(standalone.ui!.recordViews!['calendar']).toEqual({ enabled: false });
});

it('opens configuration with the implicit weekly calendar of a task-enabled object', () => {
  const object = entitySourceSchema.parse({
    formatVersion: 2,
    key: 'Order',
    titleField: 'name',
    fields: { name: { type: 'short_text' } },
    ui: {
      tasksEnabled: true,
      schedule: {
        mapping: { enabled: true, startField: 'scheduleStart' },
        managed: true,
        standalone: true,
        archived: false,
      },
    },
  });
  expect(object.ui?.schedule?.mapping.defaultView).toBe('week');
});

it('archives a calendar-only schedule when tasks are enabled without a root schedule', () => {
  const original: EntitySource = {
    formatVersion: 2,
    key: 'Event',
    titleField: 'name',
    fields: {
      name: { type: 'short_text' },
      scheduleDeadline: { type: 'datetime' },
    },
    ui: { tasksEnabled: true, taskDeadlineField: 'scheduleDeadline' },
  };
  const calendar = setSchedule(original, true);
  expect(setSchedule(calendar, false).ui?.schedule?.archived).toBe(true);

  calendar.ui!.schedule!.standalone = true;
  expect(setSchedule(calendar, false).ui?.schedule?.archived).toBe(false);
});

it('defaults legacy mapped roles without guessing from unrelated user field keys', () => {
  const entity: EntitySource = {
    formatVersion: 2,
    key: 'Project',
    titleField: 'name',
    fields: {
      name: { type: 'short_text' },
      scheduleStart: { type: 'datetime' },
      kickoff: { type: 'datetime' },
      finish: { type: 'datetime' },
      due: { type: 'datetime' },
    },
    ui: {
      taskDeadlineField: 'due',
      recordViews: {
        calendar: { enabled: true, startField: 'kickoff', endField: 'finish' },
      },
    },
  };
  expect(scheduleFieldLabelKey(entity, 'kickoff')).toBe('scheduleStart');
  expect(scheduleFieldLabelKey(entity, 'finish')).toBe('scheduleEnd');
  expect(scheduleFieldLabelKey(entity, 'due')).toBe('scheduleDeadline');
  expect(scheduleFieldLabelKey(entity, 'scheduleStart')).toBeUndefined();
});
