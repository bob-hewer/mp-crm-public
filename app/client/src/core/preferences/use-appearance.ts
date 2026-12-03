import { onScopeDispose, watchEffect, ref } from 'vue';
import { usePreferences } from './use-preferences';
import { defaultKanbanColumnWidth, type Preferences } from './contracts';
import { colorForeground, mixHex } from '@core/ui/color-palette';
import { saveThemeCookie } from './theme-cookie';

export function applyAppearance(preferences: Preferences, prefersDark?: boolean): void {
  const dark =
    preferences.theme === 'dark' ||
    (preferences.theme === 'system' &&
      (prefersDark ?? window.matchMedia('(prefers-color-scheme: dark)').matches));
  const root = document.documentElement;
  root.classList.toggle('dark', dark);
  root.dataset['theme'] = dark ? 'dark' : 'light';
  root.dataset['density'] = preferences.density;
  root.style.setProperty(
    '--kanban-column-width',
    `${preferences.kanbanColumnWidth ?? defaultKanbanColumnWidth}px`,
  );
  root.lang = preferences.language;

  if (/^#[a-f0-9]{6}$/i.test(preferences.accentColor)) {
    const selected = preferences.accentColor.toLowerCase();
    const accent =
      dark && selected === '#000000'
        ? '#ffffff'
        : !dark && selected === '#ffffff'
          ? '#000000'
          : selected;
    const foreground = colorForeground(accent);
    const softBackground = mixHex(accent, dark ? '#18181b' : '#ffffff', 0.1);
    root.style.setProperty('--ui-accent', accent);
    root.style.setProperty('--ui-accent-foreground', foreground);
    root.style.setProperty('--ui-primary', accent);
    root.style.setProperty('--primary', accent);
    root.style.setProperty('--primary-foreground', foreground);
    root.style.setProperty('--brand', accent);
    root.style.setProperty('--brand-hover', accent);
    root.style.setProperty('--brand-foreground', foreground);
    root.style.setProperty('--brand-soft', softBackground);
    root.style.setProperty('--brand-soft-foreground', colorForeground(softBackground));
    const activeBackground = mixHex(accent, dark ? '#18181b' : '#ffffff', dark ? 0.22 : 0.14);
    root.style.setProperty('--accent', activeBackground);
    root.style.setProperty('--accent-foreground', colorForeground(activeBackground));
    root.style.setProperty('--ring', accent);
  }
}

export function useAppearance() {
  const { values, isFetched } = usePreferences();
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const prefersDark = ref(media.matches);
  const update = () => {
    prefersDark.value = media.matches;
  };
  media.addEventListener('change', update);
  onScopeDispose(() => media.removeEventListener('change', update));

  watchEffect(() => {
    if (!isFetched.value) return;
    applyAppearance(values.value, prefersDark.value);
    saveThemeCookie(values.value.theme);
  });
}
