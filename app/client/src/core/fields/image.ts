import { z } from 'zod';
import type { InjectionKey, Ref } from 'vue';
export const imageTitle = Symbol('Record image title') as InjectionKey<Readonly<Ref<string>>>;
export const imageSizes = [64, 128, 256, 1024] as const;
export const imageSchema = z.object({
  original: z.string().uuid(),
  crop: z.object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    size: z.number().positive().max(1),
  }),
  variants: z.object({
    '64': z.string().uuid(),
    '128': z.string().uuid(),
    '256': z.string().uuid(),
    '1024': z.string().uuid(),
  }),
});
export type RecordImage = z.infer<typeof imageSchema>;
export function initials(title: string): string {
  const words = title.trim().split(/\s+/).filter(Boolean);
  return (
    words.length > 1
      ? `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}`
      : [...(words[0] ?? '?')].slice(0, 2).join('')
  ).toLocaleUpperCase();
}
export function imageColor(seed: string): string {
  let hash = 0;
  for (const char of seed) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) | 0;
  return `hsl(${Math.abs(hash) % 360} 65% 42%)`;
}
