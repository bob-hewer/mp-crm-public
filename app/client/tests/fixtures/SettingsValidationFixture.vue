<script setup lang="ts">
import { provide, ref } from 'vue';
import { ApiError } from '@core/http/errors';
import UApp from '@nuxt/ui/components/App.vue';
import ObjectOwnershipSettings from '@platform/configuration/views/ObjectOwnershipSettings.vue';
import EntityCreatePage from '@platform/configuration/views/EntityCreatePage.vue';
import PipelineSettings from '@platform/configuration/views/PipelineSettings.vue';
import PhoneDefaultsSettings from '@core/fields/views/PhoneDefaultsSettings.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { PhoneDefaultsApi, phoneDefaultsPort } from '@core/fields/phone-defaults';
import { MetadataApi } from '@core/metadata/metadata-api';
import { metadataPort } from '@core/runtime/ports';
import { PipelinesApi, pipelinesPort, type Pipeline } from '@core/pipelines/pipelines-api';
import { newPipeline } from '@core/pipelines/pipeline-editing';
import { pipelineWorkflowsPort } from '@core/pipelines/pipeline-workflows';
import type { IHttpClient } from '@core/http/i-http-client';
import type {
  ConfigurationBundle,
  EntitySource,
} from '@platform/configuration/application/contracts';
import { configurationPort } from '@platform/configuration/ports';
import { authoringFixture } from './configuration-authoring';
import { owner, initialLayout } from './card-layout-data';

provide(configurationPort, authoringFixture(owner, initialLayout).ports);
const created = ref('');
const ownershipSaves = ref(0);
const ownershipEntity: EntitySource = {
  formatVersion: 2,
  key: 'Contact',
  titleField: 'name',
  fields: { name: { type: 'short_text' }, assignee: { type: 'relation' } },
  relations: { assignee: { kind: 'many_to_one', sourceField: 'assignee', target: 'User' } },
};
// The selected option is stale relative to the current configuration snapshot.
const ownershipBundle: ConfigurationBundle = {
  formatVersion: 1,
  entities: [
    { ...ownershipEntity, relations: {} },
    { formatVersion: 2, key: 'User', titleField: 'name', fields: { name: { type: 'short_text' } } },
  ],
  layouts: [],
  navigation: null,
  translations: {},
};
let phoneWrites = 0;
const phone = ref({
  revision: 1,
  defaultCountry: 'RU',
  displayFormat: 'national',
  detectedCountry: 'RU',
  timeZone: 'Europe/Moscow',
});
const phoneHttp: IHttpClient = {
  async request(_path, decoder, options) {
    if (options?.method === 'PUT') {
      if (++phoneWrites === 1)
        throw new ApiError(422, 'VALIDATION_FAILED', 'Phone settings rejected');
      const body = options.body as { defaultCountry: string; displayFormat: string };
      phone.value = { ...phone.value, ...body, revision: phone.value.revision + 1 };
    }
    if (sessionStorage.getItem('settings-phone-reload-error'))
      throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'Failed to read phone settings');
    return decoder.parse(phone.value);
  },
};
provide(phoneDefaultsPort, new PhoneDefaultsApi(phoneHttp));
const model = newPipeline(1);
model.isDefault = true;
const pipelineSaves = ref(0);
const pipelineEntity: EntitySource = {
  formatVersion: 2,
  key: 'Order',
  titleField: 'name',
  fields: { name: { type: 'short_text' }, status: { type: 'enum' } },
};
const pipelineHttp: IHttpClient = {
  async request(_path, decoder, options) {
    if (options?.method === 'PUT') pipelineSaves.value++;
    const body = options?.body as { pipelines?: Pipeline[] } | undefined;
    return decoder.parse({
      revision: 1 + pipelineSaves.value,
      pipelines: body?.pipelines ?? [model],
      statusField: 'status',
      pipelineField: 'pipeline',
      enteredAtField: 'stageEnteredAt',
      durationField: 'stageDuration',
    });
  },
};
provide(pipelinesPort, new PipelinesApi(pipelineHttp));
provide(pipelineWorkflowsPort, {
  list: async () => ({ items: [] }),
  create: async () => {
    throw new Error('No workflow writes in this fixture');
  },
});
provide(metadataPort, new MetadataApi({ request: async (_path, decoder) => decoder.parse(owner) }));
const tooltipTarget = ref<HTMLElement>();
const tooltipVisible = ref(true);
const tooltipDraft = ref('');
const tooltipChildVisible = ref(true);
</script>

<template>
  <UApp>
    <main class="space-y-6 p-6" style="max-width: 1100px">
      <h1>Проверка валидации настроек</h1>
      <section data-settings-ownership>
        <ObjectOwnershipSettings
          :bundle="ownershipBundle"
          :entity="ownershipEntity"
          @save="ownershipSaves++"
        />
        <output hidden data-ownership-saves>{{ ownershipSaves }}</output>
      </section>
      <section data-settings-create>
        <EntityCreatePage embedded @created="created = $event" />
        <output hidden data-created-object>{{ created }}</output>
      </section>
      <PhoneDefaultsSettings />
      <output hidden data-saved-phone>{{ JSON.stringify(phone) }}</output>
      <section data-settings-pipeline>
        <PipelineSettings :entity="pipelineEntity" />
        <output hidden data-pipeline-saves>{{ pipelineSaves }}</output>
      </section>
      <button @click="tooltipVisible = !tooltipVisible">Переключить проверку полей</button>
      <section ref="tooltipTarget" class="grid grid-cols-2 gap-6" data-settings-tooltip-ownership>
        <FieldErrorTooltip
          v-if="tooltipVisible"
          error="Ошибка внешнего поля"
          :target="tooltipTarget"
        />
        <label class="grid gap-1">Внешнее поле <input aria-label="Внешнее поле" /></label>
        <FieldErrorTooltip
          v-slot="{ invalid, describedBy }"
          :error="tooltipDraft === 'bad' ? 'Ошибка вложенного поля' : undefined"
        >
          <label v-if="tooltipChildVisible" class="grid gap-1">
            Вложенное поле
            <input
              v-model="tooltipDraft"
              aria-label="Вложенное поле"
              :aria-invalid="invalid || undefined"
              :aria-describedby="describedBy"
              @input="tooltipChildVisible = ($event.target as HTMLInputElement).value !== 'remove'"
            />
          </label>
        </FieldErrorTooltip>
      </section>
      <div data-settings-end>Конец настроек</div>
    </main>
  </UApp>
</template>
