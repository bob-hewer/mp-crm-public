/** Shared desktop thresholds; measure the record container after app navigation. */
export const recordDimensions = {
  left: 400,
  centerPreferred: 1000,
  right: 380,
  gap: 16,
  compactDefault: 640,
  compactMinimum: 640,
  fullDefault: 1280,
  fullMinimum: 1280,
  modalPadding: 10,
  listMinimum: 320,
  twoColumnMinimum: 800,
} as const;
export const interactionAutoWidth =
  recordDimensions.left +
  recordDimensions.centerPreferred +
  recordDimensions.right +
  recordDimensions.gap * 2;
export const interactionInlineMinimum =
  recordDimensions.twoColumnMinimum + recordDimensions.right + recordDimensions.gap;
