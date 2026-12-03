import { markRaw, defineAsyncComponent, type Component } from 'vue';
import resources from '@resources/fields/Core/registry.json';
import { FieldRegistry } from '@core/fields/registry';
import type { FieldHandler } from '@core/fields/contracts';
import { ImageHandler } from '@core/fields/handlers/image-handler';
import { TextHandler } from '@core/fields/handlers/text-handler';
import { RichTextHandler } from '@core/fields/handlers/rich-text-handler';
import { IntegerHandler } from '@core/fields/handlers/integer-handler';
import { DecimalHandler } from '@core/fields/handlers/decimal-handler';
import { BooleanHandler } from '@core/fields/handlers/boolean-handler';
import { TemporalHandler } from '@core/fields/handlers/temporal-handler';
import { DurationHandler } from '@core/fields/handlers/duration-handler';
import { EnumHandler } from '@core/fields/handlers/enum-handler';
import { ArrayHandler } from '@core/fields/handlers/array-handler';
import { UrlHandler } from '@core/fields/handlers/url-handler';
import { ContactHandler } from '@core/fields/handlers/contact-handler';
import { initialPhoneDefaults, type PhoneDefaults } from '@core/fields/contact-values';
import { UnsupportedHandler } from '@core/fields/handlers/unsupported-handler';
import TextEditor from '@core/fields/views/TextEditor.vue';
import PhoneEditor from '@core/fields/views/PhoneEditor.vue';
import EmailValue from '@core/fields/views/EmailValue.vue';
import LongTextEditor from '@core/fields/views/LongTextEditor.vue';
import NumberEditor from '@core/fields/views/NumberEditor.vue';
import DateEditor from '@core/fields/views/DateEditor.vue';
import DurationEditor from '@core/fields/views/DurationEditor.vue';
import BooleanEditor from '@core/fields/views/BooleanEditor.vue';
import EnumEditor from '@core/fields/views/EnumEditor.vue';
import MultiEnumEditor from '@core/fields/views/MultiEnumEditor.vue';
import ArrayEditor from '@core/fields/views/ArrayEditor.vue';
import UnsupportedEditor from '@core/fields/views/UnsupportedEditor.vue';
import TextValue from '@core/fields/views/TextValue.vue';
import UrlValue from '@core/fields/views/UrlValue.vue';
import CurrencyValue from '@core/fields/views/CurrencyValue.vue';
import EnumValue from '@core/fields/views/EnumValue.vue';
import MultiEnumValue from '@core/fields/views/MultiEnumValue.vue';
import ArrayValue from '@core/fields/views/ArrayValue.vue';

export function createFieldRuntime(
  phoneDefaults: () => PhoneDefaults = () => initialPhoneDefaults,
): FieldRegistry {
  const loaders = new Map<string, () => Promise<{ default: Component }>>([
    ['core.image.edit', () => import('@core/fields/views/ImageEditor.vue')],
    ['core.image.read', () => import('@core/fields/views/ImageValue.vue')],
    ['core.rich-text.edit', () => import('@core/fields/views/RichTextEditor.vue')],
    ['core.attachments.edit', () => import('@core/fields/views/AttachmentsEditor.vue')],
    ['core.rich-text.read', () => import('@core/fields/views/RichTextValue.vue')],
    ['core.attachments.read', () => import('@core/fields/views/AttachmentsValue.vue')],
  ]);
  const handlers = new Map<string, FieldHandler>([
    ['core.image', new ImageHandler()],
    ['core.text', new TextHandler()],
    ['core.rich-text', new RichTextHandler()],
    ['core.integer', new IntegerHandler()],
    ['core.decimal', new DecimalHandler()],
    ['core.boolean', new BooleanHandler()],
    ['core.date', new TemporalHandler('date')],
    ['core.datetime', new TemporalHandler('datetime')],
    ['core.duration', new DurationHandler()],
    ['core.enum', new EnumHandler()],
    ['core.array', new ArrayHandler()],
    ['core.url', new UrlHandler()],
    ['core.email', new ContactHandler('email')],
    ['core.multi-email', new ContactHandler('email', true)],
    ['core.phone', new ContactHandler('phone', false, phoneDefaults)],
    ['core.multi-phone', new ContactHandler('phone', true, phoneDefaults)],
    ['core.unsupported', new UnsupportedHandler()],
  ]);
  const views = new Map<string, Component>([
    ['core.text.edit', markRaw(TextEditor)],
    ['core.phone.edit', markRaw(PhoneEditor)],
    ['core.email.read', markRaw(EmailValue)],
    ['core.long-text.edit', markRaw(LongTextEditor)],
    ['core.number.edit', markRaw(NumberEditor)],
    ['core.date.edit', markRaw(DateEditor)],
    ['core.duration.edit', markRaw(DurationEditor)],
    ['core.boolean.edit', markRaw(BooleanEditor)],
    ['core.enum.edit', markRaw(EnumEditor)],
    ['core.multi-enum.edit', markRaw(MultiEnumEditor)],
    ['core.array.edit', markRaw(ArrayEditor)],
    ['core.unsupported.edit', markRaw(UnsupportedEditor)],
    ['core.text.read', markRaw(TextValue)],
    ['core.url.read', markRaw(UrlValue)],
    ['core.currency.read', markRaw(CurrencyValue)],
    ['core.enum.read', markRaw(EnumValue)],
    ['core.multi-enum.read', markRaw(MultiEnumValue)],
    ['core.array.read', markRaw(ArrayValue)],
  ]);
  for (const [id, loader] of loaders) views.set(id, markRaw(defineAsyncComponent(loader)));
  return new FieldRegistry(resources, handlers, views, loaders);
}
