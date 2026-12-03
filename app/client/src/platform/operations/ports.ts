import type { InjectionKey } from 'vue';
import type { OperationsApi } from './application/operations-api';
export const operationsPort = Symbol('Operations') as InjectionKey<OperationsApi>;
