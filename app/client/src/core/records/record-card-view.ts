import type { Component, InjectionKey } from 'vue';
/** System objects keep their command boundary while sharing record-pane navigation. */
export const recordCardView = Symbol('Record card view') as InjectionKey<
  (objectKey: string) => Component | undefined
>;

/** The composition root supplies the recursive card host to field and layout renderers. */
export const recordOpeningView = Symbol('Record opening view') as InjectionKey<Component>;

export const recordCardNotice = Symbol('Record card notice') as InjectionKey<
  (objectKey: string) => Component | undefined
>;
