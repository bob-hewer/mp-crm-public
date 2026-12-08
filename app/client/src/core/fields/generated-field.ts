export function isGeneratedField(type: string): boolean {
  return type === 'uuid' || type === 'auto_number' || type === 'expression';
}
