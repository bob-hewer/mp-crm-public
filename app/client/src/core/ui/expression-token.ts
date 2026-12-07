import type { ExpressionTag } from '@core/formulas/expression-template';

export interface ExpressionToken {
  from: number;
  to: number;
  label: string;
  title?: string;
  source: string;
  value?: string;
  tag?: Omit<ExpressionTag, 'id'>;
}

export function expressionFieldLabel(label: string): string {
  return label.split(' → ').at(-1) ?? label;
}
