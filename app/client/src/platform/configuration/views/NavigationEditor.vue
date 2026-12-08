<script setup lang="ts">
import { computed } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import FieldSegments from '@core/ui/FieldSegments.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import {
  cloneJson,
  type ConfigurationBundle,
  type NavigationSource,
} from '../application/contracts';
import { acceptsNavigationChild, removeMenuEntry } from '@core/shell/navigation-authoring';
import { moveItem } from '../application/layout-editing';
import { useLabels } from '@core/i18n/use-labels';
const props = defineProps<{
  bundle: ConfigurationBundle;
}>();
const emit = defineEmits<{
  change: [bundle: ConfigurationBundle];
}>();
const { t } = useLabels();
const entries = computed(() => props.bundle.navigation ?? []);
function parents(entry: NavigationSource) {
  return entries.value.filter(
    (parent) => parent.id !== entry.id && acceptsNavigationChild(parent.kind, entry.kind),
  );
}
function set(values: NavigationSource[] | null) {
  emit('change', { ...props.bundle, navigation: values });
}
function update(index: number, patch: Partial<NavigationSource>) {
  const values = cloneJson(entries.value);
  const entry = values[index];
  if (!entry) return;
  Object.assign(entry, patch);
  if (patch.kind) {
    entry.parentId = null;
    delete entry.target;
    delete entry.objectKey;
    for (const child of values) {
      if (child.parentId === entry.id && !acceptsNavigationChild(entry.kind, child.kind))
        child.parentId = null;
    }
  }
  set(values);
}
function add() {
  set([...entries.value, { id: crypto.randomUUID(), kind: 'object', label: '', parentId: null }]);
}
function remove(id: string) {
  set(removeMenuEntry(entries.value, id));
}
function setKind(index: number, value: unknown) {
  if (value === 'object' || value === 'folder' || value === 'section' || value === 'link')
    update(index, { kind: value });
}
</script>
<template>
  <section class="space-y-4">
    <h2 class="text-xl font-semibold">{{ t('navigation') }}</h2>
    <p class="text-sm text-muted">{{ t('navigationHelp') }}</p>
    <div
      v-for="(entry, index) in entries"
      :key="entry.id"
      class="grid gap-3 rounded-lg border border-default p-4 settings-field-grid"
    >
      <USelect
        :model-value="entry.kind"
        :items="['object', 'folder', 'section', 'link']"
        @update:model-value="setKind(index, $event)"
      />
      <UInput
        :model-value="entry.label"
        :placeholder="t('label')"
        @update:model-value="update(index, { label: String($event) })"
      />
      <USelect
        v-if="entry.kind === 'object'"
        :model-value="entry.objectKey"
        :items="
          bundle.entities
            .filter((item) => item.persistence !== 'system' && !item.serviceManaged)
            .map((item) => item.key)
        "
        :placeholder="t('object')"
        @update:model-value="update(index, { objectKey: String($event) })"
      />
      <UInput
        v-else-if="entry.kind === 'link'"
        :model-value="entry.target ?? ''"
        :placeholder="t('target')"
        @update:model-value="update(index, { target: String($event) })"
      />
      <FieldSegments v-if="entry.kind === 'object' || entry.kind === 'link'">
        <USelect
          :model-value="entry.parentId ?? undefined"
          :items="
            parents(entry).map((parent) => ({ value: parent.id, label: parent.label || parent.id }))
          "
          :placeholder="t('rootFolder')"
          class="grow"
          @update:model-value="update(index, { parentId: String($event) })"
        />
        <UButton
          icon="i-tabler-x"
          variant="ghost"
          color="neutral"
          :aria-label="t('clear')"
          @click="update(index, { parentId: null })"
        />
      </FieldSegments>
      <div class="flex justify-end gap-1 col-span-full">
        <UButton
          icon="i-tabler-arrow-up"
          variant="ghost"
          color="neutral"
          :disabled="index === 0"
          :aria-label="t('up')"
          @click="set(moveItem(entries, index, -1))"
        />
        <UButton
          icon="i-tabler-arrow-down"
          variant="ghost"
          color="neutral"
          :disabled="index === entries.length - 1"
          :aria-label="t('down')"
          @click="set(moveItem(entries, index, 1))"
        />
        <UButton
          icon="i-tabler-trash"
          variant="ghost"
          color="error"
          :aria-label="t('remove')"
          @click="remove(entry.id)"
        />
      </div>
    </div>
    <div class="flex gap-2">
      <UButton icon="i-tabler-plus" @click="add">{{ t('add') }}</UButton>
      <UButton color="neutral" variant="outline" @click="set(null)">{{
        t('defaultNavigation')
      }}</UButton>
    </div>
  </section>
</template>
