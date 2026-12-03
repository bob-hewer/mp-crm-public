import { inject, type InjectionKey } from 'vue';
export function requireInjection<T>(key: InjectionKey<T>): T {
  const value = inject(key);
  if (value === undefined) throw new Error(`Missing scoped dependency: ${key.description}`);
  return value;
}
