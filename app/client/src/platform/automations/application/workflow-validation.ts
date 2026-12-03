import type { InjectionKey, Ref } from 'vue';

/** Values stay editable; visible errors begin after an explicit Save/Publish attempt. */
export const workflowValidationAttemptKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol(
  'Workflow validation attempt',
);
