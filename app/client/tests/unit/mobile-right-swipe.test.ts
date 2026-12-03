import { describe, expect, it } from 'vitest';
import { mobileRightSwipe } from '@core/ui/mobile-right-swipe';

describe('mobile right swipe', () => {
  const origin = { x: 120, y: 180 };
  it('requires a deliberate swipe from anywhere in the screen', () => {
    expect(mobileRightSwipe(origin, { x: 210, y: 190 })).toBe(true);
    expect(mobileRightSwipe(origin, { x: 40, y: 190 })).toBe(false);
    expect(mobileRightSwipe(origin, { x: 180, y: 190 })).toBe(false);
  });
  it('does not steal vertical scrolling or diagonal gestures', () => {
    expect(mobileRightSwipe(origin, { x: 240, y: 300 })).toBe(false);
    expect(mobileRightSwipe(origin, { x: 240, y: 195 })).toBe(true);
  });
});
