// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { applyAppearance } from '@core/preferences/use-appearance';
import { initialAppearance, preferenceValuesSchema } from '@core/preferences/contracts';

describe('appearance contrast tokens', () => {
  beforeEach(() => document.documentElement.removeAttribute('style'));

  it('applies 20px kanban width increments and defaults older preferences to 300px', () => {
    const style = document.documentElement.style;
    const preferences = preferenceValuesSchema.parse({
      ...initialAppearance,
      kanbanColumnWidth: 320,
    });
    applyAppearance(preferences, false);
    expect(style.getPropertyValue('--kanban-column-width')).toBe('320px');
    applyAppearance(initialAppearance, false);
    expect(style.getPropertyValue('--kanban-column-width')).toBe('300px');
  });

  it('uses light text on a dark accent and dark text on its pale active background', () => {
    applyAppearance(
      {
        theme: 'light',
        accentColor: '#7e22ce',
        density: 'comfortable',
        language: 'ru',
        timeZone: 'Europe/Moscow',
        sidebarCollapsed: false,
      },
      false,
    );
    const style = document.documentElement.style;
    expect(style.getPropertyValue('--ui-accent-foreground')).toBe('#ffffff');
    expect(style.getPropertyValue('--ui-primary')).toBe('#7e22ce');
    expect(style.getPropertyValue('--ui-text-inverted')).toBe('');
    expect(style.getPropertyValue('--brand-foreground')).toBe('#ffffff');
    expect(style.getPropertyValue('--accent-foreground')).toBe('#09090b');
    expect(style.getPropertyValue('--brand-soft-foreground')).toBe('#09090b');
  });

  it.each([
    ['dark', '#000000', '#ffffff', '#09090b'],
    ['light', '#ffffff', '#000000', '#ffffff'],
    ['light', '#1e40af', '#1e40af', '#ffffff'],
    ['dark', '#fca5a5', '#fca5a5', '#09090b'],
  ] as const)(
    'adapts %s theme accent %s without altering the saved preference',
    (theme, selected, accent, text) => {
      const preferences = {
        theme,
        accentColor: selected,
        density: 'comfortable' as const,
        language: 'ru' as const,
        timeZone: 'Europe/Moscow',
        sidebarCollapsed: false,
      };
      applyAppearance(preferences);
      expect(preferences.accentColor).toBe(selected);
      for (const token of ['--ui-primary', '--primary', '--ui-accent', '--brand']) {
        expect(document.documentElement.style.getPropertyValue(token)).toBe(accent);
      }
      for (const token of [
        '--ui-accent-foreground',
        '--primary-foreground',
        '--brand-foreground',
      ]) {
        expect(document.documentElement.style.getPropertyValue(token)).toBe(text);
      }
    },
  );
});
