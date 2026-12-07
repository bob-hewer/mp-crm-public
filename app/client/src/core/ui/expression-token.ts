export interface ExpressionToken {
  from: number;
  to: number;
  label: string;
  source: string;
  value?: string;
}
