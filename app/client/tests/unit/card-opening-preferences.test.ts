import { describe, expect, it } from 'vitest';
import { preferenceValuesSchema, initialAppearance } from '@core/preferences/contracts';
import { entityUiSchema } from '@core/metadata/contracts';
import { recordDimensions } from '@core/layouts/record-dimensions';

describe('record card presentation settings', () => {
  it('reserves two standard field widths in the standard card', () => {
    expect(recordDimensions.compactMinimum).toBe(640);
    expect(recordDimensions.compactDefault).toBe(640);
  });

  it('preserves one width pair and an explicit mobile override in user preferences', () => {
    const saved = preferenceValuesSchema.parse({
      ...initialAppearance,
      cardWidths: { standard: 760, full: 1440 },
      interfaceMode: 'mobile',
    });
    expect(saved).toMatchObject({
      cardWidths: { standard: 760, full: 1440 },
      interfaceMode: 'mobile',
    });
  });

  it('rejects user widths below the layout minimums', () => {
    expect(
      preferenceValuesSchema.safeParse({
        ...initialAppearance,
        cardWidths: { standard: 639, full: 1280 },
      }).success,
    ).toBe(false);
    expect(
      preferenceValuesSchema.safeParse({
        ...initialAppearance,
        cardWidths: { standard: 640, full: 1279 },
      }).success,
    ).toBe(false);
  });

  it('keeps create and view opening policies independent', () => {
    const recordOpening = {
      kanban: { view: 'full_drawer', create: 'standard_modal' },
    };
    const parsed = entityUiSchema.parse({
      recordOpenMode: 'side_panel',
      icon: 'database',
      color: '#18181b',
      recordViews: {
        table: { enabled: true },
        kanban: { enabled: false },
        calendar: { enabled: false },
      },
      recordOpening,
    });
    expect(parsed).toMatchObject({ recordOpening });
  });
});
