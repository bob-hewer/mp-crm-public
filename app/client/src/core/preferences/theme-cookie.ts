import type { Preferences } from './contracts';

export type ThemeMode = Preferences['theme'];
const COOKIE_NAME = 'mp-crm-theme';

export function saveThemeCookie(theme: ThemeMode): void {
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${COOKIE_NAME}=${theme}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
}
