import type { Directive } from 'vue';

export const vTagRows: Directive<
  HTMLElement,
  { limit?: number; disabled: boolean; total: number }
> = (root, { value }) => {
  // Nuxt owns the item and its delete action. Expose those same rows to the
  // card's measurement code and keep the full library model mounted.
  root.dataset.collectionPreview = '';
  root.dataset.collectionWrap = '';
  if (root.dataset.collectionTotal !== String(value.total))
    root.dataset.collectionTotal = String(value.total);
  const items = root.querySelectorAll<HTMLElement>(':scope > [data-slot="item"]');
  items.forEach((item, index) => {
    const hidden = value.limit !== undefined && index >= value.limit;
    item.dataset.collectionRow = '';
    item.style.display = hidden ? 'none' : '';
    item.toggleAttribute('data-disabled', value.disabled || hidden);
  });
};
