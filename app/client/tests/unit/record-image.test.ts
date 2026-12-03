import { describe, expect, it } from 'vitest';
import { setEntityImage } from '../../src/platform/configuration/application/source-operations';
import type { ConfigurationBundle } from '../../src/platform/configuration/application/contracts';
import { ImageHandler } from '../../src/core/fields/handlers/image-handler';
import { initials, imageColor } from '../../src/core/fields/image';
function bundle(): ConfigurationBundle {
  return {
    formatVersion: 1,
    entities: [
      {
        formatVersion: 2,
        key: 'Example',
        titleField: 'name',
        fields: { name: { type: 'short_text' } },
      },
    ],
    layouts: [],
    navigation: null,
    translations: { ru: { common: {}, entities: { Example: { fields: { name: 'Название' } } } } },
  };
}
describe('service record image', () => {
  it('archives and restores one service field without changing layouts or other fields', () => {
    const source = bundle();
    const avatar = setEntityImage(source, 'Example', 'avatar');
    const archived = setEntityImage(avatar, 'Example', 'none');
    const cover = setEntityImage(archived, 'Example', 'cover');
    expect(source.entities[0]?.fields['recordImage']).toBeUndefined();
    expect(archived.entities[0]?.fields['recordImage']?.archived).toBe(true);
    expect(cover.entities[0]?.fields['recordImage']).toMatchObject({
      type: 'image',
      archived: false,
      config: { mode: 'cover' },
    });
    expect(cover.entities[0]?.fields['name']).toEqual(source.entities[0]?.fields['name']);
    expect(cover.layouts).toEqual(source.layouts);
  });
  it('seeds each image label from its locale and preserves authored translations', () => {
    const source = bundle();
    source.translations.en = { common: {}, entities: {} };
    source.translations.fr = { common: { 'ui.fieldType_image': 'Illustration' }, entities: {} };
    source.translations.ru!.entities.Example!.fields.recordImage = 'Обложка заказа';
    const result = setEntityImage(source, 'Example', 'cover');
    expect(
      Object.fromEntries(
        Object.entries(result.translations).map(([locale, value]) => [
          locale,
          value.entities.Example?.fields.recordImage,
        ]),
      ),
    ).toEqual({ en: 'Image', fr: 'Illustration', ru: 'Обложка заказа' });
  });
  it('does not overwrite a preexisting ordinary field with the reserved key', () => {
    const source = bundle();
    source.entities[0]!.fields['recordImage'] = { type: 'short_text' };
    expect(() => setEntityImage(source, 'Example', 'avatar')).toThrow('metadataImageKeyOccupied');
  });
  it('rejects missing variants and preserves crop coordinates through a draft', () => {
    const handler = new ImageHandler();
    const id = 'd45da945-425d-4339-b2b6-59b9e9b96bd5';
    const value = {
      original: id,
      variants: { 64: id, 128: id, 256: id, 1024: id },
      crop: { x: 0.2, y: 0.1, size: 0.5 },
    };
    expect(handler.fromInput(handler.toInput(value))).toEqual(value);
    expect(() => handler.fromInput(JSON.stringify({ ...value, variants: { 64: id } }))).toThrow();
  });
  it('uses two initials and a stable color across rerenders', () => {
    expect(initials('  Анна Иванова ')).toBe('АИ');
    expect(initials('CRM')).toBe('CR');
    expect(imageColor('Анна Иванова')).toBe(imageColor('Анна Иванова'));
  });
});
