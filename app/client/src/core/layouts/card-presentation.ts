import { recordDimensions } from './record-dimensions';

export function cardPaneGeometry(input: {
  available: number;
  full: boolean;
  width?: number;
  mobile?: boolean;
}) {
  const padding = input.mobile ? 0 : 10;
  const max = Math.max(0, input.available - padding);
  const base = input.full ? recordDimensions.fullDefault : recordDimensions.compactDefault;
  const min = Math.min(base, max);
  const requested = input.mobile ? max : (input.width ?? base);
  const snapped = requested >= max - 16 && max > min;
  const width = snapped ? max : Math.max(min, Math.min(max, requested));
  return { min, max, width, outerWidth: width + padding, snapped, stacked: width >= max - 1 };
}

/** Capabilities and CSS viewport are useful signals; a manual choice always wins. */
export function mobileInterface(input: {
  preference?: 'auto' | 'desktop' | 'mobile';
  viewportWidth: number;
  coarsePointer: boolean;
  noHover: boolean;
  mobileHint?: boolean;
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
}) {
  if (input.preference === 'desktop') return false;
  if (input.preference === 'mobile') return true;
  if (input.mobileHint === true) return true;
  if (/\b(?:iPhone|iPad|iPod|Android|Mobile)\b/i.test(input.userAgent ?? '')) return true;
  // CSS pixels are not an identification signal: resizing a desktop must not switch modes.
  // iPadOS desktop-style Safari can identify itself as Macintosh.
  return (
    input.platform === 'MacIntel' &&
    (input.maxTouchPoints ?? 0) > 1 &&
    input.coarsePointer &&
    input.noHover
  );
}
