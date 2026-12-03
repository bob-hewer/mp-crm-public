import { reactive, type InjectionKey } from 'vue';

export interface FieldAddress {
  objectKey: string;
  recordId: string;
  fieldKey: string;
}
export const fieldAddressKey = (address: FieldAddress): string =>
  `${address.objectKey}:${address.recordId}:${address.fieldKey}`;

/** Transient visual signal. Search can use the same address without opening an editor. */
export class FieldHighlights {
  readonly pulses = reactive(new Map<string, number>());
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  show(address: FieldAddress, duration = 2000): void {
    const key = fieldAddressKey(address);
    clearTimeout(this.timers.get(key));
    this.pulses.set(key, (this.pulses.get(key) ?? 0) + 1);
    this.timers.set(
      key,
      setTimeout(() => {
        this.pulses.delete(key);
        this.timers.delete(key);
      }, duration),
    );
  }
  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pulses.clear();
  }
}
export const fieldHighlightsPort: InjectionKey<FieldHighlights> = Symbol('fieldHighlights');
