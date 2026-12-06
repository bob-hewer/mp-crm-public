// The account service defines the accepted length in Unicode code points.
export const newPasswordLength = { minLength: 14, maxLength: 1024 } as const;

export function passwordRequirementIssue(
  value: string,
  minimum: number,
  maximum: number,
): 'tooShort' | 'tooLong' | 'invalidUnicode' | undefined {
  let length = 0;
  for (const _character of value) {
    length += 1;
    if (length > maximum) return 'tooLong';
  }
  if (length < minimum) return 'tooShort';
  // In Unicode mode the surrogate range matches only unpaired code units.
  if (/[\uD800-\uDFFF]/u.test(value)) return 'invalidUnicode';
}
